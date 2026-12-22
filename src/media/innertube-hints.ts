import type { Semaphore } from "../cache/memory-cache.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import { mapYoutubeiVideoNode, normalizeAuthorThumbnails, textOf } from "../innertube/mappers.ts";
import type { Logger } from "../logger.ts";
import type { DashByteRanges } from "./container-probe.ts";
import type { CaptionTrackRef, ResolvedVideoRecord } from "./stream-target.ts";
import { withTimeoutNull } from "./with-timeout.ts";
import { extractUrlMeta, makeRangeKey, resolveAudioTrackMeta } from "./ytdlp-formats.ts";
import { isMembersOnlyOrPaywalledMessage } from "./ytdlp.ts";

export interface HintedRange extends DashByteRanges {
  clen?: number;
  isDrc?: boolean;
  lmt?: string;
}

export interface InnertubeMetaHints {
  rangesByKey: Map<string, HintedRange>;
  rangesByItag: Map<number, HintedRange>;
  colorByItag: Map<
    number,
    { primaries?: string; transferCharacteristics?: string; matrixCoefficients?: string }
  >;
  projectionByItag: Map<number, string>;
  authorThumbnails: Array<{ url: string; width: number; height: number }>;
  subCountText: string;
  genre: string;
  isFamilyFriendly: boolean;
  recommendedVideos: Array<Record<string, unknown>>;
  storyboards: ResolvedVideoRecord["storyboards"];
  captions: CaptionTrackRef[];
  title?: string;
  description?: string;
  author?: string;
  authorId?: string;
  verifiedAuthorId?: string;
  viewCount?: number;
  likeCount?: number;
  published?: number;
  durationSec?: number;
  isListed?: boolean;
}

/**
 * Inspect an InnerTube `playability_status` object and return a user-facing
 * reason if the video is gated behind channel membership or payment/purchase.
 * Returns `null` for playable videos or non-paywall / client-specific errors.
 */
export function extractInnertubeMembersOnlyReason(playability: unknown): string | null {
  if (!playability || typeof playability !== "object") return null;
  const ps = playability as Record<string, any>;
  const status = String(ps.status || "").toUpperCase();
  if (status === "OK") return null;

  const reasonParts: string[] = [];
  const pushText = (val: unknown) => {
    const s = textOf(val).trim();
    if (s) reasonParts.push(s);
  };

  pushText(ps.reason);
  pushText(ps.subreason);
  if (Array.isArray(ps.messages)) {
    for (const msg of ps.messages) {
      pushText(msg);
    }
  }

  const errorScreen = ps.error_screen;
  const errorScreenType =
    typeof errorScreen?.type === "string"
      ? errorScreen.type
      : typeof errorScreen?.constructor?.type === "string"
        ? errorScreen.constructor.type
        : "";
  const isYpcPaywallScreen =
    errorScreenType === "PlayerLegacyDesktopYpcOffer" ||
    errorScreenType === "PlayerLegacyDesktopYpcTrailer" ||
    errorScreenType === "YpcTrailer";

  if (errorScreen && typeof errorScreen === "object") {
    pushText(errorScreen.reason);
    pushText(errorScreen.subreason);
    if (!isYpcPaywallScreen) {
      pushText(errorScreen.title);
    }
    pushText(errorScreen.description);
    pushText(errorScreen.offer_headline);
    pushText(errorScreen.offer_description);
    pushText(errorScreen.video_message);
    pushText(errorScreen.offer_button_text);
    if (errorScreen.content && typeof errorScreen.content === "object") {
      pushText(errorScreen.content.title);
      pushText(errorScreen.content.description);
    }
  }

  const combined = reasonParts.join(" ").trim();
  const isExplicitPaywallStatus = status === "MEMBERS_ONLY" || status === "PURCHASE_REQUIRED";

  if (
    isExplicitPaywallStatus ||
    isYpcPaywallScreen ||
    (combined && isMembersOnlyOrPaywalledMessage(combined))
  ) {
    return (
      textOf(ps.reason).trim() ||
      textOf(errorScreen?.reason).trim() ||
      textOf(errorScreen?.subreason).trim() ||
      textOf(errorScreen?.content?.title).trim() ||
      textOf(errorScreen?.content?.description).trim() ||
      textOf(errorScreen?.offer_description).trim() ||
      textOf(errorScreen?.video_message).trim() ||
      textOf(errorScreen?.offer_headline).trim() ||
      (!isYpcPaywallScreen ? textOf(errorScreen?.title).trim() : "") ||
      textOf(errorScreen?.description).trim() ||
      "This video requires channel membership or purchase."
    );
  }

  return null;
}

