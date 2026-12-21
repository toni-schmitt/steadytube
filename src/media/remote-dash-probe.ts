import { parsePartialContentRange } from "../cache/http-range.ts";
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

/** The upstream media hosts that probes and the playback proxy may fetch from. */
export const ALLOWED_GOOGLEVIDEO_HOST = /^[a-z0-9-]+\.googlevideo\.com$/i;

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
 * Start a GET for `rangeValue` of `url` under the googlevideo fetch policy. Returns the fetch
 * promise itself, so the caller awaits it inline without an extra async hop.
 */
function fetchProbeRange(
  fetchFn: FetchLike,
  url: string,
  extraHeaders: Record<string, string> | undefined,
  rangeValue: string,
  signal?: AbortSignal,
): Promise<Response> {
  const requestTimeout = AbortSignal.timeout(8_000);
  return fetchFn(url, {
    method: "GET",
    headers: buildProbeHeaders(extraHeaders, rangeValue),
    timeoutMs: 8_000,
    signal: signal ? AbortSignal.any([signal, requestTimeout]) : requestTimeout,
    httpsOnly: true,
    publicIpv4Only: true,
    allowedHost: (h) => ALLOWED_GOOGLEVIDEO_HOST.test(h),
  });
}

/**
 * Whether the upstream refuses the last byte of a stream of `clen` bytes. YouTube limits some
 * anonymous sessions to about the first 60 seconds: their URLs serve the start of every stream and
 * answer 403 to any later byte. A probe that fails in another way says nothing about that limit.
 */
export async function isStreamEndForbidden(
  url: string,
  clen: number,
  fetchFn: FetchLike,
): Promise<boolean> {
  try {
    const lastByte = `bytes=${clen - 1}-${clen - 1}`;
    const res = await fetchProbeRange(fetchFn, url, undefined, lastByte, AbortSignal.timeout(2_000));
    await res.body?.cancel().catch(() => {});
    return res.status === 403;
  } catch {
    return false;
  }
}

/**
 * Check the status and headers of the response to the prefix probe of `maxBytes` bytes. Returns
 * null when its body must not be parsed; otherwise the last byte offset a 206 promises (null for
 * a 200) and the file size the headers state (null when they state none).
 */
function checkPrefixResponse(
  res: Response,
  maxBytes: number,
): { validPrefixEnd: number | null; knownTotal: number | null } | null {
  // Only parse partial responses (or bounded byte 0 prefix); reject compressed raw bodies
  if ((res.status !== 206 && res.status !== 200) || hasDisallowedContentEncoding(res)) {
    return null;
  }
  if (res.status === 206) {
    const cr = parsePartialContentRange(res.headers.get("content-range"));
    if (!cr || cr.start !== 0 || cr.end > maxBytes - 1) {
      return null;
    }
    const cl = res.headers.get("content-length");
    const expectedLen = cr.end - cr.start + 1;
    if (cl !== null && (!/^\d+$/.test(cl.trim()) || Number(cl.trim()) !== expectedLen)) {
      return null;
    }
    return { validPrefixEnd: cr.end, knownTotal: cr.total };
  }
  const cl = res.headers.get("content-length");
  const knownTotal = cl !== null && /^\d+$/.test(cl.trim()) ? Number(cl.trim()) : null;
  return { validPrefixEnd: null, knownTotal };
}

/**
 * Check the status and headers of the response to the request for the Cues element header at
 * `cuesOffset`. Returns null when its body must not be read; otherwise the body length the
 * headers promise and the file size they state.
 */
