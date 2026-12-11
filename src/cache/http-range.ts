export interface ParsedByteRange {
  start: number;
  end: number;
  isPartial: boolean;
}

/**
 * The two sides of a single `bytes=<start>-<end>` range spec, as the digit strings the header
 * carries (leading zeroes and digit counts beyond the safe-integer range are left to the caller).
 * One side may be empty (`bytes=500-`, `bytes=-500`), not both. Returns null, so that the header is
 * ignored, for an empty header, an unknown range unit, a multi-range list (valid under RFC 9110
 * §14.2, but only single ranges are served), or an invalid spec such as `bytes=abc` or `bytes=-`.
 */
export function parseByteRangeSpec(rangeHeader: string): { rawStart: string; rawEnd: string } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match || (match[1] === "" && match[2] === "")) return null;
  return { rawStart: match[1]!, rawEnd: match[2]! };
}

/**
 * Parse the `Content-Range` of a 206 response: `bytes <start>-<end>/<total>`, with `*` for an
 * unknown total. Returns null for any other form, including the `bytes *\/<total>` of a 416, and
 * for an inverted range or one that ends at or past the total.
 */
export function parsePartialContentRange(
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

/**
 * Parse HTTP Range header per RFC 9110 §14.2:
 * - Unknown range units, unsupported multi-range specs, and syntactically invalid
 *   byte-range specs (e.g. `bytes=abc`, `bytes=-`) are ignored (returns full 200).
 * - Syntactically valid but unsatisfiable ranges (out of bounds, empty file, `-0`,
 *   or inverted `bytes=500-200`) return `"unsatisfiable"` (416).
 */
export function parseHttpRangeHeader(
  rangeHeader: string | null,
  totalSize: number,
): ParsedByteRange | "unsatisfiable" {
  const spec = parseByteRangeSpec(rangeHeader ?? "");
  if (!spec) {
    return { start: 0, end: Math.max(0, totalSize - 1), isPartial: false };
  }
  const { rawStart, rawEnd } = spec;
  if (totalSize === 0) {
    return "unsatisfiable";
  }

  let start: number;
  let end: number;

  if (rawStart === "") {
    // Strip leading zeroes BEFORE checking digit length so `bytes=-0000000000000001`
    // resolves to 1 byte rather than saturating, while huge positive suffixes still saturate.
    const trimmedDigits = rawEnd.replace(/^0+/, "");
    if (trimmedDigits === "") return "unsatisfiable";
    const suffixLen = trimmedDigits.length > 15 ? totalSize : Number(trimmedDigits);
    if (!Number.isFinite(suffixLen) || suffixLen <= 0) return "unsatisfiable";
    start = Math.max(0, totalSize - suffixLen);
    end = totalSize - 1;
  } else {
    start = Number(rawStart);
    end = rawEnd === "" ? totalSize - 1 : Math.min(Number(rawEnd), totalSize - 1);
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start >= totalSize || end < start) {
    return "unsatisfiable";
  }

  return { start, end, isPartial: true };
}
