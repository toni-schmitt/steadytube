import type { TtlLruCache } from "../cache/memory-cache.ts";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import type { FetchLike } from "../net/ipv4-fetch.ts";
import { verifyRemoteDashRangeDigests } from "./container-probe.ts";
import { createEmptyInnertubeHints, type InnertubeMetaHints } from "./innertube-hints.ts";
import {
  isRecoveredTargetCompatible,
  matchesRemoteIdentity,
  matchesStrictHashes,
  type MidPlaybackRecoveryContext,
} from "./recovery-identity.ts";
import {
  computeRepresentationRev,
  type DashRangeIdentity,
  parseRangeBounds,
  type PlaybackMetrics,
  type PlaybackTier,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetRemote,
} from "./stream-target.ts";
import { findMatchingYtDlpFormatId } from "./ytdlp-formats.ts";
import {
  YtDlpError,
  type YtDlpFormat,
  type YtDlpRunner,
  type YtDlpVideoInfo,
} from "./ytdlp.ts";

export type YtDlpModeSelectorState =
  | { status: "unchecked"; selector?: string }
  | { status: "matched"; selector: string }
  | { status: "unmatched" };

export interface RemoteRecoveryOutcome {
  target: StreamTarget | null;
  anonSelector: YtDlpModeSelectorState;
  authSelector: YtDlpModeSelectorState;
  sawIncompatibleRefresh: boolean;
  timedOut: boolean;
}

export interface RemoteRecoveryState {
  remoteRecoveryInflight: Map<string, Promise<RemoteRecoveryOutcome>>;
  failedRemoteCooldownByKey: Map<string, { expiresAt: number; outcome: RemoteRecoveryOutcome }>;
  videoRefreshInflight: Map<string, Promise<ResolvedVideoRecord | null>>;
  ytDlpRefreshInflight: Map<
    string,
    Promise<{ record: ResolvedVideoRecord; rawFormats: YtDlpFormat[] }>
  >;
}

export function createRemoteRecoveryState(): RemoteRecoveryState {
  return {
    remoteRecoveryInflight: new Map<string, Promise<RemoteRecoveryOutcome>>(),
    failedRemoteCooldownByKey: new Map<
      string,
      { expiresAt: number; outcome: RemoteRecoveryOutcome }
    >(),
    videoRefreshInflight: new Map<string, Promise<ResolvedVideoRecord | null>>(),
    ytDlpRefreshInflight: new Map<
      string,
      Promise<{ record: ResolvedVideoRecord; rawFormats: YtDlpFormat[] }>
    >(),
  };
}

export interface RemoteRecoveryDeps extends RemoteRecoveryState {
  config: AppConfig;
  cache: TtlLruCache<string, ResolvedVideoRecord>;
  ytDlp: YtDlpRunner;
  fetchRaw: FetchLike;
  logger: Logger;
  metrics: PlaybackMetrics;
  tryFastInnertubeDirect: (
    videoId: string,
    origin: string,
    hintsPromise: Promise<InnertubeMetaHints>,
  ) => Promise<ResolvedVideoRecord | null>;
  fetchInnertubeHints: (videoId: string, origin: string) => Promise<InnertubeMetaHints>;
  buildResolvedFromYtDlp: (
    videoId: string,
    origin: string,
    ytInfo: YtDlpVideoInfo,
    hints: InnertubeMetaHints,
    tier: 1 | 2,
  ) => Promise<ResolvedVideoRecord>;
}

// `rec` is a refresh record built from InnerTube or yt-dlp, so it holds remote targets only.
function findByteCompatibleTarget(
  ctx: MidPlaybackRecoveryContext,
  rec: ResolvedVideoRecord,
): StreamTargetRemote | null {
  const exact = ctx.formatId ? rec.targetsByFid.get(ctx.formatId) : undefined;
  if (exact?.kind === "remote" && matchesRemoteIdentity(ctx, exact)) {
    return exact;
  }
  // Fallback by (itag, isDrc, exact clen, exact DASH ranges, lmt, xtags) across all tracks
  if (ctx.itag > 0 && ctx.failedTarget.clen > 0) {
    for (const candidate of rec.targetsByFid.values()) {
      if (
        candidate.kind === "remote" &&
        candidate.itag === ctx.itag &&
        Boolean(candidate.isDrc) === ctx.failedIsDrc &&
        matchesRemoteIdentity(ctx, candidate)
      ) {
        return candidate;
      }
    }
  }
  return null;
}

