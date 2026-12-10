import type { DashByteRanges } from "../media/container-probe.ts";
import type {
  InvidiousChannelCard,
  InvidiousComment,
  InvidiousPlaylistCard,
  InvidiousSearchItem,
  InvidiousThumbnail,
  InvidiousVideoCard,
} from "./invidious-types.ts";

export type {
  InvidiousChannelCard,
  InvidiousComment,
  InvidiousPlaylistCard,
  InvidiousSearchItem,
  InvidiousThumbnail,
  InvidiousVideoCard,
} from "./invidious-types.ts";

export function escapeHtml(input: string): string {
  return input
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function descriptionToHtml(text: string): string {
  if (!text) return "";
  const escaped = escapeHtml(text);
  // Linkify URLs without swallowing trailing HTML entities (&lt;, &gt;, &quot;, &#39;)
  const withUrls = escaped.replace(
    /\bhttps?:\/\/(?:[^\s<>&"']|&(?!lt;|gt;|quot;|#39;))+/g,
    (url) => `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>`,
  );
  return withUrls.replace(/\r?\n/g, "<br>");
}

export function textOf(node: unknown): string {
  if (node === null || node === undefined) return "";
  if (typeof node === "string") return node;
  if (typeof node === "number") return String(node);
  if (typeof node === "object") {
    const obj = node as Record<string, unknown>;
    if (typeof obj.isEmpty === "function" && obj.isEmpty()) return "";
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.simpleText === "string") return obj.simpleText;
    if (typeof obj.content === "string") return obj.content;
    if (typeof obj.toString === "function" && obj.toString !== Object.prototype.toString) {
      const s = obj.toString();
      if (s && s !== "[object Object]" && s !== "N/A") return s;
    }
    if (Array.isArray(obj.runs)) {
      return obj.runs.map((r) => (typeof r?.text === "string" ? r.text : "")).join("");
    }
  }
  return "";
}

function firstDisplayText(...candidates: unknown[]): string {
  for (const c of candidates) {
    const s = textOf(c).trim();
    if (s && s !== "N/A") return s;
  }
  return "";
}

export function normalizeHttpsUrl(url: string | undefined | null): string {
  if (!url) return "";
  const trimmed = url.trim();
  if (trimmed.startsWith("//")) return `https:${trimmed}`;
  return trimmed;
}

/**
 * Internal RFC 2606 origin used when storing origin-neutral mapped payloads in caches,
 * then rebound to the caller's request origin on every read.
 */
export const CACHE_ORIGIN = "http://steadytube.invalid";

export function rebindUrlOrigin(url: string, fromOrigin: string, toOrigin: string): string {
  const normalizedTo = toOrigin.replace(/\/+$/, "");
  if (fromOrigin === normalizedTo) return url;
  return url.startsWith(`${fromOrigin}/`) ? `${normalizedTo}${url.slice(fromOrigin.length)}` : url;
}

export function rebindThumbnailsOrigin<T extends { url: string }>(
  thumbs: T[],
  fromOrigin: string,
  toOrigin: string,
): T[] {
  return thumbs.map((t) => ({ ...t, url: rebindUrlOrigin(t.url, fromOrigin, toOrigin) }));
}

/**
 * Rewrite YouTube image host URLs so FreeTube fetches them through our IPv4 proxy.
 */
export function rewriteImageToOrigin(url: string, origin: string): string {
  const normalized = normalizeHttpsUrl(url);
  if (!normalized) return "";
  if (normalized.startsWith(origin)) return normalized;
  return normalized
    .replace(/^https:\/\/yt3\.ggpht\.com/, `${origin}/ggpht`)
    .replace(/^https:\/\/yt3\.googleusercontent\.com/, `${origin}/ggpht`)
    .replace(/^https:\/\/i\d*\.ytimg\.com/, `${origin}/ggpht`);
}

/**
 * FreeTube 0.26.0 directly indexes:
 * - authorThumbnails[0] (subscription icon)
 * - authorThumbnails[1] (WatchVideo)
 * - authorThumbnails[2] (FtListChannel, PlaylistView)
 * - authorThumbnails[3] (ChannelView!)
 * Always guarantee at least 4 entries sorted from smallest to largest.
 */
export function normalizeAuthorThumbnails(
  raw: Array<{ url?: string; width?: number; height?: number }> | string | undefined | null,
  origin?: string,
): InvidiousThumbnail[] {
  const sizes = [32, 48, 76, 176];
  const parsed: InvidiousThumbnail[] = [];

  if (typeof raw === "string" && raw.trim()) {
    const base = origin ? rewriteImageToOrigin(raw, origin) : normalizeHttpsUrl(raw);
    return sizes.map((s) => ({
      url: base.replace(/=s\d+/, `=s${s}`),
      width: s,
      height: s,
    }));
  }

  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item?.url) continue;
      const u = origin ? rewriteImageToOrigin(item.url, origin) : normalizeHttpsUrl(item.url);
      if (!u) continue;
      parsed.push({
        url: u,
        width: Number(item.width) || 88,
        height: Number(item.height) || 88,
      });
    }
  }

  if (parsed.length === 0) {
    // Safe fallback so FreeTube never throws on index access
    const fallbackUrl = origin ? `${origin}/ggpht/ytc/default_avatar=s88-c-k-c0x00ffffff-no-rj` : "";
    return sizes.map((s) => ({ url: fallbackUrl, width: s, height: s }));
  }

  parsed.sort((a, b) => a.width - b.width);

  // Pad up to 4 entries by resizing/duplicating the highest-res available avatar
  const best = parsed[parsed.length - 1]!;
  while (parsed.length < 4) {
    const targetSize = sizes[parsed.length] ?? 176;
    const resizedUrl = /=s\d+/.test(best.url)
      ? best.url.replace(/=s\d+/, `=s${targetSize}`)
      : best.url;
    parsed.push({ url: resizedUrl, width: targetSize, height: targetSize });
  }

  return parsed;
}

