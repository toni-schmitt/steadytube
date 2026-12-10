export interface ParsedByteRange {
  start: number;
  end: number;
  isPartial: boolean;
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
  if (!rangeHeader || !rangeHeader.trim()) {
    return { start: 0, end: Math.max(0, totalSize - 1), isPartial: false };
  }
  const trimmed = rangeHeader.trim();
  // RFC 9110 §14.1.2 / §14.2: ignore unknown range units and multi-range lists (serve full 200)
  if (!/^bytes=/i.test(trimmed) || trimmed.includes(",")) {
    return { start: 0, end: Math.max(0, totalSize - 1), isPartial: false };
  }
  const match = /^bytes=(\d*)-(\d*)$/i.exec(trimmed);
  if (!match) {
    // Syntactically invalid byte-range-spec -> ignore per RFC 9110 §14.2
    return { start: 0, end: Math.max(0, totalSize - 1), isPartial: false };
  }
  const [, rawStart, rawEnd] = match;
  if (rawStart === "" && rawEnd === "") {
    // `bytes=-` is syntactically invalid -> ignore per RFC 9110 §14.2
    return { start: 0, end: Math.max(0, totalSize - 1), isPartial: false };
  }
  if (totalSize === 0) {
    return "unsatisfiable";
  }

  let start: number;
  let end: number;

  if (rawStart === "") {
    // Strip leading zeroes BEFORE checking digit length so `bytes=-0000000000000001`
    // resolves to 1 byte rather than saturating, while huge positive suffixes still saturate.
    const trimmedDigits = rawEnd!.replace(/^0+/, "");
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
