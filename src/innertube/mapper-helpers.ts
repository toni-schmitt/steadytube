import type { InvidiousThumbnail } from "./invidious-types.ts";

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
    (match) => {
      // Sentence punctuation after a link is not part of it; a closing parenthesis is when the
      // link opened it, as in Wikipedia paths like /wiki/Foo_(bar).
      let url = match;
      while (/[.,:!?]$/.test(url) || (url.endsWith(")") && url.split("(").length < url.split(")").length)) {
        url = url.slice(0, -1);
      }
      return `<a href="${url}" target="_blank" rel="noopener noreferrer">${url}</a>${match.slice(url.length)}`;
    },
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

export function firstDisplayText(...candidates: unknown[]): string {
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

  // Pad up to 4 entries by resizing/duplicating the highest-res available avatar
  const best = parsed.reduce((a, b) => (b.width >= a.width ? b : a));
  while (parsed.length < 4) {
    const targetSize = sizes[parsed.length] ?? 176;
    const resizedUrl = /=s\d+/.test(best.url)
      ? best.url.replace(/=s\d+/, `=s${targetSize}`)
      : best.url;
    parsed.push({ url: resizedUrl, width: targetSize, height: targetSize });
  }

  return parsed.sort((a, b) => a.width - b.width);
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

export function extractBrowseId(node: any): string {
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

export function hasVerifiedAttachment(textNode: any): boolean {
  const runs: any[] = Array.isArray(textNode?.runs) ? textNode.runs : [];
  for (const run of runs) {
    const sources: any[] = run?.attachment?.element?.type?.imageType?.image?.sources || [];
    for (const src of sources) {
      const name = String(src?.clientResource?.imageName || "");
      if (/CHECK_CIRCLE|VERIFIED|MUSIC_FILLED|OFFICIAL_ARTIST|AUDIO_BADGE/i.test(name)) {
        return true;
      }
    }
  }
  return false;
}
