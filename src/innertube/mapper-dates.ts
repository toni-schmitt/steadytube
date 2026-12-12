import { textOf } from "./mapper-helpers.ts";

// Full ("4 days", "2 months") and YouTube's compact ("4d", "3mo", "2h", "1y") unit spellings.
export const RELATIVE_TIME_UNITS =
  "seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d|weeks?|wks?|w|months?|mos?|mo|years?|yrs?|y";
const AGO_PATTERN = new RegExp(`(\\d+)\\s*(${RELATIVE_TIME_UNITS})\\s+ago`, "i");
const IN_PATTERN = new RegExp(`^in\\s+(\\d+)\\s*(${RELATIVE_TIME_UNITS})$`, "i");

function relativeUnitSeconds(unit: string): number {
  const rawUnit = unit.toLowerCase();
  if (rawUnit === "s" || rawUnit.startsWith("sec")) return 1;
  if (rawUnit === "mo" || rawUnit.startsWith("mon") || rawUnit === "mos") return 30 * 86400;
  if (rawUnit === "m" || rawUnit.startsWith("min")) return 60;
  if (rawUnit === "h" || rawUnit.startsWith("h")) return 3600;
  if (rawUnit === "d" || rawUnit.startsWith("day")) return 86400;
  if (rawUnit === "w" || rawUnit.startsWith("w")) return 7 * 86400;
  if (rawUnit === "y" || rawUnit.startsWith("y")) return 365 * 86400;
  return 0;
}

export function tryParseRelativeTimeToUnixSec(input: unknown, nowMs = Date.now()): number | null {
  if (typeof input === "number" && Number.isFinite(input)) {
    return input > 1e12 ? Math.floor(input / 1000) : Math.floor(input);
  }
  const str = textOf(input).trim();
  if (!str) return null;

  const stripped = str.replace(/^(?:Premiered|Streamed|Joined)\s+(?:live\s+)?(?:on\s+)?/i, "").trim();
  const lower = stripped.toLowerCase();
  if (lower === "just now" || lower === "today") {
    return Math.floor(nowMs / 1000);
  }
  if (lower === "yesterday") {
    return Math.max(0, Math.floor(nowMs / 1000) - 86400);
  }

  // Try ISO / absolute date first (e.g. "Jan 15, 2024", "15 Aug 2025", "Premiered 15 Aug 2025", or "2024-01-15")
  if (!/\bago\b/i.test(str) && /\d{4}/.test(str)) {
    const parsed = Date.parse(stripped);
    if (!Number.isNaN(parsed)) {
      return Math.floor(parsed / 1000);
    }
  }

  const m = AGO_PATTERN.exec(str);
  if (!m) return null;

  return Math.max(0, Math.floor(nowMs / 1000) - Number(m[1]) * relativeUnitSeconds(m[2]!));
}

export function parseRelativeTimeToUnixSec(input: unknown, nowMs = Date.now()): number {
  return tryParseRelativeTimeToUnixSec(input, nowMs) ?? Math.floor(nowMs / 1000);
}

