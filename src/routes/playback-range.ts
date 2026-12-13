import {
  parseByteRangeSpec,
  parseHttpRangeHeader,
  parsePartialContentRange,
} from "../cache/http-range.ts";
import type { RequestedRangeInfo } from "../media/video-resolver.ts";

export function parseContentRangeHeader(
  header: string | null,
): { start: number; end: number; total: number | null } | { unsatisfiableTotal: number } | null {
  const partial = parsePartialContentRange(header);
  if (partial) return partial;
  const unsatMatch = /^bytes\s+\*\/(\d+)$/i.exec(header?.trim() ?? "");
  if (!unsatMatch) return null;
  const total = Number(unsatMatch[1]);
  return Number.isFinite(total) ? { unsatisfiableTotal: total } : null;
}

/**
 * Compute the single byte-range header we actually forward upstream:
 * - Never forward Range on HEAD (RFC 9110 §14.2: HEAD returns full metadata 200).
 * - Never forward Range when If-Range is present (we do not validate If-Range validators).
 * - Ignore unknown range units, multi-range lists, and syntactically invalid specs so
 *   upstream cannot return multipart/byteranges or an unexpected 206.
 */
export function getEffectiveOutboundRange(req: Request): string | null {
  if (req.method === "HEAD") return null;
  if (req.headers.get("if-range")) return null;
  const raw = req.headers.get("range") ?? "";
  if (!parseByteRangeSpec(raw)) return null;
  return raw.trim();
}

/**
 * Resolve an indeterminate suffix range (`bytes=-N`) against a known exact total before it is
 * forwarded upstream: googlevideo answers suffix syntax with 416 even when the interval exists,
 * which the segment validation would misread as a broken upstream URL and turn into a full
 * mid-playback recovery (yt-dlp refresh, tier escalation) ending in 503. The explicit range
 * describes the exact same bytes, so the 206 that comes back already matches what the player
 * asked for.
 */
export function normalizeOutboundRange(range: string | null, total: number): string | null {
  if (!range || !Number.isSafeInteger(total) || total <= 0) return range;
  const spec = parseByteRangeSpec(range);
  if (!spec || spec.rawStart !== "") return range;
  const suffixDigits = spec.rawEnd.replace(/^0+/, "");
  if (suffixDigits === "") return range;
  const suffix = suffixDigits.length > 15 ? total : Number(suffixDigits);
  if (!Number.isFinite(suffix) || suffix <= 0) return range;
  return `bytes=${Math.max(0, total - suffix)}-${total - 1}`;
}

function compareUintStrings(a: string, b: string): number {
  const na = a.replace(/^0+/, "") || "0";
  const nb = b.replace(/^0+/, "") || "0";
  if (na.length !== nb.length) return na.length < nb.length ? -1 : 1;
  return na < nb ? -1 : na > nb ? 1 : 0;
}

export type UpstreamValidationResult =
  | { ok: true; expectedBodyBytes: number | null }
  | { ok: false; reason: "layout_mismatch" | "recoverable_protocol" };

/**
 * Strictly validate upstream 200 / 206 / 416 headers BEFORE forwarding headers/bytes to Shaka:
 * - Reject non-identity Content-Encoding on 200/206 so raw compressed bytes never masquerade as offsets.
 * - Reject unsolicited 206 when no single byte-range was forwarded upstream.
 * - 206 MUST carry a valid single-range Content-Range matching the requested interval,
 *   exact `expectedTotal` (rejecting `*` when exact total is known), and exact Content-Length.
 * - 200 MUST match `expectedTotal` when Content-Length is supplied.
 * - 416 MUST match `expectedTotal` when `bytes *\/total` is supplied.
 * - 416 MUST answer a range that the known total (`expectedTotal`, else Content-Range) cannot satisfy.
 */
export function validateUpstreamSegmentResponse(
  outboundRange: string | null,
  res: Response,
  expectedTotal: number,
): UpstreamValidationResult {
  const ce = (res.headers.get("content-encoding") || "").trim().toLowerCase();
  if ((res.status === 200 || res.status === 206) && ce.length > 0 && ce !== "identity") {
    return { ok: false, reason: "recoverable_protocol" };
  }

  const rawCl = res.headers.get("content-length");
  let parsedCl: number | null = null;
  if (rawCl !== null) {
    const trimmed = rawCl.trim();
    if (!/^\d+$/.test(trimmed)) {
      return { ok: false, reason: "recoverable_protocol" };
    }
    parsedCl = Number(trimmed);
    if (!Number.isFinite(parsedCl) || parsedCl < 0) {
      return { ok: false, reason: "recoverable_protocol" };
    }
  }

  if (res.status === 206) {
    return validatePartialContentResponse(outboundRange, res, expectedTotal, parsedCl);
  }

  if (res.status === 416) {
    return validateRangeNotSatisfiableResponse(outboundRange, res, expectedTotal);
  }

  if (res.status === 200) {
    if (expectedTotal > 0 && parsedCl !== null && parsedCl !== expectedTotal) {
      return { ok: false, reason: "layout_mismatch" };
    }
    return {
      ok: true,
      expectedBodyBytes: parsedCl ?? (expectedTotal > 0 ? expectedTotal : null),
    };
  }

  return { ok: false, reason: "recoverable_protocol" };
}

