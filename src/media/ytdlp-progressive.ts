import fs from "node:fs";
import type { ProgressiveStreamSource } from "../cache/ephemeral-store.ts";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { spawnProcessGroup, type ProcessGroupHandle } from "./process-group.ts";
import {
  assertSafeFormatSelector,
  buildWatchUrl,
  buildYtDlpBaseArgs,
  classifyYtDlpError,
  YtDlpError,
} from "./ytdlp-command.ts";
import {
  createStagingLocation,
  getDirectoryBytes,
  removeStagingDir,
  type StagingContext,
} from "./ytdlp-staging.ts";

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

export interface ProgressiveDownloadContext extends StagingContext {
  readonly config: AppConfig;
  readonly logger: Logger;
  readonly stopped: boolean;
  readonly activeJobs: Set<{ killSync: () => void; exited: Promise<unknown> }>;
}

export interface ProgressiveDownloadDeps {
  buildSpawnEnv: () => Record<string, string | undefined>;
  isBgutilAvailable: () => Promise<boolean>;
  awaitWithGrace: <T>(promise: Promise<T>, graceMs: number, fallback: T) => Promise<T>;
}

export async function startProgressiveDownload(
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
    // Scanned before the file's own stat: yt-dlp keeps writing between the two calls, and the file
    // only grows, so the stat sees at least the bytes the scan counted for it, and an oversize the
    // budget checks see has already failed the size check below.
    const dirBytes = getDirectoryBytes(stagingDir);
    // The new size is published only after every check below passed, so a tick that fails the
    // download never wakes a waiter or advertises bytes past a limit
    let fileSize = availableBytes;
    try {
      fileSize = fs.statSync(stagingFile).size;
      if (fileSize < availableBytes) {
        terminateProc(
          new Error(
            `Tier 3 staging file truncated mid-download (${fileSize} < ${availableBytes})`,
          ),
        );
        return;
      }
    } catch {
      if (availableBytes > 0) {
        terminateProc(new Error("Tier 3 staging file disappeared mid-download"));
        return;
      }
      // File not yet created
    }

    // Ahead of the budget checks: the resolver drops the cached record only for a
    // SizeMismatchError, and on a full cache the shared budget has no room beyond the expected
    // size, so every oversize also fails onStagingBytes
    if (opts.expectedSize > 0 && fileSize > opts.expectedSize) {
      const mismatchErr = new Error(
        `Tier 3 progressive download exceeded expected size (${fileSize} > ${opts.expectedSize})`,
      );
      mismatchErr.name = "SizeMismatchError";
      terminateProc(mismatchErr);
      return;
    }

    const totalBytes = Math.max(fileSize, dirBytes);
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
    const grew = fileSize > availableBytes;
    if (grew) lastProgressAt = now;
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
      return;
    }
    if (grew) {
      availableBytes = fileSize;
      notifyWaiters();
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
      // cancel() and stop() during the grace wait remove the staging file; without this check the
      // missing file would be reported as a failed yt-dlp exit instead of the cancellation
      if (killReason) {
        throw killReason;
      }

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
      // Ahead of the budget checks, for the same reason as in the poll
      if (opts.expectedSize > 0 && finalSize !== opts.expectedSize) {
        const mismatchErr = new Error(
          `Tier 3 progressive download size mismatch (expected ${opts.expectedSize}, got ${finalSize})`,
        );
        mismatchErr.name = "SizeMismatchError";
        throw mismatchErr;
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
