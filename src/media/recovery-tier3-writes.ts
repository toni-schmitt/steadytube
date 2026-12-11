import fs from "node:fs";
import type { EphemeralEntryMeta, EphemeralStore } from "../cache/ephemeral-store.ts";
import type { Semaphore, TtlLruCache } from "../cache/memory-cache.ts";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import type { ActiveProgressiveEntry, DiskWorkTracker } from "./disk-work.ts";
import type { MidPlaybackRecoveryContext } from "./recovery-identity.ts";
import { attachProgressiveBinding } from "./recovery-progressive.ts";
import {
  attachVerifiedLocalHashes,
  doesLocalFileMatchDashRanges,
  promoteToLocalTarget,
} from "./recovery-tier3-local.ts";
import {
  computeRepresentationRev,
  formatDashLayoutKey,
  type PlaybackMetrics,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetLocal,
  type StreamTargetProgressive,
} from "./stream-target.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner } from "./ytdlp.ts";

export interface Tier3RecoveryState {
  tier3Semaphore: Semaphore;
}

export interface Tier3RecoveryDeps extends Tier3RecoveryState {
  config: AppConfig;
  cache: TtlLruCache<string, ResolvedVideoRecord>;
  ytDlp: YtDlpRunner;
  ephemeralStore: EphemeralStore;
  diskWork: DiskWorkTracker;
  logger: Logger;
  metrics: PlaybackMetrics;
  invalidateVideoIfTargetMatches: (
    videoId: string,
    formatId: string,
    expectedTarget: StreamTarget,
  ) => void;
  markNeedsMetadataRefresh: (
    videoId: string,
    formatId: string,
    expectedTarget: StreamTarget,
  ) => void;
}

// One Tier 3 write: its exclusive destination and the byte reservation key of this writer
export interface Tier3Write {
  readonly storageFormatId: string;
  readonly outPath: string;
  readonly storeKey: string;
  readonly reserveKey: string;
  readonly releaseClaim: () => void;
  // Set once a progressive download running in the background owns the destination claim,
  // semaphore permit, pin and byte reservation; it releases them when the download settles
  ownedByBackground: boolean;
}

// Publish a started progressive download, then hand its destination claim, semaphore permit,
// pin and byte reservation to the background job that releases them when the download settles
export function handOffProgressiveDownload(
  ctx: MidPlaybackRecoveryContext,
  handle: ProgressiveDownloadHandle,
  write: Tier3Write,
  releasePermit: () => void,
  ytDlpSelector: string,
  deps: Tier3RecoveryDeps,
): StreamTargetProgressive {
  const verifiedDashRanges = attachVerifiedLocalHashes(
    handle.getReadablePath(),
    ctx.failedTarget.dashRanges,
  );
  const targetRev =
    ctx.failedTarget.rev ??
    computeRepresentationRev({ lmt: ctx.failedTarget.lmt, dashRanges: verifiedDashRanges });
  const targetXtags = ctx.failedTarget.xtags ?? null;
  const activeEntry: ActiveProgressiveEntry = {
    videoId: ctx.videoId,
    logicalFormatId: ctx.cacheFormatId,
    handle,
    storeKey: write.storeKey,
    storageFormatId: write.storageFormatId,
    expectedSize: ctx.failedTarget.clen,
    mimeType: ctx.failedTarget.mimeType,
    dashRanges: verifiedDashRanges,
    rev: targetRev,
    xtags: targetXtags,
    bindings: [],
  };
  deps.diskWork.setActiveProgressive(write.storeKey, activeEntry);
  const progressiveTarget = attachProgressiveBinding(ctx, activeEntry, deps.cache);
  deps.metrics.tier3Hits++;
  deps.logger.info("Mid-playback recovery escalated to Tier 3 progressive stream", {
    videoId: ctx.videoId,
    formatId: ctx.cacheFormatId,
    storageFormatId: write.storageFormatId,
    ytDlpSelector,
    expectedSize: ctx.failedTarget.clen,
  });

  write.ownedByBackground = true;
  deps.diskWork.trackDiskJob(
    handle.done
      .then(({ filePath }) =>
        settleFinishedProgressiveDownload(ctx, activeEntry, filePath, write, deps),
      )
      .catch((err) => settleFailedProgressiveDownload(ctx, activeEntry, err, deps))
      .finally(() => {
        deps.diskWork.deleteActiveProgressiveIfMatch(write.storeKey, activeEntry);
        deps.ephemeralStore.releaseReservation(write.reserveKey);
        deps.ephemeralStore.unpin(write.storeKey);
        write.releaseClaim();
        releasePermit();
      }),
  );

  return progressiveTarget;
}

