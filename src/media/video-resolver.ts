import fs from "node:fs";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { Semaphore, TtlLruCache } from "../cache/memory-cache.ts";
import {
  type EphemeralEntryMeta,
  type EphemeralStore,
  type ProgressiveStreamSource,
} from "../cache/ephemeral-store.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import {
  buildStoryboardWebVtt,
  CACHE_ORIGIN,
  rebindThumbnailsOrigin,
  rebindUrlOrigin,
} from "../innertube/mappers.ts";
import { ipv4FetchRaw, type FetchLike } from "../net/ipv4-fetch.ts";
import {
  buildResolvedFromEphemeralBuffer,
  createColdTier3State,
  downloadWithAuthFallback,
} from "./cold-tier3.ts";
import {
  computeFileRangeSha256,
  MAX_DASH_HEADER_PROBE_BYTES,
  probeLocalFileDashRanges,
} from "./container-probe.ts";
import { ensureDashIndexedFile } from "./dash-remux.ts";
import {
  type ActiveProgressiveEntry,
  DiskWorkTracker,
} from "./disk-work.ts";
import {
  fetchInnertubeHints,
  type InnertubeMetaHints,
} from "./innertube-hints.ts";
import { tryFastInnertubeDirect } from "./record-from-innertube.ts";
import { buildResolvedFromYtDlp } from "./record-from-ytdlp.ts";
import {
  createRecoveryContext,
  isRecoveredTargetCompatible,
  matchesStrictHashes,
  type MidPlaybackRecoveryContext,
} from "./recovery-identity.ts";
import {
  createRemoteRecoveryState,
  type RemoteRecoveryOutcome,
  runRemotePhase,
} from "./recovery-remote.ts";
import {
  type CaptionTrackRef,
  computeRepresentationRev,
  type DashRangeIdentity,
  type ExpectedTargetIdentity,
  findStreamTargetInRecord,
  formatDashLayoutKey,
  hasCompleteDashPair,
  MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES,
  parseRangeBounds,
  type PlaybackMetrics,
  type PlaybackTier,
  type RequestedRangeInfo,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetLocal,
  type StreamTargetProgressive,
  type StreamTargetRemote,
} from "./stream-target.ts";
import { withTimeoutNull } from "./with-timeout.ts";
import { findMatchingYtDlpFormatId } from "./ytdlp-formats.ts";
import {
  assertValidVideoId,
  type ProgressiveDownloadHandle,
  YtDlpError,
  type YtDlpRunner,
  type YtDlpVideoInfo,
} from "./ytdlp.ts";

export { extractInnertubeMembersOnlyReason } from "./innertube-hints.ts";
export {
  type CaptionTrackRef,
  computeRepresentationRev,
  computeRepresentationStorageFormatId,
  type DashRangeIdentity,
  doesTargetMatchRequestIdentity,
  type ExpectedTargetIdentity,
  findStreamTargetInRecord,
  formatDashLayoutKey,
  hasCompleteDashPair,
  MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES,
  parseRangeBounds,
  type PlaybackMetrics,
  type PlaybackTier,
  type RequestedRangeInfo,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetLocal,
  type StreamTargetProgressive,
  type StreamTargetRemote,
} from "./stream-target.ts";
export {
  deduplicateYtDlpFormats,
  findMatchingYtDlpFormatId,
  selectColdTier3Formats,
} from "./ytdlp-formats.ts";

