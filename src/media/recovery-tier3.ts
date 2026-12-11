import fs from "node:fs";
import type { EphemeralEntryMeta, EphemeralStore } from "../cache/ephemeral-store.ts";
import { Semaphore, type TtlLruCache } from "../cache/memory-cache.ts";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import {
  computeFileRangeSha256,
  MAX_DASH_HEADER_PROBE_BYTES,
  probeLocalFileDashRanges,
} from "./container-probe.ts";
import type { ActiveProgressiveEntry, DiskWorkTracker } from "./disk-work.ts";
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
import {
  computeRepresentationRev,
  type DashRangeIdentity,
  formatDashLayoutKey,
  parseRangeBounds,
  type PlaybackMetrics,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetLocal,
  type StreamTargetProgressive,
  type StreamTargetRemote,
} from "./stream-target.ts";
import { type ProgressiveDownloadHandle, YtDlpError, type YtDlpRunner } from "./ytdlp.ts";

export interface Tier3RecoveryState {
  tier3Semaphore: Semaphore;
}

export function createTier3RecoveryState(): Tier3RecoveryState {
  return {
    tier3Semaphore: new Semaphore(2, 256),
  };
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

export function doesLocalFileMatchDashRanges(
  filePath: string,
  mimeType: string,
  expected: DashRangeIdentity | undefined,
): boolean {
  if (!expected) return true;
  const expectedInit = parseRangeBounds(expected.init);
  const expectedIndex = parseRangeBounds(expected.index);
  if (!expectedInit || !expectedIndex) return false;

  const neededHeaderRead = Math.min(
    MAX_DASH_HEADER_PROBE_BYTES,
    Math.max(65536, Math.max(expectedInit.end, expectedIndex.end) + 1),
  );
  const probed = probeLocalFileDashRanges(
    filePath,
    mimeType,
    neededHeaderRead,
    expectedIndex.start,
  );
  if (!probed || probed.init !== expected.init || probed.index !== expected.index) {
    return false;
  }
  if (expected.initHash) {
    const actualInitHash = computeFileRangeSha256(filePath, expectedInit.start, expectedInit.end);
    if (!actualInitHash || actualInitHash !== expected.initHash) {
      return false;
    }
  }
  if (expected.indexHash) {
    const actualIndexHash = computeFileRangeSha256(filePath, expectedIndex.start, expectedIndex.end);
    if (!actualIndexHash || actualIndexHash !== expected.indexHash) {
      return false;
    }
  }
  return true;
}

export function attachVerifiedLocalHashes(
  filePath: string,
  ranges: DashRangeIdentity | undefined,
): DashRangeIdentity | undefined {
  if (!ranges) return undefined;
  const initB = parseRangeBounds(ranges.init);
  const indexB = parseRangeBounds(ranges.index);
  const initHash =
    ranges.initHash ??
    (initB ? computeFileRangeSha256(filePath, initB.start, initB.end) ?? undefined : undefined);
  const indexHash =
    ranges.indexHash ??
    (indexB ? computeFileRangeSha256(filePath, indexB.start, indexB.end) ?? undefined : undefined);
  return {
    init: ranges.init,
    index: ranges.index,
    ...(initHash ? { initHash } : {}),
    ...(indexHash ? { indexHash } : {}),
  };
}

function promoteToLocalTarget(
  videoId: string,
  formatId: string,
  itag: number,
  filePath: string,
  storeKey: string,
  mimeType: string,
  cache: TtlLruCache<string, ResolvedVideoRecord>,
  dashRanges?: DashRangeIdentity,
  rev?: string | null,
  xtags?: string | null,
  expectedCurrent?: StreamTarget,
): StreamTargetLocal {
  const size = fs.statSync(filePath).size;
  const localTarget: StreamTargetLocal = {
    kind: "local",
    videoId,
    formatId,
    itag,
    filePath,
    storeKey,
    mimeType,
    size,
    dashRanges,
    rev: rev ?? null,
    xtags: xtags ?? null,
    tier: 3,
  };
  const rec = cache.get(videoId);
  if (rec && (!expectedCurrent || rec.targetsByFid.get(formatId) === expectedCurrent)) {
    rec.targetsByFid.set(formatId, localTarget);
    const isDrc = formatId.includes("drc");
    if (
      itag > 0 &&
      (!rec.targetsByItag.has(itag) ||
        rec.targetsByItag.get(itag) === expectedCurrent ||
        rec.targetsByItag.get(itag)?.formatId === formatId ||
        !isDrc)
    ) {
      rec.targetsByItag.set(itag, localTarget);
    }
  }
  return localTarget;
}

export function findAndReuseValidLocal(
  ctx: MidPlaybackRecoveryContext,
  ephemeralStore: EphemeralStore,
  cache: TtlLruCache<string, ResolvedVideoRecord>,
): StreamTargetLocal | null {
  const candidates = ephemeralStore.findEntriesForVideo(ctx.videoId);
  for (const entry of candidates) {
    const matchesLogicalFid =
      entry.meta?.formatId === ctx.cacheFormatId ||
      (!entry.meta?.formatId && entry.key === ctx.legacyStoreKey) ||
      entry.key === ctx.baseStoreKey;
    if (!matchesLogicalFid) continue;
    if (ctx.failedTarget.clen > 0 && entry.size !== ctx.failedTarget.clen) {
      // Only discard if this exact immutable representation key is corrupt on disk
      if (entry.key === ctx.baseStoreKey) {
        ephemeralStore.deleteByKey(entry.key);
      }
      continue;
    }
    if (ctx.failedTarget.rev && entry.meta?.rev !== ctx.failedTarget.rev) {
      continue;
    }
    if (ctx.failedTarget.xtags && entry.meta?.xtags !== ctx.failedTarget.xtags) {
      continue;
    }
    if (ctx.failedLayout && entry.meta?.layout && entry.meta.layout !== ctx.failedLayout) {
      continue;
    }
    if (
      !doesLocalFileMatchDashRanges(
        entry.filePath,
        ctx.failedTarget.mimeType,
        ctx.failedTarget.dashRanges,
      )
    ) {
      if (entry.key === ctx.baseStoreKey) {
        ephemeralStore.deleteByKey(entry.key);
      }
      continue;
    }
    // Restore accurate MIME type (startup disk scan labels .webm audio as video/webm)
    entry.mimeType = ctx.failedTarget.mimeType;
    const verifiedRanges = attachVerifiedLocalHashes(entry.filePath, ctx.failedTarget.dashRanges);
    const targetRev =
      entry.meta?.rev ??
      ctx.failedTarget.rev ??
      computeRepresentationRev({ lmt: ctx.failedTarget.lmt, dashRanges: verifiedRanges });
    return promoteToLocalTarget(
      ctx.videoId,
      ctx.cacheFormatId,
      ctx.itag,
      entry.filePath,
      entry.key,
      ctx.failedTarget.mimeType,
      cache,
      verifiedRanges,
      targetRev,
      entry.meta?.xtags ?? ctx.failedTarget.xtags ?? null,
      ctx.failedTarget,
    );
  }
  return null;
}

// One Tier 3 write: its exclusive destination and the byte reservation key of this writer
interface Tier3Write {
  readonly storageFormatId: string;
  readonly outPath: string;
  readonly storeKey: string;
  readonly reserveKey: string;
  readonly releaseClaim: () => void;
  // Set once a progressive download running in the background owns the destination claim,
  // semaphore permit, pin and byte reservation; it releases them when the download settles
  ownedByBackground: boolean;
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

// Publish a started progressive download, then hand its destination claim, semaphore permit,
// pin and byte reservation to the background job that releases them when the download settles
function handOffProgressiveDownload(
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
function reserveFallbackDownloadBudget(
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
function registerFallbackDownload(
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
