import type { AdaptiveFormatOutput } from "../innertube/mappers.ts";
import type { StreamTargetRemote } from "./stream-target.ts";
import type { YtDlpFormat } from "./ytdlp.ts";

export function parseNumericItag(formatId: string, url?: string): number {
  if (url) {
    try {
      const itagParam = new URL(url).searchParams.get("itag");
      if (itagParam && /^\d+$/.test(itagParam)) return Number(itagParam);
    } catch {
      // Ignore
    }
  }
  const m = /^(\d+)/.exec(formatId);
  return m ? Number(m[1]) : 0;
}

export function extractUrlMeta(url: string | undefined, fallbackDurSec: number) {
  let expireSec = Math.floor(Date.now() / 1000) + 6 * 3600;
  let durSec = fallbackDurSec;
  let clen = 0;
  let lmt = "0";
  let xtags: string | null = null;

  if (url) {
    try {
      const u = new URL(url);
      const exp = u.searchParams.get("expire");
      if (exp && /^\d+$/.test(exp)) expireSec = Number(exp);
      const dur = u.searchParams.get("dur");
      if (dur && Number.isFinite(Number(dur)) && Number(dur) > 0) durSec = Number(dur);
      const c = u.searchParams.get("clen");
      if (c && /^\d+$/.test(c)) clen = Number(c);
      const l = u.searchParams.get("lmt");
      if (l) lmt = l;
      const x = u.searchParams.get("xtags");
      if (x) xtags = x;
    } catch {
      // Ignore invalid URL
    }
  }

  return { expireSec, durSec, clen, lmt, xtags };
}

export function isDirectDashFormat(f: YtDlpFormat): boolean {
  if (!f.url) return false;
  if (f.protocol !== "https" && f.protocol !== "http") return false;
  const hasVideo = Boolean(f.vcodec && f.vcodec !== "none");
  const hasAudio = Boolean(f.acodec && f.acodec !== "none");
  // Adaptive DASH streams are strictly video-only or audio-only
  if (hasVideo === hasAudio) return false;
  if (f.ext === "mhtml") return false;
  if (f.container && !f.container.endsWith("_dash")) return false;
  return true;
}

export function isDirectMuxedFormat(f: YtDlpFormat): boolean {
  if (!f.url) return false;
  if (f.protocol !== "https" && f.protocol !== "http") return false;
  const hasVideo = Boolean(f.vcodec && f.vcodec !== "none");
  const hasAudio = Boolean(f.acodec && f.acodec !== "none");
  return hasVideo && hasAudio && Boolean(f.width && f.height);
}

export function makeRangeKey(
  itag: number,
  isDrc: boolean,
  lang?: string | null,
  variant?: string | null,
): string {
  const base = `${itag}:${isDrc ? "drc" : "std"}:${(lang || "").toLowerCase()}`;
  return variant ? `${base}:${variant.toLowerCase()}` : base;
}