function doesLocalFileMatchDashRanges(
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

function attachVerifiedLocalHashes(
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

function doesActiveProgressiveMatch(
  ctx: MidPlaybackRecoveryContext,
  entry: ActiveProgressiveEntry,
): boolean {
  if (entry.videoId !== ctx.videoId || entry.logicalFormatId !== ctx.cacheFormatId) return false;
  if (entry.handle.getStatus() === "failed") return false;
  if (ctx.failedTarget.clen > 0 && entry.expectedSize !== ctx.failedTarget.clen) return false;
  if (ctx.failedTarget.rev && entry.rev !== ctx.failedTarget.rev) return false;
  if (ctx.failedTarget.xtags && entry.xtags !== ctx.failedTarget.xtags) return false;
  return matchesStrictHashes(ctx, entry.dashRanges);
}

function rebindRecordOrigin(record: ResolvedVideoRecord, origin: string): ResolvedVideoRecord {
  const fromOrigin = record.origin;
  const targetOrigin = origin.replace(/\/+$/, "");
  if (fromOrigin === targetOrigin) return record;
  const adaptiveFormats = record.adaptiveFormats.map((f) => ({
    ...f,
    url: rebindUrlOrigin(f.url, fromOrigin, targetOrigin),
  }));
  const p = record.payload;
  const formatStreams = Array.isArray(p.formatStreams)
    ? (p.formatStreams as Array<Record<string, unknown>>).map((s) =>
        typeof s.url === "string" ? { ...s, url: rebindUrlOrigin(s.url, fromOrigin, targetOrigin) } : s,
      )
    : p.formatStreams;
  const recommendedVideos = Array.isArray(p.recommendedVideos)
    ? (p.recommendedVideos as Array<Record<string, unknown>>).map((v) =>
        Array.isArray(v.videoThumbnails)
          ? {
              ...v,
              videoThumbnails: rebindThumbnailsOrigin(
                v.videoThumbnails as Array<{ url: string }>,
                fromOrigin,
                targetOrigin,
              ),
            }
          : v,
      )
    : p.recommendedVideos;
  const payload: Record<string, unknown> = {
    ...p,
    ...(Array.isArray(p.videoThumbnails)
      ? {
          videoThumbnails: rebindThumbnailsOrigin(
            p.videoThumbnails as Array<{ url: string }>,
            fromOrigin,
            targetOrigin,
          ),
        }
      : {}),
    ...(Array.isArray(p.authorThumbnails)
      ? {
          authorThumbnails: rebindThumbnailsOrigin(
            p.authorThumbnails as Array<{ url: string }>,
            fromOrigin,
            targetOrigin,
          ),
        }
      : {}),
    dashUrl:
      typeof p.dashUrl === "string"
        ? rebindUrlOrigin(p.dashUrl, fromOrigin, targetOrigin)
        : p.dashUrl,
    adaptiveFormats,
    formatStreams,
    recommendedVideos,
  };
  return {
    ...record,
    origin: targetOrigin,
    adaptiveFormats,
    payload,
  };
}

export class VideoResolver {
  private readonly cache: TtlLruCache<string, ResolvedVideoRecord>;
  private readonly diskWork: DiskWorkTracker;
  private readonly remoteRecoveryState = createRemoteRecoveryState();
  private readonly tier3RecoveryInflight = new Map<string, Promise<StreamTarget | null>>();
  private readonly coldTier3State = createColdTier3State();
  private readonly probeSemaphore = new Semaphore(6, 256);
  private readonly hintsSemaphore = new Semaphore(8, 256);
  private readonly tier3Semaphore = new Semaphore(2, 256);
  private recordSeq = 0;
  private resolveSeq = 0;
  private readonly metrics: PlaybackMetrics = {
    totalRequests: 0,
    tier1Hits: 0,
    tier2Hits: 0,
    tier3Hits: 0,
    midPlaybackRecoveries: 0,
  };

  constructor(
    private readonly config: AppConfig,
    private readonly ytDlp: YtDlpRunner,
    private readonly innertubeProvider: AnonymousInnertubeProvider,
    private readonly ephemeralStore: EphemeralStore,
    private readonly fetchRaw: FetchLike = ipv4FetchRaw,
    private readonly logger: Logger = noopLogger,
  ) {
    this.cache = new TtlLruCache<string, ResolvedVideoRecord>(
      200,
      config.playback.videoCacheTtlSec * 1000,
    );
    this.diskWork = new DiskWorkTracker(ephemeralStore, ytDlp);
  }

  getMetrics(): PlaybackMetrics {
    return { ...this.metrics };
  }

  stop(): void {
    this.diskWork.stop();
  }

  hasActiveDiskWork(): boolean {
    return this.diskWork.hasActiveDiskWork();
  }

  waitForAllDiskWorkSettled(): Promise<void> {
    return this.diskWork.waitForAllDiskWorkSettled();
  }

  awaitShutdown(timeoutMs = 1000): Promise<void> {
    return this.diskWork.awaitShutdown(timeoutMs);
  }

  getCached(videoId: string): ResolvedVideoRecord | undefined {
    const rec = this.cache.get(videoId);
    if (rec && Date.now() >= rec.expiresAt - 60_000) {
      this.cache.delete(videoId);
      return undefined;
    }
    return rec;
  }

  invalidateVideo(videoId: string): void {
    this.cache.delete(videoId);
  }

  invalidateVideoIfTargetMatches(
    videoId: string,
    formatId: string,
    expectedTarget: StreamTarget,
  ): void {
    const rec = this.cache.get(videoId);
    if (rec && rec.targetsByFid.get(formatId) === expectedTarget) {
      this.cache.delete(videoId);
    }
  }

  /**
   * Mark the owning cached record so the next manifest/video metadata request
   * resolves fresh metadata from YouTube, without evicting other healthy in-flight
   * tracks that are still streaming from this record.
   */
  markNeedsMetadataRefresh(
    videoId: string,
    formatId: string,
    expectedTarget: StreamTarget,
  ): void {
    const rec = this.cache.get(videoId);
    if (rec && rec.targetsByFid.get(formatId) === expectedTarget) {
      rec.needsMetadataRefresh = true;
    }
  }

  markTargetStale(videoId: string, formatId: string, expectedTarget?: StreamTargetRemote): void {
    const rec = this.cache.get(videoId);
    if (!rec) return;
    const t = rec.targetsByFid.get(formatId);
    if (t && t.kind === "remote" && (!expectedTarget || t === expectedTarget)) {
      t.stale = true;
    }
  }

  async getCaptionsAnonymous(videoId: string): Promise<CaptionTrackRef[]> {
    assertValidVideoId(videoId);
    const cached = this.getCached(videoId);
    if (cached) return cached.captions;
    const hints = await this.fetchInnertubeHints(videoId, "http://127.0.0.1");
    return hints.captions;
  }

  getStreamTarget(
    videoId: string,
    formatId: string | null,
    itag: number | null,
    expected?: ExpectedTargetIdentity,
  ): StreamTarget | null {
    const rec = this.getCached(videoId);
    if (!rec) return null;
    return findStreamTargetInRecord(rec, formatId, itag, expected);
  }

  async resolveVideo(
    videoId: string,
    origin: string,
    options: {
      forceRefresh?: boolean;
      minTier?: PlaybackTier;
      maxTier?: PlaybackTier;
      skipFastInnertube?: boolean;
      publishToCache?: boolean;
      requireDashPair?: boolean;
    } = {},
  ): Promise<ResolvedVideoRecord> {
    assertValidVideoId(videoId);
    this.metrics.totalRequests++;
    const minTier = options.minTier ?? 1;
    const maxTier = options.maxTier ?? 3;
    const publishToCache = options.publishToCache ?? true;
    const requireDashPair = options.requireDashPair ?? false;

    const cached = !options.forceRefresh && minTier === 1 && publishToCache
      ? this.getCached(videoId)
      : undefined;
    const cachedUsable =
      Boolean(cached) &&
      !cached!.needsMetadataRefresh &&
      (!requireDashPair || hasCompleteDashPair(cached!.adaptiveFormats));
    if (cachedUsable) {
      return rebindRecordOrigin(cached!, origin);
    }

    // Mid-playback refreshes (`publishToCache: false`) are already single-flighted per
    // manifest generation by `singleFlightRefresh`; bypass the cache inflight key so two
    // different manifest generations never collide inside `cache.getOrCompute`.
    if (!publishToCache) {
      const resolved = await this.executeEscalationLadder(
        videoId,
        CACHE_ORIGIN,
        minTier,
        maxTier,
        Boolean(options.skipFastInnertube),
        requireDashPair,
      );
      return rebindRecordOrigin(resolved, origin);
    }

    const forceBecauseStaleOrIncomplete = Boolean(cached && !cachedUsable);
    const usePrimaryInflightKey =
      !options.forceRefresh &&
      !forceBecauseStaleOrIncomplete &&
      !requireDashPair &&
      minTier === 1 &&
      maxTier === 3;
    const inflightKey = usePrimaryInflightKey
      ? `${videoId}:primary`
      : `${videoId}:t${minTier}-${maxTier}:${requireDashPair ? "dash" : "any"}:${options.skipFastInnertube ? "ytdlp" : "all"}`;
    const callerForceRefresh = Boolean(options.forceRefresh || forceBecauseStaleOrIncomplete);

    // Always pass `cache: false` to `getOrCompute` (single-flight coalescing only) so ALL primary
    // cache writes flow through `publishPrimaryRecord`. Assign `startedSeq`/`startedAt`/`producerForceRefresh`
    // inside the producer callback so late waiters joining an older in-flight resolution cannot
    // elevate its sequence past a newer record.
    const candidate = await this.cache.getOrCompute(inflightKey, async () => {
      const producerStartedAt = Date.now();
      const producerStartSeq = ++this.resolveSeq;
      const resolved = await this.executeEscalationLadder(
        videoId,
        CACHE_ORIGIN,
        minTier,
        maxTier,
        Boolean(options.skipFastInnertube),
        requireDashPair,
      );
      resolved.startedAt = producerStartedAt;
      resolved.startedSeq = producerStartSeq;
      resolved.producerForceRefresh = callerForceRefresh;
      return { value: resolved, ttlMs: 60_000, cache: false };
    });

    const published = this.publishPrimaryRecord(videoId, candidate, {
      startedAt: candidate.startedAt ?? candidate.resolvedAt,
      startSeq: candidate.startedSeq ?? 0,
      forceRefresh: Boolean(candidate.producerForceRefresh),
      requireDashPair,
    });
    return rebindRecordOrigin(published, origin);
  }

  private storePrimaryRecord(videoId: string, record: ResolvedVideoRecord, startSeq: number): void {
    record.startedSeq = Math.max(record.startedSeq ?? 0, startSeq);
    const ttlMs = Math.max(
      60_000,
      Math.min(this.config.playback.videoCacheTtlSec * 1000, record.expiresAt - Date.now()),
    );
    this.cache.set(videoId, record, ttlMs);
  }

  private publishPrimaryRecord(
    videoId: string,
    candidate: ResolvedVideoRecord,
    opts: { startedAt: number; startSeq: number; forceRefresh: boolean; requireDashPair: boolean },
  ): ResolvedVideoRecord {
    const now = Date.now();
    const existing = this.cache.get(videoId);
    if (existing === candidate) {
      return existing;
    }
    const existingFresh =
      Boolean(existing) &&
      !existing!.needsMetadataRefresh &&
      now < existing!.expiresAt - 60_000;

    if (!existingFresh) {
      this.storePrimaryRecord(videoId, candidate, opts.startSeq);
      return candidate;
    }

    const existingComplete = hasCompleteDashPair(existing!.adaptiveFormats);
    const candidateComplete = hasCompleteDashPair(candidate.adaptiveFormats);

    // Never downgrade a fresh complete DASH record with an incomplete/muxed-only record
    if (existingComplete && !candidateComplete) {
      return existing!;
    }
    // Always upgrade an incomplete record with a complete DASH pair
    if (!existingComplete && candidateComplete) {
      this.storePrimaryRecord(videoId, candidate, opts.startSeq);
      return candidate;
    }
    // Never allow a slower older resolve to overwrite a fresh, equally-complete record
    // produced by a newer resolve (even if the slower call escalated to a higher tier).
    if (
      opts.startSeq < (existing!.startedSeq ?? 0) ||
      (!opts.forceRefresh && existing!.resolvedAt > opts.startedAt)
    ) {
      if (!opts.requireDashPair || existingComplete) {
        return existing!;
      }
    }
    if (opts.forceRefresh || candidate.tier >= existing!.tier || candidate.resolvedAt >= existing!.resolvedAt) {
      this.storePrimaryRecord(videoId, candidate, opts.startSeq);
      return candidate;
    }
    if (!opts.requireDashPair || existingComplete) {
      return existing!;
    }
    this.storePrimaryRecord(videoId, candidate, opts.startSeq);
    return candidate;
  }

  /**
   * Called by `/videoplayback` when an upstream `googlevideo.com` URL fails
   * mid-playback (403, 410, 429, 5xx, stall). Escalates silently:
   *   Tier 1 -> Tier 1 refresh (if stale) or Tier 2 (Firefox cookies) -> Tier 3 (local disk buffer).
   *
   * Remote refresh steps resolve with `publishToCache: false` and `maxTier` caps so
   * incompatible layouts or lower tiers never poison the live cache or clobber other tracks.
   */
  async recoverFormatMidPlayback(
    videoId: string,
    formatId: string,
    itag: number,
    origin: string,
    failedTarget: StreamTargetRemote,
    options: {
      requestedRange?: RequestedRangeInfo;
      requestedRangeStart?: number;
      maxSequentialOffsetBytes?: number;
    } = {},
  ): Promise<StreamTarget | null> {
    assertValidVideoId(videoId);
    const ctx = createRecoveryContext(
      videoId,
      formatId,
      itag,
      origin,
      failedTarget,
      this.ephemeralStore,
    );

    try {
      const remoteOutcome = await this.runRemotePhase(ctx);
      if (remoteOutcome.target) {
        if (isRecoveredTargetCompatible(ctx, remoteOutcome.target)) {
          return remoteOutcome.target;
        }
        remoteOutcome.sawIncompatibleRefresh = true;
      }

      // Phase 2: Step 3 Tier 3 ephemeral buffer — evaluate THIS caller's byte offset FIRST!
      if (!this.config.playback.ephemeralBuffer.enabled || this.diskWork.isStopped()) {
        if (remoteOutcome.sawIncompatibleRefresh) {
          this.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
        }
        return null;
      }

      const existingLocal = this.findAndReuseValidLocal(ctx);
      if (existingLocal) {
        return existingLocal;
      }

      const existingProgressive = this.findCompatibleActiveProgressive(ctx);
      if (existingProgressive) {
        return this.attachProgressiveBinding(ctx, existingProgressive);
      }

      // Evaluate seek-offset / suffix / unsatisfiable range guardrail per caller BEFORE Tier 3
      const maxOffsetBytes =
        options.maxSequentialOffsetBytes ?? MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES;
      const reqRange: RequestedRangeInfo =
        options.requestedRange ??
        (options.requestedRangeStart !== undefined
          ? { kind: "offset", start: options.requestedRangeStart }
          : { kind: "offset", start: 0 });
      const skipForRange =
        reqRange.kind === "unsatisfiable" ||
        (reqRange.kind === "indeterminate_suffix" &&
          !(ctx.failedTarget.clen > 0 && ctx.failedTarget.clen <= maxOffsetBytes)) ||
        (reqRange.kind === "offset" && reqRange.start > maxOffsetBytes);
      if (skipForRange) {
        this.logger.warn(
          "Skipping Tier 3 mid-playback buffer: requested byte range is disallowed or too far ahead for sequential download",
          {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
            requestedRange: reqRange,
            maxOffsetBytes,
          },
        );
        if (remoteOutcome.sawIncompatibleRefresh) {
          this.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
        }
        return null;
      }

      const existingTier3 = this.tier3RecoveryInflight.get(ctx.inflightKey);
      if (existingTier3) {
        const shared = await existingTier3;
        if (!shared || !isRecoveredTargetCompatible(ctx, shared)) return null;
        // If another request for the same representation started a progressive handle, bind our slot too!
        if (shared.kind === "progressive") {
          const active = this.findCompatibleActiveProgressive(ctx);
          if (active) return this.attachProgressiveBinding(ctx, active);
        }
        return shared;
      }

      if (remoteOutcome.timedOut) {
        this.logger.warn(
          "Skipping Tier 3 mid-playback buffer after yt-dlp extraction timeout",
          { videoId: ctx.videoId, formatId: ctx.cacheFormatId, itag: ctx.itag },
        );
        if (remoteOutcome.sawIncompatibleRefresh) {
          this.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
        }
        return null;
      }

      const tier3Promise = this.diskWork.trackDiskJob(this.runTier3Phase(ctx, remoteOutcome));

      this.tier3RecoveryInflight.set(ctx.inflightKey, tier3Promise);
      try {
        const tier3Target = await tier3Promise;
        if (!tier3Target && remoteOutcome.sawIncompatibleRefresh) {
          this.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
        }
        return tier3Target && isRecoveredTargetCompatible(ctx, tier3Target) ? tier3Target : null;
      } finally {
        this.tier3RecoveryInflight.delete(ctx.inflightKey);
      }
    } finally {
      // Always clear `stale` on the failed target so a failed/skipped recovery
      // never traps subsequent requests in an infinite recovery loop.
      ctx.failedTarget.stale = false;
    }
  }

  private findCompatibleActiveProgressive(
    ctx: MidPlaybackRecoveryContext,
  ): ActiveProgressiveEntry | null {
    const direct = this.diskWork.getActiveProgressive(ctx.baseStoreKey);
    if (direct && doesActiveProgressiveMatch(ctx, direct)) return direct;
    for (const entry of this.diskWork.activeProgressiveEntries()) {
      if (doesActiveProgressiveMatch(ctx, entry)) return entry;
    }
    return null;
  }

  private attachProgressiveBinding(
    ctx: MidPlaybackRecoveryContext,
    entry: ActiveProgressiveEntry,
  ): StreamTargetProgressive {
    const existingBinding = entry.bindings.find(
      (b) => b.formatId === ctx.cacheFormatId && b.fallbackTarget === ctx.failedTarget,
    );
    if (existingBinding) {
      const rec = this.cache.get(ctx.videoId);
      if (rec && rec.targetsByFid.get(ctx.cacheFormatId) === ctx.failedTarget) {
        rec.targetsByFid.set(ctx.cacheFormatId, existingBinding.progressiveTarget);
        if (ctx.itag > 0 && rec.targetsByItag.get(ctx.itag) === ctx.failedTarget) {
          rec.targetsByItag.set(ctx.itag, existingBinding.progressiveTarget);
        }
      }
      return existingBinding.progressiveTarget;
    }
    const progressiveTarget = this.promoteToProgressiveTarget(
      ctx.videoId,
      ctx.cacheFormatId,
      ctx.itag,
      entry.handle,
      entry.storeKey,
      entry.dashRanges,
      entry.rev ?? ctx.failedTarget.rev,
      entry.xtags ?? ctx.failedTarget.xtags,
      ctx.failedTarget,
    );
    entry.bindings.push({
      formatId: ctx.cacheFormatId,
      itag: ctx.itag,
      progressiveTarget,
      fallbackTarget: ctx.failedTarget,
    });
    return progressiveTarget;
  }

  private findAndReuseValidLocal(ctx: MidPlaybackRecoveryContext): StreamTargetLocal | null {
    const candidates = this.ephemeralStore.findEntriesForVideo(ctx.videoId);
    for (const entry of candidates) {
      const matchesLogicalFid =
        entry.meta?.formatId === ctx.cacheFormatId ||
        (!entry.meta?.formatId && entry.key === ctx.legacyStoreKey) ||
        entry.key === ctx.baseStoreKey;
      if (!matchesLogicalFid) continue;
      if (ctx.failedTarget.clen > 0 && entry.size !== ctx.failedTarget.clen) {
        // Only discard if this exact immutable representation key is corrupt on disk
        if (entry.key === ctx.baseStoreKey) {
          this.ephemeralStore.deleteByKey(entry.key);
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
          this.ephemeralStore.deleteByKey(entry.key);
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
      return this.promoteToLocalTarget(
        ctx.videoId,
        ctx.cacheFormatId,
        ctx.itag,
        entry.filePath,
        entry.key,
        ctx.failedTarget.mimeType,
        verifiedRanges,
        targetRev,
        entry.meta?.xtags ?? ctx.failedTarget.xtags ?? null,
        ctx.failedTarget,
      );
    }
    return null;
  }

  private runRemotePhase(ctx: MidPlaybackRecoveryContext): Promise<RemoteRecoveryOutcome> {
    return runRemotePhase(ctx, {
      config: this.config,
      cache: this.cache,
      ytDlp: this.ytDlp,
      fetchRaw: this.fetchRaw,
      logger: this.logger,
      metrics: this.metrics,
      ...this.remoteRecoveryState,
      resolveVideo: (videoId, origin, options) => this.resolveVideo(videoId, origin, options),
      fetchInnertubeHints: (videoId, origin) => this.fetchInnertubeHints(videoId, origin),
      buildResolvedFromYtDlp: (videoId, origin, ytInfo, hints, tier) =>
        this.buildResolvedFromYtDlp(videoId, origin, ytInfo, hints, tier),
    });
  }

  private async runTier3Phase(
    ctx: MidPlaybackRecoveryContext,
    remoteOutcome: RemoteRecoveryOutcome,
  ): Promise<StreamTarget | null> {
    if (this.diskWork.isStopped()) return null;

    const recheckLocalPre = this.findAndReuseValidLocal(ctx);
    if (recheckLocalPre) return recheckLocalPre;
    const recheckProgPre = this.findCompatibleActiveProgressive(ctx);
    if (recheckProgPre) return this.attachProgressiveBinding(ctx, recheckProgPre);

    if (
      ctx.failedTarget.tier3CooldownUntil &&
      Date.now() < ctx.failedTarget.tier3CooldownUntil
    ) {
      this.logger.debug("Skipping Tier 3 mid-playback buffer during cooldown", {
        videoId: ctx.videoId,
        formatId: ctx.cacheFormatId,
      });
      return null;
    }

    const maxCacheBytes = this.config.playback.ephemeralBuffer.maxCacheBytes;
    const sizeEstimate = ctx.failedTarget.clen || ctx.failedTarget.approxSize || 0;
    if (sizeEstimate > 0 && sizeEstimate > maxCacheBytes) {
      this.logger.warn("Skipping Tier 3 mid-playback buffer: stream exceeds maxCacheBytes", {
        videoId: ctx.videoId,
        formatId: ctx.cacheFormatId,
        sizeEstimate,
        maxCacheBytes,
      });
      ctx.failedTarget.tier3CooldownUntil = Date.now() + 5 * 60_000;
      return null;
    }

    // Verify the real yt-dlp format_id selector per auth mode (never blindly pass synthetic
    // InnerTube IDs, and never let a signed-in mismatch discard a verified anonymous selector)
    const authEnabled = this.config.playback.authFallback.enabled;
    const anonState = remoteOutcome.anonSelector;
    const authState = remoteOutcome.authSelector;

    let primaryAttempt: { useAuth: boolean; selector: string } | null = null;
    let fallbackAttempt: { useAuth: boolean; selector?: string } | null = null;
    let selectorLookupTimedOut = false;

    if (ctx.failedTarget.tier === 2 && authEnabled) {
      if (authState.status === "matched") {
        primaryAttempt = { useAuth: true, selector: authState.selector };
      } else if (authState.status === "unchecked") {
        if (authState.selector) {
          primaryAttempt = { useAuth: true, selector: authState.selector };
        } else {
          const sel = await this.resolveYtDlpFormatIdForMode(ctx.videoId, ctx.failedTarget, true);
          if (sel === "timeout") {
            selectorLookupTimedOut = true;
          } else if (sel) {
            primaryAttempt = { useAuth: true, selector: sel };
          }
        }
      }
    } else if (anonState.status === "matched") {
      primaryAttempt = { useAuth: false, selector: anonState.selector };
      if (authEnabled && authState.status !== "unmatched") {
        fallbackAttempt = {
          useAuth: true,
          selector: authState.status === "matched" ? authState.selector : undefined,
        };
      }
    } else if (authEnabled && authState.status === "matched") {
      // Prefer a freshly matched signed-in selector over an unchecked cached anonymous one,
      // and allow falling back to anonymous if unchecked and verified after a retryable failure
      primaryAttempt = { useAuth: true, selector: authState.selector };
      if (anonState.status === "unchecked") {
        fallbackAttempt = { useAuth: false };
      }
    } else if (anonState.status === "unmatched") {
      // Anon was checked and unmatched, and auth did not match -> skip Tier 3
    } else if (anonState.selector) {
      if (authState.status === "unmatched") {
        const verifiedAnon = await this.resolveYtDlpFormatIdForMode(
          ctx.videoId,
          ctx.failedTarget,
          false,
        );
        if (verifiedAnon === "timeout") {
          selectorLookupTimedOut = true;
        } else if (verifiedAnon) {
          primaryAttempt = { useAuth: false, selector: verifiedAnon };
        }
      } else {
        primaryAttempt = { useAuth: false, selector: anonState.selector };
        if (authEnabled) {
          fallbackAttempt = { useAuth: true };
        }
      }
    } else if (authState.status !== "unmatched") {
      const resolved = await this.resolveYtDlpFormatIdForTarget(ctx.videoId, ctx.failedTarget);
      if (resolved === "timeout") {
        selectorLookupTimedOut = true;
      } else if (resolved) {
        primaryAttempt = resolved;
        if (!resolved.useAuth && authEnabled) {
          fallbackAttempt = { useAuth: true };
        }
      }
    }

    if (selectorLookupTimedOut) {
      this.logger.warn(
        "Skipping Tier 3 mid-playback buffer after yt-dlp extraction timeout",
        { videoId: ctx.videoId, formatId: ctx.cacheFormatId, itag: ctx.itag },
      );
      return null;
    }

    if (!primaryAttempt) {
      this.logger.warn(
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

    const ext = ctx.failedTarget.mimeType.includes("webm")
      ? "webm"
      : ctx.failedTarget.mimeType.startsWith("audio/")
        ? "m4a"
        : "mp4";

    // Synchronously claim an exclusive destination path before any await so concurrent
    // writers across different generations NEVER target the same path on disk.
    const { storageFormatId, outPath, storeKey, releaseClaim } = this.diskWork.claimUniqueDestination(
      ctx.videoId,
      ctx.baseStorageFormatId,
      ext,
    );
    const reserveKey = `${storeKey}:w${this.diskWork.nextWriterSeq()}`;
    let claimOwnedByBackground = false;

    try {
      // Compute how many initial bytes must be written AND verified before serving 206 progressive.
      // We NEVER serve unverified bytes:
      // - Non-DASH tracks carrying `rev`/`xtags` skip progressive so exact completed size is verified first.
      // - DASH tracks whose index sits beyond MAX_DASH_HEADER_PROBE_BYTES (2 MiB) also use completed fallback.
      let startupVerifyBytes = 1;
      let canVerifyProgressively =
        ctx.failedTarget.clen > 0 &&
        typeof this.ytDlp.startProgressiveDownload === "function" &&
        (Boolean(ctx.failedTarget.dashRanges) || (!ctx.failedTarget.rev && !ctx.failedTarget.xtags));
      if (canVerifyProgressively && ctx.failedTarget.dashRanges) {
        const initB = parseRangeBounds(ctx.failedTarget.dashRanges.init);
        const indexB = parseRangeBounds(ctx.failedTarget.dashRanges.index);
        if (!initB || !indexB) {
          canVerifyProgressively = false;
        } else {
          const requiredBytes = Math.max(initB.end, indexB.end) + 1;
          if (requiredBytes > MAX_DASH_HEADER_PROBE_BYTES || requiredBytes > ctx.failedTarget.clen) {
            canVerifyProgressively = false;
          } else {
            startupVerifyBytes = requiredBytes;
          }
        }
      }

      // Progressive streaming path: ONLY when `clen` is strictly authoritative exact AND full
      // init+index verification can complete within startupVerifyBytes BEFORE serving a single byte!
      if (canVerifyProgressively) {
        let releasePermit: () => void;
        try {
          releasePermit = await this.tier3Semaphore.acquirePermit(5_000);
        } catch {
          this.logger.warn("Skipping Tier 3 progressive buffer: concurrent Tier 3 slots busy", {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
          });
          return null;
        }
        let permitOwnedByBackground = false;
        let reservationActive = false;
        this.ephemeralStore.pin(storeKey);

        try {
          if (this.diskWork.isStopped()) return null;

          const recheckLocal = this.findAndReuseValidLocal(ctx);
          if (recheckLocal) {
            return recheckLocal;
          }
          const recheckProgressive = this.findCompatibleActiveProgressive(ctx);
          if (recheckProgressive) {
            return this.attachProgressiveBinding(ctx, recheckProgressive);
          }

          if (!this.ephemeralStore.reserveBytes(reserveKey, ctx.failedTarget.clen)) {
            this.logger.warn(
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

          let handle: ProgressiveDownloadHandle;
          try {
            handle = await this.startProgressiveRecoveryAttempt(
              ctx,
              primaryAttempt.useAuth,
              primaryAttempt.selector,
              progressiveAttempt,
            );
          } catch (firstErr) {
            const isLayoutErr =
              firstErr instanceof Error && firstErr.name === "LayoutMismatchError";
            const isBudgetErr =
              firstErr instanceof Error && firstErr.name === "BudgetExceededError";
            const isTimeoutErr = firstErr instanceof YtDlpError && firstErr.kind === "timeout";
            if (
              !this.diskWork.isStopped() &&
              !isLayoutErr &&
              !isBudgetErr &&
              !isTimeoutErr &&
              fallbackAttempt
            ) {
              const retryAttempt = await this.resolveVerifiedFallbackAttempt(ctx, fallbackAttempt);
              if (!retryAttempt) {
                throw firstErr;
              }
              handle = await this.startProgressiveRecoveryAttempt(
                ctx,
                retryAttempt.useAuth,
                retryAttempt.selector,
                progressiveAttempt,
              );
            } else {
              throw firstErr;
            }
          }

          if (this.diskWork.isStopped()) {
            await this.cleanupCancelledProgressiveHandle(
              handle,
              "Server shutting down",
              outPath,
              storeKey,
            );
            return null;
          }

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
            storeKey,
            storageFormatId,
            expectedSize: ctx.failedTarget.clen,
            mimeType: ctx.failedTarget.mimeType,
            dashRanges: verifiedDashRanges,
            rev: targetRev,
            xtags: targetXtags,
            bindings: [],
          };
          this.diskWork.setActiveProgressive(storeKey, activeEntry);
          const progressiveTarget = this.attachProgressiveBinding(ctx, activeEntry);
          this.metrics.tier3Hits++;
          this.logger.info("Mid-playback recovery escalated to Tier 3 progressive stream", {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
            storageFormatId,
            ytDlpSelector,
            expectedSize: ctx.failedTarget.clen,
          });

          permitOwnedByBackground = true;
          claimOwnedByBackground = true;
          this.diskWork.trackDiskJob(
            handle.done
              .then(({ filePath }) => {
                if (this.diskWork.isStopped() || this.ephemeralStore.isClosed()) {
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
                    this.invalidateVideoIfTargetMatches(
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
                this.ephemeralStore.releaseReservation(reserveKey);
                this.ephemeralStore.register(
                  ctx.videoId,
                  storageFormatId,
                  filePath,
                  ctx.failedTarget.mimeType,
                  entryMeta,
                );
                const rec = this.cache.get(ctx.videoId);
                if (rec) {
                  for (const binding of activeEntry.bindings) {
                    const cur = rec.targetsByFid.get(binding.formatId);
                    if (cur === binding.progressiveTarget) {
                      this.promoteToLocalTarget(
                        ctx.videoId,
                        binding.formatId,
                        binding.itag,
                        filePath,
                        storeKey,
                        ctx.failedTarget.mimeType,
                        verifiedDashRanges,
                        targetRev,
                        targetXtags,
                        cur,
                      );
                    }
                  }
                }
              })
              .catch((err) => {
                const errMsg = err instanceof Error ? err.message : String(err);
                const isIdleCancel = err instanceof Error && err.name === "IdleCancelledError";
                this.logger.warn("Tier 3 progressive download terminated with error", {
                  videoId: ctx.videoId,
                  formatId: ctx.cacheFormatId,
                  error: errMsg,
                });
                if (err instanceof Error && err.name === "SizeMismatchError") {
                  for (const binding of activeEntry.bindings) {
                    this.invalidateVideoIfTargetMatches(
                      ctx.videoId,
                      binding.formatId,
                      binding.progressiveTarget,
                    );
                  }
                  return;
                }
                const rec = this.cache.get(ctx.videoId);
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
              })
              .finally(() => {
                this.diskWork.deleteActiveProgressiveIfMatch(storeKey, activeEntry);
                this.ephemeralStore.releaseReservation(reserveKey);
                this.ephemeralStore.unpin(storeKey);
                releaseClaim();
                releasePermit();
              }),
          );

          return progressiveTarget;
        } catch (err) {
          if (err instanceof Error && err.name === "LayoutMismatchError") {
            this.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
          } else if (!this.diskWork.isStopped()) {
            ctx.failedTarget.tier3CooldownUntil = Date.now() + 60_000;
          }
          this.logger.error("Tier 3 progressive mid-playback startup failed", {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        } finally {
          if (!permitOwnedByBackground) {
            if (reservationActive) {
              this.ephemeralStore.releaseReservation(reserveKey);
            }
            this.ephemeralStore.unpin(storeKey);
            releasePermit();
          }
        }
      }

      // Fallback non-progressive path (unknown exact clen, late-Cues WebM beyond startup window,
      // non-DASH with rev/xtags, or runner without progressive support): verifies completed file before serving!
      let fallbackPermit: () => void;
      try {
        fallbackPermit = await this.tier3Semaphore.acquirePermit(5_000);
      } catch {
        this.logger.warn("Skipping Tier 3 fallback buffer: concurrent Tier 3 slots busy", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
        });
        return null;
      }
      try {
        if (this.diskWork.isStopped()) return null;
        const recheck = this.findAndReuseValidLocal(ctx);
        if (recheck) {
          return recheck;
        }

        const budgetBefore = this.ephemeralStore.getAvailableBudgetFor(reserveKey);
        if (ctx.failedTarget.clen > 0) {
          if (!this.ephemeralStore.reserveBytes(reserveKey, ctx.failedTarget.clen)) {
            this.logger.warn(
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

        const downloadMaxBytes =
          ctx.failedTarget.clen > 0
            ? Math.min(maxCacheBytes, Math.max(ctx.failedTarget.clen, budgetBefore))
            : Math.min(maxCacheBytes, budgetBefore);
        const onStagingBytes = (bytes: number) =>
          this.ephemeralStore.reserveBytes(reserveKey, Math.max(ctx.failedTarget.clen, bytes));

        this.ephemeralStore.pin(storeKey);

        // Non-DASH targets carrying rev/xtags cannot verify container hashes; require exact clen
        // and never switch auth mode without re-verifying that auth mode serves the same metadata.
        if (
          !ctx.failedTarget.dashRanges &&
          (ctx.failedTarget.rev || ctx.failedTarget.xtags) &&
          ctx.failedTarget.clen <= 0
        ) {
          return null;
        }

        try {
          try {
            await this.ytDlp.downloadFormat(ctx.videoId, primaryAttempt.selector, outPath, {
              useAuth: primaryAttempt.useAuth,
              maxBytes: downloadMaxBytes,
              onStagingBytes,
            });
          } catch (firstErr) {
            const isBudgetErr =
              firstErr instanceof Error && firstErr.name === "BudgetExceededError";
            const isTimeoutErr = firstErr instanceof YtDlpError && firstErr.kind === "timeout";
            if (
              !this.diskWork.isStopped() &&
              !isBudgetErr &&
              !isTimeoutErr &&
              fallbackAttempt
            ) {
              const retryAttempt = await this.resolveVerifiedFallbackAttempt(ctx, fallbackAttempt);
              if (!retryAttempt) {
                throw firstErr;
              }
              await this.ytDlp.downloadFormat(ctx.videoId, retryAttempt.selector, outPath, {
                useAuth: retryAttempt.useAuth,
                maxBytes: downloadMaxBytes,
                onStagingBytes,
              });
            } else {
              throw firstErr;
            }
          }

          if (this.diskWork.isStopped() || this.ephemeralStore.isClosed()) {
            try {
              if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
            } catch {
              // Ignore
            }
            return null;
          }

          const downloadedSize = fs.statSync(outPath).size;
          this.ephemeralStore.releaseReservation(reserveKey);
          const allowedBytes = this.ephemeralStore.getAvailableBudgetFor(reserveKey);
          if (downloadedSize > maxCacheBytes || downloadedSize > allowedBytes) {
            this.logger.warn("Tier 3 downloaded file exceeded available cache budget; discarding", {
              videoId: ctx.videoId,
              formatId: ctx.cacheFormatId,
              actualSize: downloadedSize,
              maxCacheBytes,
              allowedBytes,
            });
            try {
              if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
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
              outPath,
              ctx.failedTarget.mimeType,
              ctx.failedTarget.dashRanges,
            )
          ) {
            this.logger.warn("Tier 3 downloaded stream differs from original layout/size; forcing reload", {
              videoId: ctx.videoId,
              formatId: ctx.cacheFormatId,
              expectedClen: ctx.failedTarget.clen,
              actualSize: downloadedSize,
              expectedLayout: formatDashLayoutKey(ctx.failedTarget.dashRanges),
            });
            try {
              if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
            } catch {
              // Ignore
            }
            this.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
            return null;
          }
          const verifiedRanges = attachVerifiedLocalHashes(outPath, ctx.failedTarget.dashRanges);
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
          this.ephemeralStore.register(
            ctx.videoId,
            storageFormatId,
            outPath,
            ctx.failedTarget.mimeType,
            entryMeta,
          );
          const localTarget = this.promoteToLocalTarget(
            ctx.videoId,
            ctx.cacheFormatId,
            ctx.itag,
            outPath,
            storeKey,
            ctx.failedTarget.mimeType,
            verifiedRanges,
            targetRev,
            targetXtags,
            ctx.failedTarget,
          );
          this.metrics.tier3Hits++;
          this.logger.info("Mid-playback recovery escalated to Tier 3 ephemeral buffer", {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
            storageFormatId,
            ytDlpSelector,
          });
          return localTarget;
        } catch (err) {
          if (!this.diskWork.isStopped()) {
            ctx.failedTarget.tier3CooldownUntil = Date.now() + 60_000;
          }
          this.logger.error("Tier 3 mid-playback buffer failed", {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
            error: err instanceof Error ? err.message : String(err),
          });
          return null;
        } finally {
          this.ephemeralStore.releaseReservation(reserveKey);
          this.ephemeralStore.unpin(storeKey);
        }
      } finally {
        fallbackPermit();
      }
    } finally {
      if (!claimOwnedByBackground) {
        releaseClaim();
      }
    }
  }

  // Verify the selector in the destination auth mode before switching download modes
  private async resolveVerifiedFallbackAttempt(
    ctx: MidPlaybackRecoveryContext,
    fallbackAttempt: { useAuth: boolean; selector?: string } | null,
  ): Promise<{ useAuth: boolean; selector: string } | null> {
    if (!fallbackAttempt) return null;
    if (fallbackAttempt.selector) {
      return { useAuth: fallbackAttempt.useAuth, selector: fallbackAttempt.selector };
    }
    const matchedSel = await this.resolveYtDlpFormatIdForMode(
      ctx.videoId,
      ctx.failedTarget,
      fallbackAttempt.useAuth,
    );
    if (!matchedSel || matchedSel === "timeout") {
      return null;
    }
    return { useAuth: fallbackAttempt.useAuth, selector: matchedSel };
  }

  private async cleanupCancelledProgressiveHandle(
    h: ProgressiveDownloadHandle,
    reason: string,
    outPath: string,
    storeKey: string,
  ): Promise<void> {
    h.cancel(reason);
    await withTimeoutNull(h.done.catch(() => {}), 500);
    if (fs.existsSync(outPath) && !this.ephemeralStore.getByKey(storeKey)) {
      try {
        fs.unlinkSync(outPath);
      } catch {
        // Ignore
      }
    }
  }

  private async startProgressiveRecoveryAttempt(
    ctx: MidPlaybackRecoveryContext,
    useAuth: boolean,
    selector: string,
    attempt: {
      readonly outPath: string;
      readonly storeKey: string;
      readonly storageFormatId: string;
      readonly reserveKey: string;
      readonly maxCacheBytes: number;
      readonly startupVerifyBytes: number;
    },
  ): Promise<ProgressiveDownloadHandle> {
    if (this.diskWork.isStopped()) throw new Error("Server shutting down");
    const handle = await this.ytDlp.startProgressiveDownload!(
      ctx.videoId,
      selector,
      attempt.outPath,
      {
        useAuth,
        mimeType: ctx.failedTarget.mimeType,
        expectedSize: ctx.failedTarget.clen,
        maxBytes: attempt.maxCacheBytes,
        cacheFormatId: attempt.storageFormatId,
        onStagingBytes: (bytes) =>
          this.ephemeralStore.reserveBytes(
            attempt.reserveKey,
            Math.max(ctx.failedTarget.clen, bytes),
          ),
      },
    );
    if (this.diskWork.isStopped()) {
      await this.cleanupCancelledProgressiveHandle(
        handle,
        "Server shutting down",
        attempt.outPath,
        attempt.storeKey,
      );
      throw new Error("Server shutting down");
    }
    this.diskWork.addStartingHandle(handle);
    const startupWaitMs = Math.min(this.config.playback.ytDlpTimeoutMs, 20_000);
    try {
      await handle.waitForBytes(attempt.startupVerifyBytes, undefined, startupWaitMs);
      if (this.diskWork.isStopped()) {
        await this.cleanupCancelledProgressiveHandle(
          handle,
          "Server shutting down",
          attempt.outPath,
          attempt.storeKey,
        );
        throw new Error("Server shutting down");
      }
      if (
        ctx.failedTarget.dashRanges &&
        !doesLocalFileMatchDashRanges(
          handle.getReadablePath(),
          ctx.failedTarget.mimeType,
          ctx.failedTarget.dashRanges,
        )
      ) {
        const layoutErr = new Error(
          `Tier 3 progressive download DASH layout mismatched expected ${formatDashLayoutKey(ctx.failedTarget.dashRanges)}`,
        );
        layoutErr.name = "LayoutMismatchError";
        throw layoutErr;
      }
      return handle;
    } catch (err) {
      await this.cleanupCancelledProgressiveHandle(
        handle,
        "Failed startup verification",
        attempt.outPath,
        attempt.storeKey,
      );
      throw err;
    } finally {
      this.diskWork.deleteStartingHandle(handle);
    }
  }

  private async resolveYtDlpFormatIdForMode(
    videoId: string,
    target: StreamTargetRemote,
    useAuth: boolean,
  ): Promise<string | "timeout" | null> {
    try {
      const ytInfo = await this.ytDlp.extractVideoInfo(videoId, { useAuth });
      return findMatchingYtDlpFormatId(ytInfo.formats || [], {
        formatId: target.ytDlpFormatId ?? target.formatId,
        itag: target.itag,
        clen: target.clen,
        isDrc: target.isDrc,
        lmt: target.lmt,
        xtags: target.xtags,
      });
    } catch (err) {
      if (err instanceof YtDlpError && err.kind === "timeout") {
        return "timeout";
      }
      return null;
    }
  }

  private async resolveYtDlpFormatIdForTarget(
    videoId: string,
    target: StreamTargetRemote,
  ): Promise<{ selector: string; useAuth: boolean } | "timeout" | null> {
    const initialUseAuth = target.tier === 2 && this.config.playback.authFallback.enabled;
    const matched = await this.resolveYtDlpFormatIdForMode(videoId, target, initialUseAuth);
    if (matched === "timeout") return "timeout";
    if (matched) return { selector: matched, useAuth: initialUseAuth };
    if (!initialUseAuth && this.config.playback.authFallback.enabled) {
      const authMatched = await this.resolveYtDlpFormatIdForMode(videoId, target, true);
      if (authMatched === "timeout") return "timeout";
      if (authMatched) return { selector: authMatched, useAuth: true };
    }
    return null;
  }

  getStoryboardVtt(videoId: string, height: number, origin: string): string {
    const rec = this.cache.get(videoId);
    if (!rec || rec.storyboards.length === 0) return "WEBVTT\n\n";
    return buildStoryboardWebVtt(rec.storyboards, rec.durationSec, height, origin);
  }

  private promoteToProgressiveTarget(
    videoId: string,
    formatId: string,
    itag: number,
    source: ProgressiveStreamSource,
    storeKey: string,
    dashRanges?: DashRangeIdentity,
    rev?: string | null,
    xtags?: string | null,
    expectedCurrent?: StreamTargetRemote,
  ): StreamTargetProgressive {
    const progressiveTarget: StreamTargetProgressive = {
      kind: "progressive",
      videoId,
      formatId,
      itag,
      storeKey,
      mimeType: source.mimeType,
      size: source.expectedSize,
      dashRanges,
      rev: rev ?? null,
      xtags: xtags ?? null,
      fallbackRemote: expectedCurrent,
      tier: 3,
      source,
    };
    const rec = this.cache.get(videoId);
    if (rec && (!expectedCurrent || rec.targetsByFid.get(formatId) === expectedCurrent)) {
      rec.targetsByFid.set(formatId, progressiveTarget);
      const isDrc = formatId.includes("drc");
      if (
        itag > 0 &&
        (!rec.targetsByItag.has(itag) ||
          rec.targetsByItag.get(itag) === expectedCurrent ||
          rec.targetsByItag.get(itag)?.formatId === formatId ||
          !isDrc)
      ) {
        rec.targetsByItag.set(itag, progressiveTarget);
      }
    }
    return progressiveTarget;
  }

  private promoteToLocalTarget(
    videoId: string,
    formatId: string,
    itag: number,
    filePath: string,
    storeKey: string,
    mimeType: string,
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
    const rec = this.cache.get(videoId);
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

  private async executeEscalationLadder(
    videoId: string,
    origin: string,
    minTier: PlaybackTier,
    maxTier: PlaybackTier = 3,
    skipFastInnertube = false,
    requireDashPair = false,
  ): Promise<ResolvedVideoRecord> {
    // Launch anonymous IPv4 InnerTube metadata lookup in parallel (non-fatal, capped to 6s)
    const hintsPromise = this.fetchInnertubeHints(videoId, origin);

    let lastError: unknown = null;
    let skipTier1b = false;
    let sawMembersOnly = false;
    let tier2Attempted = false;
    let tier2Threw = false;

    const isRecordUsableForRequest = (record: ResolvedVideoRecord): boolean => {
      if (requireDashPair) {
        return hasCompleteDashPair(record.adaptiveFormats);
      }
      const hasVideoAdaptive = record.adaptiveFormats.some((f) => f.type.startsWith("video/"));
      const hasMuxed = (record.payload.formatStreams as unknown[]).length > 0;
      return hasVideoAdaptive || hasMuxed;
    };

    // ─── TIER 1a: Fast Anonymous IPv4 InnerTube (VISIONOS / ANDROID_VR / IOS) ──
    // Direct non-SABR 1080p/4K DASH streams with YouTube's exact init/index ranges in ~200ms!
    if (minTier <= 1 && maxTier >= 1 && !skipFastInnertube) {
      try {
        const fastRecord = await this.tryFastInnertubeDirect(videoId, origin, hintsPromise);
        if (fastRecord && hasCompleteDashPair(fastRecord.adaptiveFormats)) {
          this.metrics.tier1Hits++;
          return fastRecord;
        }
      } catch (err) {
        lastError = err;
        if (err instanceof YtDlpError && err.kind === "members_only") {
          skipTier1b = true;
          sawMembersOnly = true;
          this.logger.info(
            "Tier 1a detected members-only/paywalled video; skipping anonymous Tier 1b",
            { videoId, reason: err.message },
          );
        } else {
          this.logger.debug("Tier 1a fast IPv4 InnerTube skipped; falling through to yt-dlp -4", {
            videoId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    }

    // ─── TIER 1b: Anonymous IPv4 yt-dlp (-4 + Deno + optional bgutil POT) ──────
    if (minTier <= 1 && maxTier >= 1 && !skipTier1b) {
      try {
        const ytInfo = await this.ytDlp.extractVideoInfo(videoId, { useAuth: false });
        const hints = await hintsPromise;
        const record = await this.buildResolvedFromYtDlp(videoId, origin, ytInfo, hints, 1);
        if (isRecordUsableForRequest(record)) {
          this.metrics.tier1Hits++;
          return record;
        }
        if (ytInfo.availability === "subscriber_only" || ytInfo.availability === "premium_only") {
          sawMembersOnly = true;
          lastError = new YtDlpError(
            "This video requires channel membership or purchase.",
            "members_only",
            "",
            null,
          );
        } else {
          lastError = new Error(
            requireDashPair
              ? "Tier 1 returned incomplete DASH formats (missing video or audio)"
              : "Tier 1 returned no direct playable video DASH/MP4 formats",
          );
        }
        this.logger.warn("Tier 1 returned incomplete playable formats; escalating", {
          videoId,
          requireDashPair,
          adaptiveCount: record.adaptiveFormats.length,
        });
      } catch (err) {
        lastError = err;
        if (err instanceof YtDlpError && err.kind === "members_only") {
          sawMembersOnly = true;
        }
        this.logger.warn("Tier 1 extraction failed", {
          videoId,
          kind: err instanceof YtDlpError ? err.kind : "unknown",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // ─── TIER 2: Silent Auth Fallback (Dedicated Firefox profile, NO --mark-watched) ─
    const isPermanentUnavailableBeforeTier2 =
      lastError instanceof YtDlpError && lastError.kind === "unavailable";
    const isTransientTimeout =
      lastError instanceof YtDlpError && lastError.kind === "timeout";

    if (
      minTier <= 2 &&
      maxTier >= 2 &&
      this.config.playback.authFallback.enabled &&
      !isPermanentUnavailableBeforeTier2 &&
      !isTransientTimeout
    ) {
      tier2Attempted = true;
      try {
        const ytInfo = await this.ytDlp.extractVideoInfo(videoId, { useAuth: true });
        const hints = await hintsPromise;
        const record = await this.buildResolvedFromYtDlp(videoId, origin, ytInfo, hints, 2);
        if (isRecordUsableForRequest(record)) {
          this.metrics.tier2Hits++;
          this.logger.info("Tier 2 silent auth fallback succeeded", { videoId });
          return record;
        }
        lastError = new Error(
          requireDashPair
            ? "Tier 2 returned incomplete DASH formats (missing video or audio)"
            : "Tier 2 returned no direct playable video DASH/MP4 formats",
        );
        this.logger.warn("Tier 2 returned incomplete playable formats; escalating to Tier 3", {
          videoId,
          requireDashPair,
          adaptiveCount: record.adaptiveFormats.length,
        });
      } catch (err) {
        tier2Threw = true;
        lastError = err;
        this.logger.warn("Tier 2 silent auth fallback failed", {
          videoId,
          kind: err instanceof YtDlpError ? err.kind : "unknown",
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    // ─── TIER 3: Silent Ephemeral Buffer Fallback ──────────────────────────────
    // Short-circuit (do NOT run Tier 3 ephemeral disk buffering) when:
    // - Video is permanently unavailable (from either Tier 1 or Tier 2)
    // - Video is members-only / paywalled and Tier 2 was disabled or its extraction threw
    // - Tier 2 ran with signed-in cookies and still failed with auth_required
    // - Extraction timed out (from either Tier 1 or Tier 2)
    const isPermanentUnavailableAfterTier2 =
      lastError instanceof YtDlpError &&
      (lastError.kind === "unavailable" ||
        lastError.kind === "members_only" ||
        (tier2Attempted && lastError.kind === "auth_required"));
    const isTransientTimeoutAfterTier2 =
      lastError instanceof YtDlpError && lastError.kind === "timeout";
    const shouldSkipTier3ForKnownPaywall = sawMembersOnly && (!tier2Attempted || tier2Threw);

    if (
      isPermanentUnavailableAfterTier2 ||
      isTransientTimeoutAfterTier2 ||
      shouldSkipTier3ForKnownPaywall
    ) {
      this.logger.info(
        isTransientTimeoutAfterTier2
          ? "Skipping Tier 3 ephemeral buffer after extraction timeout"
          : "Skipping Tier 3 ephemeral buffer for unavailable/restricted video",
        {
          videoId,
          kind: lastError instanceof YtDlpError ? lastError.kind : "unknown",
          sawMembersOnly,
          tier2Attempted,
          tier2Threw,
        },
      );
    } else if (maxTier >= 3 && this.config.playback.ephemeralBuffer.enabled && !this.diskWork.isStopped()) {
      try {
        const hints = await hintsPromise;
        const record = await this.buildResolvedFromEphemeralBuffer(videoId, origin, hints);
        this.metrics.tier3Hits++;
        this.logger.info("Tier 3 silent ephemeral buffer fallback succeeded", { videoId });
        return record;
      } catch (err) {
        lastError = err;
        this.logger.error("Tier 3 ephemeral buffer fallback failed", {
          videoId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to resolve video ${videoId}`);
  }

  private tryFastInnertubeDirect(
    videoId: string,
    origin: string,
    hintsPromise: Promise<InnertubeMetaHints>,
  ): Promise<ResolvedVideoRecord | null> {
    return tryFastInnertubeDirect(videoId, origin, hintsPromise, {
      innertubeProvider: this.innertubeProvider,
      logger: this.logger,
      nextRecordGen: () => ++this.recordSeq,
    });
  }

  private fetchInnertubeHints(videoId: string, origin: string): Promise<InnertubeMetaHints> {
    return fetchInnertubeHints(videoId, origin, {
      hintsSemaphore: this.hintsSemaphore,
      innertubeProvider: this.innertubeProvider,
      logger: this.logger,
    });
  }

  private buildResolvedFromYtDlp(
    videoId: string,
    origin: string,
    ytInfo: YtDlpVideoInfo,
    hints: InnertubeMetaHints,
    tier: 1 | 2,
  ): Promise<ResolvedVideoRecord> {
    return buildResolvedFromYtDlp(videoId, origin, ytInfo, hints, tier, {
      probeSemaphore: this.probeSemaphore,
      fetchRaw: this.fetchRaw,
      nextRecordGen: () => ++this.recordSeq,
    });
  }

  private buildResolvedFromEphemeralBuffer(
    videoId: string,
    origin: string,
    hints: InnertubeMetaHints,
  ): Promise<ResolvedVideoRecord> {
    return buildResolvedFromEphemeralBuffer(videoId, origin, hints, {
      config: this.config,
      ytDlp: this.ytDlp,
      ephemeralStore: this.ephemeralStore,
      diskWork: this.diskWork,
      ...this.coldTier3State,
      ensureDashIndexedFile: (filePath, mimeType, reserveKey, alreadyRegisteredSize) =>
        this.ensureDashIndexedFile(filePath, mimeType, reserveKey, alreadyRegisteredSize),
      attachVerifiedLocalHashes,
      nextRecordGen: () => ++this.recordSeq,
    });
  }

  private downloadWithAuthFallback(
    videoId: string,
    selector: string,
    outputPath: string,
    limits?: { preferAuth?: boolean; maxBytes?: number; onStagingBytes?: (bytes: number) => boolean },
  ): Promise<{ usedAuth: boolean }> {
    return downloadWithAuthFallback(
      {
        config: this.config,
        ytDlp: this.ytDlp,
        diskWork: this.diskWork,
      },
      videoId,
      selector,
      outputPath,
      limits,
    );
  }

  private ensureDashIndexedFile(
    filePath: string,
    mimeType: string,
    reserveKey?: string,
    alreadyRegisteredSize = 0,
  ): Promise<string> {
    return ensureDashIndexedFile(
      {
        ffmpegPath: this.config.binaries.ffmpeg,
        ephemeralStore: this.ephemeralStore,
        diskWork: this.diskWork,
      },
      filePath,
      mimeType,
      reserveKey,
      alreadyRegisteredSize,
    );
  }
}
