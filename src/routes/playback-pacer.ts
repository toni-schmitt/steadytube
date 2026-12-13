import { getAbortError, sleepWithAbort } from "../net/abort.ts";

// FreeTube appends complete DASH segments. Three 4K segments can exceed
// Chromium's ~150 MiB video buffer even when each HTTP request succeeds.
const MIB = 1024 * 1024;
const SOFT_BURST_BYTES = 130 * MIB;
const HARD_BURST_BYTES = 145 * MIB;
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
// Only bytes delivered within this window count as a burst. A line that barely
// keeps up with the bitrate delivers the same volume, but never this fast, and
// must not be paced: stretching one segment over seven seconds there stalls
// playback instead of protecting the buffer.
const FREE_BURST_WINDOW_MS = 30_000;

interface BurstPlan {
  targetDurationMs: number;
  windowBytes: number;
}

interface TrackedSegment {
  start: number;
  end: number;
  startedAt: number;
  plan: BurstPlan;
}

interface SegmentChain {
  segments: TrackedSegment[];
  count: number;
  lastActivity: number;
  /** Bytes planned on this chain since its last paced wait. */
  freeBytes: number;
  /** When the current free-byte accumulation started. */
  freeSince: number;
}

export interface PaceStreamDeps {
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export class VideoBurstPacer {
  private readonly tracks = new Map<string, SegmentChain[]>();

  constructor(private readonly now: () => number = () => performance.now()) {}

  planSegment(key: string, start: number, end: number, startedAt = this.now()): BurstPlan {
    const bytes = end - start + 1;
    const now = this.now();
    const chains = (this.tracks.get(key) ?? []).filter(c => now - c.lastActivity < CHAIN_IDLE_TTL_MS);
    // Tiny media segments can continue a playhead. Standalone init/index
    // probes should neither start a playhead nor evict an active one.
    const small = bytes < MIB;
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
      chain = { segments: [], count: 0, lastActivity: now, freeBytes: 0, freeSince: now };
      chains.unshift(chain);
      if (chains.length > MAX_CHAINS_PER_TRACK) chains.pop();
    }

    const previous = chain.segments.at(-1);
    const windowBytes = chain.segments.slice(-2).reduce((sum, s) => sum + s.end - s.start + 1, bytes);
    chain.count++;
    if (startedAt - chain.freeSince > FREE_BURST_WINDOW_MS) {
      // The bytes since the last wait arrived over too long a span to exhaust
      // the buffer in one burst; start counting again from this request.
      chain.freeBytes = 0;
      chain.freeSince = startedAt;
    }
    const freeSum = chain.freeBytes + bytes;
    let targetDurationMs = 0;
    if (!small && previous && windowBytes > HARD_BURST_BYTES) {
      targetDurationMs = chain.count <= REFILL_SEGMENTS
        ? Math.max(0, REFILL_BUDGET_MS - Math.max(0, startedAt - previous.startedAt))
        : HARD_PACE_MS;
    } else if (
      !small && chain.count > REFILL_SEGMENTS && windowBytes > SOFT_BURST_BYTES &&
      previous?.plan.targetDurationMs !== HARD_PACE_MS
    ) {
      // The window following a hard wait still includes the peak. Let
      // playback catch up instead of adding another seven seconds for it.
      targetDurationMs = SOFT_PACE_MS;
    }

    // FreeTube appends each delivered range as soon as it arrives. Videos whose
    // DASH segments are small (e.g. ~10 MiB VP9 4K60 cues) never push a window
    // of three adjacent ranges past the thresholds above, yet a post-seek
    // refill still appends 130+ MiB within seconds and stops Shaka with error
    // 3017. Apply the same waits once the bytes delivered since the last wait
    // cross the same thresholds, no matter how they were split into ranges.
    if (!small && targetDurationMs === 0 && freeSum > SOFT_BURST_BYTES) {
      if (chain.count <= REFILL_SEGMENTS) {
        if (freeSum > HARD_BURST_BYTES) {
          targetDurationMs = Math.max(
            0,
            REFILL_BUDGET_MS - Math.max(0, startedAt - (previous?.startedAt ?? startedAt)),
          );
        }
      } else if (freeSum > HARD_BURST_BYTES) {
        targetDurationMs = HARD_PACE_MS;
      } else if (previous?.plan.targetDurationMs !== HARD_PACE_MS) {
        targetDurationMs = SOFT_PACE_MS;
      }
    }

    const plan = {
      targetDurationMs,
      windowBytes: targetDurationMs > 0 && freeSum > windowBytes ? freeSum : windowBytes,
    };
    if (targetDurationMs > 0) {
      chain.freeBytes = 0;
      chain.freeSince = startedAt;
    } else {
      chain.freeBytes = freeSum;
    }
    chain.segments.push({ start, end, startedAt, plan });
    if (chain.segments.length > 3) chain.segments.shift();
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
): ReadableStream<Uint8Array> {
  if (targetDurationMs <= 0 || expectedBytes <= 0) return source;
  const now = deps.now ?? (() => performance.now());
  const sleep = deps.sleep ?? sleepWithAbort;
  const cancel = new AbortController();
  const stopped = signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal;
  const reader = source.getReader();
  const maxChunk = Math.max(1, Math.ceil(expectedBytes * 200 / targetDurationMs));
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
        const wait = due - now();
        if (wait > 0 && (final || wait >= 25)) await sleep(wait, stopped);
        stopped.throwIfAborted();
        controller.enqueue(pending.subarray(0, take));
        pending = pending.subarray(take);
        sent += take;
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
