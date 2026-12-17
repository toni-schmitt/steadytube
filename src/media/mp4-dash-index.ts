import fs from "node:fs";
import type { DashByteRanges } from "./dash-ranges.ts";

/**
 * Decode the ISO BMFF box header at `offset`, reading no byte at or past `limit`.
 *
 * `size` is the declared box size including the header: the 32-bit size field, or the 64-bit
 * largesize when that field is 1 (then `headerSize` is 16). A 32-bit size of 0 means the box
 * runs to the end of its file or parent. How to treat that, sizes below `headerSize` and boxes
 * past their bounds is left to the caller. Returns null only when the header does not fit.
 */
export function decodeMp4BoxHeader(
  buf: Uint8Array,
  view: DataView,
  offset: number,
  limit: number,
): { type: string; size: number; headerSize: number } | null {
  if (offset + 8 > limit) return null;
  const size = view.getUint32(offset, false);
  const type = String.fromCharCode(
    buf[offset + 4]!,
    buf[offset + 5]!,
    buf[offset + 6]!,
    buf[offset + 7]!,
  );
  if (size !== 1) return { type, size, headerSize: 8 };
  if (offset + 16 > limit) return null;
  const hi = view.getUint32(offset + 8, false);
  const lo = view.getUint32(offset + 12, false);
  return { type, size: hi * 0x100000000 + lo, headerSize: 16 };
}

/**
 * Parse ISO BMFF (MP4 / M4A) top-level boxes from the beginning of a DASH stream
 * to extract exact `initRange` (ftyp..moov) and `indexRange` (sidx).
 */
export function parseMp4DashRanges(buf: Uint8Array): DashByteRanges | null {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  let offset = 0;
  let moovEnd: number | null = null;
  let sidxStart: number | null = null;
  let sidxEnd: number | null = null;

  while (offset + 8 <= buf.byteLength) {
    const box = decodeMp4BoxHeader(buf, view, offset, buf.byteLength);
    // A size-1 header cut short, or a box that extends to EOF (size 0), ends the walk.
    if (!box || box.size === 0) break;
    const { type, size, headerSize } = box;

    if (size < headerSize) break;

    const boxEnd = offset + size;

    if (type === "moov") {
      moovEnd = boxEnd;
    } else if (type === "sidx") {
      sidxStart = offset;
      sidxEnd = boxEnd;
      // Note: Even if boxEnd > buf.byteLength, we already know the exact sidx end!
      if (moovEnd !== null) {
        break;
      }
    } else if (type === "moof" || type === "mdat") {
      break;
    }

    if (boxEnd > buf.byteLength) {
      break;
    }
    offset = boxEnd;
  }

  if (moovEnd === null || sidxStart === null || sidxEnd === null) {
    return null;
  }

  const initEnd = moovEnd - 1;
  const indexStart = sidxStart;
  const indexEnd = sidxEnd - 1;

  if (initEnd < 0 || indexEnd < indexStart) {
    return null;
  }

  return {
    init: `0-${initEnd}`,
    index: `${indexStart}-${indexEnd}`,
    initStart: 0,
    initEnd,
    indexStart,
    indexEnd,
  };
}

export const MAX_SIDX_BOX_BYTES = 2 * 1024 * 1024; // 2 MiB sanity cap
export const MAX_MP4_TOP_LEVEL_BOXES = 250_000; // Bound synchronous top-level box walks

export interface Mp4SidxReference {
  /** 0 for a reference to media, 1 for a reference to another `sidx`. */
  referenceType: number;
  /** Bytes of the referenced subsegment. */
  referencedSize: number;
  /** Subsegment duration in units of the `sidx` timescale. */
  subsegmentDuration: number;
}

/**
 * Read the `sidx` box of `size` bytes (header of `headerSize` bytes included) at `offset` in
 * `fd` and parse its fields. Returns null when the box is over MAX_SIDX_BOX_BYTES, cannot be
 * read in full, has a version other than 0 or 1, a timescale of 0, or fields or references
 * that do not fit in the box. Checks on the references themselves are left to the caller.
 */
export function readMp4Sidx(
  fd: number,
  offset: number,
  size: number,
  headerSize: number,
): { timescale: number; firstOffset: number; references: Mp4SidxReference[] } | null {
  if (size > MAX_SIDX_BOX_BYTES || size < headerSize + 24) return null;
  const buf = new Uint8Array(size);
  if (fs.readSync(fd, buf, 0, size, offset) < size) return null;
  return parseSidxBody(buf, headerSize);
}

/** Parse a complete, standalone DASH index range, including the box header. */
export function parseMp4Sidx(buf: Uint8Array) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const box = decodeMp4BoxHeader(buf, view, 0, buf.byteLength);
  if (box?.type !== "sidx" || box.size !== buf.byteLength || box.size > MAX_SIDX_BOX_BYTES) return null;
  return parseSidxBody(buf, box.headerSize);
}

