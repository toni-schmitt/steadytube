import fs from "node:fs";
import type { FetchLike } from "../net/ipv4-fetch.ts";
import {
  MAX_DASH_HEADER_PROBE_BYTES,
  sha256Hex,
  type DashByteRanges,
} from "./dash-ranges.ts";
import {
  MAX_SIDX_BOX_BYTES,
  findChildBox,
  parseMp4DashRanges,
  readMp4BoxHeader,
} from "./mp4-dash-index.ts";
import {
  parseCuesElementHeaderAt,
  parseWebmDashRanges,
} from "./webm-dash-ranges.ts";

export {
  MAX_DASH_HEADER_PROBE_BYTES,
  computeFileRangeSha256,
  sha256Hex,
  type DashByteRanges,
} from "./dash-ranges.ts";
export {
  hasValidGlobalMp4Sidx,
  parseMp4DashRanges,
} from "./mp4-dash-index.ts";
export {
  parseCuesElementHeaderAt,
  parseWebmDashRanges,
  type WebmProbeResult,
} from "./webm-dash-ranges.ts";

const ALLOWED_GOOGLEVIDEO_HOST = /^[a-z0-9-]+\.googlevideo\.com$/i;

export interface ProbedMp4TrackMetadata {
  durationSec?: number;
  width?: number;
  height?: number;
  codec?: string;
  isVideo?: boolean;
  isAudio?: boolean;
}

