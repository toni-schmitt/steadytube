import type { DashByteRanges } from "../media/container-probe.ts";
import type { InvidiousComment } from "./invidious-types.ts";
import { parseRelativeTimeToUnixSec } from "./mapper-dates.ts";
import {
  descriptionToHtml,
  normalizeAuthorThumbnails,
  parseCompactNumber,
  rewriteImageToOrigin,
  textOf,
} from "./mapper-helpers.ts";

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
export {
  mapSearchResultNode,
  mapSearchResultsList,
} from "./search-results.ts";
export { buildStoryboardWebVtt } from "./storyboard-vtt.ts";
export { mapYoutubeiVideoNode } from "./video-card.ts";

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
