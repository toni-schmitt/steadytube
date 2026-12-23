import crypto from "node:crypto";
import type { ProgressiveStreamSource } from "../cache/ephemeral-store.ts";
import type { TtlLruCache } from "../cache/memory-cache.ts";
import type { AdaptiveFormatOutput } from "../innertube/mappers.ts";
import { sha256Hex } from "./container-probe.ts";

export type PlaybackTier = 1 | 2 | 3;

/**
 * Maximum sequential catch-up distance (in bytes) we are willing to download
 * from byte 0 when starting a mid-playback Tier 3 progressive buffer.
 * Prevents burning hundreds of MB when a failure happens far into a long 4K VOD.
 */
export const MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES = 64 * 1024 * 1024; // 64 MiB

export interface DashRangeIdentity {
  init: string;
  index: string;
  /** Optional SHA-256 hex digest of the initRange bytes (captured on probe or first 206) */
  initHash?: string;
  /** Optional SHA-256 hex digest of the indexRange bytes (captured on probe or first 206) */
  indexHash?: string;
}

export type RequestedRangeInfo =
  | { kind: "offset"; start: number }
  | { kind: "indeterminate_suffix" }
  | { kind: "unsatisfiable" };

export interface StreamTargetRemote {
  kind: "remote";
  videoId: string;
  formatId: string;
  itag: number;
  url: string;
  mimeType: string;
  /** Strictly authoritative exact byte length (0 if unknown; NEVER populated from filesize_approx) */
  clen: number;
  /** Approximate size hint (e.g. yt-dlp filesize_approx) used only for bitrate/budget estimates */
  approxSize?: number;
  /** Exact DASH init/index byte ranges advertised in the manifest for this representation */
  dashRanges?: DashRangeIdentity;
  /** Upstream last-modified timestamp (lmt) if known, for representation stability verification */
  lmt?: string;
  /** Authoritative revision token embedded in issued playback URLs (lmt or init/index digest) */
  rev?: string | null;
  /** Upstream xtags (e.g. audio track / DRC tags) if present */
  xtags?: string | null;
  httpHeaders: Record<string, string>;
  tier: 1 | 2;
  resolvedBy: "innertube" | "ytdlp";
  /** Verified yt-dlp format_id selector (differs from InnerTube synthetic fid on multi-audio tracks) */
  ytDlpFormatId?: string;
  isDrc?: boolean;
  /** Monotonic generation of the ResolvedVideoRecord that produced this target */
  recordGen?: number;
  resolvedAt: number;
  stale?: boolean;
  /** Set when recovery found that its source no longer lists this representation, nor does another */
  gone?: boolean;
  tier3CooldownUntil?: number;
}

export interface StreamTargetLocal {
  kind: "local";
  videoId: string;
  formatId: string;
  itag: number;
  filePath: string;
  /** Exact EphemeralStore key backing this immutable representation file */
  storeKey?: string;
  mimeType: string;
  size: number;
  dashRanges?: DashRangeIdentity;
  rev?: string | null;
  xtags?: string | null;
  tier: 3;
}

export interface StreamTargetProgressive {
  kind: "progressive";
  videoId: string;
  formatId: string;
  itag: number;
  /** Exact EphemeralStore key backing this immutable representation stream */
  storeKey?: string;
  mimeType: string;
  size: number;
  dashRanges?: DashRangeIdentity;
  rev?: string | null;
  xtags?: string | null;
  /** Original remote target to restore/recover if this progressive stream fails */
  fallbackRemote?: StreamTargetRemote;
  tier: 3;
  source: ProgressiveStreamSource;
}

export type StreamTarget = StreamTargetRemote | StreamTargetLocal | StreamTargetProgressive;

export interface CaptionTrackRef {
  label: string;
  languageCode: string;
  url: string;
}

/** Where a remote format was listed: InnerTube, anonymous yt-dlp (Tier 1) or signed-in yt-dlp (Tier 2) */
export type FormatSource = "innertube" | "ytdlp:1" | "ytdlp:2";