function validatePartialContentResponse(
  outboundRange: string | null,
  res: Response,
  expectedTotal: number,
  parsedCl: number | null,
): UpstreamValidationResult {
  if (outboundRange === null) {
    return { ok: false, reason: "recoverable_protocol" };
  }
  const parsedCr = parseContentRangeHeader(res.headers.get("content-range"));
  if (!parsedCr || !("start" in parsedCr)) {
    return { ok: false, reason: "recoverable_protocol" };
  }
  if (expectedTotal > 0) {
    if (parsedCr.total === null) {
      return { ok: false, reason: "recoverable_protocol" };
    }
    if (parsedCr.total !== expectedTotal) {
      return { ok: false, reason: "layout_mismatch" };
    }
  }
  const rangeLen = parsedCr.end - parsedCr.start + 1;
  if (parsedCl !== null && parsedCl !== rangeLen) {
    return { ok: false, reason: "recoverable_protocol" };
  }

  // Verify returned interval matches the forwarded single Range
  const refTotal = expectedTotal > 0 ? expectedTotal : (parsedCr.total ?? 0);
  if (refTotal > 0) {
    const parsedReq = parseHttpRangeHeader(outboundRange, refTotal);
    if (parsedReq === "unsatisfiable") {
      return { ok: false, reason: "recoverable_protocol" };
    }
    if (parsedReq.isPartial && (parsedCr.start !== parsedReq.start || parsedCr.end !== parsedReq.end)) {
      return { ok: false, reason: "recoverable_protocol" };
    }
  } else {
    const spec = parseByteRangeSpec(outboundRange);
    if (spec) {
      const { rawStart, rawEnd } = spec;
      if (rawStart === "") {
        const trimmedDigits = rawEnd.replace(/^0+/, "");
        if (!trimmedDigits) return { ok: false, reason: "recoverable_protocol" };
        const maxSuffix = trimmedDigits.length > 15 ? Infinity : Number(trimmedDigits);
        if (rangeLen > maxSuffix) {
          return { ok: false, reason: "recoverable_protocol" };
        }
      } else {
        const reqStart = Number(rawStart);
        if (!Number.isFinite(reqStart) || parsedCr.start !== reqStart) {
          return { ok: false, reason: "recoverable_protocol" };
        }
        if (rawEnd !== "" && compareUintStrings(String(parsedCr.end), rawEnd) > 0) {
          return { ok: false, reason: "recoverable_protocol" };
        }
      }
    }
  }

  return { ok: true, expectedBodyBytes: rangeLen };
}

function validateRangeNotSatisfiableResponse(
  outboundRange: string | null,
  res: Response,
  expectedTotal: number,
): UpstreamValidationResult {
  if (outboundRange === null) {
    return { ok: false, reason: "recoverable_protocol" };
  }
  let total = expectedTotal > 0 ? expectedTotal : null;
  const rawCr = res.headers.get("content-range");
  if (rawCr !== null) {
    const parsed = parseContentRangeHeader(rawCr);
    if (!parsed || !("unsatisfiableTotal" in parsed)) {
      return { ok: false, reason: "recoverable_protocol" };
    }
    if (expectedTotal > 0 && parsed.unsatisfiableTotal !== expectedTotal) {
      return { ok: false, reason: "layout_mismatch" };
    }
    total ??= parsed.unsatisfiableTotal;
  }
  // A 416 for a range inside the stream comes from a broken upstream URL, not from the player
  // asking past the end; passing it on would end playback instead of recovering.
  if (total !== null && parseHttpRangeHeader(outboundRange, total) !== "unsatisfiable") {
    return { ok: false, reason: "recoverable_protocol" };
  }
  return { ok: true, expectedBodyBytes: 0 };
}

export function classifyRequestedRange(req: Request, totalSize: number): RequestedRangeInfo {
  // HEAD never forwards Range upstream (RFC 9110 §14.2), so classify identically to unranged HEAD
  if (req.method === "HEAD") return { kind: "offset", start: 0 };
  if (req.headers.get("if-range")) return { kind: "offset", start: 0 };
  const range = req.headers.get("range") ?? "";
  const spec = parseByteRangeSpec(range);
  if (!spec) return { kind: "offset", start: 0 };

  if (totalSize > 0) {
    const parsed = parseHttpRangeHeader(range, totalSize);
    if (parsed === "unsatisfiable") {
      return { kind: "unsatisfiable" };
    }
    return { kind: "offset", start: parsed.start };
  }

  const { rawStart, rawEnd } = spec;
  if (rawStart === "") {
    if (/^0+$/.test(rawEnd)) return { kind: "unsatisfiable" };
    return { kind: "indeterminate_suffix" };
  }
  if (rawEnd !== "" && compareUintStrings(rawEnd, rawStart) < 0) {
    return { kind: "unsatisfiable" };
  }
  const trimmedStart = rawStart.replace(/^0+/, "") || "0";
  const start = trimmedStart.length > 15 ? Number.MAX_SAFE_INTEGER : Number(trimmedStart);
  if (!Number.isFinite(start) || start < 0) return { kind: "unsatisfiable" };
  return { kind: "offset", start };
}
