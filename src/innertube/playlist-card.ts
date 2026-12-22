import type { InvidiousPlaylistCard } from "./invidious-types.ts";
import {
  buildVideoThumbnails,
  extractBrowseId,
  firstDisplayText,
  parseCompactNumber,
  parseDurationTextToSeconds,
  rewriteImageToOrigin,
  textOf,
} from "./mapper-helpers.ts";

export const LOCKUP_PLAYLIST_CONTENT_TYPES: ReadonlySet<string> = new Set(["PLAYLIST", "PODCAST", "ALBUM", "COURSE", "SHOW"]);

type PlaylistAuthor = Pick<InvidiousPlaylistCard, "author" | "authorId">;

function lockupPlaylistAuthor(node: Record<string, any>, channel?: PlaylistAuthor): PlaylistAuthor {
  const rows = node.metadata?.metadata?.metadata_rows;
  const firstRow = rows?.[0]?.metadata_parts;
  const parts: any[] = Array.isArray(firstRow) ? firstRow : [];
  const stack = parts.find((part) => part?.avatar_stack)?.avatar_stack;
  const avatarId = [stack?.text, stack, node.metadata?.image].map(extractBrowseId).find((id) => id.startsWith("UC"));
  const avatarName = firstDisplayText(stack?.text);
  if (avatarName) return { author: avatarName, authorId: avatarId || "" };

  // Channel tabs link the localized type label to the channel itself. Search puts the
  // creator before that label, and both links can point to the same channel.
  for (const part of parts) {
    const authorId = extractBrowseId(part?.text);
    if (!authorId.startsWith("UC") || authorId === channel?.authorId) continue;
    const author = firstDisplayText(part.text);
    if (author) return { author, authorId };
  }

  // On channel tabs, plain text above a playlist action can be an update or episode title.
  const hasPlaylistAction = channel && Array.isArray(rows) && rows.slice(1).some((row) =>
    Array.isArray(row?.metadata_parts) &&
    row.metadata_parts.some((part: any) => extractBrowseId(part?.text).startsWith("VL")),
  );
  const text = parts[0]?.text;
  const author = firstDisplayText(text);
  if (author && !extractBrowseId(text) && !text?.endpoint && !hasPlaylistAction) {
    return { author, authorId: avatarId || (author === channel?.author ? channel.authorId : "") };
  }
  return channel || { author: "", authorId: avatarId || "" };
}

export function mapYoutubeiPlaylistCard(
  rawNode: unknown,
  origin: string,
  fallbackChannel?: PlaylistAuthor,
): InvidiousPlaylistCard | null {
  if (!rawNode || typeof rawNode !== "object") return null;
  const node = rawNode as Record<string, any>;
  const nodeType = String(node.type || "");

  if (nodeType === "LockupView") {
    if (node.content_type && !LOCKUP_PLAYLIST_CONTENT_TYPES.has(node.content_type)) return null;
    const playlistId = String(node.content_id || "");
    if (!playlistId) return null;
    const title = textOf(node.metadata?.title);
    const { author, authorId } = lockupPlaylistAuthor(node, fallbackChannel);

    const rawThumb =
      node.content_image?.primary_thumbnail?.image?.[0]?.url ||
      node.content_image?.image?.[0]?.url ||
      "";
    let videoCount = 0;
    const overlays: any[] =
      node.content_image?.primary_thumbnail?.overlays || node.content_image?.overlays || [];
    for (const ov of overlays) {
      for (const b of ov?.badges || []) {
        const count = parseCompactNumber(b?.text);
        if (count > 0) {
          videoCount = count;
          break;
        }
      }
    }

    return {
      type: "playlist",
      title,
      playlistId,
      playlistThumbnail: rawThumb ? rewriteImageToOrigin(rawThumb, origin) : "",
      author,
      authorId,
      authorUrl: authorId ? `/channel/${authorId}` : "",
      authorVerified: false,
      videoCount,
      videos: [],
    };
  }

  let playlistId = String(
    node.id || node.playlist_id || node.endpoint?.payload?.playlistId || "",
  );
  if (!playlistId) {
    const browseId = String(node.endpoint?.payload?.browseId || "");
    if (browseId.startsWith("VL") && browseId.length > 2) {
      playlistId = browseId.slice(2);
    } else if (/^(?:PL|OL|RD|UU|LL|WL|FL|EL)/i.test(browseId)) {
      playlistId = browseId;
    }
  }
  if (!playlistId) {
    const epUrl = String(node.endpoint?.metadata?.url || node.endpoint?.payload?.url || "");
    const showMatch = /\/show\/VL([^/?#]+)/.exec(epUrl);
    if (showMatch?.[1]) {
      playlistId = showMatch[1];
    } else {
      const listMatch = /[?&]list=([^&#]+)/.exec(epUrl);
      if (listMatch?.[1]) playlistId = listMatch[1];
    }
  }
  if (!playlistId) return null;
  const title = textOf(node.title);
  const author =
    firstDisplayText(node.author?.name, node.long_byline_text, node.author) ||
    fallbackChannel?.author ||
    "";
  const authorId = String(
    node.author?.id ||
      node.author?.endpoint?.payload?.browseId ||
      extractBrowseId(node.long_byline_text) ||
      fallbackChannel?.authorId ||
      "",
  );
  const rawThumb =
    (Array.isArray(node.thumbnails) && node.thumbnails[0]?.url) ||
    (Array.isArray(node.thumbnail_renderer?.thumbnail) && node.thumbnail_renderer.thumbnail[0]?.url) ||
    (node.first_videos?.[0]?.id ? `${origin}/vi/${node.first_videos[0].id}/mqdefault.jpg` : "");

  let videoCount = parseCompactNumber(firstDisplayText(node.video_count, node.video_count_short));
  if (videoCount === 0 && Array.isArray(node.thumbnail_overlays)) {
    for (const ov of node.thumbnail_overlays) {
      const c = parseCompactNumber(ov?.text);
      if (c > 0) {
        videoCount = c;
        break;
      }
    }
  }

  const previewVideos: InvidiousPlaylistCard["videos"] = [];
  if (Array.isArray(node.first_videos)) {
    for (const v of node.first_videos) {
      const vid = String(v?.id || "");
      if (!vid) continue;
      previewVideos.push({
        title: textOf(v.title),
        videoId: vid,
        lengthSeconds: parseDurationTextToSeconds(v.duration?.seconds ?? v.duration),
        videoThumbnails: buildVideoThumbnails(vid, origin),
      });
    }
  }

  return {
    type: "playlist",
    title,
    playlistId,
    playlistThumbnail: rawThumb ? rewriteImageToOrigin(rawThumb, origin) : "",
    author,
    authorId,
    authorUrl: authorId ? `/channel/${authorId}` : "",
    authorVerified: Boolean(node.author?.is_verified),
    videoCount,
    videos: previewVideos,
  };
}
