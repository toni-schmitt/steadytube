import fs from "node:fs";
import {
  MAX_SIDX_BOX_BYTES,
  findChildBox,
  readMp4BoxHeader,
} from "./mp4-dash-index.ts";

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
