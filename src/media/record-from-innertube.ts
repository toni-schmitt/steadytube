import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import {
  type AdaptiveFormatOutput,
  buildProxyPlaybackUrl,
  inferAudioQuality,
  textOf,
} from "../innertube/mappers.ts";
import type { Logger } from "../logger.ts";
import {
  extractInnertubeMembersOnlyReason,
  type InnertubeMetaHints,
} from "./innertube-hints.ts";
import { assembleInvidiousVideoPayload } from "./invidious-payload.ts";
import {
  type CaptionTrackRef,
  computeRepresentationRev,
  type DashRangeIdentity,
  formatDashLayoutKey,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetRemote,
} from "./stream-target.ts";
import { withTimeoutNull } from "./with-timeout.ts";
import {
  applyDefaultAudioSelection,
  extractUrlMeta,
  resolveAudioTrackMeta,
  type ResolvedAudioTrackMeta,
} from "./ytdlp-formats.ts";
import { YtDlpError } from "./ytdlp.ts";

export interface TryFastInnertubeDirectDeps {
  innertubeProvider: AnonymousInnertubeProvider;
  logger: Logger;
  nextRecordGen: () => number;
}

export async function tryFastInnertubeDirect(
  videoId: string,
  origin: string,
  hintsPromise: Promise<InnertubeMetaHints>,
  deps: TryFastInnertubeDirectDeps,
): Promise<ResolvedVideoRecord | null> {
  const client: any = await deps.innertubeProvider.getClient();
  if (typeof client?.getBasicInfo !== "function") {
    return null;
  }

  let info: any = null;
  let usedClient = "";
  const startMs = Date.now();

  // Prefer VISIONOS first (no 60-second anonymous 403 cap; verified 206 across full multi-GB 4K60 VODs!),
  // falling back to ANDROID_VR / IOS only if VISIONOS is unavailable.
  for (const clientName of ["VISIONOS", "ANDROID_VR", "IOS"] as const) {
    try {
      const candidate: any = await withTimeoutNull(
        client.getBasicInfo(videoId, { client: clientName }),
        5000,
      );
      if (!candidate) continue;
      if (candidate.playability_status?.status !== "OK") {
        const membersOnlyReason = extractInnertubeMembersOnlyReason(candidate.playability_status);
        if (membersOnlyReason) {
          throw new YtDlpError(membersOnlyReason, "members_only", membersOnlyReason, null);
        }
        continue;
      }
      const af: any[] = candidate.streaming_data?.adaptive_formats || [];
      const usable = af.filter(
        (f: any) => f?.url && f?.init_range && f?.index_range && !f?.is_type_otf,
      );
      const hasV = usable.some((f: any) => f.has_video || String(f.mime_type || "").startsWith("video/"));
      const hasA = usable.some((f: any) => f.has_audio || String(f.mime_type || "").startsWith("audio/"));
      if (hasV && hasA) {
        info = candidate;
        usedClient = clientName;
        break;
      }
    } catch (err) {
      if (err instanceof YtDlpError && err.kind === "members_only") {
        throw err;
      }
      const membersOnlyReason = extractInnertubeMembersOnlyReason((err as any)?.info);
      if (membersOnlyReason) {
        throw new YtDlpError(membersOnlyReason, "members_only", membersOnlyReason, null);
      }
      continue;
    }
  }

  if (!info) return null;

  const hints = await hintsPromise;
  const basic = info.basic_info || {};
  const durationSec = Math.max(1, Math.round(Number(basic.duration || hints.durationSec || 0)));
  const targetsByFid = new Map<string, StreamTarget>();
  const targetsByItag = new Map<number, StreamTarget>();
  const adaptiveFormats: AdaptiveFormatOutput[] = [];
  const recordGen = deps.nextRecordGen();
  let earliestExpireSec = Math.floor(Date.now() / 1000) + 6 * 3600;

  const rawAdaptive: any[] = info.streaming_data?.adaptive_formats || [];
  const seenFids = new Set<string>();
  const fastAudioEntries: Array<{ out: AdaptiveFormatOutput; meta: ResolvedAudioTrackMeta }> = [];

  for (const fmt of rawAdaptive) {
    if (!fmt?.url || !fmt?.init_range || !fmt?.index_range || fmt?.is_type_otf) continue;
    const mimeType = String(fmt.mime_type || "");
    if (!mimeType.startsWith("video/") && !mimeType.startsWith("audio/")) continue;

    const itag = Number(fmt.itag) || 0;
    if (!itag) continue;

    const meta = extractUrlMeta(fmt.url, durationSec);
    const clen = Number(fmt.content_length) || meta.clen || 0;
    if (meta.expireSec < earliestExpireSec) earliestExpireSec = meta.expireSec;

    const fidParts = [String(itag)];
    if (fmt.is_drc) fidParts.push("drc");
    if (fmt.language) fidParts.push(String(fmt.language));
    if (fmt.audio_track?.id) fidParts.push(String(fmt.audio_track.id));
    let formatId = fidParts.join("-");
    if (seenFids.has(formatId)) {
      let suffix = seenFids.size;
      while (seenFids.has(`${formatId}-${suffix}`)) {
        suffix++;
      }
      formatId = `${formatId}-${suffix}`;
    }
    seenFids.add(formatId);

    const isVideo = mimeType.startsWith("video/");
    const baseContainer = mimeType.includes("webm") ? "webm" : "mp4";
    const codecMatch = /codecs="([^"]+)"/.exec(mimeType);
    const encoding = codecMatch ? codecMatch[1]! : "";
    const initStr = `${fmt.init_range.start}-${fmt.init_range.end}`;
    const indexStr = `${fmt.index_range.start}-${fmt.index_range.end}`;
    const dashRanges: DashRangeIdentity = { init: initStr, index: indexStr };
    const xtagsVal = meta.xtags || (typeof fmt.xtags === "string" ? fmt.xtags : null);
    const lmtVal = String(fmt.last_modified_ms || meta.lmt || "0");
    const revVal = computeRepresentationRev({ lmt: lmtVal, dashRanges });

    const proxyUrl = buildProxyPlaybackUrl({
      origin,
      videoId,
      formatId,
      itag,
      durSec: meta.durSec,
      expireSec: meta.expireSec,
      clen,
      layout: formatDashLayoutKey(dashRanges),
      rev: revVal,
      xtags: xtagsVal,
    });

    const out: AdaptiveFormatOutput = {
      index: indexStr,
      init: initStr,
      bitrate: String(Math.max(1000, Number(fmt.bitrate) || 128_000)),
      url: proxyUrl,
      itag: String(itag),
      type: mimeType,
      clen: String(clen),
      lmt: lmtVal,
      projectionType: String(fmt.projection_type || "RECTANGULAR"),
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
      out.qualityLabel = fmt.quality_label || (fps > 30 ? `${h}p${fps}` : `${h}p`);
      if (fmt.color_info) {
        out.colorInfo = {
          primaries: fmt.color_info.primaries,
          transferCharacteristics: fmt.color_info.transfer_characteristics,
          matrixCoefficients: fmt.color_info.matrix_coefficients,
        };
      }
    } else {
      out.audioQuality = String(fmt.audio_quality || inferAudioQuality(Number(fmt.bitrate) / 1000));
      out.audioSampleRate = String(fmt.audio_sample_rate || 48000);
      out.audioChannels = Number(fmt.audio_channels) || 2;
      const audioMeta = resolveAudioTrackMeta({
        language: fmt.language,
        audioTrackId: fmt.audio_track?.id,
        audioTrackDisplayName: fmt.audio_track?.display_name,
        audioIsDefault: fmt.audio_track?.audio_is_default,
        xtags: xtagsVal,
        isDrc: fmt.is_drc,
        isVb: fmt.is_vb,
        isDescriptive: fmt.is_descriptive,
        isDubbed: fmt.is_dubbed,
        isAutoDubbed: fmt.is_auto_dubbed,
        isSecondary: fmt.is_secondary,
        isOriginal: fmt.is_original,
      });
      if (audioMeta.language) out.language = audioMeta.language;
      if (audioMeta.audioTrackId) out.audioTrackId = audioMeta.audioTrackId;
      if (audioMeta.audioRoles) out.audioRoles = audioMeta.audioRoles;
      if (audioMeta.audioLabel) out.audioLabel = audioMeta.audioLabel;
      fastAudioEntries.push({ out, meta: audioMeta });
    }

    adaptiveFormats.push(out);

    const target: StreamTargetRemote = {
      kind: "remote",
      videoId,
      formatId,
      itag,
      url: String(fmt.url),
      mimeType: mimeType.split(";")[0]!.trim(),
      clen,
      dashRanges,
      lmt: lmtVal,
      rev: revVal,
      xtags: xtagsVal,
      httpHeaders: {},
      tier: 1,
      resolvedBy: "innertube",
      isDrc: Boolean(fmt.is_drc),
      recordGen,
      resolvedAt: Date.now(),
    };
    targetsByFid.set(formatId, target);
    if (!targetsByItag.has(itag) || !fmt.is_drc) {
      targetsByItag.set(itag, target);
    }
  }

  applyDefaultAudioSelection(fastAudioEntries);

  // Legacy muxed streams (e.g. itag 18) if present
  const formatStreams: Array<Record<string, unknown>> = [];
  for (const fmt of (info.streaming_data?.formats || []) as any[]) {
    if (!fmt?.url || !fmt?.width || !fmt?.height) continue;
    const itag = Number(fmt.itag) || 18;
    const mimeType = String(fmt.mime_type || 'video/mp4; codecs="avc1.42001E, mp4a.40.2"');
    const meta = extractUrlMeta(fmt.url, durationSec);
    const clen = Number(fmt.content_length) || meta.clen || 0;
    if (meta.expireSec < earliestExpireSec) earliestExpireSec = meta.expireSec;
    const formatId = String(itag);
    const lmtVal = String(fmt.last_modified_ms || meta.lmt || "0");
    const revVal = computeRepresentationRev({ lmt: lmtVal });
    const xtagsVal = meta.xtags || (typeof fmt.xtags === "string" ? fmt.xtags : null);

    const proxyUrl = buildProxyPlaybackUrl({
      origin,
      videoId,
      formatId,
      itag,
      durSec: meta.durSec,
      expireSec: meta.expireSec,
      clen,
      rev: revVal,
      xtags: xtagsVal,
    });

    formatStreams.push({
      url: proxyUrl,
      itag: String(itag),
      type: mimeType,
      quality: String(fmt.quality || "medium"),
      bitrate: String(Number(fmt.bitrate) || 500_000),
      fps: Math.round(Number(fmt.fps) || 30),
      container: mimeType.includes("webm") ? "webm" : "mp4",
      encoding: "avc1",
      resolution: `${fmt.height}p`,
      qualityLabel: String(fmt.quality_label || `${fmt.height}p`),
      size: `${fmt.width}x${fmt.height}`,
    });

    const target: StreamTargetRemote = {
      kind: "remote",
      videoId,
      formatId,
      itag,
      url: String(fmt.url),
      mimeType: mimeType.split(";")[0]!.trim(),
      clen,
      lmt: lmtVal,
      rev: revVal,
      xtags: xtagsVal,
      httpHeaders: {},
      tier: 1,
      resolvedBy: "innertube",
      isDrc: Boolean(fmt.is_drc),
      recordGen,
      resolvedAt: Date.now(),
    };
    targetsByFid.set(formatId, target);
    targetsByItag.set(itag, target);
  }

  // Merge captions from basic_info + hints
  const captions: CaptionTrackRef[] = [...hints.captions];
  const seenCap = new Set(captions.map((c) => `${c.languageCode}:${c.label}`));
  for (const c of (info.captions?.caption_tracks || []) as any[]) {
    if (!c?.base_url) continue;
    const label = textOf(c.name) || String(c.language_code || "Unknown");
    const lang = String(c.language_code || "en");
    const key = `${lang}:${label}`;
    if (!seenCap.has(key)) {
      seenCap.add(key);
      captions.push({ label, languageCode: lang, url: String(c.base_url) });
    }
  }

  // Merge storyboards if hints didn't have them
  let storyboards = hints.storyboards;
  if (storyboards.length === 0 && Array.isArray(info.storyboards?.boards)) {
    storyboards = info.storyboards.boards.map((b: any) => ({
      template_url: String(b.template_url || ""),
      thumbnail_width: Number(b.thumbnail_width) || 160,
      thumbnail_height: Number(b.thumbnail_height) || 90,
      thumbnail_count: Number(b.thumbnail_count) || 0,
      interval: Number(b.interval) || 0,
      columns: Number(b.columns) || 5,
      rows: Number(b.rows) || 5,
    }));
  }

  const payload = assembleInvidiousVideoPayload({
    videoId,
    origin,
    title: String(basic.title || hints.title || ""),
    description: String(hints.description || basic.short_description || ""),
    durationSec,
    author: String(basic.author || hints.author || ""),
    authorId: String(basic.channel_id || hints.authorId || ""),
    viewCount: Number(basic.view_count ?? hints.viewCount ?? 0),
    likeCount: Number(basic.like_count ?? hints.likeCount ?? 0),
    published: hints.published ?? Math.floor(Date.now() / 1000),
    subCountText: hints.subCountText,
    genre: String(basic.category || hints.genre || ""),
    isFamilyFriendly: basic.is_family_safe !== false && hints.isFamilyFriendly,
    isListed: hints.isListed ?? !basic.is_unlisted,
    hints,
    adaptiveFormats,
    formatStreams,
    captions,
  });

  deps.logger.info("Fast IPv4 InnerTube resolved video", {
    videoId,
    client: usedClient,
    adaptiveFormats: adaptiveFormats.length,
    elapsedMs: Date.now() - startMs,
  });

  return {
    videoId,
    origin,
    tier: 1,
    resolvedBy: "innertube",
    resolvedAt: Date.now(),
    expiresAt: earliestExpireSec * 1000,
    recordGen,
    payload,
    adaptiveFormats,
    durationSec,
    targetsByFid,
    targetsByItag,
    captions,
    storyboards,
  };
}
