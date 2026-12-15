import { getAbortError, sleepWithAbort } from "../net/abort.ts";
import { SegmentClock, VIDEO_BUDGET_BYTES, videoSegmentIndex, type VideoSegmentIndex } from "./playback-index.ts";

// FreeTube appends complete DASH segments. Three 4K segments can exceed
// Chromium's ~150 MiB video buffer even when each HTTP request succeeds.
const MIB = 1024 * 1024;
const SOFT_BURST_BYTES = 130 * MIB;
export const SOFT_PACE_MS = 7_000;
export const HARD_PACE_MS = 11_000;
const MAX_TRACKS = 64;
const MAX_CHAINS_PER_TRACK = 4;
const CHAIN_IDLE_TTL_MS = 120_000;
const CONTIGUOUS_GAP_TOLERANCE_BYTES = 16;

// After a seek the first segment can be almost over. Even four more ~5.3 s
// segments give less than 11 s of playback at 2x. During refill, skip soft
// pacing and share one segment's time across the two newest large requests.
const REFILL_SEGMENTS = 5;
const REFILL_BUDGET_MS = 5_300;

// An 8K segment can occupy more than half the video buffer. Even three
// much smaller appends after it may need the player to evict that segment.
const HALF_BUFFER_BYTES = 75 * MIB;
const HISTORY_SEGMENTS = 3;
const MAX_INDEXES = 8;

interface BurstPlan {
  targetDurationMs: number;
  windowBytes: number;
  onDelivered?: () => void;
}

interface TrackedSegment {
  start: number;
  end: number;
  startedAt: number;
  plan: BurstPlan;
}

function segmentBytes(segment: TrackedSegment): number {
  return segment.end - segment.start + 1;
}

interface SegmentChain {
  segments: TrackedSegment[];
  clock?: SegmentClock;
  count: number;
  lastActivity: number;
}

export interface PaceStreamDeps {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export class VideoBurstPacer {
  private readonly tracks = new Map<string, SegmentChain[]>();
  private readonly indexes = new Map<string, VideoSegmentIndex>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  rememberIndex(key: string, buf: Uint8Array, offset: number, total: number) {
    const index = videoSegmentIndex(buf, offset, total);
    if (!index) return;
    this.indexes.delete(key);
    this.indexes.set(key, index);
    if (this.indexes.size > MAX_INDEXES) this.indexes.delete(this.indexes.keys().next().value!);
  }