type DigestCheck = { verified: true; dashRanges?: DashRangeIdentity } | { verified: false };

/**
 * When `failedTarget` already has verified SHA-256 `initHash`/`indexHash` digests
 * (from initial probe or Shaka's first 206 fetch), NEVER copy them blindly onto a
 * candidate remote URL: verify the candidate's actual init/index bytes over IPv4 first!
 */
async function verifyRemoteCandidateDigests(
  ctx: MidPlaybackRecoveryContext,
  candidate: StreamTargetRemote,
  deps: RemoteRecoveryDeps,
): Promise<DigestCheck> {
  const expectedInitHash = ctx.failedTarget.dashRanges?.initHash;
  const expectedIndexHash = ctx.failedTarget.dashRanges?.indexHash;
  if (!expectedInitHash && !expectedIndexHash) {
    return { verified: true, dashRanges: candidate.dashRanges };
  }
  if (
    expectedInitHash &&
    candidate.dashRanges?.initHash &&
    candidate.dashRanges.initHash !== expectedInitHash
  ) {
    return { verified: false };
  }
  if (
    expectedIndexHash &&
    candidate.dashRanges?.indexHash &&
    candidate.dashRanges.indexHash !== expectedIndexHash
  ) {
    return { verified: false };
  }

  const needInitVerify = Boolean(expectedInitHash && !candidate.dashRanges?.initHash);
  const needIndexVerify = Boolean(expectedIndexHash && !candidate.dashRanges?.indexHash);
  if (!needInitVerify && !needIndexVerify) {
    return { verified: true, dashRanges: candidate.dashRanges };
  }

  const baseRanges = candidate.dashRanges ?? ctx.failedTarget.dashRanges;
  if (!baseRanges) return { verified: false };
  const initB = parseRangeBounds(baseRanges.init);
  const indexB = parseRangeBounds(baseRanges.index);
  if ((needInitVerify && !initB) || (needIndexVerify && !indexB)) {
    return { verified: false };
  }

  try {
    const verified = await verifyRemoteDashRangeDigests(
      candidate.url,
      {
        ...(needInitVerify && initB ? { initRange: initB, initHash: expectedInitHash } : {}),
        ...(needIndexVerify && indexB ? { indexRange: indexB, indexHash: expectedIndexHash } : {}),
        expectedTotal: ctx.failedTarget.clen > 0 ? ctx.failedTarget.clen : undefined,
      },
      deps.fetchRaw,
      candidate.httpHeaders,
    );
    if (!verified) {
      return { verified: false };
    }
    const finalInitHash = candidate.dashRanges?.initHash ?? verified.initHash;
    const finalIndexHash = candidate.dashRanges?.indexHash ?? verified.indexHash;
    return {
      verified: true,
      dashRanges: {
        init: baseRanges.init,
        index: baseRanges.index,
        ...(finalInitHash ? { initHash: finalInitHash } : {}),
        ...(finalIndexHash ? { indexHash: finalIndexHash } : {}),
      },
    };
  } catch {
    return { verified: false };
  }
}

