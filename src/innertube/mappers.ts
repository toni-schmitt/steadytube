import type { DashByteRanges } from "../media/container-probe.ts";
import { mapYoutubeiChannelCard } from "./channel-mappers.ts";
import type {
  InvidiousComment,
  InvidiousSearchItem,
} from "./invidious-types.ts";
import { parseRelativeTimeToUnixSec } from "./mapper-dates.ts";
import {
  descriptionToHtml,
  normalizeAuthorThumbnails,
  parseCompactNumber,
  rewriteImageToOrigin,
  textOf,
} from "./mapper-helpers.ts";
import { mapYoutubeiPlaylistCard } from "./playlist-card.ts";
import { mapYoutubeiVideoNode } from "./video-card.ts";

export type { AdaptiveFormatOutput } from "../media/dash-manifest.ts";
export {
  buildMimeTypeFromYtDlp,
  buildProxyPlaybackUrl,
  buildStaticDashMpdXml,
  inferAudioQuality,
} from "../media/dash-manifest.ts";
export {
  mapChannelHeaderAndMeta,
  mapYoutubeiChannelCard,
} from "./channel-mappers.ts";
export type {
  InvidiousChannelCard,
  InvidiousComment,
  InvidiousPlaylistCard,
  InvidiousSearchItem,
  InvidiousThumbnail,
  InvidiousVideoCard,
} from "./invidious-types.ts";
export {
  parseRelativeTimeToUnixSec,
  parseScheduledTimeToUnixSec,
  parseUploadDateToUnixSec,
} from "./mapper-dates.ts";
export {
  CACHE_ORIGIN,
  buildVideoThumbnails,
  descriptionToHtml,
  escapeHtml,
  formatCompactCount,
  normalizeAuthorThumbnails,
  normalizeHttpsUrl,
  parseCompactNumber,
  parseDurationTextToSeconds,
  rebindThumbnailsOrigin,
  rebindUrlOrigin,
  rewriteImageToOrigin,
  textOf,
} from "./mapper-helpers.ts";
export { mapYoutubeiPlaylistCard } from "./playlist-card.ts";
export { buildStoryboardWebVtt } from "./storyboard-vtt.ts";
export { mapYoutubeiVideoNode } from "./video-card.ts";

export function mapSearchResultNode(node: unknown, origin: string): InvidiousSearchItem | null {
  if (!node || typeof node !== "object") return null;
  const obj = node as Record<string, any>;
  const t = String(obj.type || "");

  if (
    t === "Video" ||
    t === "CompactVideo" ||
    t === "GridVideo" ||
    t === "Movie" ||
    t === "ShortsLockupView" ||
    t === "ReelItem"
  ) {
    return mapYoutubeiVideoNode(obj, origin);
  }
  if (t === "Channel" || t === "CompactChannel" || t === "GridChannel") {
    return mapYoutubeiChannelCard(obj, origin);
  }
  if (t === "Playlist" || t === "GridPlaylist" || t === "CompactPlaylist" || t === "GridShow") {
    return mapYoutubeiPlaylistCard(obj, origin);
  }
  if (t === "LockupView") {
    const ct = String(obj.content_type || "");
    if (ct === "VIDEO" || ct === "MOVIE" || ct === "SHORT" || ct === "STATION") {
      return mapYoutubeiVideoNode(obj, origin);
    }
    if (ct === "CHANNEL") {
      return mapYoutubeiChannelCard(obj, origin);
    }
    if (["PLAYLIST", "PODCAST", "ALBUM", "COURSE", "SHOW"].includes(ct)) {
      return mapYoutubeiPlaylistCard(obj, origin);
    }
  }
  return null;
}

function searchItemRichness(item: InvidiousSearchItem): number {
  if (item.type === "video") {
    let score = 0;
    if (item.author) score += 2;
    if (item.authorId) score += 2;
    if (item.lengthSeconds > 0) score += 1;
    if (item.published > 0) score += 1;
    if (item.description) score += 1;
    if (item.viewCount > 0) score += 1;
    return score;
  }
  if (item.type === "channel") {
    let score = 0;
    if (item.author) score += 2;
    if (item.description) score += 1;
    if (item.subCount > 0) score += 1;
    return score;
  }
  return (item.author ? 2 : 0) + (item.videoCount > 0 ? 1 : 0);
}