export function parseScheduledTimeToUnixSec(input: unknown, nowMs = Date.now()): number | null {
  if (input instanceof Date) {
    const ms = input.getTime();
    return Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : null;
  }
  if (typeof input === "number" && Number.isFinite(input) && input > 0) {
    return input > 1e12 ? Math.floor(input / 1000) : Math.floor(input);
  }
  const str = textOf(input).trim();
  if (!str) return null;

  const cleaned = str.replace(/^(?:Scheduled\s+for|Premieres)\s+/i, "").trim();
  if (!cleaned) return null;

  const rel = IN_PATTERN.exec(cleaned);
  if (rel) {
    return Math.floor(nowMs / 1000) + Number(rel[1]) * relativeUnitSeconds(rel[2]!);
  }

  // Explicit timezone-free ISO-8601 timestamps (e.g. "2026-12-05T15:00:00") must be parsed as UTC,
  // not host local time (JS Date.parse treats timezone-less ISO-with-T as local time and rejects "+ UTC").
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/.test(cleaned)) {
    const isoUtc = Date.parse(`${cleaned}Z`);
    if (!Number.isNaN(isoUtc) && isoUtc > 0) {
      return Math.floor(isoUtc / 1000);
    }
  }

  // Regional numeric dates: e.g. "14/08/2025, 13:00" (DD/MM/YYYY 24h) or "12/5/26, 3:00 PM" (MM/DD/YY 12h)
  const numDate =
    /^(\d{1,2})([/.])(\d{1,2})\2(\d{2,4})(?:[\s,]+(\d{1,2}):(\d{2})(?::(\d{2}))?(?:\s*(AM|PM))?)?$/i.exec(
      cleaned,
    );
  if (numDate) {
    const a = Number(numDate[1]);
    const sep = numDate[2]!;
    const b = Number(numDate[3]);
    const rawYear = numDate[4]!;
    const year = rawYear.length === 2 ? 2000 + Number(rawYear) : Number(rawYear);
    let hour = numDate[5] !== undefined ? Number(numDate[5]) : 0;
    const minute = numDate[6] !== undefined ? Number(numDate[6]) : 0;
    const second = numDate[7] !== undefined ? Number(numDate[7]) : 0;
    const meridiem = numDate[8]?.toUpperCase();

    let day: number;
    let month: number;
    if (a > 12 && b <= 12) {
      day = a;
      month = b;
    } else if (b > 12 && a <= 12) {
      month = a;
      day = b;
    } else if (sep === ".") {
      // Dot-separated numeric dates (e.g. 05.12.2026) are day-first
      day = a;
      month = b;
    } else {
      // Slash-separated ambiguous dates default to US en locale (MM/DD/YYYY) matching InnerTube `lang: "en"`
      month = a;
      day = b;
    }

    if (meridiem === "AM") {
      if (hour === 12) hour = 0;
    } else if (meridiem === "PM") {
      if (hour < 12) hour += 12;
    }

    if (
      month >= 1 &&
      month <= 12 &&
      day >= 1 &&
      day <= 31 &&
      hour >= 0 &&
      hour <= 23 &&
      minute >= 0 &&
      minute <= 59 &&
      second >= 0 &&
      second <= 59
    ) {
      const utcMs = Date.UTC(year, month - 1, day, hour, minute, second);
      const check = new Date(utcMs);
      if (
        check.getUTCFullYear() === year &&
        check.getUTCMonth() === month - 1 &&
        check.getUTCDate() === day
      ) {
        return Math.floor(utcMs / 1000);
      }
    }
    return null;
  }

  // Our InnerTube session requests UTC, so treat timezone-less scheduled dates as UTC
  const hasExplicitTz = /(?:Z|[+-]\d{2}:?\d{2}|\b(?:UTC|GMT|[A-Z]{2,4}T)\b)$/i.test(cleaned);
  const parsed = Date.parse(hasExplicitTz ? cleaned : `${cleaned} UTC`);
  if (!Number.isNaN(parsed) && parsed > 0) {
    return Math.floor(parsed / 1000);
  }
  const fallback = Date.parse(cleaned);
  if (!Number.isNaN(fallback) && fallback > 0) {
    return Math.floor(fallback / 1000);
  }
  return null;
}

export function parseUploadDateToUnixSec(uploadDate?: string, timestamp?: number): number {
  if (typeof timestamp === "number" && Number.isFinite(timestamp) && timestamp > 0) {
    return timestamp > 1e12 ? Math.floor(timestamp / 1000) : Math.floor(timestamp);
  }
  if (uploadDate && /^\d{8}$/.test(uploadDate)) {
    const y = uploadDate.slice(0, 4);
    const m = uploadDate.slice(4, 6);
    const d = uploadDate.slice(6, 8);
    const ms = Date.parse(`${y}-${m}-${d}T00:00:00Z`);
    if (!Number.isNaN(ms)) return Math.floor(ms / 1000);
  }
  return Math.floor(Date.now() / 1000);
}