// Register the completed file and promote every binding still serving the progressive target
// to it. The file is discarded instead when the server is stopping or the file no longer
// matches the verified DASH ranges.
function settleFinishedProgressiveDownload(
  ctx: MidPlaybackRecoveryContext,
  activeEntry: ActiveProgressiveEntry,
  filePath: string,
  write: Tier3Write,
  deps: Tier3RecoveryDeps,
): void {
  const { dashRanges: verifiedDashRanges, rev: targetRev, xtags: targetXtags } = activeEntry;
  if (deps.diskWork.isStopped() || deps.ephemeralStore.isClosed()) {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore
    }
    return;
  }
  // Verify final file DASH ranges + hashes before registering/promoting
  if (
    verifiedDashRanges &&
    !doesLocalFileMatchDashRanges(
      filePath,
      ctx.failedTarget.mimeType,
      verifiedDashRanges,
    )
  ) {
    try {
      if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
    } catch {
      // Ignore
    }
    for (const binding of activeEntry.bindings) {
      deps.invalidateVideoIfTargetMatches(
        ctx.videoId,
        binding.formatId,
        binding.progressiveTarget,
      );
    }
    return;
  }
  const entryMeta: EphemeralEntryMeta = {
    formatId: ctx.cacheFormatId,
    layout: formatDashLayoutKey(verifiedDashRanges),
    rev: targetRev,
    xtags: targetXtags,
    initHash: verifiedDashRanges?.initHash,
    indexHash: verifiedDashRanges?.indexHash,
  };
  // Release reservation immediately before register() so cleanup() never double-counts
  deps.ephemeralStore.releaseReservation(write.reserveKey);
  deps.ephemeralStore.register(
    ctx.videoId,
    write.storageFormatId,
    filePath,
    ctx.failedTarget.mimeType,
    entryMeta,
  );
  const rec = deps.cache.get(ctx.videoId);
  if (rec) {
    for (const binding of activeEntry.bindings) {
      const cur = rec.targetsByFid.get(binding.formatId);
      if (cur === binding.progressiveTarget) {
        promoteToLocalTarget(
          ctx.videoId,
          binding.formatId,
          binding.itag,
          filePath,
          write.storeKey,
          ctx.failedTarget.mimeType,
          deps.cache,
          verifiedDashRanges,
          targetRev,
          targetXtags,
          cur,
        );
      }
    }
  }
}

// Point every binding still serving the failed progressive target back at the remote target it
// replaced, or invalidate it after a size mismatch
function settleFailedProgressiveDownload(
  ctx: MidPlaybackRecoveryContext,
  activeEntry: ActiveProgressiveEntry,
  err: unknown,
  deps: Tier3RecoveryDeps,
): void {
  const errMsg = err instanceof Error ? err.message : String(err);
  const isIdleCancel = err instanceof Error && err.name === "IdleCancelledError";
  deps.logger.warn("Tier 3 progressive download terminated with error", {
    videoId: ctx.videoId,
    formatId: ctx.cacheFormatId,
    error: errMsg,
  });
  if (err instanceof Error && err.name === "SizeMismatchError") {
    for (const binding of activeEntry.bindings) {
      deps.invalidateVideoIfTargetMatches(
        ctx.videoId,
        binding.formatId,
        binding.progressiveTarget,
      );
    }
    return;
  }
  const rec = deps.cache.get(ctx.videoId);
  for (const binding of activeEntry.bindings) {
    binding.fallbackTarget.stale = false;
    if (!isIdleCancel) {
      binding.fallbackTarget.tier3CooldownUntil = Date.now() + 60_000;
    }
    const cur = rec?.targetsByFid.get(binding.formatId);
    if (rec && cur === binding.progressiveTarget) {
      rec.targetsByFid.set(binding.formatId, binding.fallbackTarget);
      if (binding.itag > 0 && rec.targetsByItag.get(binding.itag) === cur) {
        rec.targetsByItag.set(binding.itag, binding.fallbackTarget);
      }
    }
  }
}