function parseSidxBody(buf: Uint8Array, headerSize: number) {
  const size = buf.byteLength;
  if (size < headerSize + 24) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, size);
  const body = headerSize;
  const version = buf[body]!;
  if (version !== 0 && version !== 1) return null;
  const timescale = view.getUint32(body + 8, false);
  if (timescale === 0) return null;

  // Version 0 has 32-bit earliest_presentation_time and first_offset fields, version 1 64-bit ones.
  const refCountPos = version === 0 ? body + 22 : body + 30;
  if (refCountPos + 2 > size) return null;
  const firstOffset =
    version === 0
      ? view.getUint32(body + 16, false)
      : view.getUint32(body + 20, false) * 0x100000000 + view.getUint32(body + 24, false);

  const referenceCount = view.getUint16(refCountPos, false);
  const entriesStart = refCountPos + 2;
  if (entriesStart + referenceCount * 12 > size) return null;
  const references: Mp4SidxReference[] = [];
  for (let i = 0; i < referenceCount; i++) {
    const entryOffset = entriesStart + i * 12;
    const refWord = view.getUint32(entryOffset, false);
    references.push({
      referenceType: refWord >>> 31,
      referencedSize: refWord & 0x7fffffff,
      subsegmentDuration: view.getUint32(entryOffset + 4, false),
    });
  }
  return { timescale, firstOffset, references };
}

/**
 * Verify that an MP4/M4A file on disk contains a SINGLE global `sidx` box
 * placed after `moov` and before the first `moof`/`mdat` with valid timescale,
 * subsegment durations, and direct media references covering every complete
 * `moof`+`mdat` fragment in the file (with no per-fragment `sidx` boxes later).
 *
 * FFmpeg without `+global_sidx` emits one `sidx` per fragment; parsing only the
 * first `sidx` box would truncate DASH playback to fragment 1.
 */
export function hasValidGlobalMp4Sidx(filePath: string): boolean {
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return false;
  }

  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < 32) return false;

    const layout = readGlobalSidxLayout(fd, fileSize);
    if (!layout) return false;

    const sidx = readMp4Sidx(fd, layout.sidxOffset, layout.sidxSize, layout.sidxHeaderSize);
    if (!sidx || sidx.references.length < 1) return false;

    return sidxCoversEveryFragment(sidx, layout, fileSize);
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
}

/** What readGlobalSidxLayout found: the one global `sidx` and the media fragments after it. */
interface GlobalSidxLayout {
  sidxOffset: number;
  sidxSize: number;
  sidxHeaderSize: number;
  /**
   * One entry per `moof`, in byte offsets: `start` is the `styp` right before the `moof`, or the
   * `moof` itself; `end` is the exclusive end of the `moof` or of the last `mdat` after it.
   */
  fragments: Array<{ start: number; moofStart: number; end: number; hasMdat: boolean }>;
  /** Exclusive end of the last `moof` or `mdat` in the file. */
  lastMediaBoxEnd: number;
}

/**
 * Walk the top-level boxes of the MP4 file open as `fd` and return where its global `sidx` and its
 * fragments are. Returns null when a box breaks the layout hasValidGlobalMp4Sidx requires, or when
 * the file has no `moov`, no `sidx`, no fragment, or a fragment without `mdat`.
 */
function readGlobalSidxLayout(fd: number, fileSize: number): GlobalSidxLayout | null {
  const hdr = new Uint8Array(16);
  const hdrView = new DataView(hdr.buffer);

  let offset = 0;
  let walkedBoxes = 0;
  let sawMoov = false;
  let sidxCount = 0;
  let sidxOffset = -1;
  let sidxSize = 0;
  let sidxHeaderSize = 8;
  const fragments: GlobalSidxLayout["fragments"] = [];
  let pendingStypStart: number | null = null;
  let lastMediaBoxEnd = 0;

  while (offset + 8 <= fileSize) {
    if (++walkedBoxes > MAX_MP4_TOP_LEVEL_BOXES) {
      return null;
    }
    const toRead = Math.min(16, fileSize - offset);
    const n = fs.readSync(fd, hdr, 0, toRead, offset);
    const box = decodeMp4BoxHeader(hdr, hdrView, 0, n);
    if (!box) return null;
    const { type, headerSize } = box;
    // Only a 32-bit size of 0 means "to the end of the file"; a largesize of 0 is invalid.
    const size = box.size === 0 && headerSize === 8 ? fileSize - offset : box.size;

    if (size < headerSize || offset + size > fileSize) {
      return null;
    }

    const boxEnd = offset + size;

    if (type === "moov") {
      if (fragments.length > 0) return null;
      sawMoov = true;
    } else if (type === "sidx") {
      sidxCount++;
      // Must have exactly one global sidx after moov and before any media fragments
      if (sidxCount > 1 || !sawMoov || fragments.length > 0 || lastMediaBoxEnd > 0) {
        return null;
      }
      sidxOffset = offset;
      sidxSize = size;
      sidxHeaderSize = headerSize;
      pendingStypStart = null;
    } else if (type === "styp") {
      if (sidxCount === 1) {
        pendingStypStart = offset;
      }
    } else if (type === "moof") {
      const fragStart = pendingStypStart !== null ? pendingStypStart : offset;
      fragments.push({ start: fragStart, moofStart: offset, end: boxEnd, hasMdat: false });
      pendingStypStart = null;
      lastMediaBoxEnd = boxEnd;
    } else if (type === "mdat") {
      // Unfragmented mdat before any moof is invalid for fragmented global-sidx DASH
      if (fragments.length === 0) return null;
      const curFrag = fragments[fragments.length - 1]!;
      curFrag.hasMdat = true;
      curFrag.end = boxEnd;
      pendingStypStart = null;
      lastMediaBoxEnd = boxEnd;
    } else {
      pendingStypStart = null;
    }

    offset = boxEnd;
  }

  if (!sawMoov || sidxCount !== 1 || fragments.length < 1 || sidxOffset < 0) {
    return null;
  }
  // Every fragment in the media section must contain media payload (mdat)
  if (fragments.some((frag) => !frag.hasMdat)) return null;

  return { sidxOffset, sidxSize, sidxHeaderSize, fragments, lastMediaBoxEnd };
}

