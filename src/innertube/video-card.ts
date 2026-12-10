import type { InvidiousVideoCard } from "./invidious-types.ts";
import { mapLockupVideoNode } from "./lockup-video-card.ts";
import {
  parseRelativeTimeToUnixSec,
  parseScheduledTimeToUnixSec,
} from "./mapper-dates.ts";
import {
  buildVideoThumbnails,
  descriptionToHtml,
  firstDisplayText,
  parseCompactNumber,
  parseDurationTextToSeconds,
  textOf,
} from "./mapper-helpers.ts";

function parseAccessibilityDurationSeconds(label: string): number {
  if (!label) return 0;
  let total = 0;
  let matched = false;
  const re = /\b(\d+)\s*(hours?|hrs?|minutes?|mins?|seconds?|secs?)\b(?!\s+ago\b)/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(label)) !== null) {
    const val = Number(m[1]);
    const unit = m[2]!.toLowerCase();
    if (!Number.isFinite(val)) continue;
    if (unit.startsWith("h")) total += val * 3600;
    else if (unit.startsWith("m")) total += val * 60;
    else if (unit.startsWith("s")) total += val;
    matched = true;
  }
  return matched ? total : 0;
}

// Handle modern ShortsLockupView nodes (channel Shorts tab / search shelves / playlists)
function mapShortsLockupVideoNode(
  node: Record<string, any>,
  origin: string,
  fallbackChannel?: { author: string; authorId: string },
): InvidiousVideoCard | null {
  const videoId = String(
    node.on_tap_endpoint?.payload?.videoId ||
    (typeof node.entity_id === "string" ? node.entity_id.replace(/^shorts-shelf-item-/, "") : ""),
  );
  if (!videoId || videoId.length < 6) return null;
  let title = textOf(node.overlay_metadata?.primary_text).trim();
  let viewText = textOf(node.overlay_metadata?.secondary_text).trim();

  // Recover title and view count from accessibility_text when overlayMetadata is absent
  const a11y = textOf(node.accessibility_text).trim();
  if (a11y && (!title || !viewText)) {
    const stripped = a11y.replace(/\s*[-–—]\s*play\s+Short$/i, "").trim();
    const viewMatch = /,\s*((?:no|\d[\d,.]*\s*[KMBT]?)\s+views?)$/i.exec(stripped);
    if (viewMatch) {
      if (!viewText) viewText = viewMatch[1]!.trim();
      if (!title) title = stripped.slice(0, viewMatch.index).trim();
    } else if (!title) {
      title = stripped;
    }
  }

  return {
    type: "video",
    title,
    videoId,
    author: fallbackChannel?.author || "",
    authorId: fallbackChannel?.authorId || "",
    authorUrl: fallbackChannel?.authorId ? `/channel/${fallbackChannel.authorId}` : "",
    videoThumbnails: buildVideoThumbnails(videoId, origin),
    description: "",
    descriptionHtml: "",
    viewCount: parseCompactNumber(viewText),
    viewCountText: viewText,
    published: 0,
    publishedText: "",
    lengthSeconds: 0,
    liveNow: false,
    premium: false,
    isUpcoming: false,
  };
}

// Handle ReelItem nodes (Shorts in ReelShelf)
function mapReelItemVideoNode(
  node: Record<string, any>,
  origin: string,
  fallbackChannel?: { author: string; authorId: string },
): InvidiousVideoCard | null {
  const videoId = String(node.id || node.video_id || node.endpoint?.payload?.videoId || "");
  if (!videoId || videoId.length < 6) return null;
  const title = textOf(node.title);
  const viewText = textOf(node.views) || textOf(node.view_count) || "";
  const header =
    node.endpoint?.payload?.overlay?.reelPlayerOverlayRenderer
      ?.reelPlayerHeaderSupportedRenderers?.reelPlayerHeaderRenderer;
  const author =
    firstDisplayText(header?.channelTitleText, node.author?.name, node.author) ||
    fallbackChannel?.author ||
    "";
  const authorId = String(
    header?.channelNavigationEndpoint?.browseEndpoint?.browseId ||
      node.author?.id ||
      node.author?.endpoint?.payload?.browseId ||
      fallbackChannel?.authorId ||
      "",
  );
  const publishedText = firstDisplayText(
    header?.timestampText,
    node.published,
    node.published_time,
  );
  const published = publishedText ? parseRelativeTimeToUnixSec(publishedText) : 0;
  const a11yLabel = textOf(node.label || node.accessibility?.accessibility_data?.label);
  const lengthSeconds = parseAccessibilityDurationSeconds(a11yLabel);
  return {
    type: "video",
    title,
    videoId,
    author,
    authorId,
    authorUrl: authorId ? `/channel/${authorId}` : "",
    videoThumbnails: buildVideoThumbnails(videoId, origin),
    description: "",
    descriptionHtml: "",
    viewCount: parseCompactNumber(viewText),
    viewCountText: viewText,
    published,
    publishedText,
    lengthSeconds,
    liveNow: false,
    premium: false,
    isUpcoming: false,
  };
}

