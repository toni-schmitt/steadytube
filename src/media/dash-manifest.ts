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