function checkCuesResponse(
  res: Response,
  cuesOffset: number,
  cuesMaxEnd: number,
  knownTotal: number | null,
): { expectedLen: number; total: number | null } | null {
  if (res.status !== 206 || hasDisallowedContentEncoding(res)) return null;
  const cr = parsePartialContentRange(res.headers.get("content-range"));
  const rawCl = res.headers.get("content-length");
  const expectedLen = cr ? cr.end - cr.start + 1 : 0;
  const clOk = rawCl === null || (/^\d+$/.test(rawCl.trim()) && Number(rawCl.trim()) === expectedLen);
  const totalOk =
    !cr ||
    cr.total === null ||
    knownTotal === null ||
    cr.total === knownTotal;
  if (!cr || cr.start !== cuesOffset || cr.end > cuesMaxEnd || !totalOk || !clOk) return null;
  return { expectedLen, total: cr.total };
}

/**
 * Add the SHA-256 of the init and index ranges that lie inside `prefixBuf`, the probed bytes from
 * offset 0. Returns null for null `ranges`, or when a range ends at or past `totalBound`, the
 * file size if known.
 */
function attachRangeHashes(
  ranges: DashByteRanges | null,
  prefixBuf: Uint8Array,
  totalBound: number | null,
): DashByteRanges | null {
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
}

/**
 * Probe DASH init/index byte ranges from an upstream HTTP(S) URL over IPv4
 * using a strictly bounded byte-range GET (bytes=0-16383). `signal` aborts every request of the
 * probe, on top of each request's own timeout.
 */
export async function probeRemoteDashRanges(
  url: string,
  mimeType: string,
  fetchFn: FetchLike,
  extraHeaders?: Record<string, string>,
  signal?: AbortSignal,
): Promise<DashByteRanges | null> {
  const MAX_HEADER_PROBE = 16384;
  const res = await fetchProbeRange(fetchFn, url, extraHeaders, `bytes=0-${MAX_HEADER_PROBE - 1}`, signal);
  const prefix = checkPrefixResponse(res, MAX_HEADER_PROBE);
  if (!prefix) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  const { validPrefixEnd } = prefix;
  let { knownTotal } = prefix;

  const buf = await readBoundedBytes(res, MAX_HEADER_PROBE + 1);
  if (buf.byteLength < 16) return null;
  if (validPrefixEnd !== null && buf.byteLength !== validPrefixEnd + 1) {
    return null;
  }
  if (res.status === 200 && knownTotal === null && buf.byteLength <= MAX_HEADER_PROBE) {
    knownTotal = buf.byteLength;
  }
  const prefixBuf = buf.byteLength > MAX_HEADER_PROBE ? buf.subarray(0, MAX_HEADER_PROBE) : buf;

  if (!mimeType.includes("webm")) {
    return attachRangeHashes(parseMp4DashRanges(prefixBuf), prefixBuf, knownTotal);
  }

  const parsed = parseWebmDashRanges(prefixBuf);
  if (parsed.ranges) return attachRangeHashes(parsed.ranges, prefixBuf, knownTotal);
  if (parsed.cuesOffset === undefined || parsed.initEnd === undefined) return null;
  if (knownTotal !== null && parsed.cuesOffset >= knownTotal) {
    return null;
  }
  const cuesMaxEnd = parsed.cuesOffset + 31;
  const cuesRes = await fetchProbeRange(fetchFn, url, extraHeaders, `bytes=${parsed.cuesOffset}-${cuesMaxEnd}`, signal);
  const cues = checkCuesResponse(cuesRes, parsed.cuesOffset, cuesMaxEnd, knownTotal);
  if (!cues) {
    await cuesRes.body?.cancel().catch(() => {});
    return null;
  }
  const hdrBuf = await readBoundedBytes(cuesRes, 33);
  if (hdrBuf.byteLength !== cues.expectedLen) return null;
  return attachRangeHashes(
    parseCuesElementHeaderAt(hdrBuf, parsed.cuesOffset, parsed.initEnd),
    prefixBuf,
    cues.total ?? knownTotal,
  );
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
    const res = await fetchProbeRange(fetchFn, url, extraHeaders, `bytes=${start}-${end}`);
    if (res.status !== 206 || hasDisallowedContentEncoding(res)) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const parsedCr = parsePartialContentRange(res.headers.get("content-range"));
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