function parseSampleEntryCodec(buf: Uint8Array, view: DataView, stsdBodyStart: number, stsdEnd: number): string | undefined {
  // FullBox: version(1) + flags(3) + entry_count(4)
  if (stsdBodyStart + 8 > stsdEnd) return undefined;
  const entryCount = view.getUint32(stsdBodyStart + 4, false);
  if (entryCount < 1) return undefined;
  const entryStart = stsdBodyStart + 8;
  const entry = readMp4BoxHeader(buf, view, entryStart, stsdEnd);
  if (!entry) return undefined;

  const fourcc = entry.type;
  const hex2 = (n: number) => n.toString(16).padStart(2, "0");
  const dec2 = (n: number) => String(n).padStart(2, "0");

  if (fourcc === "avc1" || fourcc === "avc3") {
    const childStart = entryStart + 86; // 8 hdr + 78 VisualSampleEntry fields
    if (childStart < entry.end) {
      const avcc = findChildBox(buf, view, childStart, entry.end, "avcC");
      if (avcc && avcc.bodyStart + 4 <= avcc.end) {
        const p = buf[avcc.bodyStart + 1]!;
        const c = buf[avcc.bodyStart + 2]!;
        const l = buf[avcc.bodyStart + 3]!;
        return `${fourcc}.${hex2(p)}${hex2(c)}${hex2(l)}`;
      }
    }
    return "avc1.640028";
  }

  if (fourcc === "vp09") {
    const childStart = entryStart + 86;
    if (childStart < entry.end) {
      const vpcc = findChildBox(buf, view, childStart, entry.end, "vpcC");
      if (vpcc && vpcc.bodyStart + 7 <= vpcc.end) {
        const profile = buf[vpcc.bodyStart + 4]!;
        const level = buf[vpcc.bodyStart + 5]!;
        const bitDepth = (buf[vpcc.bodyStart + 6]! >> 4) & 0x0f;
        return `vp09.${dec2(profile)}.${dec2(level)}.${dec2(bitDepth || 8)}`;
      }
    }
    return "vp09.00.10.08";
  }

  if (fourcc === "av01") {
    const childStart = entryStart + 86;
    if (childStart < entry.end) {
      const av1c = findChildBox(buf, view, childStart, entry.end, "av1C");
      if (av1c && av1c.bodyStart + 3 <= av1c.end) {
        const b1 = buf[av1c.bodyStart + 1]!;
        const b2 = buf[av1c.bodyStart + 2]!;
        const profile = (b1 >> 5) & 0x07;
        const level = b1 & 0x1f;
        const tier = (b2 >> 7) & 1 ? "H" : "M";
        const highBit = (b2 >> 6) & 1;
        const twelveBit = (b2 >> 5) & 1;
        const bitDepth = highBit ? (twelveBit ? 12 : 10) : 8;
        return `av01.${profile}.${dec2(level)}${tier}.${dec2(bitDepth)}`;
      }
    }
    return "av01.0.04M.08";
  }

  if (fourcc === "mp4a") {
    // Parse exact MPEG-4 audioObjectType from `esds` (AudioSampleEntry fixed size = 36, or 52 for QT v1)
    // instead of guessing AAC-LC ("mp4a.40.2") which would clobber HE-AAC ("mp4a.40.5").
    const readDescLen = (pos: number, limit: number): { len: number; next: number } | null => {
      let len = 0;
      let i = 0;
      while (i < 4 && pos + i < limit) {
        const b = buf[pos + i]!;
        len = (len << 7) | (b & 0x7f);
        i++;
        if ((b & 0x80) === 0) return { len, next: pos + i };
      }
      return null;
    };
    const esds =
      (entryStart + 36 < entry.end ? findChildBox(buf, view, entryStart + 36, entry.end, "esds") : null) ||
      (entryStart + 52 < entry.end ? findChildBox(buf, view, entryStart + 52, entry.end, "esds") : null);
    if (esds && esds.bodyStart + 8 <= esds.end) {
      let pos = esds.bodyStart + 4; // skip FullBox version(1) + flags(3)
      let limit = esds.end;
      if (pos < limit && buf[pos] === 0x03) {
        const esLen = readDescLen(pos + 1, limit);
        if (!esLen || esLen.next + esLen.len > limit) return undefined;
        pos = esLen.next;
        limit = esLen.next + esLen.len;
        if (pos + 3 > limit) return undefined;
        const flags = buf[pos + 2]!;
        pos += 3; // ES_ID(2) + flags(1)
        if (flags & 0x80) pos += 2;
        if (flags & 0x40) {
          if (pos >= limit) return undefined;
          pos += 1 + buf[pos]!;
        }
        if (flags & 0x20) pos += 2;
        if (pos > limit) return undefined;
      }
      if (pos < limit && buf[pos] === 0x04) {
        const dcLen = readDescLen(pos + 1, limit);
        if (!dcLen || dcLen.len < 13 || dcLen.next + dcLen.len > limit) return undefined;
        const dcEnd = dcLen.next + dcLen.len;
        const objectTypeIndication = buf[dcLen.next]!;
        pos = dcLen.next + 13;
        if (objectTypeIndication === 0x40) {
          if (pos < dcEnd && buf[pos] === 0x05) {
            const dsiLen = readDescLen(pos + 1, dcEnd);
            if (!dsiLen || dsiLen.len < 1 || dsiLen.next + dsiLen.len > dcEnd) return undefined;
            const dsiEnd = dsiLen.next + dsiLen.len;
            let aot = (buf[dsiLen.next]! >> 3) & 0x1f;
            if (aot === 31) {
              if (dsiLen.next + 1 >= dsiEnd) return undefined;
              aot = 32 + (((buf[dsiLen.next]! & 0x07) << 3) | ((buf[dsiLen.next + 1]! >> 5) & 0x07));
            }
            if (aot > 0) return `mp4a.40.${aot}`;
          }
          return undefined;
        }
        if (objectTypeIndication > 0) {
          return `mp4a.${hex2(objectTypeIndication)}`;
        }
      }
    }
    return undefined;
  }
  if (fourcc === "Opus") {
    return "opus";
  }
  if (fourcc === "hev1" || fourcc === "hvc1" || fourcc === "ac-3" || fourcc === "ec-3") {
    return fourcc;
  }
  return undefined;
}

