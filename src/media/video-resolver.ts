import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { Semaphore, TtlLruCache } from "../cache/memory-cache.ts";
import { type EphemeralStore } from "../cache/ephemeral-store.ts";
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
} from "./cold-tier3.ts";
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
  type MidPlaybackRecoveryContext,
} from "./recovery-identity.ts";
import {
  attachProgressiveBinding,
  findCompatibleActiveProgressive,
} from "./recovery-progressive.ts";
import {
  createRemoteRecoveryState,
  type RemoteRecoveryOutcome,
  runRemotePhase,
} from "./recovery-remote.ts";
import { attachVerifiedLocalHashes, findAndReuseValidLocal } from "./recovery-tier3-local.ts";
import { createTier3RecoveryState, runTier3Phase } from "./recovery-tier3.ts";
import {
  type CaptionTrackRef,
  type ExpectedTargetIdentity,
  findStreamTargetInRecord,
  type FormatSource,
  hasCompleteDashPair,
  MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES,
  type PlaybackMetrics,
  type PlaybackTier,
  type RequestedRangeInfo,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetLocal,
  type StreamTargetProgressive,
  type StreamTargetRemote,
} from "./stream-target.ts";
import {
  assertValidVideoId,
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

interface EscalationLadderContext {
  readonly videoId: string;
  readonly origin: string;
  readonly requireDashPair: boolean;
  readonly hintsPromise: Promise<InnertubeMetaHints>;
}

function hasTimeToStartPlayback(record: ResolvedVideoRecord): boolean {
  const marginMs = record.resolvedBy === "ephemeral" ? 0 : 60_000;
  return Date.now() < record.expiresAt - marginMs;
}

function isRecordUsableForRequest(
  record: ResolvedVideoRecord,
  requireDashPair: boolean,
): boolean {
  if (requireDashPair) {
    return hasCompleteDashPair(record.adaptiveFormats);
  }
  const hasVideoAdaptive = record.adaptiveFormats.some((f) => f.type.startsWith("video/"));
  const hasMuxed = (record.payload.formatStreams as unknown[]).length > 0;
  return hasVideoAdaptive || hasMuxed;
}

export class VideoResolver {
  private readonly cache: TtlLruCache<string, ResolvedVideoRecord>;
  private readonly diskWork: DiskWorkTracker;
  private readonly remoteRecoveryState = createRemoteRecoveryState();
  private readonly tier3RecoveryInflight = new Map<string, Promise<StreamTarget | null>>();
  private readonly tier3RecoveryState = createTier3RecoveryState();
  private readonly coldTier3State = createColdTier3State();
  private readonly probeSemaphore = new Semaphore(6, 256);
  private readonly hintsSemaphore = new Semaphore(8, 256);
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
    if (rec && !hasTimeToStartPlayback(rec)) {
      this.logger.debug("Video record expired or near expiry", {
        videoId, recordGen: rec.recordGen, expiresInMs: rec.expiresAt - Date.now(),
      });
      this.cache.delete(videoId);
      return undefined;
    }
    // Tier 3 files can be cleaned up long before the record's stream URLs expire. Resolving again
    // lets a player resume after a long pause, where serving the missing file would answer 503.
    if (rec && !this.isMetadataFresh(rec) && this.isMissingLocalFile(rec)) {
      this.cache.delete(videoId);
      return undefined;
    }
    return rec;
  }

  private isMissingLocalFile(record: ResolvedVideoRecord): boolean {
    return [...record.targetsByFid.values()].some(target =>
      target.kind === "local" &&
      !this.ephemeralStore.getByKey(
        target.storeKey ?? this.ephemeralStore.makeKey(target.videoId, target.formatId),
      ));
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
    formatId: string,
    itag: number | null,
    expected?: ExpectedTargetIdentity,
  ): StreamTarget | null {
    const rec = this.getCached(videoId);
    if (!rec) return null;
    return findStreamTargetInRecord(rec, formatId, itag, expected);
  }

  /**
   * Finds a format that the cached record lacks because the playback URL came from another source.
   * That happens when a new record replaced the one behind the URL: after a restart, after the
   * stream URLs expired, or when the video was opened again. The formats found stay in the record,
   * so players started from either source keep working. Each source is asked once per record:
   * players retry a failed format, and each retry would otherwise cost another extraction.
   */
  async findTargetInOtherSources(
    videoId: string,
    formatId: string,
    itag: number | null,
    expected: ExpectedTargetIdentity,
  ): Promise<StreamTarget | null> {
    const record = this.getCached(videoId);
    if (!record) return null;
    const ownSource = record.resolvedBy === "ytdlp" ? `ytdlp:${record.tier}` : record.resolvedBy;
    const sources: FormatSource[] = ["innertube", "ytdlp:1"];
    if (this.config.playback.authFallback.enabled) sources.push("ytdlp:2");

    const lookups = (record.otherSourceLookups ??= new Map());
    for (const source of sources) {
      if (source === ownSource) continue;
      if (!lookups.has(source)) lookups.set(source, this.addFormatsFrom(source, record));
      const found = await lookups.get(source);
      const target = found && findStreamTargetInRecord(found, formatId, itag, expected);
      if (target) return target;
    }
    return null;
  }

  /** Adds the formats of `source` to `record`, except under ids that `record` already uses. */
  private async addFormatsFrom(
    source: FormatSource,
    record: ResolvedVideoRecord,
  ): Promise<ResolvedVideoRecord | null> {
    const { videoId } = record;
    const ctx: EscalationLadderContext = {
      videoId,
      origin: CACHE_ORIGIN,
      requireDashPair: false,
      hintsPromise: this.fetchInnertubeHints(videoId, CACHE_ORIGIN),
    };
    const lookup = {
      "innertube": () => this.executeTier1aFastInnertube(ctx),
      "ytdlp:1": () => this.executeTier1bAnonymousYtDlp(ctx, false),
      "ytdlp:2": () => this.executeTier2AuthFallback(ctx),
    }[source];
    const found = (await lookup()).record;
    let added = 0;
    for (const [formatId, target] of found?.targetsByFid ?? []) {
      if (record.targetsByFid.has(formatId)) continue;
      record.targetsByFid.set(formatId, target);
      added++;
    }
    this.logger.info("Looked for a missing playback format in another source", {
      videoId, recordGen: record.recordGen, source, found: Boolean(found), added,
    });
    return found;
  }

  async resolveVideo(
    videoId: string,
    origin: string,
    options: {
      forceRefresh?: boolean;
      minTier?: PlaybackTier;
      maxTier?: PlaybackTier;
      requireDashPair?: boolean;
    } = {},
  ): Promise<ResolvedVideoRecord> {
    assertValidVideoId(videoId);
    this.metrics.totalRequests++;
    const minTier = options.minTier ?? 1;
    const maxTier = options.maxTier ?? 3;
    const requireDashPair = options.requireDashPair ?? false;

    const live = !options.forceRefresh && minTier === 1
      ? this.getCached(videoId)
      : undefined;
    const cached = live && this.isMetadataFresh(live) ? live : undefined;
    const cachedUsable =
      Boolean(cached) &&
      !cached!.needsMetadataRefresh &&
      (!requireDashPair || hasCompleteDashPair(cached!.adaptiveFormats));
    if (cachedUsable) {
      this.logger.debug("Using cached video record", {
        videoId, recordGen: cached!.recordGen, tier: cached!.tier, source: cached!.resolvedBy,
        ageMs: Date.now() - cached!.resolvedAt,
      });
      return rebindRecordOrigin(cached!, origin);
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
      : `${videoId}:t${minTier}-${maxTier}:${requireDashPair ? "dash" : "any"}`;
    const callerForceRefresh = Boolean(options.forceRefresh || forceBecauseStaleOrIncomplete);

    // `getOrCompute` only coalesces concurrent resolutions; ALL primary cache writes flow through
    // `publishPrimaryRecord`. Assign `startedSeq`/`startedAt`/`producerForceRefresh`
    // inside the producer callback so late waiters joining an older in-flight resolution cannot
    // elevate its sequence past a newer record.
    const started = performance.now();
    let joined = true;
    const candidate = await this.cache.getOrCompute(inflightKey, async () => {
      joined = false;
      const producerStartedAt = Date.now();
      const producerStartSeq = ++this.resolveSeq;
      const resolved = await this.executeEscalationLadder(
        videoId,
        CACHE_ORIGIN,
        minTier,
        maxTier,
        requireDashPair,
      );
      resolved.startedAt = producerStartedAt;
      resolved.startedSeq = producerStartSeq;
      resolved.producerForceRefresh = callerForceRefresh;
      return resolved;
    });

    const published = this.publishPrimaryRecord(videoId, candidate, {
      startedAt: candidate.startedAt ?? candidate.resolvedAt,
      startSeq: candidate.startedSeq ?? 0,
      forceRefresh: Boolean(candidate.producerForceRefresh),
    });
    this.logger.debug("Video record selected", {
      videoId, recordGen: published.recordGen, tier: published.tier, source: published.resolvedBy,
      minTier, maxTier, requireDashPair, joined, forceRefresh: callerForceRefresh,
      superseded: published !== candidate, adaptiveFormats: published.adaptiveFormats.length,
      dashPair: hasCompleteDashPair(published.adaptiveFormats),
      elapsedMs: Math.round(performance.now() - started),
    });
    return rebindRecordOrigin(published, origin);
  }

  private isMetadataFresh(record: ResolvedVideoRecord): boolean {
    return Date.now() < record.resolvedAt + this.config.playback.videoCacheTtlSec * 1000;
  }

  private storePrimaryRecord(videoId: string, record: ResolvedVideoRecord, startSeq: number): void {
    record.startedSeq = Math.max(record.startedSeq ?? 0, startSeq);
    // Kept until its stream URLs expire, not just for the metadata TTL: YouTube can re-encode a
    // format during playback, and a player whose record was dropped can then no longer play it.
    const ttlMs = record.expiresAt - Date.now();
    // The LRU ignores nonpositive TTLs, which would leave the superseded record in place.
    if (ttlMs <= 0) {
      this.cache.delete(videoId);
      return;
    }
    this.cache.set(videoId, record, ttlMs);
  }

  private publishPrimaryRecord(
    videoId: string,
    candidate: ResolvedVideoRecord,
    opts: { startedAt: number; startSeq: number; forceRefresh: boolean },
  ): ResolvedVideoRecord {
    const existing = this.cache.get(videoId);
    if (existing === candidate) {
      return existing;
    }
    const existingFresh =
      Boolean(existing) &&
      !existing!.needsMetadataRefresh &&
      this.isMetadataFresh(existing!) &&
      hasTimeToStartPlayback(existing!);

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
    // From here both records are equally complete. If neither has a DASH pair, the caller did not
    // require one: every ladder tier checks for the pair before returning to a caller that does.
    // Never allow a slower older resolve to overwrite a fresh, equally-complete record
    // produced by a newer resolve (even if the slower call escalated to a higher tier).
    if (
      opts.startSeq < (existing!.startedSeq ?? 0) ||
      (!opts.forceRefresh && existing!.resolvedAt > opts.startedAt)
    ) {
      return existing!;
    }
    if (opts.forceRefresh || candidate.tier >= existing!.tier || candidate.resolvedAt >= existing!.resolvedAt) {
      this.storePrimaryRecord(videoId, candidate, opts.startSeq);
      return candidate;
    }
    return existing!;
  }

  /**
   * Called by `/videoplayback` when an upstream `googlevideo.com` URL fails
   * mid-playback (403, 410, 429, 5xx, stall). Escalates silently:
   *   Tier 1 -> Tier 1 refresh (if stale) or Tier 2 (Firefox cookies) -> Tier 3 (local disk buffer).
   *
   * Remote refresh steps build their records outside the cache and publish only a verified
   * target, so incompatible layouts never poison the live cache or clobber other tracks.
   */
  async recoverFormatMidPlayback(
    videoId: string,
    formatId: string,
    itag: number,
    origin: string,
    failedTarget: StreamTargetRemote,
    options: { requestedRange?: RequestedRangeInfo } = {},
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
      // `sawIncompatibleRefresh` is not enough: it is set when any source lacks the format, also when
      // the target's own source still lists it or failed to answer, and then a retry can succeed.
      const { anonSelector, authSelector } = remoteOutcome;
      const [own, other] =
        failedTarget.tier === 2 ? [authSelector, anonSelector] : [anonSelector, authSelector];
      failedTarget.gone = own.status === "unmatched" && other.status !== "matched";

      // Phase 2: Step 3 Tier 3 ephemeral buffer — evaluate THIS caller's byte offset FIRST!
      if (!this.config.playback.ephemeralBuffer.enabled || this.diskWork.isStopped()) {
        this.logger.debug("Skipping Tier 3 mid-playback buffer", {
          videoId, formatId, reason: this.diskWork.isStopped() ? "shutdown" : "disabled",
        });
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
      const reqRange: RequestedRangeInfo = options.requestedRange ?? { kind: "offset", start: 0 };
      const skipForRange =
        reqRange.kind === "unsatisfiable" ||
        (reqRange.kind === "indeterminate_suffix" &&
          !(ctx.failedTarget.clen > 0 && ctx.failedTarget.clen <= MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES)) ||
        (reqRange.kind === "offset" && reqRange.start > MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES);
      if (skipForRange) {
        this.logger.warn(
          "Skipping Tier 3 mid-playback buffer: requested byte range is disallowed or too far ahead for sequential download",
          {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
            requestedRange: reqRange,
            maxOffsetBytes: MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES,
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
    return findCompatibleActiveProgressive(ctx, this.diskWork);
  }

  private attachProgressiveBinding(
    ctx: MidPlaybackRecoveryContext,
    entry: ActiveProgressiveEntry,
  ): StreamTargetProgressive {
    return attachProgressiveBinding(ctx, entry, this.cache);
  }

  private findAndReuseValidLocal(ctx: MidPlaybackRecoveryContext): StreamTargetLocal | null {
    return findAndReuseValidLocal(ctx, this.ephemeralStore, this.cache);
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
      tryFastInnertubeDirect: (videoId, origin, hintsPromise) =>
        this.tryFastInnertubeDirect(videoId, origin, hintsPromise),
      fetchInnertubeHints: (videoId, origin) => this.fetchInnertubeHints(videoId, origin),
      buildResolvedFromYtDlp: (videoId, origin, ytInfo, hints, tier) =>
        this.buildResolvedFromYtDlp(videoId, origin, ytInfo, hints, tier),
    });
  }

  private runTier3Phase(
    ctx: MidPlaybackRecoveryContext,
    remoteOutcome: RemoteRecoveryOutcome,
  ): Promise<StreamTarget | null> {
    return runTier3Phase(ctx, remoteOutcome, {
      config: this.config,
      cache: this.cache,
      ytDlp: this.ytDlp,
      ephemeralStore: this.ephemeralStore,
      diskWork: this.diskWork,
      logger: this.logger,
      metrics: this.metrics,
      ...this.tier3RecoveryState,
      invalidateVideoIfTargetMatches: (videoId, formatId, expectedTarget) =>
        this.invalidateVideoIfTargetMatches(videoId, formatId, expectedTarget),
      markNeedsMetadataRefresh: (videoId, formatId, expectedTarget) =>
        this.markNeedsMetadataRefresh(videoId, formatId, expectedTarget),
    });
  }

  getStoryboardVtt(videoId: string, height: number, origin: string): string {
    const rec = this.cache.get(videoId);
    if (!rec || rec.storyboards.length === 0) return "WEBVTT\n\n";
    return buildStoryboardWebVtt(rec.storyboards, rec.durationSec, height, origin);
  }

  private async executeEscalationLadder(
    videoId: string,
    origin: string,
    minTier: PlaybackTier,
    maxTier: PlaybackTier = 3,
    requireDashPair = false,
  ): Promise<ResolvedVideoRecord> {
    // Launch anonymous IPv4 InnerTube metadata lookup in parallel (non-fatal, capped to 6s)
    const ctx: EscalationLadderContext = {
      videoId,
      origin,
      requireDashPair,
      hintsPromise: this.fetchInnertubeHints(videoId, origin),
    };

    let lastError: unknown = null;
    let skipTier1b = false;
    let sawMembersOnly = false;
    let tier2Attempted = false;
    let tier2Threw = false;

    if (minTier <= 1 && maxTier >= 1) {
      const tier1a = await this.executeTier1aFastInnertube(ctx);
      if (tier1a.record) return tier1a.record;
      lastError = tier1a.error;
      skipTier1b = tier1a.skipTier1b;
      sawMembersOnly = tier1a.sawMembersOnly;
    }

    if (minTier <= 1 && maxTier >= 1 && !skipTier1b) {
      const tier1b = await this.executeTier1bAnonymousYtDlp(ctx, sawMembersOnly);
      if (tier1b.record) return tier1b.record;
      lastError = tier1b.error;
      sawMembersOnly = tier1b.sawMembersOnly;
    }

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
      const tier2 = await this.executeTier2AuthFallback(ctx);
      if (tier2.record) return tier2.record;
      lastError = tier2.error;
      tier2Threw = tier2.threw;
    }

    const tier3 = await this.executeTier3EphemeralBuffer(ctx, {
      maxTier,
      lastError,
      sawMembersOnly,
      tier2Attempted,
      tier2Threw,
    });
    if (tier3.record) return tier3.record;
    lastError = tier3.error;

    throw lastError instanceof Error
      ? lastError
      : new Error(`Failed to resolve video ${videoId}`);
  }

  // ─── TIER 1a: Fast Anonymous IPv4 InnerTube (VISIONOS / ANDROID_VR / IOS) ──
  // Direct non-SABR 1080p/4K DASH streams with YouTube's exact init/index ranges in ~200ms!
  private async executeTier1aFastInnertube(
    ctx: EscalationLadderContext,
  ): Promise<
    | { record: ResolvedVideoRecord }
    | { record: null; error: unknown; skipTier1b: boolean; sawMembersOnly: boolean }
  > {
    try {
      const fastRecord = await this.tryFastInnertubeDirect(
        ctx.videoId,
        ctx.origin,
        ctx.hintsPromise,
      );
      if (fastRecord && hasCompleteDashPair(fastRecord.adaptiveFormats)) {
        this.metrics.tier1Hits++;
        return { record: fastRecord };
      }
      return { record: null, error: null, skipTier1b: false, sawMembersOnly: false };
    } catch (err) {
      if (err instanceof YtDlpError && err.kind === "members_only") {
        this.logger.info(
          "Tier 1a detected members-only/paywalled video; skipping anonymous Tier 1b",
          { videoId: ctx.videoId, reason: err.message },
        );
        return { record: null, error: err, skipTier1b: true, sawMembersOnly: true };
      }
      this.logger.debug("Tier 1a fast IPv4 InnerTube skipped; falling through to yt-dlp -4", {
        videoId: ctx.videoId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { record: null, error: err, skipTier1b: false, sawMembersOnly: false };
    }
  }

  // ─── TIER 1b: Anonymous IPv4 yt-dlp (-4 + Deno + optional bgutil POT) ──────
  private async executeTier1bAnonymousYtDlp(
    ctx: EscalationLadderContext,
    prevSawMembersOnly: boolean,
  ): Promise<
    | { record: ResolvedVideoRecord }
    | { record: null; error: unknown; sawMembersOnly: boolean }
  > {
    let sawMembersOnly = prevSawMembersOnly;
    try {
      const ytInfo = await this.ytDlp.extractVideoInfo(ctx.videoId, { useAuth: false });
      const hints = await ctx.hintsPromise;
      const record = await this.buildResolvedFromYtDlp(ctx.videoId, ctx.origin, ytInfo, hints, 1);
      if (isRecordUsableForRequest(record, ctx.requireDashPair)) {
        this.metrics.tier1Hits++;
        return { record };
      }
      let error: Error;
      if (ytInfo.availability === "subscriber_only" || ytInfo.availability === "premium_only") {
        sawMembersOnly = true;
        error = new YtDlpError(
          "This video requires channel membership or purchase.",
          "members_only",
          "",
          null,
        );
      } else {
        error = new Error(
          ctx.requireDashPair
            ? "Tier 1 returned incomplete DASH formats (missing video or audio)"
            : "Tier 1 returned no direct playable video DASH/MP4 formats",
        );
      }
      this.logger.warn("Tier 1 returned incomplete playable formats; escalating", {
        videoId: ctx.videoId,
        requireDashPair: ctx.requireDashPair,
        adaptiveCount: record.adaptiveFormats.length,
      });
      return { record: null, error, sawMembersOnly };
    } catch (err) {
      if (err instanceof YtDlpError && err.kind === "members_only") {
        sawMembersOnly = true;
      }
      this.logger.info("Tier 1 extraction failed", {
        videoId: ctx.videoId,
        kind: err instanceof YtDlpError ? err.kind : "unknown",
        error: err instanceof Error ? err.message : String(err),
      });
      return { record: null, error: err, sawMembersOnly };
    }
  }

  // ─── TIER 2: Silent Auth Fallback (Dedicated Firefox profile, NO --mark-watched) ─
  private async executeTier2AuthFallback(
    ctx: EscalationLadderContext,
  ): Promise<
    | { record: ResolvedVideoRecord }
    | { record: null; error: unknown; threw: boolean }
  > {
    try {
      const ytInfo = await this.ytDlp.extractVideoInfo(ctx.videoId, { useAuth: true });
      const hints = await ctx.hintsPromise;
      const record = await this.buildResolvedFromYtDlp(ctx.videoId, ctx.origin, ytInfo, hints, 2);
      if (isRecordUsableForRequest(record, ctx.requireDashPair)) {
        this.metrics.tier2Hits++;
        this.logger.info("Tier 2 silent auth fallback succeeded", { videoId: ctx.videoId });
        return { record };
      }
      const error = new Error(
        ctx.requireDashPair
          ? "Tier 2 returned incomplete DASH formats (missing video or audio)"
          : "Tier 2 returned no direct playable video DASH/MP4 formats",
      );
      this.logger.warn("Tier 2 returned incomplete playable formats", {
        videoId: ctx.videoId,
        requireDashPair: ctx.requireDashPair,
        adaptiveCount: record.adaptiveFormats.length,
      });
      return { record: null, error, threw: false };
    } catch (err) {
      this.logger.info("Tier 2 silent auth fallback failed", {
        videoId: ctx.videoId,
        kind: err instanceof YtDlpError ? err.kind : "unknown",
        error: err instanceof Error ? err.message : String(err),
      });
      return { record: null, error: err, threw: true };
    }
  }

  // ─── TIER 3: Silent Ephemeral Buffer Fallback ──────────────────────────────
  // Short-circuit (do NOT run Tier 3 ephemeral disk buffering) when:
  // - Video is permanently unavailable (from either Tier 1 or Tier 2)
  // - Video is members-only / paywalled and Tier 2 was disabled or its extraction threw
  // - Tier 2 ran with signed-in cookies and still failed with auth_required
  // - Extraction timed out (from either Tier 1 or Tier 2)
  private async executeTier3EphemeralBuffer(
    ctx: EscalationLadderContext,
    prior: {
      maxTier: PlaybackTier;
      lastError: unknown;
      sawMembersOnly: boolean;
      tier2Attempted: boolean;
      tier2Threw: boolean;
    },
  ): Promise<{ record: ResolvedVideoRecord } | { record: null; error: unknown }> {
    const { maxTier, lastError, sawMembersOnly, tier2Attempted, tier2Threw } = prior;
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
          videoId: ctx.videoId,
          kind: lastError instanceof YtDlpError ? lastError.kind : "unknown",
          sawMembersOnly,
          tier2Attempted,
          tier2Threw,
        },
      );
      return { record: null, error: lastError };
    }

    if (
      maxTier >= 3 &&
      this.config.playback.ephemeralBuffer.enabled &&
      !this.diskWork.isStopped()
    ) {
      try {
        const hints = await ctx.hintsPromise;
        const record = await this.buildResolvedFromEphemeralBuffer(ctx.videoId, ctx.origin, hints);
        this.metrics.tier3Hits++;
        this.logger.info("Tier 3 silent ephemeral buffer fallback succeeded", {
          videoId: ctx.videoId,
        });
        return { record };
      } catch (err) {
        this.logger.debug("Tier 3 ephemeral buffer fallback failed", {
          videoId: ctx.videoId,
          error: err instanceof Error ? err.message : String(err),
        });
        return { record: null, error: err };
      }
    }

    return { record: null, error: lastError };
  }

  private tryFastInnertubeDirect(
    videoId: string,
    origin: string,
    hintsPromise: Promise<InnertubeMetaHints>,
  ): Promise<ResolvedVideoRecord | null> {
    return tryFastInnertubeDirect(videoId, origin, hintsPromise, {
      innertubeProvider: this.innertubeProvider,
      fetchRaw: this.fetchRaw,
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
        logger: this.logger,
      },
      filePath,
      mimeType,
      reserveKey,
      alreadyRegisteredSize,
    );
  }
}
