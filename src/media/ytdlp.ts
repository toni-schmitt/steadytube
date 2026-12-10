import fs from "node:fs";
import path from "node:path";
import {
  registerActiveStagingDir,
  unregisterActiveStagingDir,
  type ProgressiveStreamSource,
} from "../cache/ephemeral-store.ts";
import { Semaphore } from "../cache/memory-cache.ts";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { ipv4Fetch } from "../net/ipv4-fetch.ts";
import { spawnProcessGroup, type ProcessGroupHandle } from "./process-group.ts";
import {
  assertSafeFormatSelector,
  buildWatchUrl,
  buildYtDlpBaseArgs,
  classifyYtDlpError,
  YtDlpError,
  type YtDlpVideoInfo,
} from "./ytdlp-command.ts";

export {
  killProcessGroupSync,
  spawnProcessGroup,
  type ProcessGroupHandle,
} from "./process-group.ts";
export {
  assertSafeFormatSelector,
  assertValidVideoId,
  buildWatchUrl,
  buildYtDlpBaseArgs,
  classifyYtDlpError,
  isMembersOnlyOrPaywalledMessage,
  resolveFirefoxProfileFromIni,
  VALID_VIDEO_ID_RE,
  YtDlpError,
  type YtDlpArgOptions,
  type YtDlpChapter,
  type YtDlpErrorKind,
  type YtDlpFormat,
  type YtDlpSubtitleTrack,
  type YtDlpVideoInfo,
} from "./ytdlp-command.ts";

const MAX_CONCURRENT_EXTRACTIONS = 4;

export interface ProgressiveDownloadOptions {
  useAuth: boolean;
  mimeType: string;
  expectedSize: number;
  maxBytes: number;
  /** Optional logical cache formatId when yt-dlp selector differs from client fid */
  cacheFormatId?: string;
  /** Called with total bytes inside the job's staging dir; return false to abort download */
  onStagingBytes?: (bytes: number) => boolean;
  stallTimeoutMs?: number;
  idleTimeoutMs?: number;
  maxTotalTimeoutMs?: number;
}

export interface ProgressiveDownloadHandle extends ProgressiveStreamSource {
  readonly done: Promise<{ filePath: string; size: number }>;
  cancel(reason?: string): void;
}

export interface DownloadFormatOptions {
  useAuth: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  /** Called periodically with total bytes inside the job's staging dir; return false to abort download */
  onStagingBytes?: (bytes: number) => boolean;
}

export interface YtDlpRunner {
  extractVideoInfo(videoId: string, opts: { useAuth: boolean }): Promise<YtDlpVideoInfo>;
  downloadFormat(
    videoId: string,
    formatSelector: string,
    outputPath: string,
    opts: DownloadFormatOptions,
  ): Promise<string>;
  startProgressiveDownload?(
    videoId: string,
    formatSelector: string,
    outputPath: string,
    opts: ProgressiveDownloadOptions,
  ): Promise<ProgressiveDownloadHandle>;
  isBgutilAvailable(): Promise<boolean>;
  stop?(): void;
  awaitShutdown?(timeoutMs?: number): Promise<void>;
}

interface StagingContext {
  stagingSeq: number;
}

function getDirectoryBytes(dirPath: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // Concurrent rename/delete by yt-dlp
        }
      } else if (entry.isDirectory()) {
        total += getDirectoryBytes(full);
      }
    }
  } catch {
    // Staging dir not yet created or already removed
  }
  return total;
}

