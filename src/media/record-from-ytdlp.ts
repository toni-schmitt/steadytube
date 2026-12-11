import type { Semaphore } from "../cache/memory-cache.ts";
import {
  type AdaptiveFormatOutput,
  buildMimeTypeFromYtDlp,
  buildProxyPlaybackUrl,
  formatCompactCount,
  inferAudioQuality,
  parseUploadDateToUnixSec,
} from "../innertube/mappers.ts";
import type { FetchLike } from "../net/ipv4-fetch.ts";
import { type DashByteRanges, probeRemoteDashRanges } from "./container-probe.ts";
import type { HintedRange, InnertubeMetaHints } from "./innertube-hints.ts";
import { assembleInvidiousVideoPayload, collectCaptions } from "./invidious-payload.ts";
import {
  computeRepresentationRev,
  type DashRangeIdentity,
  formatDashLayoutKey,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetRemote,
} from "./stream-target.ts";
import {
  applyDefaultAudioSelection,
  deduplicateYtDlpFormats,
  extractUrlMeta,
  isDirectDashFormat,
  isDirectMuxedFormat,
  isYtDlpFormatDrc,
  makeRangeKey,
  parseNumericItag,
  resolveAudioTrackMeta,
  type ResolvedAudioTrackMeta,
} from "./ytdlp-formats.ts";
import type { YtDlpVideoInfo } from "./ytdlp.ts";

export interface BuildResolvedFromYtDlpDeps {
  probeSemaphore: Semaphore;
  fetchRaw: FetchLike;
  nextRecordGen: () => number;
}