export function buildVideoThumbnails(videoId: string, origin: string): InvidiousThumbnail[] {
  const base = `${origin}/vi/${encodeURIComponent(videoId)}`;
  return [
    { quality: "maxresdefault", url: `${base}/maxresdefault.jpg`, width: 1280, height: 720 },
    { quality: "sddefault", url: `${base}/sddefault.jpg`, width: 640, height: 480 },
    { quality: "high", url: `${base}/hqdefault.jpg`, width: 480, height: 360 },
    { quality: "medium", url: `${base}/mqdefault.jpg`, width: 320, height: 180 },
    { quality: "default", url: `${base}/default.jpg`, width: 120, height: 90 },
  ];
}

export function parseCompactNumber(input: unknown): number {
  if (typeof input === "number" && Number.isFinite(input)) return Math.round(input);
  const str = textOf(input).trim();
  if (!str) return 0;

  // Match e.g. "1.23M", "45,678", "920K", "2.1B"
  const match = /([\d,.]+)\s*([KMBT])?\b/i.exec(str);
  if (!match) return 0;
  const rawNum = match[1]!;
  const suffix = (match[2] || "").toUpperCase();

  let num: number;
  if (suffix) {
    // "1,2M" (European) or "1.2M"
    num = parseFloat(rawNum.replace(",", "."));
  } else {
    num = parseFloat(rawNum.replace(/,/g, ""));
  }
  if (!Number.isFinite(num)) return 0;

  const mult =
    suffix === "K"
      ? 1e3
      : suffix === "M"
        ? 1e6
        : suffix === "B"
          ? 1e9
          : suffix === "T"
            ? 1e12
            : 1;
  return Math.round(num * mult);
}

export function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "";
  if (count >= 1e9) return `${(count / 1e9).toFixed(2).replace(/\.?0+$/, "")}B`;
  if (count >= 1e6) return `${(count / 1e6).toFixed(2).replace(/\.?0+$/, "")}M`;
  if (count >= 1e3) return `${(count / 1e3).toFixed(1).replace(/\.?0+$/, "")}K`;
  return String(Math.round(count));
}

export function parseDurationTextToSeconds(input: unknown): number {
  if (typeof input === "number" && Number.isFinite(input)) return Math.max(0, Math.round(input));
  const str = textOf(input).trim();
  if (!str) return 0;
  const parts = str.split(":").map((p) => Number(p.trim()));
  if (parts.some((p) => !Number.isFinite(p))) return 0;
  if (parts.length === 3) return parts[0]! * 3600 + parts[1]! * 60 + parts[2]!;
  if (parts.length === 2) return parts[0]! * 60 + parts[1]!;
  if (parts.length === 1) return parts[0]!;
  return 0;
}

