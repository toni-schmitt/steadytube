import fs from "node:fs";
import type { FetchLike } from "../net/ipv4-fetch.ts";
import {
  MAX_DASH_HEADER_PROBE_BYTES,
  sha256Hex,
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
  parseCuesElementHeaderAt,
  parseWebmDashRanges,
  type WebmProbeResult,
} from "./webm-dash-ranges.ts";

const ALLOWED_GOOGLEVIDEO_HOST = /^[a-z0-9-]+\.googlevideo\.com$/i;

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
