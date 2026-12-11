import { Semaphore } from "../cache/memory-cache.ts";
import { MAX_DASH_HEADER_PROBE_BYTES } from "./container-probe.ts";
import type { DiskWorkTracker } from "./disk-work.ts";
import type { MidPlaybackRecoveryContext } from "./recovery-identity.ts";
import {
  attachProgressiveBinding,
  cleanupCancelledProgressiveHandle,
  findCompatibleActiveProgressive,
  startProgressiveRecoveryAttempt,
} from "./recovery-progressive.ts";
import type { RemoteRecoveryOutcome } from "./recovery-remote.ts";
import {
  finishTier3AttemptLookup,
  planTier3Attempts,
  resolveVerifiedFallbackAttempt,
} from "./recovery-tier3-attempts.ts";
import { doesLocalFileMatchDashRanges, findAndReuseValidLocal } from "./recovery-tier3-local.ts";
import {
  handOffProgressiveDownload,
  registerFallbackDownload,
  reserveFallbackDownloadBudget,
  type Tier3RecoveryDeps,
  type Tier3RecoveryState,
  type Tier3Write,
} from "./recovery-tier3-writes.ts";
import { parseRangeBounds, type StreamTarget, type StreamTargetRemote } from "./stream-target.ts";
import { type ProgressiveDownloadHandle, YtDlpError, type YtDlpRunner } from "./ytdlp.ts";

export function createTier3RecoveryState(): Tier3RecoveryState {
  return {
    tier3Semaphore: new Semaphore(2, 256),
  };
}

function claimTier3Write(ctx: MidPlaybackRecoveryContext, diskWork: DiskWorkTracker): Tier3Write {
  const ext = ctx.failedTarget.mimeType.includes("webm")
    ? "webm"
    : ctx.failedTarget.mimeType.startsWith("audio/")
      ? "m4a"
      : "mp4";
  const { storageFormatId, outPath, storeKey, releaseClaim } = diskWork.claimUniqueDestination(
    ctx.videoId,
    ctx.baseStorageFormatId,
    ext,
  );
  return {
    storageFormatId,
    outPath,
    storeKey,
    reserveKey: `${storeKey}:w${diskWork.nextWriterSeq()}`,
    releaseClaim,
    ownedByBackground: false,
  };
}

// How many initial bytes must be written AND verified before serving 206 progressive, or null
// when the target is served only from a completed, verified file. We NEVER serve unverified bytes:
// - Non-DASH tracks carrying `rev`/`xtags` skip progressive so exact completed size is verified first.
// - DASH tracks whose index sits beyond MAX_DASH_HEADER_PROBE_BYTES (2 MiB) also use completed fallback.
function progressiveStartupVerifyBytes(
  target: StreamTargetRemote,
  ytDlp: YtDlpRunner,
): number | null {
  const canVerifyProgressively =
    target.clen > 0 &&
    typeof ytDlp.startProgressiveDownload === "function" &&
    (Boolean(target.dashRanges) || (!target.rev && !target.xtags));
  if (!canVerifyProgressively) return null;
  if (!target.dashRanges) return 1;
  const initB = parseRangeBounds(target.dashRanges.init);
  const indexB = parseRangeBounds(target.dashRanges.index);
  if (!initB || !indexB) return null;
  const requiredBytes = Math.max(initB.end, indexB.end) + 1;
  if (requiredBytes > MAX_DASH_HEADER_PROBE_BYTES || requiredBytes > target.clen) return null;
  return requiredBytes;
}

// Reuse a verified local file, or bind to a compatible progressive download that is already running
function reuseExistingTier3Target(
  ctx: MidPlaybackRecoveryContext,
  deps: Tier3RecoveryDeps,
): StreamTarget | null {
  const local = findAndReuseValidLocal(ctx, deps.ephemeralStore, deps.cache);
  if (local) return local;
  const active = findCompatibleActiveProgressive(ctx, deps.diskWork);
  if (active) return attachProgressiveBinding(ctx, active, deps.cache);
  return null;
}