/**
 * Inspect top-level `moov` (and `sidx` fallback duration) of an MP4/M4A file on disk
 * to extract exact codec string, video dimensions, handler type, and duration without
 * spawning external `ffprobe`.
 */
export function probeMp4TrackMetadata(filePath: string): ProbedMp4TrackMetadata | null {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return null;
  }

  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 24) return null;

    const hdr = new Uint8Array(16);
    const hdrView = new DataView(hdr.buffer);

    let offset = 0;
    let moovOffset = -1;
    let moovSize = 0;
    let moovHeaderSize = 8;
    let sidxOffset = -1;
    let sidxSize = 0;
    let sidxHeaderSize = 8;

    while (offset + 8 <= fileSize) {
      const toRead = Math.min(16, fileSize - offset);
      const n = fs.readSync(fd, hdr, 0, toRead, offset);
      if (n < 8) break;
      let size = hdrView.getUint32(0, false);
      const type = String.fromCharCode(hdr[4]!, hdr[5]!, hdr[6]!, hdr[7]!);
      let headerSize = 8;
      if (size === 1) {
        if (n < 16) break;
        size = hdrView.getUint32(8, false) * 0x100000000 + hdrView.getUint32(12, false);
        headerSize = 16;
      } else if (size === 0) {
        size = fileSize - offset;
      }
      if (!Number.isFinite(size) || size < headerSize || offset + size > fileSize) break;
      if (type === "moov" && moovOffset < 0) {
        moovOffset = offset;
        moovSize = size;
        moovHeaderSize = headerSize;
      } else if (type === "sidx" && sidxOffset < 0) {
        sidxOffset = offset;
        sidxSize = size;
        sidxHeaderSize = headerSize;
      } else if ((type === "moof" || type === "mdat") && moovOffset >= 0) {
        break;
      }
      offset += size;
    }

    if (moovOffset < 0 || moovSize <= moovHeaderSize || moovSize > 4 * 1024 * 1024) {
      return null;
    }

    const moovBuf = new Uint8Array(moovSize);
    if (fs.readSync(fd, moovBuf, 0, moovSize, moovOffset) < moovSize) {
      return null;
    }
    const view = new DataView(moovBuf.buffer);
    const moovBodyStart = moovHeaderSize;
    const moovEnd = moovSize;

    const meta: ProbedMp4TrackMetadata = {};

    // 1. mvhd duration & timescale
    let mvhdTimescale = 0;
    const mvhd = findChildBox(moovBuf, view, moovBodyStart, moovEnd, "mvhd");
    if (mvhd && mvhd.bodyStart + 20 <= mvhd.end) {
      const ver = moovBuf[mvhd.bodyStart]!;
      let dur = 0;
      if (ver === 0 && mvhd.bodyStart + 20 <= mvhd.end) {
        mvhdTimescale = view.getUint32(mvhd.bodyStart + 12, false);
        dur = view.getUint32(mvhd.bodyStart + 16, false);
      } else if (ver === 1 && mvhd.bodyStart + 32 <= mvhd.end) {
        mvhdTimescale = view.getUint32(mvhd.bodyStart + 20, false);
        dur = view.getUint32(mvhd.bodyStart + 24, false) * 0x100000000 + view.getUint32(mvhd.bodyStart + 28, false);
      }
      if (mvhdTimescale > 0 && dur > 0) {
        meta.durationSec = dur / mvhdTimescale;
      }
    }

    // 2. mvex -> mehd fragment duration if mvhd duration was 0 (empty_moov)
    if (!meta.durationSec && mvhdTimescale > 0) {
      const mvex = findChildBox(moovBuf, view, moovBodyStart, moovEnd, "mvex");
      if (mvex) {
        const mehd = findChildBox(moovBuf, view, mvex.bodyStart, mvex.end, "mehd");
        if (mehd && mehd.bodyStart + 8 <= mehd.end) {
          const ver = moovBuf[mehd.bodyStart]!;
          const fragDur =
            ver === 1 && mehd.bodyStart + 12 <= mehd.end
              ? view.getUint32(mehd.bodyStart + 4, false) * 0x100000000 + view.getUint32(mehd.bodyStart + 8, false)
              : view.getUint32(mehd.bodyStart + 4, false);
          if (fragDur > 0) {
            meta.durationSec = fragDur / mvhdTimescale;
          }
        }
      }
    }

    // 3. sidx subsegment duration sum if still 0 (common with +empty_moov+global_sidx)
    if (!meta.durationSec && sidxOffset >= 0 && sidxSize > sidxHeaderSize + 24 && sidxSize <= MAX_SIDX_BOX_BYTES) {
      const sidxBuf = new Uint8Array(sidxSize);
      if (fs.readSync(fd, sidxBuf, 0, sidxSize, sidxOffset) === sidxSize) {
        const sv = new DataView(sidxBuf.buffer);
        const sb = sidxHeaderSize;
        const ver = sidxBuf[sb]!;
        const ts = sv.getUint32(sb + 8, false);
        const refCountPos = ver === 0 ? sb + 22 : sb + 30;
        if (ts > 0 && refCountPos + 2 <= sidxSize) {
          const refCount = sv.getUint16(refCountPos, false);
          const entriesStart = refCountPos + 2;
          if (entriesStart + refCount * 12 <= sidxSize) {
            let totalSubDur = 0;
            for (let i = 0; i < refCount; i++) {
              totalSubDur += sv.getUint32(entriesStart + i * 12 + 4, false);
            }
            if (totalSubDur > 0) {
              meta.durationSec = totalSubDur / ts;
            }
          }
        }
      }
    }

    // 4. First trak: tkhd (width/height), mdia/hdlr (vide/soun), mdia/minf/stbl/stsd (codec)
    const trak = findChildBox(moovBuf, view, moovBodyStart, moovEnd, "trak");
    if (trak) {
      const tkhd = findChildBox(moovBuf, view, trak.bodyStart, trak.end, "tkhd");
      if (tkhd && tkhd.bodyStart + 84 <= tkhd.end) {
        const ver = moovBuf[tkhd.bodyStart]!;
        const dimOff = ver === 1 ? tkhd.bodyStart + 88 : tkhd.bodyStart + 76;
        if (dimOff + 8 <= tkhd.end) {
          const w = Math.round(view.getUint32(dimOff, false) / 65536);
          const h = Math.round(view.getUint32(dimOff + 4, false) / 65536);
          if (w > 0 && h > 0) {
            meta.width = w;
            meta.height = h;
          }
        }
      }
      const mdia = findChildBox(moovBuf, view, trak.bodyStart, trak.end, "mdia");
      if (mdia) {
        const hdlr = findChildBox(moovBuf, view, mdia.bodyStart, mdia.end, "hdlr");
        if (hdlr && hdlr.bodyStart + 12 <= hdlr.end) {
          const handler = String.fromCharCode(
            moovBuf[hdlr.bodyStart + 8]!,
            moovBuf[hdlr.bodyStart + 9]!,
            moovBuf[hdlr.bodyStart + 10]!,
            moovBuf[hdlr.bodyStart + 11]!,
          );
          if (handler === "vide") meta.isVideo = true;
          else if (handler === "soun") meta.isAudio = true;
        }
        const minf = findChildBox(moovBuf, view, mdia.bodyStart, mdia.end, "minf");
        const stbl = minf ? findChildBox(moovBuf, view, minf.bodyStart, minf.end, "stbl") : null;
        const stsd = stbl ? findChildBox(moovBuf, view, stbl.bodyStart, stbl.end, "stsd") : null;
        if (stsd) {
          meta.codec = parseSampleEntryCodec(moovBuf, view, stsd.bodyStart, stsd.end);
        }
      }
    }

    if (
      meta.codec === undefined &&
      meta.width === undefined &&
      meta.height === undefined &&
      meta.durationSec === undefined
    ) {
      return null;
    }
    return meta;
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Probe DASH init/index byte ranges from a local file on disk (used for Tier 3 ephemeral buffers).
 */