function buildRecoveredRemoteTarget(
  ctx: MidPlaybackRecoveryContext,
  candidate: StreamTargetRemote,
  verifiedDashRanges: DashRangeIdentity | undefined,
): StreamTargetRemote {
  const mergedLmt = candidate.lmt && candidate.lmt !== "0" ? candidate.lmt : "0";
  const verifiedInitHash = verifiedDashRanges?.initHash || "";
  const verifiedIndexHash = verifiedDashRanges?.indexHash || "";
  // Preserve an existing hash-derived rev (`h:...`) after verifying all known init/index digests
  // (including when the issued rev came from initHash alone before indexHash was learned mid-playback).
  const matchesIssuedHashRev =
    Boolean(ctx.failedTarget.rev?.startsWith("h:")) &&
    Boolean(verifiedDashRanges) &&
    matchesStrictHashes(ctx, verifiedDashRanges) &&
    (computeRepresentationRev({ dashRanges: verifiedDashRanges }) === ctx.failedTarget.rev ||
      (verifiedInitHash.length > 0 &&
        computeRepresentationRev({
          dashRanges: {
            init: verifiedDashRanges!.init,
            index: verifiedDashRanges!.index,
            initHash: verifiedInitHash,
          },
        }) === ctx.failedTarget.rev) ||
      (verifiedIndexHash.length > 0 &&
        computeRepresentationRev({
          dashRanges: {
            init: verifiedDashRanges!.init,
            index: verifiedDashRanges!.index,
            indexHash: verifiedIndexHash,
          },
        }) === ctx.failedTarget.rev));
  const mergedRev = matchesIssuedHashRev
    ? ctx.failedTarget.rev!
    : computeRepresentationRev({
        lmt: mergedLmt,
        dashRanges: verifiedDashRanges,
      });
  return {
    ...candidate,
    formatId: ctx.cacheFormatId,
    // Not redundant: the identity check compares only positive lengths, so a candidate without a
    // length (0 or NaN) takes the failed target's, which may itself be -1 or NaN from yt-dlp's `filesize`.
    clen: candidate.clen || ctx.failedTarget.clen,
    dashRanges: verifiedDashRanges,
    lmt: mergedLmt,
    rev: mergedRev,
    xtags: candidate.xtags ?? null,
    ytDlpFormatId: candidate.ytDlpFormatId ?? ctx.failedTarget.ytDlpFormatId,
    isDrc: candidate.isDrc ?? ctx.failedIsDrc,
  };
}

// Returns null when the candidate failed the digest check or is not compatible once merged. Kept
// synchronous, with each step awaiting the digest check itself: an async tail would add a microtask
// before the publish on a path whose in-flight promises other requests share.
function publishVerifiedCandidate(
  ctx: MidPlaybackRecoveryContext,
  candidate: StreamTargetRemote,
  digestCheck: DigestCheck,
  freshRec: ResolvedVideoRecord,
  deps: RemoteRecoveryDeps,
  successMessage: string,
): StreamTargetRemote | null {
  if (!digestCheck.verified) return null;
  const merged = buildRecoveredRemoteTarget(ctx, candidate, digestCheck.dashRanges);
  if (!isRecoveredTargetCompatible(ctx, merged)) return null;
  // Publish only if the live cache still owns `failedTarget`
  const liveRec = deps.cache.get(ctx.videoId);
  if (liveRec && liveRec.targetsByFid.get(ctx.cacheFormatId) === ctx.failedTarget) {
    liveRec.targetsByFid.set(ctx.cacheFormatId, merged);
    if (freshRec.expiresAt > liveRec.expiresAt) {
      liveRec.expiresAt = freshRec.expiresAt;
    }
  }
  deps.logger.debug(successMessage, {
    videoId: ctx.videoId,
    formatId: ctx.cacheFormatId,
    recordGen: merged.recordGen,
    published: liveRec?.targetsByFid.get(ctx.cacheFormatId) === merged,
  });
  return merged;
}

function matchSelectorFromRawListing(
  ctx: MidPlaybackRecoveryContext,
  record: ResolvedVideoRecord,
  rawFormats: YtDlpFormat[],
): string | null {
  const rawSel = findMatchingYtDlpFormatId(rawFormats, {
    formatId: ctx.failedTarget.ytDlpFormatId ?? ctx.failedTarget.formatId,
    itag: ctx.failedTarget.itag,
    clen: ctx.failedTarget.clen,
    isDrc: ctx.failedTarget.isDrc,
    lmt: ctx.failedTarget.lmt,
    xtags: ctx.failedTarget.xtags,
  });
  if (!rawSel) return null;
  const builtForRaw = record.targetsByFid.get(rawSel);
  if (builtForRaw?.kind === "remote" && !matchesRemoteIdentity(ctx, builtForRaw)) {
    return null;
  }
  return rawSel;
}

