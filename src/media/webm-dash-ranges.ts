import type { DashByteRanges } from "./dash-ranges.ts";

// EBML element IDs for WebM/Matroska
const EBML_ID_HEADER = 0x1a45dfa3;
const EBML_ID_SEGMENT = 0x18538067;
const EBML_ID_SEEK_HEAD = 0x114d9b74;
const EBML_ID_SEEK = 0x4dbb;
const EBML_ID_SEEK_ID = 0x53ab;
const EBML_ID_SEEK_POSITION = 0x53ac;
const EBML_ID_INFO = 0x1549a966;
const EBML_ID_TRACKS = 0x1654ae6b;
const EBML_ID_CUES = 0x1c53bb6b;
const EBML_ID_CLUSTER = 0x1f43b675;

function readVint(
  buf: Uint8Array,
  offset: number,
  keepMarkerBit: boolean,
): { value: number; length: number; isUnknown: boolean } | null {
  if (offset >= buf.byteLength) return null;
  const first = buf[offset]!;
  if (first === 0) return null;

  let length = 1;
  let mask = 0x80;
  while (length <= 8 && (first & mask) === 0) {
    mask >>= 1;
    length++;
  }
  if (length > 8 || offset + length > buf.byteLength) return null;

  const firstVal = keepMarkerBit ? first : first & (mask - 1);
  let value = firstVal;
  let allOnes = !keepMarkerBit && firstVal === mask - 1;

  for (let i = 1; i < length; i++) {
    const b = buf[offset + i]!;
    value = value * 256 + b;
    if (b !== 0xff) allOnes = false;
  }

  return { value, length, isUnknown: allOnes };
}

function readUintBE(buf: Uint8Array, offset: number, length: number): number {
  let val = 0;
  for (let i = 0; i < length; i++) {
    val = val * 256 + buf[offset + i]!;
  }
  return val;
}

function findCuesPositionInSeekHead(buf: Uint8Array, start: number, end: number): number | null {
  let pos = start;
  const limit = Math.min(end, buf.byteLength);

  while (pos < limit) {
    const id = readVint(buf, pos, true);
    if (!id) break;
    const size = readVint(buf, pos + id.length, false);
    if (!size) break;
    const dataStart = pos + id.length + size.length;
    const elemEnd = size.isUnknown ? limit : Math.min(dataStart + size.value, limit);

    if (id.value === EBML_ID_SEEK) {
      let seekPos = dataStart;
      let targetId: number | null = null;
      let targetOffset: number | null = null;

      while (seekPos < elemEnd) {
        const subId = readVint(buf, seekPos, true);
        if (!subId) break;
        const subSize = readVint(buf, seekPos + subId.length, false);
        if (!subSize) break;
        const subData = seekPos + subId.length + subSize.length;
        const subEnd = subData + subSize.value;
        if (subEnd > elemEnd) break;

        if (subId.value === EBML_ID_SEEK_ID && subSize.value <= 4) {
          targetId = readUintBE(buf, subData, subSize.value);
        } else if (subId.value === EBML_ID_SEEK_POSITION && subSize.value <= 8) {
          targetOffset = readUintBE(buf, subData, subSize.value);
        }
        seekPos = subEnd;
      }

      if (targetId === EBML_ID_CUES && targetOffset !== null) {
        return targetOffset;
      }
    }

    if (elemEnd <= pos) break;
    pos = elemEnd;
  }
  return null;
}

export interface WebmProbeResult {
  ranges: DashByteRanges | null;
  /** If Cues is located outside the initial buffer, absolute byte offset to probe its header */
  cuesOffset?: number;
  initEnd?: number;
}

/**
 * Read the EBML header and the Segment element header at the start of `buf`. Returns the offset
 * of the Segment's first child, or null when either header is missing or malformed.
 */
function findSegmentDataStart(buf: Uint8Array): number | null {
  let pos = 0;

  // 1. EBML header
  const ebmlId = readVint(buf, pos, true);
  if (!ebmlId || ebmlId.value !== EBML_ID_HEADER) return null;
  const ebmlSize = readVint(buf, pos + ebmlId.length, false);
  if (!ebmlSize || ebmlSize.isUnknown) return null;
  pos = pos + ebmlId.length + ebmlSize.length + ebmlSize.value;

  // 2. Segment element
  const segId = readVint(buf, pos, true);
  if (!segId || segId.value !== EBML_ID_SEGMENT) return null;
  const segSize = readVint(buf, pos + segId.length, false);
  if (!segSize) return null;
  return pos + segId.length + segSize.length;
}