  planSegment(key: string, start: number, end: number, startedAt = this.now()): BurstPlan {
    const bytes = end - start + 1;
    const now = this.now();
    const chains = (this.tracks.get(key) ?? []).filter(c => now - c.lastActivity < CHAIN_IDLE_TTL_MS);
    // Tiny media segments can continue a playhead. Standalone init/index
    // probes should neither start a playhead nor evict an active one.
    const indexed = this.indexes.get(key)?.get(start);
    const media = indexed?.end === end ? indexed : undefined;
    const small = !media && bytes < MIB;
    if (small && !chains.some(c => c.segments.at(-1)!.end + 1 === start)) {
      return { targetDurationMs: 0, windowBytes: bytes };
    }
    this.tracks.delete(key);
    this.tracks.set(key, chains);
    if (this.tracks.size > MAX_TRACKS) this.tracks.delete(this.tracks.keys().next().value!);

    // Prefer the most recent matching playhead. After a backward seek a
    // forward step can also look like a retry on an older playhead.
    let chain: SegmentChain | undefined;
    for (const [i, candidate] of chains.entries()) {
      const last = candidate.segments.at(-1)!;
      const gap = start - last.end - 1;
      // FreeTube can retry overlapping requests together. Keep exact matches
      // on the active playhead even after the first deadline expires, or its
      // retry would start a new chain and lose the next request's deadline.
      const retry = candidate.segments.find(s =>
        s.start === start && s.end === end &&
        (i === 0 || startedAt < s.startedAt + s.plan.targetDurationMs));
      if (!retry && (gap < 0 || gap > CONTIGUOUS_GAP_TOLERANCE_BYTES)) continue;
      chains.splice(i, 1);
      chains.unshift(candidate);
      candidate.lastActivity = now;
      if (retry) {
        const elapsed = Math.max(0, startedAt - retry.startedAt);
        return { ...retry.plan, targetDurationMs: Math.max(0, retry.plan.targetDurationMs - elapsed) };
      }
      chain = candidate;
      break;
    }
    if (!chain) {
      chain = { segments: [], count: 0, lastActivity: now };
      if (media) chain.clock = new SegmentClock(media.startMs, startedAt);
      chains.unshift(chain);
      if (chains.length > MAX_CHAINS_PER_TRACK) chains.pop();
    }

    const history = chain.segments;
    const previous = history.at(-1);
    chain.count++;
    // A partial or non-indexed range cannot advance a DASH media clock.
    if (!media) chain.clock = undefined;
    const timed = media && chain.clock?.plan(media, chain.count, startedAt, this.now);
    const recent = history.slice(-2);
    let windowBytes = recent.reduce((sum, s) => sum + segmentBytes(s), bytes);
    const earlier = history.at(-3);
    const extraBytes = earlier ? segmentBytes(earlier) : 0;
    // Include a peak only when the current request first pushes it out.
    const largeTail = extraBytes > HALF_BUFFER_BYTES && windowBytes <= VIDEO_BUDGET_BYTES &&
      extraBytes + windowBytes - bytes <= VIDEO_BUDGET_BYTES && extraBytes + windowBytes > VIDEO_BUDGET_BYTES;
    let targetDurationMs = timed?.targetDurationMs ?? 0;
    // Keep observing a pressured append even if the initial 2x estimate
    // has expired. Only a live deadline or a recent retry supersedes byte pacing.
    const useBurst = !timed?.anchored && targetDurationMs === 0;
    if (!small && largeTail) {
      // Share a single deadline across the three requests after the peak.
      windowBytes += extraBytes;
      targetDurationMs = Math.max(targetDurationMs, HARD_PACE_MS - Math.max(0, startedAt - recent[0]!.startedAt));
    } else if (useBurst && !small && previous && windowBytes > VIDEO_BUDGET_BYTES) {
      targetDurationMs = chain.count <= REFILL_SEGMENTS
        ? Math.max(0, REFILL_BUDGET_MS - Math.max(0, startedAt - previous.startedAt))
        : HARD_PACE_MS;
    } else if (
      useBurst && !small && chain.count > REFILL_SEGMENTS && windowBytes > SOFT_BURST_BYTES &&
      previous && previous.plan.targetDurationMs < HARD_PACE_MS
    ) {
      // The window following a hard wait still includes the peak. Let
      // playback catch up instead of adding another seven seconds for it.
      targetDurationMs = SOFT_PACE_MS;
    }

    const plan: BurstPlan = { targetDurationMs, windowBytes: timed?.windowBytes ?? windowBytes };
    // Only the most recent request can signal how long an append took.
    const segment: TrackedSegment = { start, end, startedAt, plan };
    if (timed) {
      plan.onDelivered = () => {
        if (history.at(-1) === segment) timed.onDelivered();
      };
    }
    history.push(segment);
    if (history.length > HISTORY_SEGMENTS) history.shift();
    return plan;
  }
}

// Pace downstream of the upstream watchdog. Split large chunks into at most
// 200 ms of media transfer each, so even a cached response makes progress.
export function paceResponseStream(
  source: ReadableStream<Uint8Array>,
  expectedBytes: number,
  startedAtMs: number,
  targetDurationMs: number,
  signal?: AbortSignal,
  deps: PaceStreamDeps = {},
  timing?: { waitMs: number; waitingSince?: number },
  onDelivered?: () => void,
): ReadableStream<Uint8Array> {
  if ((!onDelivered && targetDurationMs <= 0) || expectedBytes <= 0) return source;
  const now = deps.now ?? (() => performance.now());
  const sleep = deps.sleep ?? sleepWithAbort;
  const cancel = new AbortController();
  const stopped = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
  const reader = source.getReader();
  const maxChunk = targetDurationMs > 0 ? Math.max(1, Math.ceil(expectedBytes * 200 / targetDurationMs)) : expectedBytes;
  let sent = 0;
  let pending: Uint8Array | undefined;

  const abort = () => { void reader.cancel(getAbortError(signal)).catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  const cleanup = () => signal?.removeEventListener("abort", abort);

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        stopped.throwIfAborted();
        while (!pending?.byteLength) {
          const result = await reader.read();
          stopped.throwIfAborted();
          if (result.done) {
            cleanup();
            controller.close();
            return;
          }
          pending = result.value;
        }

        // Credit time spent fetching. The final byte must wait for the full
        // target since FreeTube can append as soon as Content-Length is met.
        const take = Math.min(maxChunk, pending.byteLength);
        const final = sent + take >= expectedBytes;
        const due = startedAtMs + targetDurationMs * (final ? 1 : sent / expectedBytes);
        const before = now();
        const wait = due - before;
        if (wait > 0 && (final || wait >= 25)) {
          if (timing) timing.waitingSince = before;
          await sleep(wait, stopped);
          if (timing) {
            timing.waitMs += now() - before;
            timing.waitingSince = undefined;
          }
        }
        stopped.throwIfAborted();
        controller.enqueue(pending.subarray(0, take));
        pending = pending.subarray(take);
        sent += take;
        if (sent === expectedBytes) onDelivered?.();
      } catch (error) {
        cleanup();
        void reader.cancel(error).catch(() => {});
        controller.error(error);
      }
    },
    cancel(reason) {
      cleanup();
      cancel.abort(reason);
      return reader.cancel(reason).catch(() => {});
    },
  });
}