export function probeLocalFileDashRanges(
  filePath: string,
  mimeType: string,
  maxHeaderReadBytes = 65536,
  knownCuesOffset?: number,
): DashByteRanges | null {
  const fd = fs.openSync(filePath, "r");
  try {
    const stat = fs.fstatSync(fd);
    const cap = Math.max(65536, Math.min(maxHeaderReadBytes, MAX_DASH_HEADER_PROBE_BYTES));
    const readLen = Math.min(stat.size, cap);
    if (readLen < 16) return null;
    const buf = new Uint8Array(readLen);
    fs.readSync(fd, buf, 0, readLen, 0);

    if (mimeType.includes("webm")) {
      const parsed = parseWebmDashRanges(buf);
      if (parsed.ranges) {
        return parsed.ranges.indexEnd < stat.size ? parsed.ranges : null;
      }
      const cuesOffset = parsed.cuesOffset ?? knownCuesOffset;
      if (cuesOffset !== undefined && parsed.initEnd !== undefined && cuesOffset >= 0 && cuesOffset < stat.size) {
        const hdrBuf = new Uint8Array(Math.min(32, stat.size - cuesOffset));
        fs.readSync(fd, hdrBuf, 0, hdrBuf.byteLength, cuesOffset);
        const resolved = parseCuesElementHeaderAt(hdrBuf, cuesOffset, parsed.initEnd);
        if (resolved && resolved.indexEnd < stat.size) {
          return resolved;
        }
      }
      return null;
    }

    const mp4 = parseMp4DashRanges(buf);
    return mp4 && mp4.indexEnd < stat.size ? mp4 : null;
  } finally {
    fs.closeSync(fd);
  }
}