/**
 * Walk the children of the Segment from `segmentDataStart` up to the first Cues or Cluster, or to
 * the end of `buf`. `initEnd` is the last byte of the init section, `cuesStart` and `cuesEnd` the
 * first and last byte of a Cues element found inline, and `seekHeadCuesRel` the Cues position a
 * SeekHead states, relative to `segmentDataStart`. Each is null when the walk did not find it.
 */
function scanSegmentChildren(
  buf: Uint8Array,
  segmentDataStart: number,
): {
  initEnd: number | null;
  cuesStart: number | null;
  cuesEnd: number | null;
  seekHeadCuesRel: number | null;
} {
  let pos = segmentDataStart;
  let initEnd: number | null = null;
  let cuesStart: number | null = null;
  let cuesEnd: number | null = null;
  let seekHeadCuesRel: number | null = null;

  while (pos < buf.byteLength) {
    const id = readVint(buf, pos, true);
    if (!id) break;
    const size = readVint(buf, pos + id.length, false);
    if (!size) break;

    const dataStart = pos + id.length + size.length;
    const elemEnd = size.isUnknown ? buf.byteLength : dataStart + size.value;

    if (id.value === EBML_ID_SEEK_HEAD && elemEnd <= buf.byteLength) {
      seekHeadCuesRel = findCuesPositionInSeekHead(buf, dataStart, elemEnd);
    } else if (id.value === EBML_ID_INFO || id.value === EBML_ID_TRACKS) {
      initEnd = elemEnd - 1;
    } else if (id.value === EBML_ID_CUES) {
      cuesStart = pos;
      cuesEnd = elemEnd - 1;
      if (initEnd === null) {
        initEnd = pos - 1;
      }
      break;
    } else if (id.value === EBML_ID_CLUSTER) {
      if (initEnd === null) {
        initEnd = pos - 1;
      }
      break;
    }

    if (elemEnd > buf.byteLength || elemEnd <= pos) break;
    pos = elemEnd;
  }

  return { initEnd, cuesStart, cuesEnd, seekHeadCuesRel };
}

/**
 * Parse WebM/Matroska EBML header, Segment, Tracks, and Cues to extract
 * DASH `initRange` and `indexRange`.
 */
export function parseWebmDashRanges(buf: Uint8Array): WebmProbeResult {
  const segmentDataStart = findSegmentDataStart(buf);
  if (segmentDataStart === null) return { ranges: null };
  const { initEnd, cuesStart, cuesEnd, seekHeadCuesRel } = scanSegmentChildren(buf, segmentDataStart);

  if (initEnd !== null && cuesStart !== null && cuesEnd !== null && cuesEnd >= cuesStart) {
    return {
      ranges: {
        init: `0-${initEnd}`,
        index: `${cuesStart}-${cuesEnd}`,
        initStart: 0,
        initEnd,
        indexStart: cuesStart,
        indexEnd: cuesEnd,
      },
    };
  }

  if (initEnd !== null && seekHeadCuesRel !== null) {
    return {
      ranges: null,
      cuesOffset: segmentDataStart + seekHeadCuesRel,
      initEnd,
    };
  }

  if (initEnd !== null) {
    return {
      ranges: null,
      initEnd,
    };
  }

  return { ranges: null };
}

export function parseCuesElementHeaderAt(
  buf: Uint8Array,
  cuesOffset: number,
  initEnd: number,
): DashByteRanges | null {
  const id = readVint(buf, 0, true);
  if (!id || id.value !== EBML_ID_CUES) return null;
  const size = readVint(buf, id.length, false);
  if (!size || size.isUnknown) return null;
  const indexStart = cuesOffset;
  const indexEnd = cuesOffset + id.length + size.length + size.value - 1;
  if (indexEnd < indexStart) return null;
  return {
    init: `0-${initEnd}`,
    index: `${indexStart}-${indexEnd}`,
    initStart: 0,
    initEnd,
    indexStart,
    indexEnd,
  };
}