// Standard Video / CompactVideo / GridVideo / PlaylistVideo / Movie / ReelItem
function mapStandardVideoNode(
  node: Record<string, any>,
  nodeType: string,
  origin: string,
  fallbackChannel?: { author: string; authorId: string },
): InvidiousVideoCard | null {
  const videoId = String(node.id || node.video_id || "");
  if (!videoId || videoId.length < 6) return null;

  const title = textOf(node.title);
  const authorObj = node.author && typeof node.author === "object" ? node.author : null;
  const author =
    textOf(authorObj?.name) ||
    (typeof node.author === "string" ? node.author : "") ||
    fallbackChannel?.author ||
    "";
  const authorId =
    String(authorObj?.id || authorObj?.endpoint?.payload?.browseId || fallbackChannel?.authorId || "");

  const durationSec =
    typeof node.duration?.seconds === "number" && Number.isFinite(node.duration.seconds)
      ? Math.max(0, Math.round(node.duration.seconds))
      : parseDurationTextToSeconds(node.duration?.text ?? node.length_text ?? node.duration);

  const viewText =
    textOf(node.short_view_count) ||
    textOf(node.view_count) ||
    textOf(node.views) ||
    "";
  const viewCount = parseCompactNumber(textOf(node.view_count) || viewText);

  const publishedText = textOf(node.published) || textOf(node.published_time) || "";
  const description = textOf(node.description_snippet) || textOf(node.snippets?.[0]?.text) || "";

  const upcomingTimestamp = Boolean(node.is_upcoming)
    ? parseScheduledTimeToUnixSec(node.upcoming ?? publishedText)
    : null;
  // In youtubei.js v18, Video.is_live returns true whenever thumbnail_overlays has no time-status
  // overlay — even for scheduled upcoming videos with future upcomingEventData.startTime.
  // When a valid future schedule is present, require an explicit LIVE badge/overlay to treat it as live.
  const hasExplicitLiveBadge =
    (Array.isArray(node.badges) &&
      node.badges.some((b: any) => {
        const style = String(b?.style || "").toUpperCase();
        const label = textOf(b?.label || b?.text).trim().toUpperCase();
        return style === "BADGE_STYLE_TYPE_LIVE_NOW" || label === "LIVE";
      })) ||
    (Array.isArray(node.thumbnail_overlays) &&
      node.thumbnail_overlays.some(
        (ov: any) =>
          String(ov?.style || "").toUpperCase() === "LIVE" ||
          textOf(ov?.text).trim().toUpperCase() === "LIVE",
      ));
  const isLive = upcomingTimestamp !== null ? hasExplicitLiveBadge : Boolean(node.is_live);
  const isUpcoming = !isLive && upcomingTimestamp !== null;
  const published = isUpcoming
    ? upcomingTimestamp!
    : nodeType === "ReelItem" && !publishedText
      ? 0
      : parseRelativeTimeToUnixSec(publishedText);

  return {
    type: "video",
    title,
    videoId,
    author,
    authorId,
    authorUrl: authorId ? `/channel/${authorId}` : "",
    videoThumbnails: buildVideoThumbnails(videoId, origin),
    description,
    descriptionHtml: descriptionToHtml(description),
    viewCount,
    viewCountText: viewText,
    published,
    publishedText,
    lengthSeconds: durationSec,
    liveNow: isLive,
    premium: false,
    isUpcoming,
    ...(isUpcoming ? { premiereTimestamp: upcomingTimestamp! } : {}),
  };
}

/**
 * Extract video card data from any youtubei.js video-like node
 * (Video, CompactVideo, GridVideo, PlaylistVideo, LockupView, ShortsLockupView, ReelItem, Movie).
 */
export function mapYoutubeiVideoNode(
  rawNode: unknown,
  origin: string,
  fallbackChannel?: { author: string; authorId: string },
): InvidiousVideoCard | null {
  if (!rawNode || typeof rawNode !== "object") return null;
  const node = rawNode as Record<string, any>;
  const nodeType = String(node.type || "");

  if (nodeType === "ShortsLockupView") return mapShortsLockupVideoNode(node, origin, fallbackChannel);
  if (nodeType === "ReelItem") return mapReelItemVideoNode(node, origin, fallbackChannel);
  if (nodeType === "LockupView") return mapLockupVideoNode(node, origin, fallbackChannel);
  return mapStandardVideoNode(node, nodeType, origin, fallbackChannel);
}