export interface ResolvedVideoRecord {
  videoId: string;
  origin: string;
  tier: PlaybackTier;
  resolvedBy: "innertube" | "ytdlp" | "ephemeral";
  resolvedAt: number;
  expiresAt: number;
  /** Monotonic generation counter for this resolved record */
  recordGen?: number;
  /** Monotonic start sequence of the resolveVideo() producer that created this record */
  startedSeq?: number;
  /** Timestamp when the resolveVideo() producer started */
  startedAt?: number;
  /** Whether the resolveVideo() producer explicitly forced a refresh */
  producerForceRefresh?: boolean;
  /** Set when mid-playback recovery exhausts after observing an incompatible upstream layout */
  needsMetadataRefresh?: boolean;
  /** What other sources list for the video, asked at most once each; null when a lookup failed */
  otherSourceLookups?: Map<FormatSource, Promise<ResolvedVideoRecord | null>>;
  payload: Record<string, unknown>;
  adaptiveFormats: AdaptiveFormatOutput[];
  durationSec: number;
  targetsByFid: Map<string, StreamTarget>;
  captions: CaptionTrackRef[];
  storyboards: Array<{
    template_url: string;
    thumbnail_width: number;
    thumbnail_height: number;
    thumbnail_count: number;
    interval: number;
    columns: number;
    rows: number;
  }>;
}

export interface PlaybackMetrics {
  totalRequests: number;
  tier1Hits: number;
  tier2Hits: number;
  tier3Hits: number;
  midPlaybackRecoveries: number;
}

export function formatDashLayoutKey(ranges?: DashRangeIdentity | null): string | null {
  if (!ranges || !ranges.init || !ranges.index) return null;
  return `${ranges.init}_${ranges.index}`;
}

export function computeRepresentationRev(opts: {
  lmt?: string | null;
  dashRanges?: DashRangeIdentity | null;
}): string | null {
  if (opts.lmt && opts.lmt !== "0") {
    return opts.lmt;
  }
  const initHash = opts.dashRanges?.initHash || "";
  const indexHash = opts.dashRanges?.indexHash || "";
  if (initHash || indexHash) {
    const digest = sha256Hex(new TextEncoder().encode(`${initHash}:${indexHash}`)).slice(0, 16);
    return `h:${digest}`;
  }
  return null;
}

export function computeRepresentationStorageFormatId(
  cacheFormatId: string,
  identity: {
    clen: number;
    layout?: string | null;
    rev?: string | null;
    xtags?: string | null;
    initHash?: string;
    indexHash?: string;
  },
): string {
  const safeBase = cacheFormatId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 62) || "fmt";
  const canonical = JSON.stringify([
    cacheFormatId,
    identity.clen || 0,
    identity.layout || "",
    identity.rev || "",
    identity.xtags || "",
    identity.initHash || "",
    identity.indexHash || "",
  ]);
  const suffix = crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12);
  return `${safeBase}-r${suffix}`;
}

export interface ExpectedTargetIdentity {
  clen?: number;
  layout?: string | null;
  rev?: string | null;
  xtags?: string | null;
}

export function hasCompleteDashPair(adaptiveFormats: AdaptiveFormatOutput[]): boolean {
  let hasVideo = false;
  let hasAudio = false;
  for (const fmt of adaptiveFormats) {
    if (fmt.type.startsWith("video/")) hasVideo = true;
    else if (fmt.type.startsWith("audio/")) hasAudio = true;
    if (hasVideo && hasAudio) return true;
  }
  return false;
}

/**
 * Verify that a candidate StreamTarget matches the representation identity
 * (`layout` init/index ranges, authoritative exact `clen`, `rev`, and `xtags`) embedded
 * in an issued `/videoplayback` URL, preventing stale URLs from serving bytes
 * from a different DASH box layout, revision, or variant.
 */
export function doesTargetMatchRequestIdentity(
  target: StreamTarget,
  expected?: ExpectedTargetIdentity,
): boolean {
  return requestIdentityMismatch(target, expected) === null;
}