export function parseRelativeTimeToUnixSec(input: unknown, nowMs = Date.now()): number {
  if (typeof input === "number" && Number.isFinite(input)) {
    return input > 1e12 ? Math.floor(input / 1000) : Math.floor(input);
  }
  const str = textOf(input).trim();
  if (!str) return Math.floor(nowMs / 1000);

  const lower = str.toLowerCase();
  if (lower === "just now" || lower === "today") {
    return Math.floor(nowMs / 1000);
  }
  if (lower === "yesterday") {
    return Math.max(0, Math.floor(nowMs / 1000) - 86400);
  }

  // Try ISO / absolute date first (e.g. "Jan 15, 2024", "15 Aug 2025", "Premiered 15 Aug 2025", or "2024-01-15")
  if (!/\bago\b/i.test(str) && /\d{4}/.test(str)) {
    const stripped = str.replace(/^(?:Premiered|Streamed|Joined)\s+(?:live\s+)?(?:on\s+)?/i, "").trim();
    const parsed = Date.parse(stripped);
    if (!Number.isNaN(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }

  // Match both full ("4 days ago", "2 months ago") and YouTube 2026 compact ("4d ago", "3mo ago", "2h ago", "1y ago")
  const m = /(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|mo|years?|yrs?|y)\s+ago/i.exec(
    str,
  );
  if (!m) return Math.floor(nowMs / 1000);

  const amount = Number(m[1]);
  const rawUnit = m[2]!.toLowerCase();
  let unitSeconds = 0;
  if (rawUnit === "s" || rawUnit.startsWith("sec")) unitSeconds = 1;
  else if (rawUnit === "mo" || rawUnit.startsWith("mon") || rawUnit === "mos") unitSeconds = 30 * 86400;
  else if (rawUnit === "m" || rawUnit.startsWith("min")) unitSeconds = 60;
  else if (rawUnit === "h" || rawUnit.startsWith("h")) unitSeconds = 3600;
  else if (rawUnit === "d" || rawUnit.startsWith("day")) unitSeconds = 86400;
  else if (rawUnit === "w" || rawUnit.startsWith("w")) unitSeconds = 7 * 86400;
  else if (rawUnit === "y" || rawUnit.startsWith("y")) unitSeconds = 365 * 86400;

  return Math.max(0, Math.floor(nowMs / 1000) - amount * unitSeconds);
}

export function parseScheduledTimeToUnixSec(input: unknown, nowMs = Date.now()): number | null {
  if (input instanceof Date) {
    const ms = input.getTime();
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
  }
  if (typeof input === "number" && Number.isFinite(input) && input > 0) {
    return input > 1e12 ? Math.floor(input / 1000) : Math.floor(input);
  }
  const str = textOf(input).trim();
  if (!str) return null;

  const cleaned = str.replace(/^(?:Scheduled\s+for|Premieres)\s+/i, "").trim();
  if (!cleaned) return null;

  const rel = /^in\s+(\d+)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|mo|years?|yrs?|y)$/i.exec(
    cleaned,
  );
  if (rel) {
    const amount = Number(rel[1]);
    const rawUnit = rel[2]!.toLowerCase();
    let unitSeconds = 0;
    if (rawUnit === "s" || rawUnit.startsWith("sec")) unitSeconds = 1;
    else if (rawUnit === "mo" || rawUnit.startsWith("mon") || rawUnit === "mos") unitSeconds = 30 * 86400;
    else if (rawUnit === "m" || rawUnit.startsWith("min")) unitSeconds = 60;
    else if (rawUnit === "h" || rawUnit.startsWith("h")) unitSeconds = 3600;
    else if (rawUnit === "d" || rawUnit.startsWith("day")) unitSeconds = 86400;
    else if (rawUnit === "w" || rawUnit.startsWith("w")) unitSeconds = 7 * 86400;
    else if (rawUnit === "y" || rawUnit.startsWith("y")) unitSeconds = 365 * 86400;
    return Math.floor(nowMs / 1000) + amount * unitSeconds;
  }

  // Explicit timezone-free ISO-8601 timestamps (e.g. "2026-12-05T15:00:00") must be parsed as UTC,
  // not host local time (JS Date.parse treats timezone-less ISO-with-T as local time and rejects "+ UTC").
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(cleaned)) {
    const isoUtc = Date.parse(`${cleaned}Z`);
    if (!Number.isNaN(isoUtc) && isoUtc > 0) {
      return Math.floor(isoUtc / 1000);
    }
  }

  // Regional numeric dates: e.g. "14/08/2025, 13:00" (DD/MM/YYYY 24h) or "12/5/26, 3:00 PM" (MM/DD/YY 12h)
  const numDate =
    /^(\d{1,2})([/.])(\d{1,2})\2(\d{2,4})(?:[\s,]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i.exec(
      cleaned,
    );
  if (numDate) {
    const a = Number(numDate[1]);
    const sep = numDate[2]!;
    const b = Number(numDate[3]);
    const rawYear = numDate[4]!;
    const year = rawYear.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
    let hour = numDate[5] !== undefined ? Number(numDate[5]) : 0;
    const minute = numDate[6] !== undefined ? Number(numDate[6]) : 0;
    const second = numDate[7] !== undefined ? Number(numDate[7]) : 0;
    const meridiem = numDate[8]?.toUpperCase();

    let day: number;
    let month: number;
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a <= 12) {
      month = a;
      day = b;
    } else if (sep === ".") {
      // Dot-separated numeric dates (e.g. 05.12.2026) are day-first
      day = a;
      month = b;
    } else {
      // Slash-separated ambiguous dates default to US en locale (MM/DD/YYYY) matching InnerTube `lang: "en"`
      month = a;
      day = b;
    }

    if (meridiem === "AM") {
      if (hour === 12) hour = 0;
    } else if (meridiem === "PM") {
      if (hour < 12) hour += 12;
    }

    if (
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59 &&
      second >= 0 &&
      second <= 59
    ) {
      const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
      const check = new Date(utcMs);
      if (
        check.getUTCFullYear() === year &&
        check.getUTCMonth() === month - 1 &&
        check.getUTCDate() === day
      ) {
        return Math.floor(utcMs / 1000);
      }
    }
    return null;
  }

  // Our InnerTube session requests UTC, so treat timezone-less scheduled dates as UTC
  const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC|GMT|[A-Z]{2,4}T)\b)$/i.test(cleaned);
  const parsed = Date.parse(hasExplicitTz ? cleaned : `${cleaned} UTC`);
  if (!Number.isNaN(parsed) && parsed > 0) {
    return Math.floor(parsed / 1000);
  }
  const fallback = Date.parse(cleaned);
  if (!Number.isNaN(fallback) && fallback > 0) {
    return Math.floor(fallback / 1000);
  }
  return null;
}

