import type { InvidiousComment } from "./invidious-types.ts";
import { parseRelativeTimeToUnixSec } from "./mapper-dates.ts";
import {
  descriptionToHtml,
  normalizeAuthorThumbnails,
  parseCompactNumber,
  rewriteImageToOrigin,
  textOf,
} from "./mapper-helpers.ts";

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
      creatorThumbnail: rewriteImageToOrigin(comment.creator_thumbnail_url, origin),
      // The heart tooltip is the only source of the name; the client requests English, where it reads "❤ by @handle".
      creatorName: /^❤ by (.+)$/u.exec(comment.heart_active_tooltip ?? "")?.[1] ?? "",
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