function createStagingLocation(
  ctx: StagingContext,
  outputPath: string,
): { stagingDir: string; stagingFile: string } {
  const parentDir = path.dirname(outputPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const ext = path.extname(outputPath).replace(/[^.A-Za-z0-9]/g, "") || ".bin";
  const uniq = `${process.pid}-${Date.now()}-${++ctx.stagingSeq}`;
  const stagingDir = path.join(parentDir, `.stage-${uniq}`);
  fs.mkdirSync(stagingDir, { recursive: true });
  registerActiveStagingDir(stagingDir);
  return {
    stagingDir,
    stagingFile: path.join(stagingDir, `media${ext}`),
  };
}

function removeStagingDir(stagingDir: string): void {
  unregisterActiveStagingDir(stagingDir);
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}

interface TrackedJob {
  killSync: () => void;
  exited: Promise<unknown>;
}

interface YtDlpRunnerContext extends StagingContext {
  config: AppConfig;
  logger: Logger;
  bgutilCheckCache: { available: boolean; expiresAt: number } | null;
  stopped: boolean;
  stopController: AbortController;
  extractSemaphore: Semaphore;
  activeJobs: Set<TrackedJob>;
}

function buildSpawnEnv(): Record<string, string | undefined> {
  return {
    ...process.env,
    PATH: [
      "/opt/homebrew/bin",
      "/usr/local/bin",
      `${process.env.HOME || ""}/.local/bin`,
      `${process.env.HOME || ""}/.bun/bin`,
      process.env.PATH || "/usr/bin:/bin",
    ].join(":"),
  };
}

async function isBgutilAvailable(ctx: YtDlpRunnerContext): Promise<boolean> {
  if (!ctx.config.playback.enableBgutilPot || !ctx.config.playback.bgutilPotUrl) {
    return false;
  }
  const now = Date.now();
  if (ctx.bgutilCheckCache && now < ctx.bgutilCheckCache.expiresAt) {
    return ctx.bgutilCheckCache.available;
  }

  let available = false;
  try {
    const pingUrl = new URL("/ping", ctx.config.playback.bgutilPotUrl);
    if (pingUrl.hostname !== "127.0.0.1" && pingUrl.hostname !== "localhost") {
      return false;
    }
    const res = await ipv4Fetch(pingUrl.toString(), {
      method: "GET",
      timeoutMs: 350,
      allowedHost: (h) => h === "127.0.0.1" || h === "localhost",
    });
    available = res.ok;
    await res.body?.cancel().catch(() => {});
  } catch {
    available = false;
  }

  ctx.bgutilCheckCache = { available, expiresAt: now + 60_000 };
  if (available) {
    ctx.logger.debug("bgutil PO-token provider detected", { url: ctx.config.playback.bgutilPotUrl });
  }
  return available;
}

async function awaitWithGrace<T>(promise: Promise<T>, graceMs: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((resolve) => {
        timer = setTimeout(() => resolve(fallback), graceMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function spawnYtDlp(
  ctx: YtDlpRunnerContext,
  args: string[],
  timeoutMs: number,
  monitor?: {
    stagingDir: string;
    maxBytes?: number;
    onStagingBytes?: (bytes: number) => boolean;
  },
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  if (ctx.stopped) {
    throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
  }

  const cmd = [ctx.config.binaries.ytDlp, ...args];
  const proc = spawnProcessGroup(cmd, {
    stdout: "pipe",
    stderr: "pipe",
    env: buildSpawnEnv(),
  });

  let timedOut = false;
  let abortedReason: Error | null = null;

  const killProc = (reason?: Error) => {
    if (reason && !abortedReason) abortedReason = reason;
    proc.killGroupSync();
  };

  const job: TrackedJob = {
    killSync: () => {
      killProc(new YtDlpError("yt-dlp cancelled during shutdown", "unknown", "", null));
      if (monitor?.stagingDir) {
        removeStagingDir(monitor.stagingDir);
      }
    },
    exited: proc.exited.catch(() => {}),
  };
  ctx.activeJobs.add(job);

  const timer = setTimeout(() => {
    timedOut = true;
    killProc();
  }, timeoutMs);
  timer.unref?.();

  let sizePollTimer: ReturnType<typeof setInterval> | null = null;
  if (monitor && ((monitor.maxBytes && monitor.maxBytes > 0) || monitor.onStagingBytes)) {
    let highWater = 0;
    sizePollTimer = setInterval(() => {
      const dirBytes = getDirectoryBytes(monitor.stagingDir);
      if (monitor.maxBytes && monitor.maxBytes > 0 && dirBytes > monitor.maxBytes) {
        const budgetErr = new Error(
          `Tier 3 download exceeded maxCacheBytes (${dirBytes} > ${monitor.maxBytes})`,
        );
        budgetErr.name = "BudgetExceededError";
        killProc(budgetErr);
        return;
      }
      if (dirBytes > highWater && monitor.onStagingBytes) {
        highWater = dirBytes;
        if (!monitor.onStagingBytes(dirBytes)) {
          const budgetErr = new Error(
            `Tier 3 download exceeded shared ephemeral disk budget (${dirBytes} bytes)`,
          );
          budgetErr.name = "BudgetExceededError";
          killProc(budgetErr);
        }
      }
    }, 100);
    sizePollTimer.unref?.();
  }

  try {
    const exitCode = await proc.exited;
    clearTimeout(timer);
    if (sizePollTimer) clearInterval(sizePollTimer);

    // Ensure no detached descendants remain alive after the direct child exits
    proc.killGroupSync();

    const graceMs = timedOut || abortedReason ? 100 : 500;
    const [stdout, stderr] = await Promise.all([
      awaitWithGrace(proc.stdoutPromise, graceMs, ""),
      awaitWithGrace(proc.stderrPromise, graceMs, ""),
    ]);

    if (abortedReason) {
      throw abortedReason;
    }

    if (timedOut) {
      throw new YtDlpError(
        `yt-dlp timed out after ${timeoutMs}ms`,
        "timeout",
        stderr,
        null,
      );
    }

    return { stdout, stderr, exitCode };
  } catch (err) {
    clearTimeout(timer);
    if (sizePollTimer) clearInterval(sizePollTimer);
    proc.killGroupSync();
    if (err instanceof YtDlpError) throw err;
    if (abortedReason && err === abortedReason) throw err;
    throw new YtDlpError(
      `Failed to run yt-dlp: ${err instanceof Error ? err.message : String(err)}`,
      "unknown",
      "",
      null,
    );
  } finally {
    clearTimeout(timer);
    if (sizePollTimer) clearInterval(sizePollTimer);
    ctx.activeJobs.delete(job);
  }
}

interface ProgressiveDownloadContext extends StagingContext {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly stopped: boolean;
  readonly activeJobs: Set<{ killSync: () => void; exited: Promise<unknown> }>;
}

interface ProgressiveDownloadDeps {
  buildSpawnEnv: () => Record<string, string | undefined>;
  isBgutilAvailable: () => Promise<boolean>;
  awaitWithGrace: <T>(promise: Promise<T>, graceMs: number, fallback: T) => Promise<T>;
}

async function startProgressiveDownload(
  ctx: ProgressiveDownloadContext,
  deps: ProgressiveDownloadDeps,
  videoId: string,
  formatSelector: string,
  outputPath: string,
  opts: ProgressiveDownloadOptions,
): Promise<ProgressiveDownloadHandle> {
  if (ctx.stopped) {
    throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
  }
  const watchUrl = buildWatchUrl(videoId);
  const safeSelector = assertSafeFormatSelector(formatSelector);
  const bgutilAvailable = await deps.isBgutilAvailable();
  // Recheck stopped immediately after async bgutil probe so stop() never races startup
  if (ctx.stopped) {
    throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
  }

  const { stagingDir, stagingFile } = createStagingLocation(ctx, outputPath);
  let proc: ProcessGroupHandle;
  try {
    const args = buildYtDlpBaseArgs(ctx.config, {
      useAuth: opts.useAuth,
      bgutilAvailable,
      extraArgs: [
        "-f",
        safeSelector,
        "--fixup",
        "never",
        "--no-part",
        "--no-continue",
        "--force-overwrites",
        "-o",
        stagingFile,
        "--",
        watchUrl,
      ],
    });
    if (ctx.stopped) {
      throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
    }
    const cmd = [ctx.config.binaries.ytDlp, ...args];
    proc = spawnProcessGroup(cmd, {
      stdout: "ignore",
      stderr: "pipe",
      env: deps.buildSpawnEnv(),
    });
  } catch (err) {
    removeStagingDir(stagingDir);
    throw err;
  }

  const stallTimeoutMs = opts.stallTimeoutMs ?? Math.max(30_000, ctx.config.playback.streamStallTimeoutMs * 2);
  const idleTimeoutMs = opts.idleTimeoutMs ?? 5 * 60_000;
  const maxTotalTimeoutMs = opts.maxTotalTimeoutMs ?? 10 * 60_000;

  let readablePath = stagingFile;
  let availableBytes = 0;
  let status: "downloading" | "completed" | "failed" = "downloading";
  let failureError: Error | null = null;
  let killReason: Error | null = null;
  const startedAt = Date.now();
  let lastProgressAt = startedAt;
  let lastTouchedAt = startedAt;
  let activeReaders = 0;
  let promoted = false;

  type Waiter = {
    minBytes: number;
    resolve: () => void;
    reject: (err: Error) => void;
    cleanup: () => void;
  };
  const waiters = new Set<Waiter>();

  const notifyWaiters = () => {
    for (const w of [...waiters]) {
      if (status === "failed") {
        waiters.delete(w);
        w.cleanup();
        w.reject(failureError ?? new Error("Tier 3 progressive download failed"));
      } else if (status === "completed" || availableBytes >= w.minBytes) {
        waiters.delete(w);
        w.cleanup();
        w.resolve();
      }
    }
  };

  let pollTimer: ReturnType<typeof setInterval> | null = null;

  const terminateProc = (err: Error, cleanupSyncNow = false) => {
    if (status !== "downloading") return;
    if (!killReason) killReason = err;
    status = "failed";
    failureError = killReason;
    if (pollTimer !== null) clearInterval(pollTimer);
    proc.killGroupSync();
    if (cleanupSyncNow && !promoted) {
      removeStagingDir(stagingDir);
    }
    notifyWaiters();
  };

  const trackedJob: { killSync: () => void; exited: Promise<unknown> } = {
    killSync: () => terminateProc(new Error("Server shutting down"), true),
    exited: proc.exited.catch(() => {}),
  };
  ctx.activeJobs.add(trackedJob);

  let stagingHighWater = 0;
  pollTimer = setInterval(() => {
    if (status !== "downloading") return;
    const now = Date.now();
    try {
      const stat = fs.statSync(stagingFile);
      if (stat.size < availableBytes) {
        terminateProc(
          new Error(
            `Tier 3 staging file truncated mid-download (${stat.size} < ${availableBytes})`,
          ),
        );
        return;
      }
      if (stat.size > availableBytes) {
        availableBytes = stat.size;
        lastProgressAt = now;
        notifyWaiters();
      }
    } catch {
      if (availableBytes > 0) {
        terminateProc(new Error("Tier 3 staging file disappeared mid-download"));
        return;
      }
      // File not yet created
    }

    const dirBytes = getDirectoryBytes(stagingDir);
    const totalBytes = Math.max(availableBytes, dirBytes);
    if (opts.maxBytes > 0 && totalBytes > opts.maxBytes) {
      const budgetErr = new Error(
        `Tier 3 progressive download exceeded maxCacheBytes (${totalBytes} > ${opts.maxBytes})`,
      );
      budgetErr.name = "BudgetExceededError";
      terminateProc(budgetErr);
      return;
    }
    if (totalBytes > stagingHighWater && opts.onStagingBytes) {
      stagingHighWater = totalBytes;
      if (!opts.onStagingBytes(totalBytes)) {
        const budgetErr = new Error(
          `Tier 3 progressive download exceeded shared cache budget (${totalBytes} bytes)`,
        );
        budgetErr.name = "BudgetExceededError";
        terminateProc(budgetErr);
        return;
      }
    }
    if (opts.expectedSize > 0 && availableBytes > opts.expectedSize) {
      terminateProc(
        new Error(
          `Tier 3 progressive download exceeded expected size (${availableBytes} > ${opts.expectedSize})`,
        ),
      );
      return;
    }
    if (now - lastProgressAt >= stallTimeoutMs) {
      terminateProc(
        new YtDlpError(
          `Tier 3 progressive download stalled for ${stallTimeoutMs}ms`,
          "timeout",
          "",
          null,
        ),
      );
      return;
    }
    if (activeReaders === 0 && now - lastTouchedAt >= idleTimeoutMs) {
      const idleErr = new Error(`Tier 3 progressive download idle for ${idleTimeoutMs}ms; cancelling`);
      idleErr.name = "IdleCancelledError";
      terminateProc(idleErr);
      return;
    }
    if (now - startedAt >= maxTotalTimeoutMs) {
      terminateProc(
        new YtDlpError(
          `Tier 3 progressive download exceeded max duration (${maxTotalTimeoutMs}ms)`,
          "timeout",
          "",
          null,
        ),
      );
    }
  }, 50);
  pollTimer.unref?.();

  const done = (async (): Promise<{ filePath: string; size: number }> => {
    try {
      const exitCode = await proc.exited;
      if (pollTimer !== null) clearInterval(pollTimer);
      proc.killGroupSync();

      if (killReason) {
        throw killReason;
      }

      const stderr = await deps.awaitWithGrace(proc.stderrPromise, 500, "");

      if (exitCode !== 0 || !fs.existsSync(stagingFile)) {
        const kind = classifyYtDlpError(stderr);
        throw new YtDlpError(
          stderr.trim().split("\n").pop() || `yt-dlp download exited with code ${exitCode}`,
          kind,
          stderr,
          exitCode,
        );
      }

      const finalSize = fs.statSync(stagingFile).size;
      const totalStagedBytes = Math.max(finalSize, getDirectoryBytes(stagingDir));
      if (finalSize <= 0) {
        throw new Error("Tier 3 progressive download produced empty file");
      }
      if (opts.maxBytes > 0 && totalStagedBytes > opts.maxBytes) {
        const budgetErr = new Error(
          `Tier 3 progressive download exceeded maxCacheBytes (${totalStagedBytes} > ${opts.maxBytes})`,
        );
        budgetErr.name = "BudgetExceededError";
        throw budgetErr;
      }
      if (opts.onStagingBytes && !opts.onStagingBytes(totalStagedBytes)) {
        const budgetErr = new Error(
          `Tier 3 progressive download exceeded shared cache budget (${totalStagedBytes} bytes)`,
        );
        budgetErr.name = "BudgetExceededError";
        throw budgetErr;
      }
      if (opts.expectedSize > 0 && finalSize !== opts.expectedSize) {
        const mismatchErr = new Error(
          `Tier 3 progressive download size mismatch (expected ${opts.expectedSize}, got ${finalSize})`,
        );
        mismatchErr.name = "SizeMismatchError";
        throw mismatchErr;
      }

      fs.renameSync(stagingFile, outputPath);
      promoted = true;
      readablePath = outputPath;
      availableBytes = finalSize;
      status = "completed";
      notifyWaiters();

      ctx.logger.info("Tier 3 progressive download completed", {
        videoId,
        formatSelector: safeSelector,
        outputPath,
        size: finalSize,
        elapsedMs: Date.now() - startedAt,
      });
      return { filePath: outputPath, size: finalSize };
    } catch (err) {
      if (pollTimer !== null) clearInterval(pollTimer);
      proc.killGroupSync();
      const errorObj = err instanceof Error ? err : new Error(String(err));
      status = "failed";
      failureError = errorObj;
      notifyWaiters();
      throw errorObj;
    } finally {
      if (pollTimer !== null) clearInterval(pollTimer);
      ctx.activeJobs.delete(trackedJob);
      // Always remove private staging dir (and any sidecars) after child process has exited
      removeStagingDir(stagingDir);
    }
  })();
  trackedJob.exited = done.catch(() => {});

  return {
    videoId,
    formatId: opts.cacheFormatId || safeSelector,
    mimeType: opts.mimeType,
    expectedSize: opts.expectedSize,
    done,
    getReadablePath: () => readablePath,
    getAvailableBytes: () => availableBytes,
    getStatus: () => status,
    getError: () => failureError,
    touch: () => {
      lastTouchedAt = Date.now();
    },
    onReaderStart: () => {
      activeReaders++;
      lastTouchedAt = Date.now();
    },
    onReaderEnd: () => {
      activeReaders = Math.max(0, activeReaders - 1);
      lastTouchedAt = Date.now();
    },
    cancel: (reason = "Cancelled") => {
      if (status !== "downloading") return;
      terminateProc(new Error(reason), true);
    },
    waitForBytes(minBytes: number, signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
      lastTouchedAt = Date.now();
      if (status === "failed") {
        return Promise.reject(failureError ?? new Error("Tier 3 progressive download failed"));
      }
      if (status === "completed" || availableBytes >= minBytes) {
        return Promise.resolve();
      }
      if (signal?.aborted) {
        return Promise.reject(
          signal.reason instanceof Error
            ? signal.reason
            : new DOMException("The operation was aborted.", "AbortError"),
        );
      }

      return new Promise<void>((resolve, reject) => {
        const onAbort = () => {
          waiters.delete(waiter);
          waiter.cleanup();
          reject(
            signal?.reason instanceof Error
              ? signal.reason
              : new DOMException("The operation was aborted.", "AbortError"),
          );
        };
        const timer = setTimeout(() => {
          waiters.delete(waiter);
          waiter.cleanup();
          reject(
            new YtDlpError(
              `Timed out waiting ${timeoutMs}ms for Tier 3 bytes (${minBytes})`,
              "timeout",
              "",
              null,
            ),
          );
        }, timeoutMs);
        timer.unref?.();

        const waiter: Waiter = {
          minBytes,
          resolve,
          reject,
          cleanup: () => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", onAbort);
          },
        };

        signal?.addEventListener("abort", onAbort, { once: true });
        waiters.add(waiter);
      });
    },
  };
}

export function createYtDlpRunner(
  config: AppConfig,
  logger: Logger = noopLogger,
): YtDlpRunner {
  const ctx: YtDlpRunnerContext = {
    config,
    logger,
    bgutilCheckCache: null,
    stagingSeq: 0,
    stopped: false,
    stopController: new AbortController(),
    extractSemaphore: new Semaphore(MAX_CONCURRENT_EXTRACTIONS, 256),
    activeJobs: new Set<TrackedJob>(),
  };

  const progressiveDeps: ProgressiveDownloadDeps = {
    buildSpawnEnv,
    isBgutilAvailable: () => isBgutilAvailable(ctx),
    awaitWithGrace,
  };

  return {
    isBgutilAvailable: () => isBgutilAvailable(ctx),

    stop(): void {
      ctx.stopped = true;
      if (!ctx.stopController.signal.aborted) {
        ctx.stopController.abort(new YtDlpError("yt-dlp runner stopped", "unknown", "", null));
      }
      for (const job of [...ctx.activeJobs]) {
        job.killSync();
      }
    },

    async awaitShutdown(timeoutMs = 1000): Promise<void> {
      const pending = [...ctx.activeJobs].map((j) => j.exited);
      if (pending.length === 0) return;
      await awaitWithGrace(Promise.allSettled(pending), timeoutMs, []);
    },

    async extractVideoInfo(videoId: string, opts: { useAuth: boolean }): Promise<YtDlpVideoInfo> {
      if (ctx.stopped) {
        throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
      }
      const watchUrl = buildWatchUrl(videoId);
      let release: () => void;
      try {
        release = await ctx.extractSemaphore.acquirePermit(
          ctx.config.playback.ytDlpTimeoutMs,
          ctx.stopController.signal,
        );
      } catch (err) {
        if (err instanceof YtDlpError) throw err;
        if (ctx.stopped || ctx.stopController.signal.aborted) {
          throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
        }
        throw new YtDlpError(
          `yt-dlp extraction queue busy: ${err instanceof Error ? err.message : String(err)}`,
          "timeout",
          "",
          null,
        );
      }
      try {
        if (ctx.stopped) {
          throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
        }
        const bgutilAvailable = await isBgutilAvailable(ctx);
        if (ctx.stopped) {
          throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
        }
        const args = buildYtDlpBaseArgs(ctx.config, {
          useAuth: opts.useAuth,
          bgutilAvailable,
          extraArgs: ["-J", "--skip-download", "--", watchUrl],
        });

        const startMs = Date.now();
        const { stdout, stderr, exitCode } = await spawnYtDlp(
          ctx,
          args,
          ctx.config.playback.ytDlpTimeoutMs,
        );
        const elapsedMs = Date.now() - startMs;

        if (exitCode !== 0 || !stdout.trim()) {
          const kind = classifyYtDlpError(stderr);
          ctx.logger.warn("yt-dlp extraction failed", {
            videoId,
            useAuth: opts.useAuth,
            exitCode,
            kind,
            elapsedMs,
            stderr: stderr.slice(0, 400),
          });
          throw new YtDlpError(
            stderr.trim().split("\n").pop() || `yt-dlp exited with code ${exitCode}`,
            kind,
            stderr,
            exitCode,
          );
        }

        const parsed = JSON.parse(stdout) as YtDlpVideoInfo;
        ctx.logger.info("yt-dlp extracted video info", {
          videoId,
          tier: opts.useAuth ? 2 : 1,
          formats: parsed.formats?.length ?? 0,
          elapsedMs,
        });
        return parsed;
      } finally {
        release();
      }
    },

    async downloadFormat(
      videoId: string,
      formatSelector: string,
      outputPath: string,
      opts: DownloadFormatOptions,
    ): Promise<string> {
      if (ctx.stopped) {
        throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
      }
      const watchUrl = buildWatchUrl(videoId);
      const safeSelector = assertSafeFormatSelector(formatSelector);
      const bgutilAvailable = await isBgutilAvailable(ctx);
      if (ctx.stopped) {
        throw new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
      }
      const { stagingDir, stagingFile } = createStagingLocation(ctx, outputPath);

      try {
        const args = buildYtDlpBaseArgs(ctx.config, {
          useAuth: opts.useAuth,
          bgutilAvailable,
          extraArgs: [
            "-f",
            safeSelector,
            "--fixup",
            "never", // Keep exact untouched DASH bytes so Shaka sidx/Cues byte offsets match 1:1
            "--no-part",
            "--no-continue",
            "--force-overwrites",
            "-o",
            stagingFile,
            "--",
            watchUrl,
          ],
        });

        const timeoutMs = opts.timeoutMs ?? 180_000;
        const startMs = Date.now();

        const { stderr, exitCode } = await spawnYtDlp(ctx, args, timeoutMs, {
          stagingDir,
          maxBytes: opts.maxBytes,
          onStagingBytes: opts.onStagingBytes,
        });
        const elapsedMs = Date.now() - startMs;

        if (exitCode !== 0 || !fs.existsSync(stagingFile)) {
          const kind = classifyYtDlpError(stderr);
          throw new YtDlpError(
            stderr.trim().split("\n").pop() || `yt-dlp download exited with code ${exitCode}`,
            kind,
            stderr,
            exitCode,
          );
        }

        const finalSize = fs.statSync(stagingFile).size;
        const totalStagedBytes = Math.max(finalSize, getDirectoryBytes(stagingDir));
        if (opts.maxBytes && opts.maxBytes > 0 && totalStagedBytes > opts.maxBytes) {
          const budgetErr = new Error(
            `Tier 3 download exceeded maxCacheBytes (${totalStagedBytes} > ${opts.maxBytes})`,
          );
          budgetErr.name = "BudgetExceededError";
          throw budgetErr;
        }
        // Final shared accounting check against full staging dir (media + any sidecars) before rename
        if (opts.onStagingBytes && !opts.onStagingBytes(totalStagedBytes)) {
          const budgetErr = new Error(
            `Tier 3 download exceeded shared ephemeral disk budget (${totalStagedBytes} bytes)`,
          );
          budgetErr.name = "BudgetExceededError";
          throw budgetErr;
        }

        fs.renameSync(stagingFile, outputPath);
        ctx.logger.info("Tier 3 ephemeral buffer download completed", {
          videoId,
          formatSelector,
          outputPath,
          elapsedMs,
        });
        return outputPath;
      } finally {
        // Always wipe private staging directory (including any -FragN sidecars, .part, .ytdl)
        // after child process has exited.
        removeStagingDir(stagingDir);
      }
    },

    startProgressiveDownload(
      videoId: string,
      formatSelector: string,
      outputPath: string,
      opts: ProgressiveDownloadOptions,
    ): Promise<ProgressiveDownloadHandle> {
      return startProgressiveDownload(
        ctx,
        progressiveDeps,
        videoId,
        formatSelector,
        outputPath,
        opts,
      );
    },
  };
}