export function parseUploadDateToUnixSec(uploadDate?: string, timestamp?: number): number {
  if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) {
    return timestamp > 1e12 ? Math.floor(timestamp / 1000) : Math.floor(timestamp);
  }
  if (uploadDate && /^\d{8}$/.test(uploadDate)) {
    const y = uploadDate.slice(0, 4);
    const m = uploadDate.slice(4, 6);
    const d = uploadDate.slice(6, 8);
    const ms = Date.parse(`${y}-${m}-${d}T00:00:00Z`);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return Math.floor(Date.now() / 1000);
}

function extractBrowseId(node: any): string {
  if (!node || typeof node !== "object") return "";
  const runBrowseId = Array.isArray(node.runs)
    ? node.runs.find((r: any) => r?.endpoint?.payload?.browseId)?.endpoint?.payload?.browseId
    : undefined;
  return String(
    node.payload?.browseId ||
      node.endpoint?.payload?.browseId ||
      runBrowseId ||
      node.innertubeCommand?.browseEndpoint?.browseId ||
      node.browseEndpoint?.browseId ||
      node.renderer_context?.command_context?.on_tap?.payload?.browseId ||
      node.renderer_context?.command_context?.on_tap?.innertubeCommand?.browseEndpoint?.browseId ||
      "",
  );
}

