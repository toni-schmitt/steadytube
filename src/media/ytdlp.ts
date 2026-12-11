import fs from "node:fs";
import { Semaphore } from "../cache/memory-cache.ts";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { ipv4Fetch } from "../net/ipv4-fetch.ts";
import { spawnProcessGroup } from "./process-group.ts";
import {
  assertSafeFormatSelector,
  buildWatchUrl,
  buildYtDlpBaseArgs,
  classifyYtDlpError,
  YtDlpError,
  type YtDlpVideoInfo,
} from "./ytdlp-command.ts";
import {
  startProgressiveDownload,
  type ProgressiveDownloadDeps,
  type ProgressiveDownloadHandle,
  type ProgressiveDownloadOptions,
} from "./ytdlp-progressive.ts";
import {
  createStagingLocation,
  getDirectoryBytes,
  removeStagingDir,
  type StagingContext,
} from "./ytdlp-staging.ts";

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
export {
  type ProgressiveDownloadHandle,
  type ProgressiveDownloadOptions,
} from "./ytdlp-progressive.ts";

const MAX_CONCURRENT_EXTRACTIONS = 4;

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
  stop?(): void;
  awaitShutdown?(timeoutMs?: number): Promise<void>;
}

interface TrackedJob {
  killSync: () => void;
  exited: Promise<unknown>;
}

export interface BgutilCheckContext {
  config: AppConfig;
  logger: Logger;
  bgutilCheckCache: { available: boolean; expiresAt: number } | null;
}

interface YtDlpRunnerContext extends StagingContext, BgutilCheckContext {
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

// Exported so its ping, cache and host checks can be tested without starting a runner.
export async function isBgutilAvailable(ctx: BgutilCheckContext): Promise<boolean> {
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

        let parsed: YtDlpVideoInfo;
        try {
          parsed = JSON.parse(stdout) as YtDlpVideoInfo;
        } catch (err) {
          // Classifying stderr here could turn a warning into a 403 or 404 for a video that
          // resolved but whose output was cut off at the stdout cap
          ctx.logger.warn("yt-dlp extraction returned invalid JSON", {
            videoId,
            useAuth: opts.useAuth,
            stdoutBytes: Buffer.byteLength(stdout),
            elapsedMs,
            stderr: stderr.slice(0, 400),
          });
          throw new YtDlpError(
            `yt-dlp returned invalid JSON: ${err instanceof Error ? err.message : String(err)}`,
            "unknown",
            stderr,
            exitCode,
          );
        }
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
        // After the budget checks, so a budget overrun still reports BudgetExceededError, on which
        // callers do not retry
        if (finalSize <= 0) {
          throw new Error("Tier 3 download produced empty file");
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
