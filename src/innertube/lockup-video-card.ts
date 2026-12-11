import type { InvidiousVideoCard } from "./invidious-types.ts";
import {
  parseRelativeTimeToUnixSec,
  parseScheduledTimeToUnixSec,
} from "./mapper-dates.ts";
import {
  buildVideoThumbnails,
  descriptionToHtml,
  extractBrowseId,
  parseCompactNumber,
  parseDurationTextToSeconds,
  textOf,
} from "./mapper-helpers.ts";

// Handle newer LockupView nodes (youtubei.js v14+)
export function mapLockupVideoNode(
  node: Record<string, any>,
  origin: string,
  fallbackChannel?: { author: string; authorId: string },
): InvidiousVideoCard | null {
  const contentType = String(node.content_type || "");
  if (contentType && !["VIDEO", "MOVIE", "SHORT", "STATION"].includes(contentType)) {
    return null;
  }
  const videoId = String(node.content_id || "");
  if (!videoId) return null;
  const title = textOf(node.metadata?.title);
  const metadataRows: any[] = Array.isArray(node.metadata?.metadata?.metadata_rows)
    ? node.metadata.metadata.metadata_rows
    : [];

  const isScheduledLike = (s: string) => /^(?:Scheduled\s+for|Premieres)\s+.+$/i.test(s.trim());
  const isTimeLike = (s: string) => {
    const trimmed = s.trim();
    if (!trimmed) return false;
    if (isScheduledLike(trimmed)) return true;
    if (/^(?:just now|today|yesterday)$/i.test(trimmed)) return true;
    if (
      /^(?:(?:Streamed|Premiered)\s+(?:live\s+)?)?\d+\s*(?:seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|mo|years?|yrs?|y)\s+ago$/i.test(
        trimmed,
      )
    ) {
      return true;
    }
    const prefixed = /^(?:Streamed|Premiered)\s+(?:live\s+)?(?:on\s+)?(.+)$/i.exec(trimmed);
    if (prefixed?.[1]) {
      const rest = prefixed[1].trim();
      if (/^(?:just now|today|yesterday)$/i.test(rest)) return true;
      if (/\b\d{4}\b/.test(rest) && !Number.isNaN(Date.parse(rest))) return true;
    }
    return false;
  };
  const isCountLike = (s: string) =>
    /^no views$/i.test(s.trim()) ||
    /^[\d,.]+\s*[KMBT]?(?:\s+(?:views?|watching|waiting))?$/i.test(s.trim());
  const isStatsPart = (part: any): boolean => {
    if (!part || typeof part !== "object" || part.avatar_stack) return false;
    const txt = textOf(part.text).trim();
    if (!txt) return false;
    if (extractBrowseId(part.text).startsWith("UC")) return false;
    return isTimeLike(txt) || isCountLike(txt);
  };

  let author = "";
  let authorBrowseId = "";
  let viewText = "";
  let pubText = "";
  let description = "";
  let liveNow = false;
  let upcomingHint = false;

  const extractPartAuthor = (part: any): void => {
    if (!part || typeof part !== "object") return;
    if (part.avatar_stack) {
      const stackAuthor = textOf(part.avatar_stack.text).trim();
      if (stackAuthor && !author) author = stackAuthor;
      const stackBrowseId =
        extractBrowseId(part.avatar_stack.text) || extractBrowseId(part.avatar_stack);
      if (stackBrowseId && !authorBrowseId) authorBrowseId = stackBrowseId;
      return;
    }
    const txt = textOf(part.text).trim();
    if (txt && !author) author = txt;
    const partBrowseId = extractBrowseId(part.text);
    if (partBrowseId && !authorBrowseId) authorBrowseId = partBrowseId;
  };

  const extractRowAuthor = (parts: any[]): void => {
    const names: string[] = [];
    for (const part of parts) {
      if (!part || typeof part !== "object") continue;
      if (part.avatar_stack) {
        const stackAuthor = textOf(part.avatar_stack.text).trim();
        if (stackAuthor) names.push(stackAuthor);
        const stackBrowseId =
          extractBrowseId(part.avatar_stack.text) || extractBrowseId(part.avatar_stack);
        if (stackBrowseId && !authorBrowseId) authorBrowseId = stackBrowseId;
        continue;
      }
      const txt = textOf(part.text).trim();
      if (txt) names.push(txt);
      const partBrowseId = extractBrowseId(part.text);
      if (partBrowseId && !authorBrowseId) authorBrowseId = partBrowseId;
    }
    if (!author && names.length > 0) {
      author = names.join(", ");
    }
  };

  const partRows: any[][] = [];
  for (const row of metadataRows) {
    const badges: any[] = Array.isArray(row?.badges) ? row.badges : [];
    for (const b of badges) {
      const bt = textOf(b?.text || b?.label).trim().toUpperCase();
      const style = String(b?.badge_style || b?.style || "").toUpperCase();
      if (bt === "LIVE" || style.includes("LIVE")) {
        liveNow = true;
      } else if (bt === "UPCOMING" || bt === "PREMIERE") {
        upcomingHint = true;
      }
    }
    const nonEmptyParts = (Array.isArray(row?.metadata_parts) ? row.metadata_parts : []).filter(
      (p: any) => p && typeof p === "object" && (p.avatar_stack || textOf(p.text).trim()),
    );
    if (nonEmptyParts.length > 0) {
      partRows.push(nonEmptyParts);
    }
  }

  // Duration & live/upcoming badges inside content_image overlays (inspect before row classification
  // so an overlay-only UPCOMING badge enables schedule detection on later metadata rows)
  let durationSec = 0;
  const overlays: any[] =
    node.content_image?.overlays || node.content_image?.primary_thumbnail?.overlays || [];
  for (const ov of overlays) {
    const badges: any[] = ov?.badges || [];
    for (const b of badges) {
      const t = textOf(b?.text).trim();
      const style = String(b?.badge_style || b?.style || "").toUpperCase();
      if (!durationSec && /^\d{1,3}(?:,\d{3})*:\d{2}(?::\d{2})?$/.test(t)) {
        durationSec = parseDurationTextToSeconds(t.replaceAll(",", ""));
      }
      if (t.toUpperCase() === "LIVE" || style.includes("LIVE")) {
        liveNow = true;
      } else if (t.toUpperCase() === "UPCOMING" || t.toUpperCase() === "PREMIERE") {
        upcomingHint = true;
      }
    }
  }
  if (
    !durationSec &&
    typeof node.duration?.seconds === "number" &&
    Number.isFinite(node.duration.seconds) &&
    node.duration.seconds > 0
  ) {
    durationSec = Math.round(node.duration.seconds);
  }

  let statsParts: any[] = [];
  let descriptionRows: any[][] = [];

  if (partRows.length > 0) {
    const row0 = partRows[0]!;
    const row1 = partRows[1];
    const row0HasStats = row0.some(isStatsPart);
    const row1HasStats = Boolean(row1 && row1.some(isStatsPart));

    if (!row0HasStats && row1HasStats) {
      // Classic 2-row LockupView (including multi-part collaborator bylines like [Creator, Partner]
      // and mixed stats rows like [123 views, 3d ago, New])
      extractRowAuthor(row0);
      statsParts = row1!;
      descriptionRows = partRows.slice(2);
    } else if (row0.length === 1 && row1HasStats) {
      // Single-part numeric byline (e.g. ["42"]) followed by stats row (["56K views", "3d ago"])
      extractRowAuthor(row0);
      statsParts = row1!;
      descriptionRows = partRows.slice(2);
    } else if (
      row0[0]?.avatar_stack ||
      extractBrowseId(row0[0]?.text).startsWith("UC") ||
      (row0.length >= 2 && !isStatsPart(row0[0]) && row0.slice(1).some(isStatsPart)) ||
      (row0.length >= 3 && isStatsPart(row0[1]) && isStatsPart(row0[2]))
    ) {
      // Combined row 0 ([byline, views, date]) as in 2026 search LockupView; remaining rows are description
      extractPartAuthor(row0[0]);
      statsParts = row0.slice(1);
      descriptionRows = partRows.slice(1);
    } else if (row0HasStats) {
      // Channel-page 1-row stats-only LockupView (["1.7M", "1d ago"] or ["1.7M", "1d ago", "New"])
      statsParts = row0;
      descriptionRows = partRows.slice(1);
    } else {
      // Single-part or multi-part byline row 0 without a stats row 1
      extractRowAuthor(row0);
      descriptionRows = partRows.slice(1);
    }
  }

  for (const part of statsParts) {
    if (part?.avatar_stack) {
      extractPartAuthor(part);
      continue;
    }
    const txt = textOf(part?.text).trim();
    if (!txt) continue;
    if (!pubText && isTimeLike(txt)) {
      pubText = txt;
      if (isScheduledLike(txt)) upcomingHint = true;
    } else if (!viewText && isCountLike(txt)) {
      viewText = txt;
      if (/\bwatching\b/i.test(txt)) liveNow = true;
      if (/\bwaiting\b/i.test(txt)) upcomingHint = true;
    }
  }

  // When an upcoming/premiere hint is present (badge or "N waiting") and schedule text is on a later row
  // (e.g. row 0 = [Creator], row 1 = [450 waiting], row 2 = [Premieres Dec 5, 2026, 3:00 PM]),
  // extract that schedule row instead of misclassifying it as the description.
  const remainingDescRows: any[][] = [];
  for (const descRow of descriptionRows) {
    if (upcomingHint && (!pubText || !isScheduledLike(pubText))) {
      const schedPart = descRow.find((p: any) => isScheduledLike(textOf(p?.text).trim()));
      if (schedPart) {
        pubText = textOf(schedPart.text).trim();
        continue;
      }
    }
    remainingDescRows.push(descRow);
  }

  for (const descRow of remainingDescRows) {
    const joined = descRow
      .map((p: any) => textOf(p?.text).trim())
      .filter(Boolean)
      .join(" ");
    if (joined) {
      description = joined;
      break;
    }
  }

  // Fall back to DecoratedAvatarView and finally caller-supplied fallbackChannel ONLY when card lacked a byline
  if (!authorBrowseId) {
    authorBrowseId = extractBrowseId(node.metadata?.image);
  }
  if (!author && typeof node.metadata?.image?.a11y_label === "string") {
    const m = /^Go to channel\s+(.+)$/i.exec(node.metadata.image.a11y_label.trim());
    if (m?.[1]) author = m[1].trim();
  }
  if (!author && fallbackChannel?.author) {
    author = fallbackChannel.author;
  }
  if (!authorBrowseId && fallbackChannel?.authorId) {
    authorBrowseId = fallbackChannel.authorId;
  }

  // Active live badge (including on-air PREMIERE with LIVE style) always takes precedence over upcoming.
  // FreeTube computes `video.premiereTimestamp * 1000` whenever `isUpcoming` is true, so only mark
  // `isUpcoming: true` when we have a real scheduled timestamp (never leave premiereTimestamp undefined).
  const scheduledSec = !liveNow && upcomingHint ? parseScheduledTimeToUnixSec(pubText) : null;
  const isUpcoming = !liveNow && scheduledSec !== null;
  const published = isUpcoming
    ? scheduledSec!
    : pubText
      ? parseRelativeTimeToUnixSec(pubText)
      : 0;

  return {
    type: "video",
    title,
    videoId,
    author,
    authorId: String(authorBrowseId || ""),
    authorUrl: authorBrowseId ? `/channel/${authorBrowseId}` : "",
    videoThumbnails: buildVideoThumbnails(videoId, origin),
    description,
    descriptionHtml: descriptionToHtml(description),
    viewCount: parseCompactNumber(viewText),
    viewCountText: viewText,
    published,
    publishedText: pubText,
    lengthSeconds: durationSec,
    liveNow,
    premium: false,
    isUpcoming,
    ...(isUpcoming ? { premiereTimestamp: scheduledSec! } : {}),
  };
}