function singleFlightRefresh(
  videoId: string,
  tier: PlaybackTier,
  fn: () => Promise<ResolvedVideoRecord | null>,
  deps: RemoteRecoveryDeps,
  variant = "default",
): Promise<ResolvedVideoRecord | null> {
  const key = `${videoId}:t${tier}:${variant}`;
  const existing = deps.videoRefreshInflight.get(key);
  if (existing) return existing;
  deps.metrics.totalRequests++;
  const p = fn().finally(() => {
    deps.videoRefreshInflight.delete(key);
  });
  deps.videoRefreshInflight.set(key, p);
  return p;
}

function singleFlightYtDlpRefresh(
  videoId: string,
  origin: string,
  tier: 1 | 2,
  variant: string,
  deps: RemoteRecoveryDeps,
): Promise<{ record: ResolvedVideoRecord; rawFormats: YtDlpFormat[] }> {
  const key = `${videoId}:t${tier}:${variant}`;
  const existing = deps.ytDlpRefreshInflight.get(key);
  if (existing) return existing;
  deps.metrics.totalRequests++;
  const p = (async () => {
    const hintsPromise = deps.fetchInnertubeHints(videoId, origin);
    const ytInfo = await deps.ytDlp.extractVideoInfo(videoId, { useAuth: tier === 2 });
    const hints = await hintsPromise;
    const record = await deps.buildResolvedFromYtDlp(videoId, origin, ytInfo, hints, tier);
    if (
      record.adaptiveFormats.some((f) => f.type.startsWith("video/")) ||
      (record.payload.formatStreams as unknown[]).length > 0
    ) {
      if (tier === 1) deps.metrics.tier1Hits++;
      else deps.metrics.tier2Hits++;
    }
    return { record, rawFormats: ytInfo.formats || [] };
  })().finally(() => {
    deps.ytDlpRefreshInflight.delete(key);
  });
  deps.ytDlpRefreshInflight.set(key, p);
  return p;
}

