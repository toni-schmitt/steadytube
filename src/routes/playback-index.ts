import { parseMp4Sidx } from "../media/mp4-dash-index.ts";

export const VIDEO_BUDGET_BYTES = 145 * 1024 * 1024;
// A 64 KiB sidx covers over 5,400 segments. Larger or non-flat indexes
// fall back to byte-based burst pacing without another upstream request.
export const MAX_PACING_INDEX_BYTES = 64 * 1024;

interface Segment {
  end: number;
  startMs: number;
  evictMs: number;
  windowBytes: number;
  next?: Segment;
}

export type VideoSegmentIndex = Map<number, Segment>;

// For each incoming segment, find the end time of the last whole segment
// Chromium would need to evict to make room for this append.
export function videoSegmentIndex(data: Uint8Array, offset: number, total: number): VideoSegmentIndex | null {
  if (data.length > MAX_PACING_INDEX_BYTES) return null;
  const index = parseMp4Sidx(data);
  if (!index?.references.length) return null;
  const { references, timescale } = index;
  const segments = new Map<number, Segment>();
  let start = offset + data.length + index.firstOffset;
  let time = 0;
  let first = 0;
  let evict = 0;
  let bytes = 0;
  let previous: Segment | undefined;
  for (const ref of references) {
    if (ref.referenceType || !ref.subsegmentDuration || !ref.referencedSize) return null;
    const end = start + ref.referencedSize - 1;
    if (!Number.isSafeInteger(end) || end >= total) return null;
    bytes += ref.referencedSize;
    const windowBytes = bytes;
    while (bytes > VIDEO_BUDGET_BYTES && first < segments.size) {
      const oldest = references[first++]!;
      bytes -= oldest.referencedSize;
      evict += oldest.subsegmentDuration;
    }
    const segment = { end, startMs: time * 1000 / timescale, evictMs: evict * 1000 / timescale, windowBytes };
    segments.set(start, segment);
    if (previous) previous.next = segment;
    previous = segment;
    time += ref.subsegmentDuration;
    start = end + 1;
  }
  return segments;
}

const RETRY_MS = 4_000;
const MAX_WAIT_MS = 22_000; // Leave headroom under Shaka's 30 s request timeout.
const ADJUSTED_SEGMENTS = 4;

function looksLikeAppendRetry(gap: number) {
  // Ordinary demand, a pause and a seek can all leave gaps too. Require
  // a close match to Shaka's retry cadence, with time for the append.
  const retries = Math.round(gap / RETRY_MS);
  return retries > 0 && gap < 30_000 && Math.abs(gap - retries * RETRY_MS) <= 500;
}

// FreeTube doesn't report its playhead. Start at 2x so we don't hold back
// a fast player. A gap after a full transfer under pressure can indicate
// that Shaka retried the append from memory. Use that observation briefly
// to estimate how quickly the player is actually clearing the buffer.
export class SegmentClock {
  private anchor?: { wallMs: number; mediaMs: number; rate: number; remaining: number };
  private delivered?: { at: number; evictMs: number };

  constructor(private readonly firstMs: number, private startedAt: number) {}

  plan(segment: Segment, count: number, start: number, now: () => number) {
    if (count === 2) this.startedAt = start; // The first download precedes playback.
    const last = this.delivered;
    this.delivered = undefined;
    if (last) {
      const gap = start - last.at;
      const mediaMs = this.anchor?.mediaMs ?? this.firstMs;
      const elapsed = start - (this.anchor?.wallMs ?? this.startedAt);
      if (looksLikeAppendRetry(gap) && last.evictMs > mediaMs && elapsed > RETRY_MS / 2) {
        // An append may succeed anywhere within a retry interval.
        const rate = (last.evictMs - mediaMs) / (elapsed - RETRY_MS / 2);
        this.anchor = {
          wallMs: start, mediaMs: last.evictMs, rate: Math.max(0.25, Math.min(2, rate)), remaining: ADJUSTED_SEGMENTS,
        };
      }
    }
    const anchored = this.anchor !== undefined;
    const { wallMs, mediaMs, rate, remaining } = this.anchor ??
      { wallMs: this.startedAt, mediaMs: this.firstMs, rate: 2, remaining: 1 };
    if (this.anchor && --this.anchor.remaining === 0) this.anchor = undefined;
    if (segment.evictMs <= this.firstMs) return null;

    // Share absolute deadlines across consecutive appends. Allow one second
    // for startup jitter and leave one second of playable data in reserve.
    const deadline = (s: Segment) => wallMs + (s.evictMs - mediaMs) / rate + 1_000;
    let due = deadline(segment);
    // A peak may require multiple evictions and more than a single request's
    // safe wait. Spread only that excess over the preceding requests.
    let next = segment.next;
    for (let i = 1; next && i < remaining; i++, next = next.next) {
      due = Math.max(due, deadline(next) - i * MAX_WAIT_MS);
    }
    const latest = wallMs + (segment.startMs - mediaMs) / rate - 1_000;
    const targetDurationMs = Math.max(0, Math.round(Math.min(MAX_WAIT_MS, due - start, latest - start)));
    if (!targetDurationMs && segment.windowBytes <= VIDEO_BUDGET_BYTES) return null;
    const evictMs = segment.evictMs;
    return {
      anchored,
      targetDurationMs,
      windowBytes: segment.windowBytes,
      onDelivered: () => { this.delivered = { at: now(), evictMs }; },
    };
  }
}