export interface FetchInnertubeHintsDeps {
  hintsSemaphore: Semaphore;
  innertubeProvider: AnonymousInnertubeProvider;
  logger: Logger;
}

export function createEmptyInnertubeHints(): InnertubeMetaHints {
  return {
    rangesByKey: new Map(),
    rangesByItag: new Map(),
    colorByItag: new Map(),
    projectionByItag: new Map(),
    authorThumbnails: [],
    subCountText: "",
    genre: "",
    isFamilyFriendly: true,
    recommendedVideos: [],
    storyboards: [],
    captions: [],
  };
}

export async function fetchInnertubeHints(
  videoId: string,
  origin: string,
  deps: FetchInnertubeHintsDeps,
): Promise<InnertubeMetaHints> {
  const empty = createEmptyInnertubeHints();

  let releaseHintsPermit: () => void;
  try {
    releaseHintsPermit = await deps.hintsSemaphore.acquirePermit(2_000);
  } catch {
    deps.logger.debug("InnerTube hints queue busy", { videoId });
    return empty;
  }

  // A timeout stops the wait for the result, not the request, which keeps running upstream. Its
  // permit is held until it settles, or more requests would run than the semaphore allows.
  let unsettledRequest: Promise<unknown> | null = null;
  try {
    const client = await deps.innertubeProvider.getClient();
    const infoRequest = client.getInfo(videoId);
    const info = await withTimeoutNull(infoRequest, 6000);
    if (!info) {
      deps.logger.debug("InnerTube hints unavailable", { videoId, timeoutMs: 6000 });
      unsettledRequest = infoRequest;
      return empty;
    }

    let streaming = (info as any).streaming_data;
    const isPaywalledHint = Boolean(
      extractInnertubeMembersOnlyReason((info as any).playability_status),
    );
    if (
      !isPaywalledHint &&
      (!streaming || !Array.isArray(streaming.adaptive_formats) || streaming.adaptive_formats.length === 0) &&
      typeof (client as any).getBasicInfo === "function"
    ) {
      try {
        const basicRequest: Promise<any> = (client as any).getBasicInfo(videoId, { client: "ANDROID" });
        const basicAndroid: any = await withTimeoutNull(basicRequest, 3000);
        if (!basicAndroid) unsettledRequest = basicRequest;
        if (basicAndroid?.streaming_data?.adaptive_formats?.length) {
          streaming = basicAndroid.streaming_data;
        }
      } catch {
        // Non-fatal
      }
    }

    applyRangeHints(empty, streaming);
    applyMetadataAndRecommendedVideos(empty, info, videoId, origin);
    const missingDates = empty.recommendedVideos.filter(v => !v.liveNow && !v.isUpcoming && !v.published).length;
    if (missingDates) {
      deps.logger.debug("Recommended videos missing publish dates", {
        videoId, missingDates, recommendations: empty.recommendedVideos.length,
      });
    }
    empty.storyboards = mapInnertubeStoryboards(info);
    applyCaptions(empty, info);
  } catch (err) {
    deps.logger.debug("Anonymous InnerTube hints fetch skipped/failed (non-fatal)", {
      videoId,
      error: err instanceof Error ? err.message : String(err),
    });
  } finally {
    if (unsettledRequest) unsettledRequest.then(releaseHintsPermit, releaseHintsPermit);
    else releaseHintsPermit();
  }

  return empty;
}

