import fs from "node:fs";
import {
  MAX_MP4_TOP_LEVEL_BOXES,
  decodeMp4BoxHeader,
  findChildBox,
  readMp4BoxHeader,
  readMp4Sidx,
} from "./mp4-dash-index.ts";

export interface ProbedMp4TrackMetadata {
  durationSec?: number;
  width?: number;
  height?: number;
  codec?: string;
  isVideo?: boolean;
  isAudio?: boolean;
}

const hex2 = (n: number) => n.toString(16).padStart(2, "0");
const dec2 = (n: number) => String(n).padStart(2, "0");

function parseSampleEntryCodec(buf: Uint8Array, view: DataView, stsdBodyStart: number, stsdEnd: number): string | undefined {
  // FullBox: version(1) + flags(3) + entry_count(4)
  if (stsdBodyStart + 8 > stsdEnd) return undefined;
  const entryCount = view.getUint32(stsdBodyStart + 4, false);
  if (entryCount < 1) return undefined;
  const entryStart = stsdBodyStart + 8;
  const entry = readMp4BoxHeader(buf, view, entryStart, stsdEnd);
  if (!entry) return undefined;

  const fourcc = entry.type;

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
    return parseMp4aCodec(buf, view, entryStart, entry.end);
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
 * Read the codec of an `mp4a` sample entry that starts at `entryStart` and ends at `entryEnd`
 * from its `esds` box: `mp4a.40.<audio object type>` for MPEG-4 audio, otherwise
 * `mp4a.<object type indication in hex>`. Returns undefined when it finds neither.
 */
function parseMp4aCodec(buf: Uint8Array, view: DataView, entryStart: number, entryEnd: number): string | undefined {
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
    (entryStart + 36 < entryEnd ? findChildBox(buf, view, entryStart + 36, entryEnd, "esds") : null) ||
    (entryStart + 52 < entryEnd ? findChildBox(buf, view, entryStart + 52, entryEnd, "esds") : null);
  if (!esds || esds.bodyStart + 8 > esds.end) return undefined;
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

    const { moovOffset, moovSize, moovHeaderSize, sidxOffset, sidxSize, sidxHeaderSize } =
      findTopLevelMoovAndSidx(fd, fileSize);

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

    const movieDurationSec = parseMovieDurationSec(moovBuf, view, moovBodyStart, moovEnd);
    if (movieDurationSec !== undefined) meta.durationSec = movieDurationSec;

    // sidx subsegment duration sum if still 0 (common with +empty_moov+global_sidx)
    // A sidx of header + 24 bytes or less holds no reference, so it is not read at all.
    if (!meta.durationSec && sidxOffset >= 0 && sidxSize > sidxHeaderSize + 24) {
      const sidx = readMp4Sidx(fd, sidxOffset, sidxSize, sidxHeaderSize);
      const totalSubDur = sidx?.references.reduce((sum, ref) => sum + ref.subsegmentDuration, 0) ?? 0;
      if (sidx && totalSubDur > 0) {
        meta.durationSec = totalSubDur / sidx.timescale;
      }
    }

    Object.assign(meta, parseFirstTrack(moovBuf, view, moovBodyStart, moovEnd));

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

/** Where the first top-level `moov` and `sidx` are; an offset of -1 means the walk found none. */
interface Mp4TopLevelMoovAndSidx {
  moovOffset: number;
  moovSize: number;
  moovHeaderSize: number;
  sidxOffset: number;
  sidxSize: number;
  sidxHeaderSize: number;
}

/**
 * Walk the top-level boxes of the MP4 file open as `fd` up to the first `moof` or `mdat` after
 * `moov`, and return where the first `moov` and the first `sidx` are. A box header that does not
 * fit, a box past the end of the file or MAX_MP4_TOP_LEVEL_BOXES boxes end the walk.
 */
function findTopLevelMoovAndSidx(fd: number, fileSize: number): Mp4TopLevelMoovAndSidx {
  const hdr = new Uint8Array(16);
  const hdrView = new DataView(hdr.buffer);

  let offset = 0;
  let walkedBoxes = 0;
  let moovOffset = -1;
  let moovSize = 0;
  let moovHeaderSize = 8;
  let sidxOffset = -1;
  let sidxSize = 0;
  let sidxHeaderSize = 8;

  while (offset + 8 <= fileSize) {
    if (++walkedBoxes > MAX_MP4_TOP_LEVEL_BOXES) break;
    const toRead = Math.min(16, fileSize - offset);
    const n = fs.readSync(fd, hdr, 0, toRead, offset);
    const box = decodeMp4BoxHeader(hdr, hdrView, 0, n);
    if (!box) break;
    const { type, headerSize } = box;
    // Only a 32-bit size of 0 means "to the end of the file"; a largesize of 0 is invalid.
    const size = box.size === 0 && headerSize === 8 ? fileSize - offset : box.size;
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

  return { moovOffset, moovSize, moovHeaderSize, sidxOffset, sidxSize, sidxHeaderSize };
}

/**
 * Read the movie duration in seconds from `mvhd`, or from `mvex`/`mehd` when `mvhd` states none,
 * as with an empty `moov`. Returns undefined when neither gives a duration above 0.
 */
function parseMovieDurationSec(
  moovBuf: Uint8Array,
  view: DataView,
  moovBodyStart: number,
  moovEnd: number,
): number | undefined {
  // mvhd duration & timescale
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
      return dur / mvhdTimescale;
    }
  }

  // mvex -> mehd fragment duration if mvhd duration was 0 (empty_moov)
  if (mvhdTimescale === 0) return undefined;
  const mvex = findChildBox(moovBuf, view, moovBodyStart, moovEnd, "mvex");
  if (!mvex) return undefined;
  const mehd = findChildBox(moovBuf, view, mvex.bodyStart, mvex.end, "mehd");
  if (!mehd || mehd.bodyStart + 8 > mehd.end) return undefined;
  const ver = moovBuf[mehd.bodyStart]!;
  const fragDur =
    ver === 1 && mehd.bodyStart + 12 <= mehd.end
      ? view.getUint32(mehd.bodyStart + 4, false) * 0x100000000 + view.getUint32(mehd.bodyStart + 8, false)
      : view.getUint32(mehd.bodyStart + 4, false);
  return fragDur > 0 ? fragDur / mvhdTimescale : undefined;
}

/**
 * Read the first `trak`: the frame size from `tkhd`, video or audio from `mdia`/`hdlr`, and the
 * codec from the first sample entry in `mdia`/`minf`/`stbl`/`stsd`. A field is left out when its
 * box is missing or too short.
 */
function parseFirstTrack(
  moovBuf: Uint8Array,
  view: DataView,
  moovBodyStart: number,
  moovEnd: number,
): Omit<ProbedMp4TrackMetadata, "durationSec"> {
  const track: Omit<ProbedMp4TrackMetadata, "durationSec"> = {};
  const trak = findChildBox(moovBuf, view, moovBodyStart, moovEnd, "trak");
  if (!trak) return track;

  const tkhd = findChildBox(moovBuf, view, trak.bodyStart, trak.end, "tkhd");
  if (tkhd && tkhd.bodyStart + 84 <= tkhd.end) {
    const ver = moovBuf[tkhd.bodyStart]!;
    const dimOff = ver === 1 ? tkhd.bodyStart + 88 : tkhd.bodyStart + 76;
    if (dimOff + 8 <= tkhd.end) {
      const w = Math.round(view.getUint32(dimOff, false) / 65536);
      const h = Math.round(view.getUint32(dimOff + 4, false) / 65536);
      if (w > 0 && h > 0) {
        track.width = w;
        track.height = h;
      }
    }
  }
  const mdia = findChildBox(moovBuf, view, trak.bodyStart, trak.end, "mdia");
  if (!mdia) return track;
  const hdlr = findChildBox(moovBuf, view, mdia.bodyStart, mdia.end, "hdlr");
  if (hdlr && hdlr.bodyStart + 12 <= hdlr.end) {
    const handler = String.fromCharCode(
      moovBuf[hdlr.bodyStart + 8]!,
      moovBuf[hdlr.bodyStart + 9]!,
      moovBuf[hdlr.bodyStart + 10]!,
      moovBuf[hdlr.bodyStart + 11]!,
    );
    if (handler === "vide") track.isVideo = true;
    else if (handler === "soun") track.isAudio = true;
  }
  const minf = findChildBox(moovBuf, view, mdia.bodyStart, mdia.end, "minf");
  const stbl = minf ? findChildBox(moovBuf, view, minf.bodyStart, minf.end, "stbl") : null;
  const stsd = stbl ? findChildBox(moovBuf, view, stbl.bodyStart, stbl.end, "stsd") : null;
  if (stsd) {
    track.codec = parseSampleEntryCodec(moovBuf, view, stsd.bodyStart, stsd.end);
  }
  return track;
}