function hasVerifiedAttachment(textNode: any): boolean {
  const runs: any[] = Array.isArray(textNode?.runs) ? textNode.runs : [];
  for (const run of runs) {
    const sources: any[] = run?.attachment?.element?.type?.imageType?.image?.sources || [];
    for (const src of sources) {
      const name = String(src?.clientResource?.imageName || "");
      if (/CHECK_CIRCLE|VERIFIED|MUSIC_FILLED|OFFICIAL_ARTIST/i.test(name)) {
        return true;
      }
    }
  }
  return false;
}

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

  // Handle modern ShortsLockupView nodes (channel Shorts tab / search shelves / playlists)
  if (nodeType === "ShortsLockupView") {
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
  if (nodeType === "ReelItem") {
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

  // Handle newer LockupView nodes (youtubei.js v14+)
  if (nodeType === "LockupView") {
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
      : parseRelativeTimeToUnixSec(pubText);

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

  // Standard Video / CompactVideo / GridVideo / PlaylistVideo / Movie / ReelItem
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

export function mapYoutubeiChannelCard(
  rawNode: unknown,
  origin: string,
): InvidiousChannelCard | null {
  if (!rawNode || typeof rawNode !== "object") return null;
  const node = rawNode as Record<string, any>;
  const nodeType = String(node.type || "");

  if (nodeType === "LockupView") {
    if (node.content_type && node.content_type !== "CHANNEL") return null;
    const authorId = String(
      node.content_id ||
        extractBrowseId(node) ||
        extractBrowseId(node.content_image) ||
        "",
    );
    if (!authorId) return null;

    const author = textOf(node.metadata?.title);
    const metadataRows: any[] = Array.isArray(node.metadata?.metadata?.metadata_rows)
      ? node.metadata.metadata.metadata_rows
      : [];

    let channelHandle: string | undefined;
    let subCount = 0;
    let videoCount = 0;
    let description = "";

    const isHandleText = (s: string) => /^@[^\s]+$/.test(s);
    const isSubCountText = (s: string) =>
      /^(?:no|\d[\d,.]*\s*[KMBT]?)\s+subscribers?$/i.test(s);
    const isVideoCountText = (s: string) =>
      /^(?:no|\d[\d,.]*\s*[KMBT]?)\s+videos?$/i.test(s);
    const isChannelStatText = (s: string) =>
      isHandleText(s) || isSubCountText(s) || isVideoCountText(s);

    let sawStatsRow = false;
    for (let rowIdx = 0; rowIdx < metadataRows.length; rowIdx++) {
      const texts = (Array.isArray(metadataRows[rowIdx]?.metadata_parts)
        ? metadataRows[rowIdx].metadata_parts
        : []
      )
        .map((part: any) => textOf(part?.text).trim())
        .filter(Boolean);
      if (texts.length === 0) continue;

      if (!sawStatsRow && texts.every(isChannelStatText)) {
        sawStatsRow = true;
        for (const txt of texts) {
          if (!channelHandle && isHandleText(txt)) {
            channelHandle = txt;
          } else if (!subCount && isSubCountText(txt)) {
            subCount = parseCompactNumber(txt);
          } else if (!videoCount && isVideoCountText(txt)) {
            videoCount = parseCompactNumber(txt);
          }
        }
      } else if (!description) {
        description = texts.join(" ");
      }
    }

    if (!channelHandle) {
      const canonical = String(
        node.renderer_context?.command_context?.on_tap?.payload?.canonicalBaseUrl ||
          node.content_image?.renderer_context?.command_context?.on_tap?.payload?.canonicalBaseUrl ||
          "",
      );
      if (canonical.startsWith("/@")) {
        channelHandle = canonical.slice(1);
      }
    }

    const rawThumbs =
      node.content_image?.avatar?.image ||
      node.content_image?.avatars?.[0]?.image ||
      node.content_image?.image ||
      node.metadata?.image?.avatar?.image ||
      [];

    return {
      type: "channel",
      author,
      authorId,
      authorUrl: `/channel/${authorId}`,
      ...(channelHandle ? { channelHandle } : {}),
      authorVerified: hasVerifiedAttachment(node.metadata?.title),
      authorThumbnails: normalizeAuthorThumbnails(rawThumbs, origin),
      autoGenerated: false,
      subCount,
      videoCount,
      description,
      descriptionHtml: descriptionToHtml(description),
    };
  }

  const authorId = String(
    node.id ||
      node.channel_id ||
      node.author?.id ||
      node.endpoint?.payload?.browseId ||
      "",
  );
  if (!authorId) return null;

  const author = firstDisplayText(node.author?.name, node.title, node.display_name, node.author);
  const rawHandle = firstDisplayText(node.subscriber_count, node.subscribers);
  const videoCountText = textOf(node.video_count);

  // YouTube sometimes puts @handle in subscriber_count and subCount in video_count
  let channelHandle: string | undefined;
  let subCount = 0;
  let videoCount = 0;

  if (rawHandle.startsWith("@")) {
    channelHandle = rawHandle;
    subCount = parseCompactNumber(videoCountText);
  } else {
    subCount = parseCompactNumber(rawHandle);
    videoCount = parseCompactNumber(videoCountText);
  }

  const rawThumbs = node.author?.thumbnails || node.thumbnails || node.thumbnail || [];
  const description = textOf(node.description_snippet);

  return {
    type: "channel",
    author,
    authorId,
    authorUrl: `/channel/${authorId}`,
    ...(channelHandle ? { channelHandle } : {}),
    authorVerified: Boolean(node.author?.is_verified),
    authorThumbnails: normalizeAuthorThumbnails(rawThumbs, origin),
    autoGenerated: false,
    subCount,
    videoCount,
    description,
    descriptionHtml: descriptionToHtml(description),
  };
}

export function mapYoutubeiPlaylistCard(
  rawNode: unknown,
  origin: string,
  fallbackChannel?: { author: string; authorId: string },
): InvidiousPlaylistCard | null {
  if (!rawNode || typeof rawNode !== "object") return null;
  const node = rawNode as Record<string, any>;
  const nodeType = String(node.type || "");

  if (nodeType === "LockupView") {
    if (
      node.content_type &&
      !["PLAYLIST", "PODCAST", "ALBUM", "COURSE", "SHOW"].includes(node.content_type)
    ) {
      return null;
    }
    const playlistId = String(node.content_id || "");
    if (!playlistId) return null;
    const title = textOf(node.metadata?.title);
    const metadataRows: any[] = node.metadata?.metadata?.metadata_rows || [];
    const firstPart = metadataRows[0]?.metadata_parts?.[0];
    const author =
      textOf(firstPart?.avatar_stack?.text) ||
      textOf(firstPart?.text) ||
      fallbackChannel?.author ||
      "";
    const authorId = String(
      extractBrowseId(firstPart?.avatar_stack?.text) ||
        extractBrowseId(firstPart?.avatar_stack) ||
        extractBrowseId(firstPart?.text) ||
        extractBrowseId(node.metadata?.image) ||
        fallbackChannel?.authorId ||
        "",
    );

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

  let videoCount = parseCompactNumber(node.video_count || node.video_count_short);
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
  if (Array.isArray(node.videos)) {
    for (const v of node.videos) {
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

export function mapChannelHeaderAndMeta(
  channel: Record<string, any>,
  fallbackId: string,
  origin: string,
) {
  const meta = channel.metadata || {};
  const header = channel.header || {};

  const authorId = String(meta.external_id || header.id || fallbackId);
  const author = textOf(meta.title || header.author?.name || header.content?.title?.text || "");
  const description = textOf(meta.description || "");

  // Extract avatar thumbnails from PageHeader, C4TabbedHeader, or metadata
  const rawAvatars: Array<{ url?: string; width?: number; height?: number }> =
    header.content?.image?.avatar?.image ||
    header.author?.thumbnails ||
    meta.avatar ||
    meta.thumbnail ||
    [];

  // Extract banner thumbnails
  const rawBanners: Array<{ url?: string; width?: number; height?: number }> =
    header.content?.banner?.image ||
    header.banner ||
    [];

  // Extract subscriber count from PageHeader metadata rows or C4TabbedHeader
  let subCount = 0;
  if (header.subscribers) {
    subCount = parseCompactNumber(header.subscribers);
  } else if (Array.isArray(header.content?.metadata?.metadata_rows)) {
    for (const row of header.content.metadata.metadata_rows) {
      for (const part of row?.metadata_parts || []) {
        const txt = textOf(part?.text);
        if (/subscriber/i.test(txt)) {
          subCount = parseCompactNumber(txt);
        }
      }
    }
  }

  // Normalize available channel tabs to Invidious tab names
  const rawTabs: string[] = Array.isArray(channel.tabs)
    ? channel.tabs.map((t: unknown) => String(t).toLowerCase())
    : [];
  const tabs: string[] = [];
  for (const tab of rawTabs) {
    if (tab === "home") tabs.push("home");
    else if (tab === "videos") tabs.push("videos");
    else if (tab === "shorts") tabs.push("shorts");
    else if (tab === "live") tabs.push("streams");
    else if (tab === "podcasts") tabs.push("podcasts");
    else if (tab === "releases") tabs.push("releases");
    else if (tab === "courses") tabs.push("courses");
    else if (tab === "playlists") tabs.push("playlists");
    // Omit "posts"/"community" until community post fetching is implemented
  }
  if (!tabs.includes("videos")) tabs.unshift("videos");

  return {
    author,
    authorId,
    authorUrl: `/channel/${authorId}`,
    authorBanners: rawBanners
      .filter((b) => Boolean(b?.url))
      .map((b) => ({
        url: rewriteImageToOrigin(b.url!, origin),
        width: Number(b.width) || 2560,
        height: Number(b.height) || 424,
      })),
    authorThumbnails: normalizeAuthorThumbnails(rawAvatars, origin),
    subCount,
    totalViews: 0,
    joined: 0,
    autoGenerated: false,
    isFamilyFriendly: meta.is_family_safe !== false,
    description,
    descriptionHtml: descriptionToHtml(description),
    allowedRegions: [],
    tabs,
    tags: Array.isArray(meta.keywords) ? meta.keywords : [],
    authorVerified: false,
    latestVideos: [],
    relatedChannels: [],
  };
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

export function buildStoryboardWebVtt(
  boards: Array<{
    template_url: string;
    thumbnail_width: number;
    thumbnail_height: number;
    thumbnail_count: number;
    interval: number;
    columns: number;
    rows: number;
    storyboard_count?: number;
  }>,
  durationSec: number,
  targetHeight: number,
  origin: string,
): string {
  if (!boards || boards.length === 0 || durationSec <= 0) {
    return "WEBVTT\n\n";
  }

  // Pick board closest to requested height (usually 90px in FreeTube)
  const chosen = [...boards].sort(
    (a, b) => Math.abs(a.thumbnail_height - targetHeight) - Math.abs(b.thumbnail_height - targetHeight),
  )[0]!;

  const perSheet = chosen.columns * chosen.rows;
  if (perSheet <= 0 || chosen.thumbnail_count <= 0) return "WEBVTT\n\n";

  const sheetCount = Math.ceil(chosen.thumbnail_count / perSheet);
  const stepSec = chosen.interval > 0 ? chosen.interval / 1000 : durationSec / (sheetCount * perSheet);

  const fmtTime = (totalSec: number): string => {
    const hrs = Math.floor(totalSec / 3600);
    const mins = Math.floor((totalSec % 3600) / 60);
    const secs = totalSec % 60;
    return `${String(hrs).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${secs.toFixed(3).padStart(6, "0")}`;
  };

  let vtt = "WEBVTT\n\n";
  let currentSec = 0;
  let rendered = 0;

  for (let sheet = 0; sheet < sheetCount; sheet++) {
    const rawSheetUrl = chosen.template_url.replace("$M", String(sheet));
    const sheetUrl = rewriteImageToOrigin(rawSheetUrl, origin);
    let x = 0;
    let y = 0;

    for (let i = 0; i < perSheet && rendered < chosen.thumbnail_count; i++) {
      const nextSec = currentSec + stepSec;
      vtt += `${fmtTime(currentSec)} --> ${fmtTime(nextSec)}\n`;
      vtt += `${sheetUrl}#xywh=${x},${y},${chosen.thumbnail_width},${chosen.thumbnail_height}\n\n`;
      currentSec = nextSec;
      rendered++;
      x += chosen.thumbnail_width;
      if (x >= chosen.thumbnail_width * chosen.columns) {
        x = 0;
        y += chosen.thumbnail_height;
      }
    }
  }

  return vtt;
}

export function buildMimeTypeFromYtDlp(format: {
  ext?: string;
  container?: string;
  vcodec?: string | null;
  acodec?: string | null;
}): string {
  const hasVideo = Boolean(format.vcodec && format.vcodec !== "none");
  const hasAudio = Boolean(format.acodec && format.acodec !== "none");
  const isWebm = format.ext === "webm" || format.container === "webm_dash";

  const codecs: string[] = [];
  if (hasVideo && format.vcodec) codecs.push(format.vcodec);
  if (hasAudio && format.acodec) codecs.push(format.acodec);
  const codecPart = codecs.length > 0 ? `; codecs="${codecs.join(", ")}"` : "";

  if (hasVideo) {
    const container = isWebm ? "video/webm" : "video/mp4";
    return `${container}${codecPart}`;
  }
  const container = isWebm ? "audio/webm" : "audio/mp4";
  return `${container}${codecPart}`;
}

export function inferAudioQuality(abrKbps?: number | null, formatNote?: string | null): string {
  const note = (formatNote || "").toLowerCase();
  if (note.includes("high")) return "AUDIO_QUALITY_HIGH";
  if (note.includes("low")) return "AUDIO_QUALITY_LOW";
  if (note.includes("medium")) return "AUDIO_QUALITY_MEDIUM";
  if (abrKbps && abrKbps >= 160) return "AUDIO_QUALITY_HIGH";
  if (abrKbps && abrKbps < 70) return "AUDIO_QUALITY_LOW";
  return "AUDIO_QUALITY_MEDIUM";
}

export interface AdaptiveFormatOutput {
  index: string;
  init: string;
  bitrate: string;
  url: string;
  itag: string;
  type: string;
  clen: string;
  lmt: string;
  projectionType: string;
  container: string;
  encoding: string;
  size?: string;
  fps?: number;
  qualityLabel?: string;
  resolution?: string;
  audioQuality?: string;
  audioSampleRate?: string;
  audioChannels?: number;
  language?: string;
  audioTrackId?: string;
  audioRoles?: string[];
  audioLabel?: string;
  isDefaultAudio?: boolean;
  colorInfo?: {
    primaries?: string;
    transferCharacteristics?: string;
    matrixCoefficients?: string;
  };
}

export function buildProxyPlaybackUrl(params: {
  origin: string;
  videoId: string;
  formatId: string;
  itag: number;
  durSec: number;
  expireSec: number;
  clen: number;
  layout?: string | null;
  rev?: string | null;
  xtags?: string | null;
}): string {
  const u = new URL("/videoplayback", params.origin);
  u.searchParams.set("v", params.videoId);
  u.searchParams.set("fid", params.formatId);
  u.searchParams.set("itag", String(params.itag));
  u.searchParams.set("dur", params.durSec.toFixed(3));
  u.searchParams.set("expire", String(params.expireSec));
  if (params.clen > 0) {
    u.searchParams.set("clen", String(params.clen));
  }
  if (params.layout) {
    u.searchParams.set("layout", params.layout);
  }
  if (params.rev) {
    u.searchParams.set("rev", params.rev);
  }
  if (params.xtags) {
    u.searchParams.set("xtags", params.xtags);
  }
  return u.toString();
}

export function buildStaticDashMpdXml(
  durationSec: number,
  adaptiveFormats: AdaptiveFormatOutput[],
): string {
  const xmlEscape = (s: string) =>
    s
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;");

  const videos = adaptiveFormats.filter((f) => f.type.startsWith("video/"));
  const audios = adaptiveFormats.filter((f) => f.type.startsWith("audio/"));

  const renderRep = (f: AdaptiveFormatOutput, idx: number, isVideo: boolean): string => {
    const codecMatch = /codecs="([^"]+)"/.exec(f.type);
    const codecs = codecMatch ? codecMatch[1]! : "";
    const dims = f.size ? f.size.split("x") : [];
    const widthAttr = isVideo && dims[0] ? ` width="${dims[0]}"` : "";
    const heightAttr = isVideo && dims[1] ? ` height="${dims[1]}"` : "";
    const fpsAttr = isVideo && f.fps ? ` frameRate="${f.fps}"` : "";
    const sampleAttr = !isVideo && f.audioSampleRate ? ` audioSamplingRate="${f.audioSampleRate}"` : "";
    const audioCh = !isVideo && f.audioChannels
      ? `<AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="${f.audioChannels}"/>`
      : "";

    return `      <Representation id="${xmlEscape(`${f.itag}-${idx}`)}" codecs="${xmlEscape(codecs)}" bandwidth="${xmlEscape(f.bitrate)}"${widthAttr}${heightAttr}${fpsAttr}${sampleAttr}>${audioCh}<BaseURL>${xmlEscape(f.url)}</BaseURL><SegmentBase indexRange="${xmlEscape(f.index)}"><Initialization range="${xmlEscape(f.init)}"/></SegmentBase></Representation>`;
  };

  const groupByBaseMime = (list: AdaptiveFormatOutput[]) => {
    const groups = new Map<string, AdaptiveFormatOutput[]>();
    for (const item of list) {
      const base = item.type.split(";")[0]!.trim();
      const arr = groups.get(base) || [];
      arr.push(item);
      groups.set(base, arr);
    }
    return groups;
  };

  const groupAudio = (list: AdaptiveFormatOutput[]) => {
    const groups = new Map<
      string,
      {
        mime: string;
        lang?: string;
        roles: string[];
        label?: string;
        isDefault: boolean;
        items: AdaptiveFormatOutput[];
      }
    >();
    for (const item of list) {
      const mime = item.type.split(";")[0]!.trim();
      const lang = item.language?.trim() || undefined;
      const trackId = item.audioTrackId?.trim() || "";
      const label = item.audioLabel?.trim() || undefined;
      const isDefault = Boolean(item.isDefaultAudio);
      const rawRoles = [
        ...(isDefault ? ["main"] : []),
        ...(item.audioRoles ?? []),
      ];
      const roles = rawRoles.length
        ? [...new Set(rawRoles.map((r) => r.trim()).filter(Boolean))]
        : [];
      const key = `${mime}\0${lang ? lang.toLowerCase() : ""}\0${trackId}\0${roles.join(",")}\0${label || ""}`;
      const existing = groups.get(key);
      if (existing) {
        existing.isDefault ||= isDefault;
        existing.items.push(item);
      } else {
        groups.set(key, { mime, lang, roles, label, isDefault, items: [item] });
      }
    }
    return [...groups.values()].sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
  };

  let setId = 0;
  let repIdx = 0;
  const sets: string[] = [];
  for (const [mime, items] of groupByBaseMime(videos)) {
    sets.push(
      `    <AdaptationSet id="${setId++}" mimeType="${xmlEscape(mime)}" subsegmentAlignment="true" startWithSAP="1">\n${items.map((f) => renderRep(f, repIdx++, true)).join("\n")}\n    </AdaptationSet>`,
    );
  }
  for (const { mime, lang, roles, label, items } of groupAudio(audios)) {
    const langAttr = lang ? ` lang="${xmlEscape(lang)}"` : "";
    const roleLines = roles.map(
      (role) => `      <Role schemeIdUri="urn:mpeg:dash:role:2011" value="${xmlEscape(role)}"/>`,
    );
    const labelLines = label ? [`      <Label>${xmlEscape(label)}</Label>`] : [];
    const body = [...labelLines, ...roleLines, ...items.map((f) => renderRep(f, repIdx++, false))].join("\n");
    sets.push(
      `    <AdaptationSet id="${setId++}" mimeType="${xmlEscape(mime)}"${langAttr} subsegmentAlignment="true" startWithSAP="1">\n${body}\n    </AdaptationSet>`,
    );
  }

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" minBufferTime="PT1.500S" mediaPresentationDuration="PT${durationSec.toFixed(3)}S">`,
    `  <Period>`,
    ...sets,
    `  </Period>`,
    `</MPD>`,
  ].join("\n");
}

export type { DashByteRanges };