// Report the mismatched field without logging revision or track tokens.
export function requestIdentityMismatch(
  target: StreamTarget,
  expected?: ExpectedTargetIdentity,
): keyof ExpectedTargetIdentity | null {
  if (!expected) return null;
  if (expected.layout) {
    const actualLayout = formatDashLayoutKey(target.dashRanges);
    if (!actualLayout || actualLayout !== expected.layout) {
      return "layout";
    }
  }
  if (expected.clen && expected.clen > 0) {
    const exactSize = target.kind === "remote" ? target.clen : target.size;
    // Unknown length (0) must NEVER satisfy a URL issued with an exact clen
    if (exactSize !== expected.clen) {
      return "clen";
    }
  }
  if (expected.rev) {
    if (!target.rev || target.rev !== expected.rev) {
      return "rev";
    }
  }
  if (expected.xtags) {
    if (!target.xtags || target.xtags !== expected.xtags) {
      return "xtags";
    }
  }
  return null;
}

/**
 * Puts `target` into the cached record of its video, under its format id. With `expectedCurrent`,
 * only while the record still holds that target for the format, so a target from a newer
 * resolution is never overwritten.
 */
export function replaceStreamTargetInRecord(
  cache: TtlLruCache<string, ResolvedVideoRecord>,
  target: StreamTargetLocal | StreamTargetProgressive,
  expectedCurrent?: StreamTarget,
): void {
  const rec = cache.get(target.videoId);
  if (!rec) return;
  if (expectedCurrent && rec.targetsByFid.get(target.formatId) !== expectedCurrent) return;
  rec.targetsByFid.set(target.formatId, target);
}

/**
 * Look up a stream target in a resolved record while enforcing representation
 * identity compatibility (`fid`, `layout`, exact `clen`, `rev`, `xtags`). Synthetic cold Tier 3
 * IDs (`tier3-*`) NEVER fall back by `itag`, and other `fid` misses only fall
 * back by `itag` when a unique verified representation matches 1:1. A `fid` that names another
 * representation counts as a miss: yt-dlp numbers dubbed tracks by their position in a listing
 * (`251-0`, `251-1`, ...), so one more or less track shifts the ids of the others.
 */
export function findStreamTargetInRecord(
  rec: ResolvedVideoRecord,
  formatId: string,
  itag: number | null,
  expected?: ExpectedTargetIdentity,
): StreamTarget | null {
  const exact = rec.targetsByFid.get(formatId);
  if (exact && doesTargetMatchRequestIdentity(exact, expected)) return exact;
  if (formatId.startsWith("tier3-")) {
    return null;
  }
  if (!itag || itag <= 0 || !expected || !(expected.layout || (expected.clen && expected.clen > 0))) {
    return null;
  }
  const wantDrc = formatId.includes("drc");
  const matches: StreamTarget[] = [];
  for (const candidate of rec.targetsByFid.values()) {
    if (candidate.itag !== itag) continue;
    if (candidate.formatId.startsWith("tier3-")) continue;
    const candDrc =
      candidate.kind === "remote"
        ? Boolean(candidate.isDrc || candidate.formatId.includes("drc"))
        : candidate.formatId.includes("drc");
    if (candDrc !== wantDrc) continue;
    if (!doesTargetMatchRequestIdentity(candidate, expected)) continue;
    // If layout wasn't provided, require authoritative exact size equality for itag fallback
    if (!expected.layout) {
      const exactSize = candidate.kind === "remote" ? candidate.clen : candidate.size;
      if (!expected.clen || exactSize !== expected.clen) continue;
    }
    matches.push(candidate);
  }
  // Require unambiguous match (prevents colliding same-itag/same-layout multi-audio languages)
  return matches.length === 1 ? matches[0]! : null;
}

export function parseRangeBounds(rangeStr: string): { start: number; end: number } | null {
  const m = /^(\d+)-(\d+)$/.exec(rangeStr.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return null;
  return { start, end };
}