/** Byte ranges, color info and projection per adaptive format. */
function applyRangeHints(hints: InnertubeMetaHints, streaming: any): void {
  if (streaming && Array.isArray(streaming.adaptive_formats)) {
    const conflictingRangeKeys = new Set<string>();
    const seenStdHintByItag = new Map<
      number,
      { sig: string; init: string; index: string; clen?: number; lmt?: string }
    >();
    const conflictingItags = new Set<number>();
    for (const fmt of streaming.adaptive_formats) {
      const itag = Number(fmt.itag);
      if (!itag) continue;

      if (fmt.init_range && fmt.index_range) {
        const initStart = Number(fmt.init_range.start);
        const initEnd = Number(fmt.init_range.end);
        const indexStart = Number(fmt.index_range.start);
        const indexEnd = Number(fmt.index_range.end);
        if (
          Number.isFinite(initStart) &&
          Number.isFinite(initEnd) &&
          Number.isFinite(indexStart) &&
          Number.isFinite(indexEnd)
        ) {
          const hintUrlMeta = extractUrlMeta(fmt.url, 0);
          const hintXtags =
            hintUrlMeta.xtags || (typeof fmt.xtags === "string" ? fmt.xtags : null);
          const hintMeta = resolveAudioTrackMeta({
            language: fmt.language,
            audioTrackId: fmt.audio_track?.id,
            audioTrackDisplayName: fmt.audio_track?.display_name,
            audioIsDefault: fmt.audio_track?.audio_is_default,
            xtags: hintXtags,
            isDrc: fmt.is_drc,
            isVb: fmt.is_vb,
            isDescriptive: fmt.is_descriptive,
            isDubbed: fmt.is_dubbed,
            isAutoDubbed: fmt.is_auto_dubbed,
            isSecondary: fmt.is_secondary,
            isOriginal: fmt.is_original,
          });
          const parsedHintLmt =
            fmt.last_modified_ms != null ? String(fmt.last_modified_ms).trim() : "";
          const urlHintLmt = hintUrlMeta.lmt && hintUrlMeta.lmt !== "0" ? hintUrlMeta.lmt : "";
          const hintLmt =
            parsedHintLmt && parsedHintLmt !== "0" ? parsedHintLmt : urlHintLmt || undefined;
          const rangeObj: HintedRange = {
            init: `${initStart}-${initEnd}`,
            index: `${indexStart}-${indexEnd}`,
            initStart,
            initEnd,
            indexStart,
            indexEnd,
            clen: Number(fmt.content_length) || hintUrlMeta.clen || undefined,
            isDrc: hintMeta.isDrc,
            ...(hintLmt ? { lmt: hintLmt } : {}),
          };
          const key = makeRangeKey(
            itag,
            hintMeta.isDrc,
            hintMeta.language,
            hintMeta.rangeVariant,
          );
          if (!conflictingRangeKeys.has(key)) {
            const prev = hints.rangesByKey.get(key);
            if (prev) {
              if (
                prev.init !== rangeObj.init ||
                prev.index !== rangeObj.index ||
                (prev.clen !== undefined &&
                  rangeObj.clen !== undefined &&
                  prev.clen !== rangeObj.clen) ||
                (prev.lmt && rangeObj.lmt && prev.lmt !== rangeObj.lmt)
              ) {
                hints.rangesByKey.delete(key);
                conflictingRangeKeys.add(key);
              } else {
                if (prev.clen === undefined && rangeObj.clen !== undefined) {
                  prev.clen = rangeObj.clen;
                }
                if (!prev.lmt && rangeObj.lmt) {
                  prev.lmt = rangeObj.lmt;
                }
              }
            } else {
              hints.rangesByKey.set(key, { ...rangeObj });
            }
          }
          if (!hintMeta.isDrc) {
            const sig = `${(hintMeta.language || "").toLowerCase()}:${hintMeta.rangeVariant || ""}:${hintMeta.audioTrackId || ""}`;
            if (!conflictingItags.has(itag)) {
              const prevItag = seenStdHintByItag.get(itag);
              if (prevItag) {
                if (
                  prevItag.sig !== sig ||
                  prevItag.init !== rangeObj.init ||
                  prevItag.index !== rangeObj.index ||
                  (prevItag.clen !== undefined &&
                    rangeObj.clen !== undefined &&
                    prevItag.clen !== rangeObj.clen) ||
                  (prevItag.lmt && rangeObj.lmt && prevItag.lmt !== rangeObj.lmt)
                ) {
                  hints.rangesByItag.delete(itag);
                  conflictingItags.add(itag);
                } else {
                  const existingItagRange = hints.rangesByItag.get(itag);
                  if (prevItag.clen === undefined && rangeObj.clen !== undefined) {
                    prevItag.clen = rangeObj.clen;
                    if (existingItagRange) existingItagRange.clen = rangeObj.clen;
                  }
                  if (!prevItag.lmt && rangeObj.lmt) {
                    prevItag.lmt = rangeObj.lmt;
                    if (existingItagRange) existingItagRange.lmt = rangeObj.lmt;
                  }
                }
              } else {
                seenStdHintByItag.set(itag, {
                  sig,
                  init: rangeObj.init,
                  index: rangeObj.index,
                  clen: rangeObj.clen,
                  lmt: rangeObj.lmt,
                });
                hints.rangesByItag.set(itag, { ...rangeObj });
              }
            }
          } else if (
            !hints.rangesByItag.has(itag) &&
            !seenStdHintByItag.has(itag) &&
            !conflictingItags.has(itag)
          ) {
            hints.rangesByItag.set(itag, { ...rangeObj });
          }
        }
      }

      if (fmt.color_info) {
        hints.colorByItag.set(itag, {
          primaries: fmt.color_info.primaries,
          transferCharacteristics: fmt.color_info.transfer_characteristics,
          matrixCoefficients: fmt.color_info.matrix_coefficients,
        });
      }

      if (fmt.projection_type) {
        hints.projectionByItag.set(itag, String(fmt.projection_type));
      }
    }
  }
}