export async function buildResolvedFromYtDlp(
  videoId: string,
  origin: string,
  ytInfo: YtDlpVideoInfo,
  hints: InnertubeMetaHints,
  tier: 1 | 2,
  deps: BuildResolvedFromYtDlpDeps,
): Promise<ResolvedVideoRecord> {
  const durationSec = Math.max(1, Math.round(ytInfo.duration || 0));
  const allFormats = ytInfo.formats || [];
  const directDash = deduplicateYtDlpFormats(allFormats.filter(isDirectDashFormat));
  const directMuxed = deduplicateYtDlpFormats(allFormats.filter(isDirectMuxedFormat));

  const targetsByFid = new Map<string, StreamTarget>();
  const targetsByItag = new Map<number, StreamTarget>();
  const adaptiveFormats: AdaptiveFormatOutput[] = [];
  const recordGen = deps.nextRecordGen();
  let earliestExpireSec = Math.floor(Date.now() / 1000) + 6 * 3600;

  // Resolve DASH init/index ranges: prefer InnerTube hints, probe container header over IPv4
  // for missing formats within a bounded overall probing budget (15s) to prevent tail stalls.
  // The signal aborts probes still running at the deadline; bounding only the wait for a probe
  // slot would let a probe that starts just before it run on for its own request timeouts. It
  // aborts with an AbortError, not a TimeoutError: the IPv4 fetch counts a timeout against the
  // host's address, and a probe cut short by this budget says nothing about that address.
  const probeDeadline = Date.now() + 15_000;
  const probeDeadlineController = new AbortController();
  const probeDeadlineTimer = setTimeout(() => probeDeadlineController.abort(), 15_000);
  probeDeadlineTimer.unref?.();
  const rangeTasks = directDash.map(async (fmt) => {
    const itag = parseNumericItag(fmt.format_id, fmt.url);
    const isDrcFormat = fmt.format_id.includes("drc") || (fmt.format_note || "").includes("DRC");
    const mimeType = buildMimeTypeFromYtDlp(fmt);
    const isVideo = mimeType.startsWith("video/");

    const fmtMeta = extractUrlMeta(fmt.url, durationSec);
    const fmtClen = fmtMeta.clen || Number(fmt.filesize || 0);
    const audioMeta = isVideo
      ? null
      : resolveAudioTrackMeta({
          language: fmt.language,
          languagePreference: fmt.language_preference,
          formatId: fmt.format_id,
          formatNote: fmt.format_note,
          xtags: fmtMeta.xtags,
          isDrc: isDrcFormat,
        });
    const isDrc = audioMeta?.isDrc ?? isDrcFormat;
    const exactHint = hints.rangesByKey.get(
      makeRangeKey(itag, isDrc, audioMeta?.language, audioMeta?.rangeVariant),
    );
    const itagHint = hints.rangesByItag.get(itag);
    const hintMatchesLayout = (h: HintedRange | undefined): h is HintedRange => {
      if (!h) return false;
      if (h.isDrc !== undefined && h.isDrc !== isDrc) return false;
      if (h.clen && fmtClen > 0 && h.clen !== fmtClen) return false;
      if (h.lmt && fmtMeta.lmt !== "0" && h.lmt !== fmtMeta.lmt) return false;
      return true;
    };

    let ranges: DashByteRanges | null =
      (hintMatchesLayout(exactHint) ? exactHint : null) ||
      (!isDrc && !audioMeta?.language && !audioMeta?.rangeVariant && hintMatchesLayout(itagHint)
        ? itagHint
        : null);

    if (!ranges && fmt.url && Date.now() < probeDeadline) {
      const remainingMs = probeDeadline - Date.now();
      if (remainingMs > 500) {
        try {
          ranges = await deps.probeSemaphore.run(async () => {
            if (Date.now() >= probeDeadline) return null;
            try {
              return await probeRemoteDashRanges(
                fmt.url!,
                mimeType,
                deps.fetchRaw,
                fmt.http_headers,
                probeDeadlineController.signal,
              );
            } catch {
              return null;
            }
          }, remainingMs, probeDeadlineController.signal);
        } catch {
          ranges = null;
        }
      }
    }

    return { fmt, itag, mimeType, ranges, audioMeta };
  });

  const probedFormats = await Promise.all(rangeTasks);
  clearTimeout(probeDeadlineTimer);
  const ytdlpAudioEntries: Array<{ out: AdaptiveFormatOutput; meta: ResolvedAudioTrackMeta }> = [];

  for (const { fmt, itag, mimeType, ranges, audioMeta } of probedFormats) {
    if (!fmt.url || !ranges) continue;

    const meta = extractUrlMeta(fmt.url, durationSec);
    const exactClen = meta.clen || Number(fmt.filesize || 0);
    const approxSize = exactClen || Number(fmt.filesize_approx || 0);
    const dashRanges: DashRangeIdentity = {
      init: ranges.init,
      index: ranges.index,
      ...(ranges.initHash ? { initHash: ranges.initHash } : {}),
      ...(ranges.indexHash ? { indexHash: ranges.indexHash } : {}),
    };
    if (meta.expireSec < earliestExpireSec) {
      earliestExpireSec = meta.expireSec;
    }

    const revVal = computeRepresentationRev({ lmt: meta.lmt, dashRanges });

    const proxyUrl = buildProxyPlaybackUrl({
      origin,
      videoId,
      formatId: fmt.format_id,
      itag,
      durSec: meta.durSec,
      expireSec: meta.expireSec,
      clen: exactClen,
      layout: formatDashLayoutKey(dashRanges),
      rev: revVal,
      xtags: meta.xtags,
    });

    const isVideo = mimeType.startsWith("video/");
    const bitrateBps = Math.max(
      1000,
      Math.round((fmt.tbr || fmt.vbr || fmt.abr || (approxSize > 0 ? (approxSize * 8) / (durationSec * 1000) : 128)) * 1000),
    );
    const baseContainer = mimeType.includes("webm") ? "webm" : "mp4";
    const encoding = isVideo ? (fmt.vcodec || "") : (fmt.acodec || "");

    const out: AdaptiveFormatOutput = {
      index: ranges.index,
      init: ranges.init,
      bitrate: String(bitrateBps),
      url: proxyUrl,
      itag: String(itag),
      type: mimeType,
      // Keep filesize_approx strictly out of authoritative clen ("0" when exact length is unknown)
      clen: String(exactClen),
      lmt: meta.lmt,
      projectionType: hints.projectionByItag.get(itag) || "RECTANGULAR",
      container: baseContainer,
      encoding,
    };

    if (isVideo) {
      const w = Number(fmt.width) || 0;
      const h = Number(fmt.height) || 0;
      const fps = Math.round(Number(fmt.fps) || 30);
      if (w <= 0 || h <= 0) continue;
      out.size = `${w}x${h}`;
      out.fps = fps;
      out.resolution = `${h}p`;
      out.qualityLabel = fps > 30 ? `${h}p${fps}` : `${h}p`;
      const colorInfo = hints.colorByItag.get(itag);
      if (colorInfo) out.colorInfo = colorInfo;
    } else {
      out.audioQuality = inferAudioQuality(fmt.abr || fmt.tbr, fmt.format_note);
      out.audioSampleRate = String(fmt.asr || 48000);
      out.audioChannels = Number(fmt.audio_channels) || 2;
      if (audioMeta?.language) out.language = audioMeta.language;
      if (audioMeta?.audioTrackId) out.audioTrackId = audioMeta.audioTrackId;
      if (audioMeta?.audioRoles) out.audioRoles = audioMeta.audioRoles;
      if (audioMeta?.audioLabel) out.audioLabel = audioMeta.audioLabel;
      if (audioMeta) ytdlpAudioEntries.push({ out, meta: audioMeta });
    }

    adaptiveFormats.push(out);

    const target: StreamTargetRemote = {
      kind: "remote",
      videoId,
      formatId: fmt.format_id,
      itag,
      url: fmt.url,
      mimeType: mimeType.split(";")[0]!.trim(),
      clen: exactClen,
      approxSize: approxSize > 0 ? approxSize : undefined,
      dashRanges,
      lmt: meta.lmt,
      rev: revVal,
      xtags: meta.xtags,
      httpHeaders: fmt.http_headers || {},
      tier,
      resolvedBy: "ytdlp",
      ytDlpFormatId: fmt.format_id,
      isDrc: isYtDlpFormatDrc(fmt),
      recordGen,
      resolvedAt: Date.now(),
    };
    targetsByFid.set(fmt.format_id, target);
    if (itag > 0 && (!targetsByItag.has(itag) || !fmt.format_id.includes("drc"))) {
      targetsByItag.set(itag, target);
    }
  }

  applyDefaultAudioSelection(ytdlpAudioEntries);

  // Legacy muxed streams (e.g. itag 18)
  const formatStreams: Array<Record<string, unknown>> = [];
  for (const fmt of directMuxed) {
    if (!fmt.url || !fmt.width || !fmt.height) continue;
    const itag = parseNumericItag(fmt.format_id, fmt.url);
    const mimeType = buildMimeTypeFromYtDlp(fmt);
    const meta = extractUrlMeta(fmt.url, durationSec);
    const exactClen = meta.clen || Number(fmt.filesize || 0);
    const approxSize = exactClen || Number(fmt.filesize_approx || 0);
    if (meta.expireSec < earliestExpireSec) {
      earliestExpireSec = meta.expireSec;
    }
    const revVal = computeRepresentationRev({ lmt: meta.lmt });
    const proxyUrl = buildProxyPlaybackUrl({
      origin,
      videoId,
      formatId: fmt.format_id,
      itag,
      durSec: meta.durSec,
      expireSec: meta.expireSec,
      clen: exactClen,
      rev: revVal,
      xtags: meta.xtags,
    });

    const fps = Math.round(Number(fmt.fps) || 30);
    formatStreams.push({
      url: proxyUrl,
      itag: String(itag),
      type: mimeType,
      quality: "medium",
      bitrate: String(Math.round((fmt.tbr || 500) * 1000)),
      fps,
      container: fmt.ext || "mp4",
      encoding: fmt.vcodec || "avc1",
      resolution: `${fmt.height}p`,
      qualityLabel: `${fmt.height}p`,
      size: `${fmt.width}x${fmt.height}`,
    });

    const target: StreamTargetRemote = {
      kind: "remote",
      videoId,
      formatId: fmt.format_id,
      itag,
      url: fmt.url,
      mimeType: mimeType.split(";")[0]!.trim(),
      clen: exactClen,
      approxSize: approxSize > 0 ? approxSize : undefined,
      lmt: meta.lmt,
      rev: revVal,
      xtags: meta.xtags,
      httpHeaders: fmt.http_headers || {},
      tier,
      resolvedBy: "ytdlp",
      ytDlpFormatId: fmt.format_id,
      isDrc: isYtDlpFormatDrc(fmt),
      recordGen,
      resolvedAt: Date.now(),
    };
    targetsByFid.set(fmt.format_id, target);
    if (itag > 0) targetsByItag.set(itag, target);
  }

  // Captions: merge yt-dlp subtitles with InnerTube captions
  const captions = collectCaptions(ytInfo, hints);

  const payload = assembleInvidiousVideoPayload({
    videoId,
    origin,
    title: ytInfo.title || "",
    description: ytInfo.description || "",
    durationSec,
    author: ytInfo.channel || ytInfo.uploader || "",
    authorId: ytInfo.channel_id || "",
    viewCount: Number(ytInfo.view_count) || 0,
    likeCount: Number(ytInfo.like_count) || 0,
    published: parseUploadDateToUnixSec(ytInfo.upload_date, ytInfo.timestamp),
    subCountText:
      hints.subCountText ||
      (ytInfo.channel_follower_count ? formatCompactCount(ytInfo.channel_follower_count) : ""),
    genre: ytInfo.categories?.[0] || hints.genre || "",
    isFamilyFriendly: (ytInfo.age_limit ?? 0) < 18 && hints.isFamilyFriendly,
    isListed: ytInfo.availability !== "unlisted",
    hints,
    adaptiveFormats,
    formatStreams,
    captions,
  });

  return {
    videoId,
    origin,
    tier,
    resolvedBy: "ytdlp",
    resolvedAt: Date.now(),
    expiresAt: earliestExpireSec * 1000,
    recordGen,
    payload,
    adaptiveFormats,
    durationSec,
    targetsByFid,
    targetsByItag,
    captions,
    storyboards: hints.storyboards,
  };
}