const AUDIO_TRACK_LANG_RE = /^([A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*)(?:\.|$)/;
const XTAGS_LANG_RE = /(?:^|:)lang=([A-Za-z]{2,3}(?:-[A-Za-z0-9]{1,8})*)(?:$|:)/;
const XTAGS_ACONT_RE = /(?:^|:)acont=([^:]+)(?:$|:)/;
const XTAGS_DRC_RE = /(?:^|:)drc=1(?:$|:)/;
const XTAGS_VB_RE = /(?:^|:)vb=1(?:$|:)/;

export interface ResolvedAudioTrackMeta {
  language?: string;
  audioTrackId?: string;
  audioRoles?: string[];
  audioLabel?: string;
  isDrc: boolean;
  isVb: boolean;
  isDescriptive: boolean;
  isDubbed: boolean;
  isSecondary: boolean;
  hasExplicitOriginal: boolean;
  hasExplicitSourceDefault: boolean;
  isOriginal: boolean;
  isSourceDefault: boolean;
  rangeVariant?: string;
}

function stripYtDlpDescSuffix(rawLang?: string | null): {
  language?: string;
  hadDescSuffix: boolean;
} {
  if (typeof rawLang !== "string") return { hadDescSuffix: false };
  const trimmed = rawLang.trim();
  if (!trimmed) return { hadDescSuffix: false };
  const lower = trimmed.toLowerCase();
  if (lower === "desc") {
    return { language: undefined, hadDescSuffix: true };
  }
  if (lower.endsWith("-desc")) {
    const stripped = trimmed.slice(0, -5).trim();
    return { language: stripped || undefined, hadDescSuffix: true };
  }
  return { language: trimmed, hadDescSuffix: false };
}

export function resolveAudioTrackMeta(input: {
  language?: string | null;
  languagePreference?: number | null;
  audioTrackId?: string | null;
  audioTrackDisplayName?: string | null;
  audioIsDefault?: boolean | null;
  formatId?: string | null;
  formatNote?: string | null;
  xtags?: string | null;
  isDrc?: boolean | null;
  isVb?: boolean | null;
  isDescriptive?: boolean | null;
  isDubbed?: boolean | null;
  isAutoDubbed?: boolean | null;
  isSecondary?: boolean | null;
  isOriginal?: boolean | null;
}): ResolvedAudioTrackMeta {
  const { language: explicitLang, hadDescSuffix } = stripYtDlpDescSuffix(input.language);
  const rawTrackId = typeof input.audioTrackId === "string" ? input.audioTrackId.trim() : "";
  const trackLangMatch = rawTrackId ? AUDIO_TRACK_LANG_RE.exec(rawTrackId) : null;
  const xtags = typeof input.xtags === "string" ? input.xtags : "";
  const xtagsLangMatch = xtags ? XTAGS_LANG_RE.exec(xtags) : null;
  const acont = xtags ? XTAGS_ACONT_RE.exec(xtags)?.[1]?.toLowerCase() : undefined;

  const language = explicitLang || trackLangMatch?.[1] || xtagsLangMatch?.[1] || undefined;

  const dotIdx = rawTrackId.lastIndexOf(".");
  const trackSuffix = dotIdx >= 0 ? rawTrackId.slice(dotIdx + 1) : "";
  const displayNameLower = String(input.audioTrackDisplayName || "").toLowerCase();
  const noteLower = String(input.formatNote || "").toLowerCase();
  const formatId = String(input.formatId || "");

  const isDrc = Boolean(input.isDrc) || (xtags ? XTAGS_DRC_RE.test(xtags) : false);
  const isVb =
    Boolean(input.isVb) ||
    /(?:^|-)vb(?:$|-)/i.test(formatId) ||
    (xtags ? XTAGS_VB_RE.test(xtags) : false);
  const isDescriptive =
    Boolean(input.isDescriptive) ||
    hadDescSuffix ||
    acont === "descriptive" ||
    trackSuffix === "2" ||
    /\bdescriptive\b/.test(displayNameLower) ||
    /\bdescriptive\b/.test(noteLower) ||
    (typeof input.languagePreference === "number" && input.languagePreference <= -10);
  const isAutoDubbed =
    Boolean(input.isAutoDubbed) || acont === "dubbed-auto" || trackSuffix === "10";
  const isManualDubbed =
    Boolean(input.isDubbed) ||
    acont === "dubbed" ||
    trackSuffix === "3" ||
    (!isAutoDubbed && /\bdubbed\b/.test(noteLower));
  const isDubbed = isManualDubbed || isAutoDubbed;
  const isSecondary =
    Boolean(input.isSecondary) || acont === "secondary" || trackSuffix === "6";
  const hasExplicitOriginal =
    acont === "original" ||
    trackSuffix === "4" ||
    /\boriginal\b/.test(displayNameLower) ||
    /\boriginal\b/.test(noteLower) ||
    (typeof input.languagePreference === "number" && input.languagePreference >= 10);
  const isOriginal =
    !isDescriptive &&
    !isDubbed &&
    !isSecondary &&
    !isDrc &&
    !isVb &&
    (Boolean(input.isOriginal) || hasExplicitOriginal);
  const hasExplicitSourceDefault =
    Boolean(input.audioIsDefault) ||
    /\(default\)/.test(noteLower) ||
    (typeof input.languagePreference === "number" && input.languagePreference >= 5);
  const isSourceDefault = !isDescriptive && !isDrc && !isVb && hasExplicitSourceDefault;

  const trackIdParts: string[] = [];
  if (rawTrackId) {
    trackIdParts.push(rawTrackId);
  } else if (isDescriptive) {
    trackIdParts.push("desc");
  } else if (isAutoDubbed) {
    trackIdParts.push("dub-auto");
  } else if (isManualDubbed) {
    trackIdParts.push("dub");
  } else if (isSecondary) {
    trackIdParts.push("secondary");
  } else if (hasExplicitOriginal) {
    trackIdParts.push("orig");
  }
  if (isDrc) trackIdParts.push("drc");
  if (isVb) trackIdParts.push("vb");
  const audioTrackId = trackIdParts.length > 0 ? trackIdParts.join(":") : undefined;

  const roles: string[] = [];
  if (isDescriptive) roles.push("description");
  if (isDubbed) roles.push("dub");
  if (isDrc || isVb) roles.push("enhanced-audio-intelligibility");
  const audioRoles = roles.length > 0 ? roles : undefined;

  const displayName =
    typeof input.audioTrackDisplayName === "string" ? input.audioTrackDisplayName.trim() : "";
  const qualifiers: string[] = [];
  if (isAutoDubbed && !/\bauto[-\s]?dub/i.test(displayName)) {
    qualifiers.push("Auto-dubbed");
  }
  if (isDrc) qualifiers.push("Stable Volume");
  if (isVb) qualifiers.push("Voice Boost");
  const audioLabel =
    qualifiers.length > 0
      ? displayName
        ? `${displayName} (${qualifiers.join(", ")})`
        : qualifiers.join(", ")
      : isAutoDubbed && displayName
        ? displayName
        : undefined;

  const rangeVariantParts: string[] = [];
  if (isDescriptive) rangeVariantParts.push("desc");
  else if (isAutoDubbed) rangeVariantParts.push("dub-auto");
  else if (isManualDubbed) rangeVariantParts.push("dub");
  else if (isSecondary) rangeVariantParts.push("secondary");
  else if (hasExplicitOriginal) rangeVariantParts.push("orig");
  if (isVb) rangeVariantParts.push("vb");
  const rangeVariant = rangeVariantParts.length > 0 ? rangeVariantParts.join(":") : undefined;

  return {
    language,
    audioTrackId,
    audioRoles,
    audioLabel,
    isDrc,
    isVb,
    isDescriptive,
    isDubbed,
    isSecondary,
    hasExplicitOriginal,
    hasExplicitSourceDefault,
    isOriginal,
    isSourceDefault,
    rangeVariant,
  };
}

export function applyDefaultAudioSelection(
  audioEntries: Array<{ out: AdaptiveFormatOutput; meta: ResolvedAudioTrackMeta }>,
): void {
  if (audioEntries.length === 0) return;
  const hasDistinctTracks =
    audioEntries.some(
      (e) =>
        e.meta.isDubbed ||
        e.meta.isDescriptive ||
        e.meta.isSecondary ||
        e.meta.isDrc ||
        e.meta.isVb ||
        Boolean(e.meta.audioTrackId),
    ) ||
    new Set(audioEntries.map((e) => (e.meta.language || "").toLowerCase())).size > 1;

  const explicitOriginals = audioEntries.filter(
    (e) => e.meta.isOriginal && e.meta.hasExplicitOriginal,
  );
  if (explicitOriginals.length > 0) {
    for (const e of explicitOriginals) e.out.isDefaultAudio = true;
    return;
  }

  const taggedInferredOriginals = audioEntries.filter(
    (e) => e.meta.isOriginal && Boolean(e.meta.language || e.meta.audioTrackId),
  );
  if (taggedInferredOriginals.length > 0) {
    if (hasDistinctTracks) {
      for (const e of taggedInferredOriginals) e.out.isDefaultAudio = true;
    }
    return;
  }

  const defaults = audioEntries.filter((e) => e.meta.isSourceDefault);
  if (defaults.length > 0) {
    for (const e of defaults) e.out.isDefaultAudio = true;
    return;
  }

  const untaggedInferredOriginals = audioEntries.filter((e) => e.meta.isOriginal);
  if (untaggedInferredOriginals.length > 0 && hasDistinctTracks) {
    for (const e of untaggedInferredOriginals) e.out.isDefaultAudio = true;
  }
}

function isVisionOsClientUrl(url?: string): boolean {
  if (!url) return false;
  try {
    return new URL(url).searchParams.get("c")?.toUpperCase() === "VISIONOS";
  } catch {
    return false;
  }
}

/**
 * When yt-dlp runs with multiple player clients (e.g. `visionos,default,-tv_samsung`),
 * multiple clients can emit entries with the same `format_id`. Prefer the first
 * entry — upgrading only if a later duplicate comes from `VISIONOS` while the
 * earlier one did not — so `default` client URLs never clobber `VISIONOS` URLs.
 */
export function deduplicateYtDlpFormats(formats: YtDlpFormat[]): YtDlpFormat[] {
  const byId = new Map<string, number>();
  const out: YtDlpFormat[] = [];

  for (const fmt of formats) {
    const existingIdx = byId.get(fmt.format_id);
    if (existingIdx === undefined) {
      byId.set(fmt.format_id, out.length);
      out.push(fmt);
    } else if (isVisionOsClientUrl(fmt.url) && !isVisionOsClientUrl(out[existingIdx]?.url)) {
      out[existingIdx] = fmt;
    }
  }

  return out;
}

export function isYtDlpFormatDrc(fmt: YtDlpFormat): boolean {
  return fmt.format_id.includes("drc") || (fmt.format_note || "").includes("DRC");
}

export function getYtDlpFormatExactClen(fmt: YtDlpFormat): number {
  const meta = extractUrlMeta(fmt.url, 0);
  return meta.clen || Number(fmt.filesize || 0);
}

// yt-dlp's JSON is not validated: an approximate size that is not a number counts as unknown (0),
// because NaN would pass every disk budget comparison once it reached a reservation.
export function getYtDlpFormatApproxSize(fmt: YtDlpFormat): number {
  return getYtDlpFormatExactClen(fmt) || Number(fmt.filesize_approx) || 0;
}

/**
 * Resolve a real, byte-compatible `yt-dlp` `format_id` for a remote target
 * (needed when the target came from fast InnerTube with a synthetic `formatId`
 * such as `251-en-US-en-US.4`).
 */
export function findMatchingYtDlpFormatId(
  formats: YtDlpFormat[],
  target: Pick<StreamTargetRemote, "formatId" | "itag" | "clen" | "isDrc" | "lmt" | "xtags">,
): string | null {
  const deduped = deduplicateYtDlpFormats(formats);
  const targetIsDrc = Boolean(target.isDrc || target.formatId.includes("drc"));
  const targetLmt = target.lmt && target.lmt !== "0" ? target.lmt : "";

  const matchesMeta = (f: YtDlpFormat): boolean => {
    const urlMeta = extractUrlMeta(f.url, 0);
    if (targetLmt && urlMeta.lmt !== targetLmt) {
      return false;
    }
    if (target.xtags && urlMeta.xtags !== target.xtags) {
      return false;
    }
    return true;
  };

  const exact = deduped.find((f) => f.format_id === target.formatId);
  if (exact && matchesMeta(exact)) {
    const fmtClen = getYtDlpFormatExactClen(exact);
    if (target.clen === 0 || fmtClen === target.clen) {
      return exact.format_id;
    }
  }

  if (target.itag > 0) {
    const sameItagAndDrc = deduped.filter(
      (f) =>
        parseNumericItag(f.format_id, f.url) === target.itag &&
        isYtDlpFormatDrc(f) === targetIsDrc &&
        matchesMeta(f),
    );
    if (target.clen > 0) {
      const byteExact = sameItagAndDrc.find((f) => getYtDlpFormatExactClen(f) === target.clen);
      if (byteExact) return byteExact.format_id;
    } else if (sameItagAndDrc.length === 1) {
      return sameItagAndDrc[0]!.format_id;
    }
  }

  return null;
}

function coldAudioPriority(meta: ResolvedAudioTrackMeta): number {
  // A processed track can be the only encoding of the original voice in the buffer.
  if (meta.isDescriptive) return 0;
  const alternate = meta.isDubbed || meta.isSecondary;
  if (meta.hasExplicitOriginal && !alternate) return 4;
  if (meta.hasExplicitSourceDefault) return 3;
  return alternate ? 1 : 2;
}

function rankColdAudio(format: YtDlpFormat) {
  const meta = resolveAudioTrackMeta({
    language: format.language,
    languagePreference: format.language_preference,
    formatId: format.format_id,
    formatNote: format.format_note,
    xtags: extractUrlMeta(format.url, 0).xtags,
    isDrc: isYtDlpFormatDrc(format),
  });
  return {
    format,
    priority: coldAudioPriority(meta),
    isDrc: meta.isDrc,
    isVb: meta.isVb,
    isAac: /^mp4a/i.test(format.acodec || ""),
    bitrate: format.abr || format.tbr || 0,
  };
}

/**
 * Deterministically select the best MP4 video (`<= maxHeight`, preferring H.264/avc1)
 * and M4A/MP4 audio tracks for cold Tier 3 buffering so the downloaded `format_id`
 * matches the advertised codec, resolution, and frame rate 1:1.
 */
export function selectColdTier3Formats(
  formats: YtDlpFormat[],
  maxHeight: number,
): { video: YtDlpFormat | null; audio: YtDlpFormat | null } {
  const deduped = deduplicateYtDlpFormats(formats);

  const videoCandidates = deduped.filter(
    (f) =>
      f.ext === "mp4" &&
      Boolean(f.vcodec && f.vcodec !== "none") &&
      (!f.acodec || f.acodec === "none") &&
      (f.height || 0) > 0 &&
      (f.height || 0) <= maxHeight,
  );
  videoCandidates.sort((a, b) => {
    const aAvc = /^avc1/i.test(a.vcodec || "") ? 1 : 0;
    const bAvc = /^avc1/i.test(b.vcodec || "") ? 1 : 0;
    if (bAvc !== aAvc) return bAvc - aAvc;
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    const fpsDiff = (b.fps || 0) - (a.fps || 0);
    if (fpsDiff !== 0) return fpsDiff;
    return (b.tbr || b.vbr || 0) - (a.tbr || a.vbr || 0);
  });

  const audioCandidates = deduped.filter(
    (f) =>
      (f.ext === "m4a" || f.ext === "mp4") &&
      Boolean(f.acodec && f.acodec !== "none") &&
      (!f.vcodec || f.vcodec === "none"),
  ).map(rankColdAudio);
  audioCandidates.sort((a, b) => {
    if (a.priority !== b.priority) return b.priority - a.priority;
    if (a.isDrc !== b.isDrc) return a.isDrc ? 1 : -1;
    if (a.isVb !== b.isVb) return a.isVb ? 1 : -1;
    if (a.isAac !== b.isAac) return a.isAac ? -1 : 1;
    return b.bitrate - a.bitrate;
  });

  return {
    video: videoCandidates[0] ?? null,
    audio: audioCandidates[0]?.format ?? null,
  };
}