async function readBoundedBytes(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remaining = maxBytes - total;
      const slice = value.byteLength > remaining ? value.subarray(0, remaining) : value;
      chunks.push(slice);
      total += slice.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

function hasDisallowedContentEncoding(res: Response): boolean {
  const ce = (res.headers.get("content-encoding") || "").trim().toLowerCase();
  return ce.length > 0 && ce !== "identity";
}

function parseStrictPartialContentRange(
  header: string | null,
): { start: number; end: number; total: number | null } | null {
  if (!header) return null;
  const m = /^bytes\s+(\d+)-(\d+)\/(\d+|\*)$/i.exec(header.trim());
  if (!m) return null;
  const start = Number(m[1]);
  const end = Number(m[2]);
  const total = m[3] === "*" ? null : Number(m[3]);
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    start < 0 ||
    end < start ||
    (total !== null && (!Number.isFinite(total) || end >= total))
  ) {
    return null;
  }
  return { start, end, total };
}

function buildProbeHeaders(
  extraHeaders: Record<string, string> | undefined,
  rangeValue: string,
): Record<string, string> {
  const deduped = new Map<string, [string, string]>();
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      const lower = key.toLowerCase();
      if (lower === "range" || lower === "if-range" || lower === "accept-encoding") {
        continue;
      }
      deduped.set(lower, [key, value]);
    }
  }
  const out: Record<string, string> = {};
  for (const [key, value] of deduped.values()) {
    out[key] = value;
  }
  out["Range"] = rangeValue;
  out["Accept-Encoding"] = "identity";
  return out;
}

/**
 * Probe DASH init/index byte ranges from an upstream HTTP(S) URL over IPv4
 * using a strictly bounded byte-range GET (bytes=0-16383).
 */
