import fs from "node:fs";
import {
  MAX_DASH_HEADER_PROBE_BYTES,
  type DashByteRanges,
} from "./dash-ranges.ts";
import { parseMp4DashRanges } from "./mp4-dash-index.ts";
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
  probeMp4TrackMetadata,
  type ProbedMp4TrackMetadata,
} from "./mp4-track-metadata.ts";
export {
  probeRemoteDashRanges,
  verifyRemoteDashRangeDigests,
} from "./remote-dash-probe.ts";
export {
  parseCuesElementHeaderAt,
  parseWebmDashRanges,
  type WebmProbeResult,
} from "./webm-dash-ranges.ts";

/**
 * Probe DASH init/index byte ranges from a local file on disk (used for Tier 3 ephemeral buffers).
 */
export function probeLocalFileDashRanges(
  filePath: string,
  mimeType: string,
  maxHeaderReadBytes = 65536,
  knownCuesOffset?: number,
): DashByteRanges | null {
  // Cleanup can delete a cache entry between its lookup and this probe, and the playback route
  // must then skip the entry instead of failing the request. Every other error still throws:
  // recovery callers treat null as a layout mismatch, but retry or fall back on a thrown error.
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }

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