async function executeRemotePhase(
  ctx: MidPlaybackRecoveryContext,
  deps: RemoteRecoveryDeps,
): Promise<RemoteRecoveryOutcome> {
  deps.metrics.midPlaybackRecoveries++;
  const currentRec = deps.cache.get(ctx.videoId);
  const targetResolvedAt = ctx.failedTarget.resolvedAt || currentRec?.resolvedAt || 0;
  const ageMs = targetResolvedAt > 0 ? Date.now() - targetResolvedAt : Infinity;
  let anonSelector: YtDlpModeSelectorState =
    ctx.failedTarget.tier === 1 && ctx.failedTarget.ytDlpFormatId
      ? { status: "unchecked", selector: ctx.failedTarget.ytDlpFormatId }
      : { status: "unchecked" };
  let authSelector: YtDlpModeSelectorState =
    ctx.failedTarget.tier === 2 && ctx.failedTarget.ytDlpFormatId
      ? { status: "unchecked", selector: ctx.failedTarget.ytDlpFormatId }
      : { status: "unchecked" };
  let sawIncompatibleRefresh = false;
  let timedOut = false;
  let attemptedRemoteStep = false;

  const refreshGen = ctx.failedTarget.recordGen ?? 0;

  // Step 1a: Fast InnerTube refresh if Tier 1 came from InnerTube and is >20s old
  if (
    ctx.failedTarget.tier === 1 &&
    ctx.failedTarget.resolvedBy === "innertube" &&
    ageMs > 20_000
  ) {
    attemptedRemoteStep = true;
    try {
      // Only the fast InnerTube path: anonymous yt-dlp belongs to Step 1b, and running it here
      // too would make the player wait for the same extraction twice. No metadata lookup either:
      // recovery reads only the record's targets and expiry, which the hints do not change.
      const fresh = await singleFlightRefresh(
        ctx.videoId,
        1,
        async () => {
          const record = await deps.tryFastInnertubeDirect(
            ctx.videoId,
            ctx.origin,
            Promise.resolve(createEmptyInnertubeHints()),
          );
          if (record) deps.metrics.tier1Hits++;
          return record;
        },
        deps,
        `innertube:g${refreshGen}`,
      );
      if (!fresh) {
        throw new Error("No InnerTube client returned playable DASH video and audio");
      }
      const nextTarget = findByteCompatibleTarget(ctx, fresh);
      if (nextTarget) {
        if (nextTarget.url !== ctx.failedTarget.url) {
          const digestCheck = await verifyRemoteCandidateDigests(ctx, nextTarget, deps);
          const merged = publishVerifiedCandidate(
            ctx,
            nextTarget,
            digestCheck,
            fresh,
            deps,
            "Selected replacement target via Tier 1 fast refresh",
          );
          if (merged) {
            return { target: merged, anonSelector, authSelector, sawIncompatibleRefresh, timedOut };
          }
          sawIncompatibleRefresh = true;
        }
      } else {
        sawIncompatibleRefresh = true;
      }
    } catch (err) {
      deps.logger.info("Tier 1 fast refresh failed during mid-playback recovery", {
        videoId: ctx.videoId,
        formatId: ctx.cacheFormatId,
        kind: err instanceof YtDlpError ? err.kind : "unknown",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Step 1b: yt-dlp Tier 1 refresh if cached >20s or originated from fast InnerTube
  if (
    ctx.failedTarget.tier === 1 &&
    (ageMs > 20_000 || ctx.failedTarget.resolvedBy === "innertube")
  ) {
    attemptedRemoteStep = true;
    try {
      const { record: fresh, rawFormats } = await singleFlightYtDlpRefresh(
        ctx.videoId,
        ctx.origin,
        1,
        `ytdlp:g${refreshGen}`,
        deps,
      );
      const nextTarget = findByteCompatibleTarget(ctx, fresh);
      if (nextTarget) {
        if (nextTarget.ytDlpFormatId) {
          anonSelector = { status: "matched", selector: nextTarget.ytDlpFormatId };
        }
        if (nextTarget.url !== ctx.failedTarget.url) {
          const digestCheck = await verifyRemoteCandidateDigests(ctx, nextTarget, deps);
          const merged = publishVerifiedCandidate(
            ctx,
            nextTarget,
            digestCheck,
            fresh,
            deps,
            "Selected replacement target via Tier 1 yt-dlp refresh",
          );
          if (merged) {
            return { target: merged, anonSelector, authSelector, sawIncompatibleRefresh, timedOut };
          }
          sawIncompatibleRefresh = true;
        }
      } else {
        const rawMatchedSelector = matchSelectorFromRawListing(ctx, fresh, rawFormats);
        if (rawMatchedSelector) {
          anonSelector = { status: "matched", selector: rawMatchedSelector };
        } else {
          anonSelector = { status: "unmatched" };
          sawIncompatibleRefresh = true;
        }
      }
    } catch (err) {
      if (err instanceof YtDlpError && err.kind === "timeout") {
        timedOut = true;
      }
      deps.logger.info("Tier 1 yt-dlp refresh failed during mid-playback recovery", {
        videoId: ctx.videoId,
        formatId: ctx.cacheFormatId,
        kind: err instanceof YtDlpError ? err.kind : "unknown",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Step 2: Escalate silently to Tier 2 (Firefox cookies), OR refresh an older Tier 2 URL once
  if (
    !timedOut &&
    deps.config.playback.authFallback.enabled &&
    (ctx.failedTarget.tier < 2 || (ctx.failedTarget.tier === 2 && ageMs > 20_000))
  ) {
    attemptedRemoteStep = true;
    const isTier2Refresh = ctx.failedTarget.tier === 2;
    try {
      const { record: tier2Rec, rawFormats } = await singleFlightYtDlpRefresh(
        ctx.videoId,
        ctx.origin,
        2,
        `${isTier2Refresh ? "refresh" : "escalate"}:g${refreshGen}`,
        deps,
      );
      const nextTarget = findByteCompatibleTarget(ctx, tier2Rec);
      if (nextTarget) {
        if (nextTarget.ytDlpFormatId) {
          authSelector = { status: "matched", selector: nextTarget.ytDlpFormatId };
        }
        if (!isTier2Refresh || nextTarget.url !== ctx.failedTarget.url) {
          const digestCheck = await verifyRemoteCandidateDigests(ctx, nextTarget, deps);
          const merged = publishVerifiedCandidate(
            ctx,
            nextTarget,
            digestCheck,
            tier2Rec,
            deps,
            isTier2Refresh
              ? "Selected replacement target via Tier 2 refresh"
              : "Selected replacement target via Tier 2 escalation",
          );
          if (merged) {
            return { target: merged, anonSelector, authSelector, sawIncompatibleRefresh, timedOut };
          }
          sawIncompatibleRefresh = true;
        }
      } else {
        const rawMatchedSelector = matchSelectorFromRawListing(ctx, tier2Rec, rawFormats);
        if (rawMatchedSelector) {
          authSelector = { status: "matched", selector: rawMatchedSelector };
        } else {
          authSelector = { status: "unmatched" };
          sawIncompatibleRefresh = true;
        }
      }
    } catch (err) {
      if (err instanceof YtDlpError && err.kind === "timeout") {
        timedOut = true;
      }
      deps.logger.info(
        isTier2Refresh
          ? "Tier 2 refresh failed during mid-playback recovery"
          : "Tier 2 escalation failed during mid-playback recovery",
        {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
          kind: err instanceof YtDlpError ? err.kind : "unknown",
          error: err instanceof Error ? err.message : String(err),
        },
      );
    }
  }

  const negativeOutcome: RemoteRecoveryOutcome = {
    target: null,
    anonSelector,
    authSelector,
    sawIncompatibleRefresh,
    timedOut,
  };
  deps.logger.debug("No remote replacement target", {
    videoId: ctx.videoId,
    formatId: ctx.cacheFormatId,
    tier: ctx.failedTarget.tier,
    source: ctx.failedTarget.resolvedBy,
    ageMs,
    attemptedRemoteStep,
    sawIncompatibleRefresh,
    timedOut,
    anonymous: anonSelector.status,
    authenticated: authSelector.status,
  });
  if (attemptedRemoteStep) {
    if (deps.failedRemoteCooldownByKey.size >= 500) {
      const oldestKey = deps.failedRemoteCooldownByKey.keys().next().value;
      if (oldestKey !== undefined) deps.failedRemoteCooldownByKey.delete(oldestKey);
    }
    deps.failedRemoteCooldownByKey.set(ctx.inflightKey, {
      expiresAt: Date.now() + 30_000,
      outcome: negativeOutcome,
    });
  }
  return negativeOutcome;
}

// Phase 1: Shared remote refresh (Steps 1a, 1b, 2) — independent of caller byte offset so
// a far-seek caller never blocks a concurrent byte-0 caller from starting Tier 3!
export async function runRemotePhase(
  ctx: MidPlaybackRecoveryContext,
  deps: RemoteRecoveryDeps,
): Promise<RemoteRecoveryOutcome> {
  const cooled = deps.failedRemoteCooldownByKey.get(ctx.inflightKey);
  if (cooled) {
    if (Date.now() < cooled.expiresAt) {
      deps.logger.debug("Remote refresh on cooldown", {
        videoId: ctx.videoId, formatId: ctx.cacheFormatId, remainingMs: cooled.expiresAt - Date.now(),
      });
      return cooled.outcome;
    }
    deps.failedRemoteCooldownByKey.delete(ctx.inflightKey);
  }

  const existingRemote = deps.remoteRecoveryInflight.get(ctx.inflightKey);
  if (existingRemote) {
    deps.logger.debug("Joining remote refresh", { videoId: ctx.videoId, formatId: ctx.cacheFormatId });
    return existingRemote;
  }

  const remotePromise = executeRemotePhase(ctx, deps);

  deps.remoteRecoveryInflight.set(ctx.inflightKey, remotePromise);
  try {
    return await remotePromise;
  } finally {
    deps.remoteRecoveryInflight.delete(ctx.inflightKey);
  }
}
