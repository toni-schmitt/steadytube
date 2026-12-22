import {
  type AdaptiveFormatOutput,
  buildVideoThumbnails,
  descriptionToHtml,
  normalizeAuthorThumbnails,
} from "../innertube/mappers.ts";
import type { InnertubeMetaHints } from "./innertube-hints.ts";
import type { CaptionTrackRef } from "./stream-target.ts";
import type { YtDlpVideoInfo } from "./ytdlp.ts";

export function collectCaptions(ytInfo: YtDlpVideoInfo, hints: InnertubeMetaHints): CaptionTrackRef[] {
  const out: CaptionTrackRef[] = [];
  const seen = new Set<string>();

  const addFromMap = (map: Record<string, Array<{ ext?: string; url?: string; name?: string }>> | undefined, isAuto: boolean) => {
    if (!map) return;
    for (const [lang, tracks] of Object.entries(map)) {
      if (!Array.isArray(tracks)) continue;
      // The captions route serves every track as text/vtt, so a language without a WebVTT
      // entry (such as yt-dlp's live_chat JSON) is left out.
      const vtt = tracks.find((t) => t.ext === "vtt" && t.url);
      if (!vtt?.url) continue;
      const label = vtt.name || (isAuto ? `${lang} (auto-generated)` : lang);
      const key = `${lang}:${label}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ label, languageCode: lang, url: vtt.url });
    }
  };

  // Prefer manual subtitles first, then InnerTube tracks
  addFromMap(ytInfo.subtitles, false);
  for (const c of hints.captions) {
    const key = `${c.languageCode}:${c.label}`;
    if (!seen.has(key)) {
      seen.add(key);
      out.push(c);
    }
  }
  // Limit auto-generated captions to common original/English tracks if none present
  if (out.length === 0 && ytInfo.automatic_captions) {
    const subset: Record<string, Array<{ ext?: string; url?: string; name?: string }>> = {};
    for (const lang of ["en", "en-orig", "de", "es", "fr", "ja"]) {
      if (ytInfo.automatic_captions[lang]) {
        subset[lang] = ytInfo.automatic_captions[lang]!;
      }
    }
    addFromMap(subset, true);
  }

  return out;
}

export function assembleInvidiousVideoPayload(input: {
  videoId: string;
  origin: string;
  title: string;
  description: string;
  durationSec: number;
  author: string;
  authorId: string;
  ytDlpVerifiedChannelId?: string;
  viewCount: number;
  likeCount: number;
  published: number;
  subCountText: string;
  genre: string;
  isFamilyFriendly: boolean;
  isListed: boolean;
  hints: InnertubeMetaHints;
  adaptiveFormats: AdaptiveFormatOutput[];
  formatStreams: Array<Record<string, unknown>>;
  captions: CaptionTrackRef[];
}): Record<string, unknown> {
  const authorThumbnails =
    input.hints.authorThumbnails.length >= 4
      ? input.hints.authorThumbnails
      : normalizeAuthorThumbnails([], input.origin);

  return {
    type: "video",
    title: input.title,
    videoId: input.videoId,
    videoThumbnails: buildVideoThumbnails(input.videoId, input.origin),
    storyboards: [],
    description: input.description,
    descriptionHtml: descriptionToHtml(input.description),
    published: input.published,
    publishedText: "",
    keywords: [],
    viewCount: input.viewCount,
    likeCount: input.likeCount,
    dislikeCount: 0,
    paid: false,
    premium: false,
    isFamilyFriendly: input.isFamilyFriendly,
    allowedRegions: [],
    genre: input.genre,
    genreUrl: "",
    author: input.author,
    authorId: input.authorId,
    authorUrl: input.authorId ? `/channel/${input.authorId}` : "",
    authorVerified:
      Boolean(input.authorId) &&
      (input.authorId === input.hints.verifiedAuthorId || input.authorId === input.ytDlpVerifiedChannelId),
    authorThumbnails,
    subCountText: input.subCountText,
    lengthSeconds: input.durationSec,
    allowRatings: true,
    rating: 0,
    isListed: input.isListed,
    liveNow: false,
    isPostLiveDvr: false,
    isUpcoming: false,
    dashUrl: `${input.origin}/api/manifest/dash/id/${encodeURIComponent(input.videoId)}`,
    adaptiveFormats: input.adaptiveFormats,
    formatStreams: input.formatStreams,
    captions: input.captions.map((c) => ({
      label: c.label,
      language_code: c.languageCode,
      url: `/api/v1/captions/${encodeURIComponent(input.videoId)}?label=${encodeURIComponent(c.label)}&lang=${encodeURIComponent(c.languageCode)}`,
    })),
    recommendedVideos: input.hints.recommendedVideos,
  };
}
