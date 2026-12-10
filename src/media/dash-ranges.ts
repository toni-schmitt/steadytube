import crypto from "node:crypto";
import fs from "node:fs";

export const MAX_DASH_HEADER_PROBE_BYTES = 2 * 1024 * 1024; // 2 MiB upper cap for header/index probing

export interface DashByteRanges {
  init: string; // e.g. "0-740"
  index: string; // e.g. "741-1500"
  initStart: number;
  initEnd: number;
  indexStart: number;
  indexEnd: number;
  initHash?: string;
  indexHash?: string;
}

export function sha256Hex(data: Uint8Array): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/**
 * Compute the SHA-256 hex digest of an inclusive byte range `[start, end]` in a local file.
 * Returns `null` if the file is shorter than `end + 1` or the range exceeds `MAX_DASH_HEADER_PROBE_BYTES`.
 */
export function computeFileRangeSha256(
  filePath: string,
  start: number,
  end: number,
): string | null {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start) {
    return null;
  }
  const length = end - start + 1;
  if (length > MAX_DASH_HEADER_PROBE_BYTES) {
    return null;
  }
  let fd: number;
  try {
    fd = fs.openSync(filePath, "r");
  } catch {
    return null;
  }
  try {
    const fileSize = fs.fstatSync(fd).size;
    if (fileSize < end + 1) return null;
    const hash = crypto.createHash("sha256");
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, length));
    let remaining = length;
    let pos = start;
    while (remaining > 0) {
      const toRead = Math.min(chunkBuf.byteLength, remaining);
      const n = fs.readSync(fd, chunkBuf, 0, toRead, pos);
      if (n <= 0) return null;
      hash.update(chunkBuf.subarray(0, n));
      pos += n;
      remaining -= n;
    }
    return hash.digest("hex");
  } catch {
    return null;
  } finally {
    fs.closeSync(fd);
  }
}