/**
 * Map a page of YouTube search results.
 * When `flattenShortsShelves` is true (used for explicit `type=shorts` searches),
 * flattens `GridShelfView` / `ReelShelf` carousels so Shorts-filtered searches return items
 * without flooding normal (`type=all` / `type=video`) searches with Shorts shelves.
 */
export function mapSearchResultsList(
  nodes: unknown[] | undefined | null,
  origin: string,
  seenKeys?: Set<string>,
  options?: { flattenShortsShelves?: boolean },
): InvidiousSearchItem[] {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const flattenShortsShelves = Boolean(options?.flattenShortsShelves);
  const out: InvidiousSearchItem[] = [];
  const seen = seenKeys ?? new Set<string>();
  const pageIndexByKey = new Map<string, number>();

  const pushUnique = (mapped: InvidiousSearchItem | null) => {
    if (!mapped) return;
    const key =
      mapped.type === "video"
        ? `v:${mapped.videoId}`
        : mapped.type === "channel"
          ? `c:${mapped.authorId}`
          : `p:${mapped.playlistId}`;
    const existingIdx = pageIndexByKey.get(key);
    if (existingIdx !== undefined) {
      if (searchItemRichness(mapped) > searchItemRichness(out[existingIdx]!)) {
        out[existingIdx] = mapped;
      }
      return;
    }
    if (seen.has(key)) return;
    seen.add(key);
    pageIndexByKey.set(key, out.length);
    out.push(mapped);
  };

  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const obj = node as Record<string, any>;
    const t = String(obj.type || "");
    if (t === "GridShelfView" || t === "ReelShelf") {
      if (!flattenShortsShelves) continue;
      const children: unknown[] = Array.isArray(obj.contents)
        ? obj.contents
        : Array.isArray(obj.items)
          ? obj.items
          : [];
      for (const child of children) {
        pushUnique(mapSearchResultNode(child, origin));
      }
      continue;
    }
    pushUnique(mapSearchResultNode(obj, origin));
  }

  return out;
}

export function mapCommentThreadToInvidious(
  thread: Record<string, any>,
  origin: string,
  replyContinuationToken?: string,
): InvidiousComment | null {
  const comment = thread.comment || thread;
  if (!comment || typeof comment !== "object") return null;

  const commentId = String(comment.comment_id || comment.id || "");
  if (!commentId) return null;

  const authorObj = comment.author || {};
  const author = textOf(authorObj.name || comment.author_text || "");
  const authorId = String(authorObj.id || authorObj.endpoint?.payload?.browseId || "");
  const rawThumbs = authorObj.thumbnails || [];
  const authorThumbnails = normalizeAuthorThumbnails(rawThumbs, origin);
  const primaryThumb = authorThumbnails[1]?.url || authorThumbnails[0]?.url || "";

  const content = textOf(comment.content);
  const publishedText = textOf(comment.published_time || comment.published);
  const likeCount = parseCompactNumber(comment.like_count ?? comment.vote_count);
  const replyCount = parseCompactNumber(comment.reply_count ?? thread.replies?.reply_count ?? 0);

  const isPinned = Boolean(comment.is_pinned);
  const isOwner = Boolean(comment.author_is_channel_owner);
  const isHearted = Boolean(comment.is_hearted);
  const isMember = Boolean(comment.is_member);
  const memberIconUrl = comment.member_badge?.url
    ? rewriteImageToOrigin(String(comment.member_badge.url), origin)
    : undefined;

  const mapped: InvidiousComment = {
    author,
    authorThumbnails,
    authorThumbnail: primaryThumb,
    authorId,
    authorUrl: authorId ? `/channel/${authorId}` : "",
    isEdited: /\(edited\)/i.test(publishedText),
    isPinned,
    isSponsor: isMember,
    ...(memberIconUrl ? { sponsorIconUrl: memberIconUrl } : {}),
    content,
    contentHtml: descriptionToHtml(content),
    published: parseRelativeTimeToUnixSec(publishedText),
    publishedText,
    likeCount,
    commentId,
    authorIsChannelOwner: isOwner,
  };

  if (isHearted) {
    mapped.creatorHeart = {
      creatorThumbnail: "",
      creatorName: "",
    };
  }

  if (replyCount > 0 && replyContinuationToken) {
    mapped.replies = {
      replyCount,
      continuation: replyContinuationToken,
    };
  }

  return mapped;
}

export type { DashByteRanges };