function formatRecommendedPublished(unixSec: number): string | undefined {
  if (!Number.isFinite(unixSec) || unixSec <= 0) return undefined;
  const date = new Date(unixSec * 1000);
  if (Number.isNaN(date.getTime())) return undefined;
  return date.toISOString().replace(".000Z", "Z");
}

function applyMetadataAndRecommendedVideos(
  hints: InnertubeMetaHints,
  info: unknown,
  videoId: string,
  origin: string,
): void {
  const secondary = (info as any).secondary_info;
  const owner = secondary?.owner;
  const author = owner?.author;
  if (author?.is_verified === true || author?.is_verified_artist === true) {
    hints.verifiedAuthorId = author.id;
  }
  if (author?.thumbnails) {
    hints.authorThumbnails = normalizeAuthorThumbnails(author.thumbnails, origin);
  }
  if (owner?.subscriber_count) {
    hints.subCountText = textOf(owner.subscriber_count).replace(/\s*subscribers?$/i, "").trim();
  }

  const basic = (info as any).basic_info;
  const primary = (info as any).primary_info;
  if (basic?.category) hints.genre = String(basic.category);
  if (typeof basic?.is_family_safe === "boolean") {
    hints.isFamilyFriendly = basic.is_family_safe;
  }
  if (basic?.title) hints.title = String(basic.title);
  if (basic?.short_description) hints.description = String(basic.short_description);
  else if (secondary?.description) hints.description = textOf(secondary.description);
  if (basic?.author) hints.author = String(basic.author);
  if (basic?.channel_id) hints.authorId = String(basic.channel_id);
  if (typeof basic?.view_count === "number") hints.viewCount = basic.view_count;
  if (typeof basic?.like_count === "number") hints.likeCount = basic.like_count;
  if (typeof basic?.duration === "number") hints.durationSec = basic.duration;
  if (typeof basic?.is_unlisted === "boolean") hints.isListed = !basic.is_unlisted;
  if (primary?.published) {
    const pubText = textOf(primary.published);
    const parsedMs = Date.parse(pubText.replace(/^(Premiered|Streamed live on)\s+/i, ""));
    if (!Number.isNaN(parsedMs)) {
      hints.published = Math.floor(parsedMs / 1000);
    }
  }

  const watchNext: unknown[] = (info as any).watch_next_feed || [];
  for (const item of watchNext.slice(0, 20)) {
    const mapped = mapYoutubeiVideoNode(item, origin);
    if (mapped && mapped.videoId !== videoId) {
      // Invidious encodes recommendedVideos[].published as an RFC 3339 string (unlike the Unix
      // seconds used elsewhere), and FreeTube's watch view only converts strings via Date.parse().
      const published = !mapped.liveNow ? formatRecommendedPublished(mapped.published) : undefined;
      hints.recommendedVideos.push({
        videoId: mapped.videoId,
        title: mapped.title,
        videoThumbnails: mapped.videoThumbnails,
        author: mapped.author,
        authorId: mapped.authorId,
        authorUrl: mapped.authorUrl,
        lengthSeconds: mapped.lengthSeconds,
        viewCountText: mapped.viewCountText,
        viewCount: mapped.viewCount,
        ...(published !== undefined ? { published } : {}),
        publishedText: mapped.publishedText,
        liveNow: mapped.liveNow,
        isUpcoming: mapped.isUpcoming,
        ...(mapped.premiereTimestamp !== undefined
          ? { premiereTimestamp: mapped.premiereTimestamp }
          : {}),
      });
    }
  }
}

/** The storyboard boards of an InnerTube player response; empty when it lists none. */
export function mapInnertubeStoryboards(info: unknown): ResolvedVideoRecord["storyboards"] {
  const boards = (info as any)?.storyboards?.boards;
  if (!Array.isArray(boards)) return [];
  return boards.map((b: any) => ({
    template_url: String(b.template_url || ""),
    thumbnail_width: Number(b.thumbnail_width) || 160,
    thumbnail_height: Number(b.thumbnail_height) || 90,
    thumbnail_count: Number(b.thumbnail_count) || 0,
    interval: Number(b.interval) || 0,
    columns: Number(b.columns) || 5,
    rows: Number(b.rows) || 5,
  }));
}

function applyCaptions(hints: InnertubeMetaHints, info: unknown): void {
  const captionTracks = (info as any).captions?.caption_tracks;
  if (Array.isArray(captionTracks)) {
    for (const c of captionTracks) {
      if (!c?.base_url) continue;
      hints.captions.push({
        label: textOf(c.name) || String(c.language_code || "Unknown"),
        languageCode: String(c.language_code || "en"),
        url: String(c.base_url),
      });
    }
  }
}