// Reserve the fallback download's bytes and return its maxBytes cap, or null to skip the
// download when the shared ephemeral disk budget has no room for it
export function reserveFallbackDownloadBudget(
  ctx: MidPlaybackRecoveryContext,
  reserveKey: string,
  maxCacheBytes: number,
  deps: Tier3RecoveryDeps,
): number | null {
  const budgetBefore = deps.ephemeralStore.getAvailableBudgetFor(reserveKey);
  if (ctx.failedTarget.clen > 0) {
    if (!deps.ephemeralStore.reserveBytes(reserveKey, ctx.failedTarget.clen)) {
      deps.logger.warn(
        "Skipping Tier 3 fallback buffer: insufficient shared ephemeral disk budget",
        {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
          clen: ctx.failedTarget.clen,
          maxCacheBytes,
        },
      );
      return null;
    }
  } else if (budgetBefore <= 0) {
    return null;
  }

  return ctx.failedTarget.clen > 0
      ? Math.min(maxCacheBytes, Math.max(ctx.failedTarget.clen, budgetBefore))
      : Math.min(maxCacheBytes, budgetBefore);
}

// Verify the completed fallback download, register it and promote the failed target to it.
// The file is discarded and null returned when the server is stopping, the file exceeds the
// cache budget, or its size or DASH layout differs from the failed target.
export function registerFallbackDownload(
  ctx: MidPlaybackRecoveryContext,
  write: Tier3Write,
  ytDlpSelector: string,
  maxCacheBytes: number,
  deps: Tier3RecoveryDeps,
): StreamTargetLocal | null {
  if (deps.diskWork.isStopped() || deps.ephemeralStore.isClosed()) {
    try {
      if (fs.existsSync(write.outPath)) fs.unlinkSync(write.outPath);
    } catch {
      // Ignore
    }
    return null;
  }

  const downloadedSize = fs.statSync(write.outPath).size;
  deps.ephemeralStore.releaseReservation(write.reserveKey);
  const allowedBytes = deps.ephemeralStore.getAvailableBudgetFor(write.reserveKey);
  if (downloadedSize > maxCacheBytes || downloadedSize > allowedBytes) {
    deps.logger.warn("Tier 3 downloaded file exceeded available cache budget; discarding", {
      videoId: ctx.videoId,
      formatId: ctx.cacheFormatId,
      actualSize: downloadedSize,
      maxCacheBytes,
      allowedBytes,
    });
    try {
      if (fs.existsSync(write.outPath)) fs.unlinkSync(write.outPath);
    } catch {
      // Ignore
    }
    ctx.failedTarget.tier3CooldownUntil = Date.now() + 5 * 60_000;
    return null;
  }
  // Verify byte length and DASH init/index compatibility BEFORE registering
  if (
    (ctx.failedTarget.clen > 0 && downloadedSize !== ctx.failedTarget.clen) ||
    !doesLocalFileMatchDashRanges(
      write.outPath,
      ctx.failedTarget.mimeType,
      ctx.failedTarget.dashRanges,
    )
  ) {
    deps.logger.warn("Tier 3 downloaded stream differs from original layout/size; forcing reload", {
      videoId: ctx.videoId,
      formatId: ctx.cacheFormatId,
      expectedClen: ctx.failedTarget.clen,
      actualSize: downloadedSize,
      expectedLayout: formatDashLayoutKey(ctx.failedTarget.dashRanges),
    });
    try {
      if (fs.existsSync(write.outPath)) fs.unlinkSync(write.outPath);
    } catch {
      // Ignore
    }
    deps.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
    return null;
  }
  const verifiedRanges = attachVerifiedLocalHashes(write.outPath, ctx.failedTarget.dashRanges);
  const targetRev =
    ctx.failedTarget.rev ??
    computeRepresentationRev({ lmt: ctx.failedTarget.lmt, dashRanges: verifiedRanges });
  const targetXtags = ctx.failedTarget.xtags ?? null;
  const entryMeta: EphemeralEntryMeta = {
    formatId: ctx.cacheFormatId,
    layout: formatDashLayoutKey(verifiedRanges),
    rev: targetRev,
    xtags: targetXtags,
    initHash: verifiedRanges?.initHash,
    indexHash: verifiedRanges?.indexHash,
  };
  deps.ephemeralStore.register(
    ctx.videoId,
    write.storageFormatId,
    write.outPath,
    ctx.failedTarget.mimeType,
    entryMeta,
  );
  const localTarget = promoteToLocalTarget(
    ctx.videoId,
    ctx.cacheFormatId,
    ctx.itag,
    write.outPath,
    write.storeKey,
    ctx.failedTarget.mimeType,
    deps.cache,
    verifiedRanges,
    targetRev,
    targetXtags,
    ctx.failedTarget,
  );
  deps.metrics.tier3Hits++;
  deps.logger.info("Mid-playback recovery escalated to Tier 3 ephemeral buffer", {
    videoId: ctx.videoId,
    formatId: ctx.cacheFormatId,
    storageFormatId: write.storageFormatId,
    ytDlpSelector,
  });
  return localTarget;
}