export async function probeRemoteDashRanges(
  url: string,
  mimeType: string,
  fetchFn: FetchLike,
  extraHeaders?: Record<string, string>,
): Promise<DashByteRanges | null> {
  const MAX_HEADER_PROBE = 16384;
  const probeHeaders = buildProbeHeaders(extraHeaders, `bytes=0-${MAX_HEADER_PROBE - 1}`);

  const res = await fetchFn(url, {
    method: "GET",
    headers: probeHeaders,
    timeoutMs: 8_000,
    signal: AbortSignal.timeout(8_000),
    httpsOnly: true,
    publicIpv4Only: true,
    allowedHost: (h) => ALLOWED_GOOGLEVIDEO_HOST.test(h),
  });

  // Only parse partial responses (or bounded byte 0 prefix); reject compressed raw bodies
  if ((res.status !== 206 && res.status !== 200) || hasDisallowedContentEncoding(res)) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  let validPrefixEnd: number | null = null;
  let knownTotal: number | null = null;
  if (res.status === 206) {
    const cr = parseStrictPartialContentRange(res.headers.get("content-range"));
    if (!cr || cr.start !== 0 || cr.end > MAX_HEADER_PROBE - 1) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (cr.total !== null) {
      knownTotal = cr.total;
    }
    const cl = res.headers.get("content-length");
    const expectedLen = cr.end - cr.start + 1;
    if (cl !== null && (!/^\d+$/.test(cl.trim()) || Number(cl.trim()) !== expectedLen)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    validPrefixEnd = cr.end;
  } else {
    const cl = res.headers.get("content-length");
    if (cl !== null && /^\d+$/.test(cl.trim())) {
      knownTotal = Number(cl.trim());
    }
  }

  const buf = await readBoundedBytes(res, MAX_HEADER_PROBE + 1);
  if (buf.byteLength < 16) return null;
  if (validPrefixEnd !== null && buf.byteLength !== validPrefixEnd + 1) {
    return null;
  }
  if (res.status === 200 && knownTotal === null && buf.byteLength <= MAX_HEADER_PROBE) {
    knownTotal = buf.byteLength;
  }
  const prefixBuf = buf.byteLength > MAX_HEADER_PROBE ? buf.subarray(0, MAX_HEADER_PROBE) : buf;

  const attachHashes = (ranges: DashByteRanges | null, totalBound: number | null = knownTotal): DashByteRanges | null => {
    if (!ranges) return null;
    if (totalBound !== null && (ranges.initEnd >= totalBound || ranges.indexEnd >= totalBound)) {
      return null;
    }
    if (ranges.initEnd < prefixBuf.byteLength) {
      ranges.initHash = sha256Hex(prefixBuf.subarray(ranges.initStart, ranges.initEnd + 1));
    }
    if (ranges.indexEnd < prefixBuf.byteLength) {
      ranges.indexHash = sha256Hex(prefixBuf.subarray(ranges.indexStart, ranges.indexEnd + 1));
    }
    return ranges;
  };

  if (mimeType.includes("webm")) {
    const parsed = parseWebmDashRanges(prefixBuf);
    if (parsed.ranges) return attachHashes(parsed.ranges);
    if (parsed.cuesOffset !== undefined && parsed.initEnd !== undefined) {
      if (knownTotal !== null && parsed.cuesOffset >= knownTotal) {
        return null;
      }
      const cuesMaxEnd = parsed.cuesOffset + 31;
      const cuesHeaders = buildProbeHeaders(extraHeaders, `bytes=${parsed.cuesOffset}-${cuesMaxEnd}`);
      const cuesRes = await fetchFn(url, {
        method: "GET",
        headers: cuesHeaders,
        timeoutMs: 8_000,
        signal: AbortSignal.timeout(8_000),
        httpsOnly: true,
        publicIpv4Only: true,
        allowedHost: (h) => ALLOWED_GOOGLEVIDEO_HOST.test(h),
      });
      if (cuesRes.status === 206 && !hasDisallowedContentEncoding(cuesRes)) {
        const cr = parseStrictPartialContentRange(cuesRes.headers.get("content-range"));
        const rawCl = cuesRes.headers.get("content-length");
        const expectedLen = cr ? cr.end - cr.start + 1 : 0;
        const clOk = rawCl === null || (/^\d+$/.test(rawCl.trim()) && Number(rawCl.trim()) === expectedLen);
        const totalOk =
          !cr ||
          cr.total === null ||
          knownTotal === null ||
          cr.total === knownTotal;
        if (cr && cr.start === parsed.cuesOffset && cr.end <= cuesMaxEnd && totalOk && clOk) {
          const hdrBuf = await readBoundedBytes(cuesRes, 33);
          if (hdrBuf.byteLength === expectedLen) {
            return attachHashes(
              parseCuesElementHeaderAt(hdrBuf, parsed.cuesOffset, parsed.initEnd),
              cr.total ?? knownTotal,
            );
          }
          return null;
        }
      }
      await cuesRes.body?.cancel().catch(() => {});
    }
    return null;
  }

  return attachHashes(parseMp4DashRanges(prefixBuf));
}

/**
 * Fetch bounded byte ranges for `init` and/or `index` from a candidate remote URL
 * over IPv4 and verify their SHA-256 digests match the already-verified digests of
 * the active playback representation before accepting a remote recovery replacement.
 */
export async function verifyRemoteDashRangeDigests(
  url: string,
  expected: {
    initRange?: { start: number; end: number };
    indexRange?: { start: number; end: number };
    initHash?: string;
    indexHash?: string;
    expectedTotal?: number;
  },
  fetchFn: FetchLike,
  extraHeaders?: Record<string, string>,
): Promise<{ initHash?: string; indexHash?: string } | null> {
  const fetchExactRangeHash = async (start: number, end: number): Promise<string | null> => {
    const len = end - start + 1;
    if (len <= 0 || len > MAX_DASH_HEADER_PROBE_BYTES) return null;
    const digestHeaders = buildProbeHeaders(extraHeaders, `bytes=${start}-${end}`);
    const res = await fetchFn(url, {
      method: "GET",
      headers: digestHeaders,
      timeoutMs: 8_000,
      signal: AbortSignal.timeout(8_000),
      httpsOnly: true,
      publicIpv4Only: true,
      allowedHost: (h) => ALLOWED_GOOGLEVIDEO_HOST.test(h),
    });
    if (res.status !== 206 || hasDisallowedContentEncoding(res)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const parsedCr = parseStrictPartialContentRange(res.headers.get("content-range"));
    if (!parsedCr || parsedCr.start !== start || parsedCr.end !== end) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const rawCl = res.headers.get("content-length");
    if (rawCl !== null && (!/^\d+$/.test(rawCl.trim()) || Number(rawCl.trim()) !== len)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    if (
      expected.expectedTotal &&
      expected.expectedTotal > 0 &&
      (parsedCr.total === null || parsedCr.total !== expected.expectedTotal)
    ) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readBoundedBytes(res, len + 1);
    if (bytes.byteLength !== len) return null;
    return sha256Hex(bytes);
  };

  if (!expected.initHash && !expected.indexHash) {
    return null;
  }

  let initHash: string | undefined;
  let indexHash: string | undefined;

  if (expected.initHash) {
    if (!expected.initRange) return null;
    const actual = await fetchExactRangeHash(expected.initRange.start, expected.initRange.end);
    if (!actual || actual !== expected.initHash) return null;
    initHash = actual;
  }
  if (expected.indexHash) {
    if (!expected.indexRange) return null;
    const actual = await fetchExactRangeHash(expected.indexRange.start, expected.indexRange.end);
    if (!actual || actual !== expected.indexHash) return null;
    indexHash = actual;
  }

  return { initHash, indexHash };
}