/**
 * Check that the `sidx` references are direct media references that run back to back from the
 * first fragment to the end of the last media box, each one starting and ending on a fragment
 * boundary and covering at least one whole fragment.
 */
function sidxCoversEveryFragment(
  sidx: { firstOffset: number; references: Mp4SidxReference[] },
  layout: GlobalSidxLayout,
  fileSize: number,
): boolean {
  const { fragments, lastMediaBoxEnd } = layout;
  const validBoundaries = new Set<number>();
  for (const frag of fragments) {
    validBoundaries.add(frag.start);
    validBoundaries.add(frag.moofStart);
    validBoundaries.add(frag.end);
  }
  validBoundaries.add(lastMediaBoxEnd);

  const sidxEnd = layout.sidxOffset + layout.sidxSize;
  let cursor = sidxEnd + sidx.firstOffset;
  const firstFrag = fragments[0]!;
  // First reference MUST start at the very first fragment (never skip fragment 1)
  if (cursor !== firstFrag.start && cursor !== firstFrag.moofStart) {
    return false;
  }

  let fragIdx = 0;
  for (const { referenceType, referencedSize, subsegmentDuration } of sidx.references) {
    // Single-range SegmentBase requires direct media references (reference_type === 0)
    if (referenceType !== 0) return false;
    if (referencedSize === 0 || subsegmentDuration === 0) return false;
    const refStart = cursor;
    if (!validBoundaries.has(refStart)) return false;
    cursor += referencedSize;
    if (cursor > fileSize || !validBoundaries.has(cursor)) {
      return false;
    }
    const refEnd = cursor;
    // Every sidx reference MUST cover at least one complete media fragment (reject pure padding/free refs)
    let coveredFrags = 0;
    while (fragIdx < fragments.length) {
      const f = fragments[fragIdx]!;
      if (f.end <= refStart) {
        fragIdx++;
        continue;
      }
      if ((f.start >= refStart || f.moofStart >= refStart) && f.end <= refEnd) {
        coveredFrags++;
        fragIdx++;
        continue;
      }
      break;
    }
    if (coveredFrags === 0) return false;
  }

  return cursor === lastMediaBoxEnd && fragIdx === fragments.length;
}

export function readMp4BoxHeader(
  buf: Uint8Array,
  view: DataView,
  offset: number,
  limit: number,
): { type: string; size: number; headerSize: number; end: number } | null {
  const box = decodeMp4BoxHeader(buf, view, offset, limit);
  if (!box) return null;
  const { type, headerSize } = box;
  // Only a 32-bit size of 0 means "to the end of the parent"; a largesize of 0 is invalid.
  const size = box.size === 0 && headerSize === 8 ? limit - offset : box.size;
  // Unlike the box walkers, this check does not follow from the decoder: a size of 0 takes
  // `limit - offset`, which is finite only if the caller's bounds are.
  if (!Number.isFinite(size) || size < headerSize || offset + size > limit) return null;
  return { type, size, headerSize, end: offset + size };
}

export function findChildBox(
  buf: Uint8Array,
  view: DataView,
  start: number,
  end: number,
  targetType: string,
): { type: string; size: number; headerSize: number; offset: number; bodyStart: number; end: number } | null {
  let pos = start;
  while (pos + 8 <= end) {
    const box = readMp4BoxHeader(buf, view, pos, end);
    if (!box) break;
    if (box.type === targetType) {
      return { ...box, offset: pos, bodyStart: pos + box.headerSize };
    }
    pos = box.end;
  }
  return null;
}