export async function runTier3Phase(
  ctx: MidPlaybackRecoveryContext,
  remoteOutcome: RemoteRecoveryOutcome,
  deps: Tier3RecoveryDeps,
): Promise<StreamTarget | null> {
  if (deps.diskWork.isStopped()) return null;

  const reusablePre = reuseExistingTier3Target(ctx, deps);
  if (reusablePre) return reusablePre;

  if (
    ctx.failedTarget.tier3CooldownUntil &&
    Date.now() < ctx.failedTarget.tier3CooldownUntil
  ) {
    deps.logger.debug("Skipping Tier 3 mid-playback buffer during cooldown", {
      videoId: ctx.videoId,
      formatId: ctx.cacheFormatId,
    });
    return null;
  }

  const maxCacheBytes = deps.config.playback.ephemeralBuffer.maxCacheBytes;
  const sizeEstimate = ctx.failedTarget.clen || ctx.failedTarget.approxSize || 0;
  if (sizeEstimate > 0 && sizeEstimate > maxCacheBytes) {
    deps.logger.warn("Skipping Tier 3 mid-playback buffer: stream exceeds maxCacheBytes", {
      videoId: ctx.videoId,
      formatId: ctx.cacheFormatId,
      sizeEstimate,
      maxCacheBytes,
    });
    ctx.failedTarget.tier3CooldownUntil = Date.now() + 5 * 60_000;
    return null;
  }

  const plan = planTier3Attempts(ctx, remoteOutcome, deps.config, deps.ytDlp);
  const attempts =
    "lookup" in plan ? finishTier3AttemptLookup(await plan.lookup, plan.fallbackToAuth) : plan;

  if (attempts === "timeout") {
    deps.logger.warn(
      "Skipping Tier 3 mid-playback buffer after yt-dlp extraction timeout",
      { videoId: ctx.videoId, formatId: ctx.cacheFormatId, itag: ctx.itag },
    );
    return null;
  }

  const { primaryAttempt, fallbackAttempt } = attempts;
  if (!primaryAttempt) {
    deps.logger.warn(
      "Skipping Tier 3 mid-playback buffer: no byte-compatible yt-dlp format matched track",
      {
        videoId: ctx.videoId,
        formatId: ctx.cacheFormatId,
        itag: ctx.itag,
        clen: ctx.failedTarget.clen,
      },
    );
    ctx.failedTarget.tier3CooldownUntil = Date.now() + 60_000;
    return null;
  }
  const ytDlpSelector = primaryAttempt.selector;

  // Synchronously claim an exclusive destination path before any await so concurrent
  // writers across different generations NEVER target the same path on disk.
  const write = claimTier3Write(ctx, deps.diskWork);
  const { storageFormatId, outPath, storeKey, reserveKey, releaseClaim } = write;

  try {
    const startupVerifyBytes = progressiveStartupVerifyBytes(ctx.failedTarget, deps.ytDlp);

    // Progressive streaming path: ONLY when `clen` is strictly authoritative exact AND full
    // init+index verification can complete within startupVerifyBytes BEFORE serving a single byte!
    if (startupVerifyBytes !== null) {
      let releasePermit: () => void;
      try {
        releasePermit = await deps.tier3Semaphore.acquirePermit(5_000);
      } catch {
        deps.logger.warn("Skipping Tier 3 progressive buffer: concurrent Tier 3 slots busy", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
        });
        return null;
      }
      let reservationActive = false;
      deps.ephemeralStore.pin(storeKey);

      try {
        if (deps.diskWork.isStopped()) return null;

        const reusable = reuseExistingTier3Target(ctx, deps);
        if (reusable) return reusable;

        if (!deps.ephemeralStore.reserveBytes(reserveKey, ctx.failedTarget.clen)) {
          deps.logger.warn(
            "Skipping Tier 3 progressive buffer: insufficient shared ephemeral disk budget",
            {
              videoId: ctx.videoId,
              formatId: ctx.cacheFormatId,
              clen: ctx.failedTarget.clen,
              maxCacheBytes,
            },
          );
          return null;
        }
        reservationActive = true;

        const progressiveAttempt = {
          outPath,
          storeKey,
          storageFormatId,
          reserveKey,
          maxCacheBytes,
          startupVerifyBytes,
        };
        const progressiveAttemptDeps = {
          config: deps.config,
          ytDlp: deps.ytDlp,
          ephemeralStore: deps.ephemeralStore,
          diskWork: deps.diskWork,
          doesLocalFileMatchDashRanges,
        };

        let handle: ProgressiveDownloadHandle;
        try {
          handle = await startProgressiveRecoveryAttempt(
            ctx,
            primaryAttempt.useAuth,
            primaryAttempt.selector,
            progressiveAttempt,
            progressiveAttemptDeps,
          );
        } catch (firstErr) {
          const isLayoutErr =
            firstErr instanceof Error && firstErr.name === "LayoutMismatchError";
          const isBudgetErr =
            firstErr instanceof Error && firstErr.name === "BudgetExceededError";
          const isTimeoutErr = firstErr instanceof YtDlpError && firstErr.kind === "timeout";
          if (
            deps.diskWork.isStopped() ||
            isLayoutErr ||
            isBudgetErr ||
            isTimeoutErr ||
            !fallbackAttempt
          ) {
            throw firstErr;
          }
          const retryAttempt = await resolveVerifiedFallbackAttempt(
            ctx,
            fallbackAttempt,
            deps.ytDlp,
          );
          if (!retryAttempt) {
            throw firstErr;
          }
          handle = await startProgressiveRecoveryAttempt(
            ctx,
            retryAttempt.useAuth,
            retryAttempt.selector,
            progressiveAttempt,
            progressiveAttemptDeps,
          );
        }

        if (deps.diskWork.isStopped()) {
          await cleanupCancelledProgressiveHandle(
            handle,
            "Server shutting down",
            outPath,
            storeKey,
            deps.ephemeralStore,
          );
          return null;
        }

        return handOffProgressiveDownload(ctx, handle, write, releasePermit, ytDlpSelector, deps);
      } catch (err) {
        if (err instanceof Error && err.name === "LayoutMismatchError") {
          deps.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
        } else if (!deps.diskWork.isStopped()) {
          ctx.failedTarget.tier3CooldownUntil = Date.now() + 60_000;
        }
        deps.logger.error("Tier 3 progressive mid-playback startup failed", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      } finally {
        if (!write.ownedByBackground) {
          if (reservationActive) {
            deps.ephemeralStore.releaseReservation(reserveKey);
          }
          deps.ephemeralStore.unpin(storeKey);
          releasePermit();
        }
      }
    }

    // Fallback non-progressive path (unknown exact clen, late-Cues WebM beyond startup window,
    // non-DASH with rev/xtags, or runner without progressive support): verifies completed file before serving!
    let fallbackPermit: () => void;
    try {
      fallbackPermit = await deps.tier3Semaphore.acquirePermit(5_000);
    } catch {
      deps.logger.warn("Skipping Tier 3 fallback buffer: concurrent Tier 3 slots busy", {
        videoId: ctx.videoId,
        formatId: ctx.cacheFormatId,
      });
      return null;
    }
    try {
      if (deps.diskWork.isStopped()) return null;
      const recheck = findAndReuseValidLocal(ctx, deps.ephemeralStore, deps.cache);
      if (recheck) {
        return recheck;
      }

      const downloadMaxBytes = reserveFallbackDownloadBudget(ctx, reserveKey, maxCacheBytes, deps);
      if (downloadMaxBytes === null) return null;
      const onStagingBytes = (bytes: number) =>
        deps.ephemeralStore.reserveBytes(reserveKey, Math.max(ctx.failedTarget.clen, bytes));

      // Non-DASH targets carrying rev/xtags cannot verify container hashes; require exact clen
      // and never switch auth mode without re-verifying that auth mode serves the same metadata.
      // Checked before the pin because only the try below unpins: a return after the pin would
      // leave the store key pinned for good, so a later file under it could never be evicted.
      if (
        !ctx.failedTarget.dashRanges &&
        (ctx.failedTarget.rev || ctx.failedTarget.xtags) &&
        ctx.failedTarget.clen <= 0
      ) {
        return null;
      }

      deps.ephemeralStore.pin(storeKey);

      try {
        try {
          await deps.ytDlp.downloadFormat(ctx.videoId, primaryAttempt.selector, outPath, {
            useAuth: primaryAttempt.useAuth,
            maxBytes: downloadMaxBytes,
            onStagingBytes,
          });
        } catch (firstErr) {
          const isBudgetErr =
            firstErr instanceof Error && firstErr.name === "BudgetExceededError";
          const isTimeoutErr = firstErr instanceof YtDlpError && firstErr.kind === "timeout";
          if (deps.diskWork.isStopped() || isBudgetErr || isTimeoutErr || !fallbackAttempt) {
            throw firstErr;
          }
          const retryAttempt = await resolveVerifiedFallbackAttempt(
            ctx,
            fallbackAttempt,
            deps.ytDlp,
          );
          if (!retryAttempt) {
            throw firstErr;
          }
          await deps.ytDlp.downloadFormat(ctx.videoId, retryAttempt.selector, outPath, {
            useAuth: retryAttempt.useAuth,
            maxBytes: downloadMaxBytes,
            onStagingBytes,
          });
        }

        return registerFallbackDownload(ctx, write, ytDlpSelector, maxCacheBytes, deps);
      } catch (err) {
        if (!deps.diskWork.isStopped()) {
          ctx.failedTarget.tier3CooldownUntil = Date.now() + 60_000;
        }
        deps.logger.error("Tier 3 mid-playback buffer failed", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      } finally {
        deps.ephemeralStore.releaseReservation(reserveKey);
        deps.ephemeralStore.unpin(storeKey);
      }
    } finally {
      fallbackPermit();
    }
  } finally {
    if (!write.ownedByBackground) {
      releaseClaim();
    }
  }
}
