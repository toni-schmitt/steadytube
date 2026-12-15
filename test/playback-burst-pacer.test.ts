import { expect, test } from "bun:test";
import type { EphemeralStore, ProgressiveStreamSource } from "../src/cache/ephemeral-store.ts";
import { makeSidxBox } from "./helpers/media-bytes.ts";
import { videoSegmentIndex } from "../src/routes/playback-index.ts";
import { captureLogger } from "./helpers/capture-logger.ts";
import type { ResolvedVideoRecord, StreamTargetRemote, VideoResolver } from "../src/media/video-resolver.ts";
import type { FetchLike } from "../src/net/ipv4-fetch.ts";
import {
  HARD_PACE_MS,
  paceResponseStream,
  SOFT_PACE_MS,
  VideoBurstPacer,
} from "../src/routes/playback-pacer.ts";
import { VideoPlaybackRoute } from "../src/routes/videoplayback.ts";
import { makeTestConfig } from "./helpers/app.ts";

const MIB = 1024 * 1024;

function makeVirtualClock() {
  let nowMs = 10_000;
  const waits: number[] = [];
  const sleep = async (ms: number, signal: AbortSignal) => {
    if (signal.aborted) throw signal.reason ?? new Error("aborted");
    waits.push(ms);
    nowMs += ms;
  };
  return {
    now: () => nowMs,
    advance: (ms: number) => { nowMs += ms; },
    sleep,
    waits,
  };
}

function makeChunkedStream(chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  let idx = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx >= chunks.length) {
        controller.close();
        return;
      }
      controller.enqueue(chunks[idx++]!);
    },
  });
}

// VP9 2160p60 byte boundaries around the 39:41 freeze. The middle three
// segments total 184,348,080 bytes. The two surrounding windows exceed 130 MiB.
const BURST = [7_048_300_351, 7_073_544_826, 7_131_650_064, 7_188_226_425, 7_257_892_906, 7_275_427_477];
const TRACK = "video:315";

function warmUp(pacer: VideoBurstPacer, start: number) {
  for (let i = 5; i > 0; i--) {
    const pos = start - i * MIB;
    expect(pacer.planSegment(TRACK, pos, pos + MIB - 1).targetDurationMs).toBe(0);
  }
}

function planBurst(pacer: VideoBurstPacer) {
  return BURST.slice(1).map((next, i) => pacer.planSegment(TRACK, BURST[i]!, next - 1).targetDurationMs);
}

function activeBurst() {
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  warmUp(pacer, BURST[0]!);
  const plan = (i: number) => pacer.planSegment(TRACK, BURST[i]!, BURST[i + 1]! - 1).targetDurationMs;
  return { clock, plan };
}

// The first quota failure in the 8K burst was on the fourth range,
// well before the 86 MB segment at the 43 s boundary.
const LARGE_RUN = [
  91_504_152, 35_084_877, 20_312_731, 11_576_142, 21_253_622,
  70_727_151, 33_125_942, 86_268_699, 30_281_498,
];

function largeIndex(intro = false) {
  const box = makeSidxBox(intro ? [845_997, ...LARGE_RUN] : LARGE_RUN);
  const view = new DataView(box.buffer);
  const durations = [6900, 5000, 4000, 3000, 4500, 7000, 7000, 7000, 3000];
  if (intro) durations.unshift(5600);
  durations.forEach((ms, i) => {
    view.setUint32(36 + i * 12, ms);
  });
  return box;
}

test("the small indexed intro counts as media during a 4K to 8K switch", () => {
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  const index = largeIndex(true);
  pacer.rememberIndex("8K", index, 0, 400 * MIB);
  let start = index.length;
  const waits: number[] = [];
  for (const [i, size] of [845_997, ...LARGE_RUN].entries()) {
    const plan = pacer.planSegment("8K", start, start + size - 1);
    waits.push(plan.targetDurationMs);
    clock.advance(Math.max(plan.targetDurationMs, [54, 12_375, 4_073, 1_754][i] ?? 500));
    plan.onDelivered?.();
    if (i === 4) clock.advance(28_000); // Seven in-memory retries after the first rejection.
    start += size;
  }
  expect(waits.slice(0, 4)).toEqual([0, 0, 0, 0]);
  expect(waits[4]).toBe(HARD_PACE_MS - 4_073 - 1_754);
  expect(waits.slice(5, 9)).toEqual([22_000, 22_000, 22_000, 22_000]);
  expect(waits[9]).toBe(0);
});

function largeRun() {
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  const box = largeIndex();
  pacer.rememberIndex(TRACK, box, 0, 400 * MIB);
  const plan = (i: number) => {
    const start = box.length + LARGE_RUN.slice(0, i).reduce((a, b) => a + b, 0);
    return pacer.planSegment(TRACK, start, start + LARGE_RUN[i]! - 1);
  };
  for (const [i, elapsed] of [7_000, 3_000, 2_000].entries()) {
    const transfer = plan(i);
    expect(transfer.targetDurationMs).toBe(0);
    clock.advance(elapsed);
    transfer.onDelivered!();
  }
  const fourth = plan(3);
  expect(fourth.windowBytes).toBe(158_477_902);
  expect(fourth.targetDurationMs).toBe(HARD_PACE_MS - 5_000);
  return { clock, pacer, plan, fourth };
}

test("a delayed append paces the next evictions through the 43 s segment, including retries", () => {
  const { clock, plan, fourth } = largeRun();
  clock.advance(fourth.targetDurationMs);
  fourth.onDelivered!();
  clock.advance(16_000);
  // The peak displaces two more segments. Its estimated deadline is
  // further out than three 22 s requests, so even the first successor
  // has to absorb part of the wait.
  let total = 0;
  for (const i of [4, 5, 6, 7]) {
    const peak = plan(i);
    expect(peak.targetDurationMs).toBeGreaterThan(HARD_PACE_MS);
    expect(peak.targetDurationMs).toBeLessThanOrEqual(22_000);
    total += peak.targetDurationMs;
    const half = peak.targetDurationMs / 2;
    clock.advance(half);
    expect(plan(i).targetDurationMs).toBe(half);
    clock.advance(half);
    peak.onDelivered?.();
  }
  // 6.9 s of media cleared in 11 + 16 s, allowing half a retry of jitter.
  expect(total).toBe(Math.round(23_500 * 25_000 / 6_900) + 1_000);
  expect(plan(8).targetDurationMs).toBe(0);
});

test("normal demand, slow transfers, pauses and cancellations don't look like append retries", () => {
  for (const [mode, gap] of Object.entries({ fast: 50, slow: 50, paused: 10_000, idle: 40_000, cancelled: 16_000 })) {
    const { clock, fourth, plan } = largeRun();
    clock.advance(fourth.targetDurationMs + (mode === "slow" ? 16_000 : 0));
    if (mode !== "cancelled") fourth.onDelivered!();
    clock.advance(gap);
    for (const i of [4, 5, 6]) {
      const transfer = plan(i);
      expect(transfer.targetDurationMs).toBe(0);
      transfer.onDelivered!();
    }
    // At 2x the fast request still has a live media deadline. In the
    // other cases that estimate has expired, so the byte limit applies.
    expect(plan(7).targetDurationMs).toBe(mode === "fast" ? 5_150 : HARD_PACE_MS);
  }
});

test("the fourth segment does not pay again for a peak displaced by the third", () => {
  for (const indexed of [false, true]) {
    const sizes = [80, 40, 40, 40].map(mib => mib * MIB);
    const box = makeSidxBox(sizes);
    const clock = makeVirtualClock();
    const pacer = new VideoBurstPacer(clock.now);
    if (indexed) pacer.rememberIndex(TRACK, box, 0, 400 * MIB);
    let start = box.length;
    for (const [i, size] of sizes.entries()) {
      const plan = pacer.planSegment(TRACK, start, start + size - 1);
      if (i === 2) expect(plan.targetDurationMs).toBeGreaterThan(0);
      if (i === 3) expect(plan.targetDurationMs).toBe(0);
      clock.advance(plan.targetDurationMs);
      plan.onDelivered?.();
      start += size;
    }
  }
});

test("an expired media estimate preserves soft and hard pacing on late indexed bursts", () => {
  for (const [size, wait] of [[47, SOFT_PACE_MS], [60, HARD_PACE_MS]] as const) {
    const sizes = [1, 1, 1, 1, 1, size, size, size].map(mib => mib * MIB);
    const box = makeSidxBox(sizes);
    const clock = makeVirtualClock();
    const pacer = new VideoBurstPacer(clock.now);
    pacer.rememberIndex(TRACK, box, 0, 400 * MIB);
    let start = box.length;
    for (const [i, bytes] of sizes.entries()) {
      const plan = pacer.planSegment(TRACK, start, start + bytes - 1);
      if (i === sizes.length - 1) expect(plan.targetDurationMs).toBe(wait);
      start += bytes;
      clock.advance(5_000);
      plan.onDelivered!();
    }
  }
});

function steadyIndex(durationMs: number) {
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  const size = 36 * MIB;
  const box = makeSidxBox(Array(100).fill(size));
  const view = new DataView(box.buffer);
  for (let i = 0; i < 100; i++) view.setUint32(36 + 12 * i, durationMs);
  pacer.rememberIndex(TRACK, box, 0, box.length + 100 * size);
  let start = box.length;
  return (gap: number, delivered = true) => {
    clock.advance(gap);
    const plan = pacer.planSegment(TRACK, start, start + size - 1);
    clock.advance(plan.targetDurationMs);
    if (delivered) plan.onDelivered!();
    start += size;
    return plan.targetDurationMs;
  };
}

test("regular demand and pauses followed by a retry-sized gap cannot slow the next burst", () => {
  for (const durationMs of [4_000, 5_000, 6_000, 8_000]) {
    for (const gap of [4_000, 8_000, 16_000, 28_000]) {
      const request = steadyIndex(durationMs);
      for (let i = 0; i < 8; i++) expect(request(4_000)).toBe(0);
      expect(request(60_000)).toBe(0);
      expect(request(gap)).toBe(0);
      expect(request(100)).toBe(0);
    }
  }
});

test("demand matching the segment duration after a burst is not evidence of append retries", () => {
  for (const durationMs of [4_000, 8_000]) {
    const request = steadyIndex(durationMs);
    for (let i = 0; i < 5; i++) request(2_000);
    request(100);
    expect(request(durationMs)).toBe(0);
    expect(request(durationMs)).toBe(0);
  }
});

function burstAfterPause(warmup: number) {
  const request = steadyIndex(5_000);
  for (let i = 0; i < warmup; i++) request(5_000);
  request(60_000);
  for (let i = 0; i < 3; i++) request(500);
  return request;
}

test("a late retry after a fresh burst uses recent progress, excluding earlier playback and pauses", () => {
  for (const warmup of [10, 65]) expect(burstAfterPause(warmup)(16_000)).toBe(4_875);
});

test("consecutive retries update the rate from each delivery until the burst ends", () => {
  const request = burstAfterPause(10);
  expect(request(16_000)).toBe(4_875);
  // Each new 5 s segment took the previous transfer plus 8 s of retries.
  expect(request(8_000)).toBe(11_875);
  expect(request(8_000)).toBe(18_875);
  expect(request(60_000)).toBe(0);
  expect(request(8_000)).toBe(0);
});

test("an unconfirmed delivery breaks a run of retries", () => {
  const request = burstAfterPause(10);
  expect(request(16_000, false)).toBe(4_875);
  expect(request(8_000)).toBe(0);
  expect(request(8_000)).toBe(0);
});

test("a stale completion after an overlapping request cannot set a later playback deadline", () => {
  const { clock, plan, fourth } = largeRun();
  clock.advance(fourth.targetDurationMs);
  plan(4);
  fourth.onDelivered!();
  clock.advance(16_000);
  expect(plan(5).targetDurationMs).toBe(0);
  expect(plan(6).targetDurationMs).toBe(0);
});

test("an overlap discards the startup estimate and falls back to the byte limit", () => {
  const { clock, plan, fourth } = largeRun();
  clock.advance(fourth.targetDurationMs);
  for (const i of [4, 5, 6]) plan(i).onDelivered!();
  expect(plan(7).targetDurationMs).toBe(HARD_PACE_MS);
});

test("after a missing delivery only confirmed progress sets the next retry rate", () => {
  for (const warmup of [10, 60]) {
    const request = steadyIndex(5_000);
    for (let i = 0; i < warmup; i++) request(5_000);
    request(5_000, false);
    request(500);
    request(500);
    // Five seconds cleared over a 16 s retry, less half a retry of jitter.
    expect(request(16_000)).toBe(15_000);
  }
});

test("a seek, a partial request and a different track don't inherit a heavy playhead's waits", () => {
  const { pacer, clock, fourth, plan } = largeRun();
  clock.advance(fourth.targetDurationMs);
  fourth.onDelivered!();
  clock.advance(8_000);
  plan(4);
  const next = largeIndex().length + LARGE_RUN.slice(0, 5).reduce((a, b) => a + b);
  expect(pacer.planSegment(TRACK, next, next + MIB - 1).targetDurationMs).toBe(0);
  expect(pacer.planSegment("other", next, next + 100 * MIB - 1).targetDurationMs).toBe(0);
  expect(pacer.planSegment(TRACK, 0, 85 * MIB - 1).targetDurationMs).toBe(0);
});

test("an index can reveal pressure across six segments even when no individual range is huge", () => {
  const sizes = [31_821_917, 46_571_676, 28_841_510, 24_988_853, 18_546_697, 28_192_320, 43_684_273];
  const box = makeSidxBox(sizes);
  const view = new DataView(box.buffer);
  view.setUint32(36, 5600);
  view.setUint32(48, 6900);
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  pacer.rememberIndex(TRACK, box, 0, 400 * MIB);
  let start = box.length;
  for (const [i, size] of sizes.entries()) {
    const plan = pacer.planSegment(TRACK, start, start + size - 1);
    if (i < 5) expect(plan.targetDurationMs).toBe(0);
    if (i === 5) {
      expect(plan.windowBytes).toBe(178_962_973);
      expect(plan.targetDurationMs).toBe(3_800);
    }
    if (i === 6) expect(plan.targetDurationMs).toBeGreaterThan(7_000);
    clock.advance(plan.targetDurationMs);
    plan.onDelivered!();
    if (i === 5) clock.advance(4_000);
    start += size;
  }
});

test("only complete flat indexes with valid references enable timing", () => {
  const box = makeSidxBox([100, 200], { version: 1, firstOffset: 123 });
  const start = 10 + box.length + 123;
  const padded = new Uint8Array(box.length + 4);
  padded.set(box, 4);
  expect(videoSegmentIndex(padded.subarray(4), 10, start + 300)?.get(start + 100))
    .toMatchObject({ end: start + 299, startMs: 1000 });
  for (const invalid of [
    box.slice(0, -1), new Uint8Array(8), makeSidxBox([0]),
    makeSidxBox([1], { referenceType: 1 }), makeSidxBox([1], { version: 2 }),
  ]) expect(videoSegmentIndex(invalid, 10, 1_000)).toBeNull();
  expect(videoSegmentIndex(box, 10, start + 299)).toBeNull();
  expect(videoSegmentIndex(makeSidxBox(Array(5500).fill(1)), 0, 100_000)).toBeNull();
});

test("an unpaced append reports delivery only after the final byte", async () => {
  for (const length of [2, 3]) {
    let deliveries = 0;
    const stream = paceResponseStream(makeChunkedStream([new Uint8Array(1), new Uint8Array(1)]),
      length, 0, 0, undefined, {}, undefined, () => { deliveries++; });
    expect(deliveries).toBe(0);
    expect((await new Response(stream).arrayBuffer()).byteLength).toBe(2);
    expect(deliveries).toBe(length === 2 ? 1 : 0);
  }
});

test("continuous playback skips the soft wait following the peak at 39:41", () => {
  const pacer = new VideoBurstPacer();
  warmUp(pacer, BURST[0]!);
  expect(planBurst(pacer)).toEqual([0, 0, SOFT_PACE_MS, HARD_PACE_MS, 0]);
  const start = BURST.at(-1)!;
  expect(pacer.planSegment(TRACK, start, start + 18 * MIB - 1).targetDurationMs).toBe(0);
});

test("a direct start or a seek into the burst skips soft waits and shares the hard wait", () => {
  for (const seek of [false, true]) {
    const clock = makeVirtualClock();
    const pacer = new VideoBurstPacer(clock.now);
    if (seek) warmUp(pacer, 20 * MIB);
    expect(planBurst(pacer)).toEqual([0, 0, 0, 5_300, 0]);
    const start = BURST.at(-1)!;
    expect(pacer.planSegment(TRACK, start, start + 66 * MIB - 1).targetDurationMs).toBe(HARD_PACE_MS);
  }
});

test("small contiguous video ranges preserve playback history without slowing probes or hiding a seek", () => {
  const pacer = new VideoBurstPacer(makeVirtualClock().now);
  const start = BURST[0]!;
  warmUp(pacer, start - MIB);
  expect(pacer.planSegment(TRACK, start - MIB, start - MIB / 2 - 1).targetDurationMs).toBe(0);
  expect(pacer.planSegment(TRACK, start - MIB / 2, start - 1).targetDurationMs).toBe(0);
  expect(pacer.planSegment(TRACK, 0, 219).targetDurationMs).toBe(0);
  expect(planBurst(pacer)).toEqual([0, 0, SOFT_PACE_MS, HARD_PACE_MS, 0]);

  const jump = new VideoBurstPacer(makeVirtualClock().now);
  warmUp(jump, start - MIB / 2);
  expect(planBurst(jump)).toEqual([0, 0, 0, 5_300, 0]);
});

test("seeking back into a recent burst follows the new playhead instead of retrying the old one", () => {
  const pacer = new VideoBurstPacer(makeVirtualClock().now);
  warmUp(pacer, BURST[0]!);
  expect(planBurst(pacer)).toEqual([0, 0, SOFT_PACE_MS, HARD_PACE_MS, 0]);
  expect(planBurst(pacer)).toEqual([0, 0, 0, 5_300, 0]);
});

test("jumping away and back into the middle of a burst starts a fresh refill", () => {
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  warmUp(pacer, BURST[0]!);
  const plan = (i: number) => {
    const { targetDurationMs } = pacer.planSegment(TRACK, BURST[i]!, BURST[i + 1]! - 1);
    clock.advance(Math.max(500, targetDurationMs));
    return targetDurationMs;
  };
  expect([0, 1, 2, 3].map(plan)).toEqual([0, 0, SOFT_PACE_MS, HARD_PACE_MS]);
  pacer.planSegment(TRACK, 100 * MIB, 120 * MIB - 1);
  clock.advance(20_000);
  expect([1, 2, 3, 4].map(plan)).toEqual([0, 0, 4_800, 0]);
});

test("time already spent refilling after a seek reduces the target, down to zero", () => {
  for (const elapsed of [3_700, 6_000]) {
    const clock = makeVirtualClock();
    const pacer = new VideoBurstPacer(clock.now);
    pacer.planSegment(TRACK, BURST[1]!, BURST[2]! - 1);
    pacer.planSegment(TRACK, BURST[2]!, BURST[3]! - 1);
    clock.advance(elapsed);
    const plan = pacer.planSegment(TRACK, BURST[3]!, BURST[4]! - 1);
    expect(plan.targetDurationMs).toBe(Math.max(0, 5_300 - elapsed));
    expect(plan.windowBytes).toBe(184_348_080);
  }
});

test("retries, header probes and interleaved tabs preserve the plan until the chain expires", () => {
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  warmUp(pacer, BURST[0]!);
  pacer.planSegment(TRACK, BURST[0]!, BURST[1]! - 1);
  pacer.planSegment(TRACK, BURST[1]!, BURST[2]! - 1);
  const second = () => pacer.planSegment(TRACK, BURST[2]!, BURST[3]! - 1);
  expect(second().targetDurationMs).toBe(SOFT_PACE_MS);
  expect(pacer.planSegment(TRACK, 0, 219).targetDurationMs).toBe(0);
  expect(pacer.planSegment(TRACK, 220, 8923).targetDurationMs).toBe(0);
  expect(pacer.planSegment(TRACK, 100 * MIB, 120 * MIB - 1).targetDurationMs).toBe(0);
  expect(second().targetDurationMs).toBe(SOFT_PACE_MS);
  const peak = () => pacer.planSegment(TRACK, BURST[3]!, BURST[4]! - 1);
  expect(peak().targetDurationMs).toBe(HARD_PACE_MS);
  pacer.planSegment(TRACK, BURST[4]!, BURST[5]! - 1);
  expect(peak().targetDurationMs).toBe(HARD_PACE_MS);
  expect(pacer.planSegment("video:other", BURST[3]!, BURST[4]! - 1).targetDurationMs).toBe(0);
  clock.advance(125_000);
  expect(peak().targetDurationMs).toBe(0);
});

test("retries share the initial deadline even when the next segment is already in flight", () => {
  const { clock, plan } = activeBurst();
  expect([0, 1, 2, 3].map(plan)).toEqual([0, 0, SOFT_PACE_MS, HARD_PACE_MS]);
  clock.advance(10_000);
  expect(plan(3)).toBe(1_000);
  expect(plan(4)).toBe(0);
  clock.advance(500);
  expect(plan(3)).toBe(500);
  clock.advance(1_000);
  expect(plan(3)).toBe(0);
});

test("retrying an unpaced range keeps the prefetched range's deadline and the next peak", () => {
  const { clock, plan } = activeBurst();
  expect([0, 1, 2].map(plan)).toEqual([0, 0, SOFT_PACE_MS]);
  clock.advance(1_300);
  expect(plan(1)).toBe(0);
  clock.advance(100);
  expect(plan(2)).toBe(5_600);
  expect([3, 4].map(plan)).toEqual([HARD_PACE_MS, 0]);
});

test("retrying an expired range preserves the remaining wait on the overlapping peak", () => {
  const { clock, plan } = activeBurst();
  expect([0, 1, 2].map(plan)).toEqual([0, 0, SOFT_PACE_MS]);
  clock.advance(6_000);
  expect(plan(3)).toBe(HARD_PACE_MS);
  clock.advance(1_500);
  expect(plan(2)).toBe(0);
  clock.advance(100);
  expect(plan(3)).toBe(9_400);
  expect(plan(4)).toBe(0);
});

test("a short backward seek within the active three ranges reuses expired deadlines", () => {
  const { clock, plan } = activeBurst();
  expect([0, 1, 2, 3].map(plan)).toEqual([0, 0, SOFT_PACE_MS, HARD_PACE_MS]);
  clock.advance(12_000);
  expect([1, 2, 3, 4].map(plan)).toEqual([0, 0, 0, 0]);
});

test("paceResponseStream delivers exact bytes at targetDurationMs without exceeding 500ms gaps", async () => {
  const clock = makeVirtualClock();
  const payload = new Uint8Array(512 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;

  const chunks: Uint8Array[] = [];
  for (let off = 0; off < payload.length; off += 64 * 1024) {
    chunks.push(payload.subarray(off, off + 64 * 1024));
  }

  const startMs = clock.now();
  const paced = paceResponseStream(
    makeChunkedStream(chunks),
    payload.byteLength,
    startMs,
    7_000,
    undefined,
    { now: clock.now, sleep: clock.sleep },
  );

  const out = new Uint8Array(await new Response(paced).arrayBuffer());
  expect(out).toEqual(payload);
  expect(clock.now() - startMs).toBeGreaterThanOrEqual(7_000);
  expect(clock.now() - startMs).toBeLessThan(7_600);
  expect(clock.waits.length).toBeGreaterThan(0);
  expect(Math.max(...clock.waits)).toBeLessThanOrEqual(500);
});

test("paceResponseStream adds zero delay when upstream is already slower than targetDurationMs", async () => {
  const clock = makeVirtualClock();
  const startMs = clock.now();
  // Simulate upstream taking 12s before body arrives (> 11s target)
  clock.advance(12_000);

  const payload = new Uint8Array(128 * 1024).fill(42);
  const paced = paceResponseStream(
    makeChunkedStream([payload]),
    payload.byteLength,
    startMs,
    11_000,
    undefined,
    { now: clock.now, sleep: clock.sleep },
  );

  const out = new Uint8Array(await new Response(paced).arrayBuffer());
  expect(out).toEqual(payload);
  expect(clock.waits).toEqual([]);
});

test("paceResponseStream aborts pending sleep immediately on client abort or stream cancel", async () => {
  for (const mode of ["abort", "cancel"] as const) {
    const client = new AbortController();
    let upstreamCancelled = false;
    let sleepAborted = false;
    const sleepStarted = Promise.withResolvers<void>();

    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64 * 1024).fill(7));
      },
      cancel() {
        upstreamCancelled = true;
      },
    });

    const paced = paceResponseStream(
      source,
      64 * 1024,
      1000,
      11_000,
      client.signal,
      {
        now: () => 1000,
        sleep: (_ms, sig) =>
          new Promise<void>((_resolve, reject) => {
            sleepStarted.resolve();
            sig.addEventListener("abort", () => {
              sleepAborted = true;
              reject(sig.reason ?? new Error("aborted"));
            }, { once: true });
          }),
      },
    );

    const reader = paced.getReader();
    // First read delivers an initial slice, next read enters the pacing sleep
    const first = await reader.read();
    expect(first.done).toBe(false);

    const second = reader.read();
    await sleepStarted.promise;

    if (mode === "abort") {
      client.abort(new Error("user seek"));
      await expect(second).rejects.toThrow("user seek");
    } else {
      await reader.cancel("reader cancelled");
      expect((await second).done).toBe(true);
    }

    expect(sleepAborted).toBe(true);
    expect(upstreamCancelled).toBe(true);
  }
});

test("paceResponseStream propagates upstream errors cleanly", async () => {
  const clock = makeVirtualClock();
  let calls = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (++calls === 1) {
        controller.enqueue(new Uint8Array(32 * 1024).fill(1));
      } else {
        controller.error(new Error("upstream stall"));
      }
    },
  });

  const paced = paceResponseStream(
    source,
    64 * 1024,
    clock.now(),
    7_000,
    undefined,
    { now: clock.now, sleep: clock.sleep },
  );

  await expect(new Response(paced).arrayBuffer()).rejects.toThrow("upstream stall");
});

function routeFixture(index?: Uint8Array, indexEnd?: Promise<void>) {
  const clock = makeVirtualClock();
  const { logger, lines } = captureLogger();
  const total = 400 * MIB;
  const videoTarget: StreamTargetRemote = {
    kind: "remote",
    videoId: "wlclo93UulA",
    formatId: "315",
    itag: 315,
    mimeType: "video/webm",
    url: "https://rr1.googlevideo.com/videoplayback",
    clen: total,
    httpHeaders: {},
    tier: 1,
    resolvedBy: "innertube",
    resolvedAt: Date.now(),
  };
  const audioTarget: StreamTargetRemote = {
    ...videoTarget,
    formatId: "251",
    itag: 251,
    mimeType: "audio/webm",
  };
  const record = {
    targetsByFid: new Map([
      ["315", videoTarget],
      ["251", audioTarget],
    ]),
  } as ResolvedVideoRecord;
  let disk = false;
  const resolver: Partial<VideoResolver> = {
    getCached: () => disk ? undefined : record,
    markTargetStale: () => {},
    recoverFormatMidPlayback: async () => null,
  };

  // Serve small synthetic chunks that still satisfy exact Content-Range / Content-Length
  const chunkBuf = new Uint8Array(MIB);
  function partial(range: string, tier: string) {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(a);
    const end = Number(b);
    const len = end - start + 1;
    // Stream zeroes in 1 MiB chunks without allocating one giant buffer
    let left = len;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (left <= 0) {
          controller.close();
          return;
        }
        if (index && start === 100 && len === index.length) {
          left = 0;
          controller.enqueue(index.slice(0, 7));
          controller.enqueue(index.slice(7));
          return indexEnd;
        }
        const take = Math.min(left, chunkBuf.byteLength);
        controller.enqueue(take === chunkBuf.byteLength ? chunkBuf : chunkBuf.subarray(0, take));
        left -= take;
      },
    });
    return new Response(body, {
      status: 206,
      headers: {
        "Content-Type": "video/webm",
        "X-SteadyTube-Tier": tier,
        "Cache-Control": "private, max-age=300",
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Content-Length": String(len),
      },
    });
  }
  const fetchRaw: FetchLike = async (_, init) => partial(new Headers(init?.headers).get("range")!, "1");
  const entry = {
    key: "cached", filePath: "test.webm", mimeType: "video/webm", size: total,
    createdAt: 0, lastAccessedAt: 0, meta: { formatId: "315" },
  };
  const store: Partial<EphemeralStore> = {
    makeKey: () => entry.key,
    getByKey: () => entry,
    findEntriesForVideo: () => [entry],
    serveFile: (_, req) => partial(req.headers.get("range")!, "3-buffer"),
    serveProgressive: async (_, req) => partial(req.headers.get("range")!, "3-stream"),
  };

  const route = new VideoPlaybackRoute(
    makeTestConfig(".", { authEnabled: false }),
    resolver as VideoResolver,
    store as EphemeralStore,
    fetchRaw,
    logger,
    { now: clock.now, sleep: clock.sleep },
  );

  async function requestRange(fid: string, start: number, end: number) {
    const url = new URL(`http://localhost/videoplayback?v=wlclo93UulA&fid=${fid}`);
    const req = new Request(url, { headers: { Range: `bytes=${start}-${end}` } });
    const res = await route.handle(req, url, url.origin);
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/${total}`);
    expect(res.headers.get("content-length")).toBe(String(end - start + 1));
    return res;
  }

  async function drain(fid: string, start: number, end: number) {
    const t0 = clock.now();
    const res = await requestRange(fid, start, end);
    const reader = res.body!.getReader();
    let totalRead = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalRead += value.byteLength;
    }
    return {
      tier: res.headers.get("x-steadytube-tier"),
      totalRead,
      elapsedMs: clock.now() - t0,
      cacheControl: res.headers.get("cache-control"),
    };
  }

  return { requestRange, drain, record, videoTarget, lines, clock, useDisk: () => { disk = true; } };
}

function indexedRoute(index: Uint8Array, size: string, indexEnd?: Promise<void>) {
  const fixture = routeFixture(index, indexEnd);
  const { record, videoTarget } = fixture;
  record.adaptiveFormats = [{
    itag: "702", size, fps: 60, type: "video/mp4", encoding: "av01", container: "mp4",
    index: `100-${99 + index.length}`, init: "0-99", bitrate: "60000000", url: "", clen: String(videoTarget.clen),
    lmt: "1", projectionType: "RECTANGULAR",
  }];
  record.targetsByFid.set("702", { ...videoTarget, formatId: "702", itag: 702, mimeType: "video/mp4" });
  return fixture;
}

test("indexed pacing distinguishes portrait 4K from ultrawide 8K", async () => {
  const bytes = 25 * MIB;
  const index = makeSidxBox(Array(6).fill(bytes));
  for (const [size, wait] of [["2160x3840", 0], ["7680x2160", 1_500]] as const) {
    const { drain, clock } = indexedRoute(index, size);
    await drain("702", 100, 99 + index.length);
    const start = clock.now();
    let offset = 100 + index.length;
    for (let i = 0; i < 6; i++, offset += bytes) await drain("702", offset, offset + bytes - 1);
    expect(clock.now() - start).toBeCloseTo(wait);
  }
});

test("after a quality switch the selected ranges arrive intact and the paced body drives the next plan", async () => {
  const index = largeIndex();
  const indexEnd = Promise.withResolvers<void>();
  const { requestRange, drain, lines, clock } = indexedRoute(index, "7680x4320", indexEnd.promise);
  await drain("315", 0, 60 * MIB - 1);
  // FreeTube can start the first media request after Content-Length
  // bytes, even while the index stream is still waiting for EOF.
  const probe = await requestRange("702", 100, 99 + index.length);
  const reader = probe.body!.getReader();
  expect((await reader.read()).value).toEqual(index.slice(0, 7));
  expect((await reader.read()).value).toEqual(index.slice(7));
  let start = 100 + index.length;
  for (const [i, size] of LARGE_RUN.entries()) {
    if (i === 4) clock.advance(28_000);
    const result = await drain("702", start, start + size - 1);
    if (i === 0) {
      indexEnd.resolve();
      expect((await reader.read()).done).toBe(true);
    }
    expect(result.totalRead).toBe(size);
    if (i === 7) {
      expect(result.elapsedMs).toBeCloseTo(22_000);
      expect(result.cacheControl).toBe("no-store");
      expect(lines.at(-1)?.meta).toMatchObject({
        formatId: "702", bytesSent: size, expectedBytes: size, outcome: "complete", parts: 11,
      });
    }
    if (i === 8) expect(result.elapsedMs).toBe(0);
    start += size;
  }
});

test("remote video gets the refill budget and no-store, while audio stays unpaced", async () => {
  const { drain, record, videoTarget } = routeFixture();
  const r1 = await drain("315", 0, 55 * MIB - 1);
  expect(r1.totalRead).toBe(55 * MIB);
  expect(r1.elapsedMs).toBe(0);
  expect(r1.cacheControl).toBe("private, max-age=300");

  const r2 = await drain("315", 55 * MIB, 109 * MIB - 1);
  expect(r2.totalRead).toBe(54 * MIB);
  expect(r2.elapsedMs).toBe(0);
  expect(r2.cacheControl).toBe("private, max-age=300");

  // Recovery learns the revision without changing the URL issued to FreeTube.
  record.targetsByFid.set("315", { ...videoTarget, tier: 2, rev: "newly-known" });
  const r3 = await drain("315", 109 * MIB, 175 * MIB - 1);
  expect(r3.tier).toBe("2");
  expect(r3.totalRead).toBe(66 * MIB);
  expect(r3.elapsedMs).toBeCloseTo(5_300);
  expect(r3.cacheControl).toBe("no-store");

  // Audio tracks are never paced even with huge synthetic ranges
  const a1 = await drain("251", 0, 60 * MIB - 1);
  const a2 = await drain("251", 60 * MIB, 120 * MIB - 1);
  const a3 = await drain("251", 120 * MIB, 180 * MIB - 1);
  expect(a1.elapsedMs).toBe(0);
  expect(a2.elapsedMs).toBe(0);
  expect(a3.elapsedMs).toBe(0);
  expect(a3.cacheControl).toBe("private, max-age=300");
});

test.each(["local", "progressive", "disk"])("%s delivery retains the burst window after remote playback", async path => {
  const { drain, record, videoTarget, lines, useDisk } = routeFixture();
  for (let i = 0; i < 5; i++) await drain("315", i * MIB, (i + 1) * MIB - 1);
  await drain("315", 5 * MIB, 60 * MIB - 1);
  await drain("315", 60 * MIB, 114 * MIB - 1);
  const local = {
    videoId: videoTarget.videoId, formatId: videoTarget.formatId, itag: videoTarget.itag,
    size: videoTarget.clen, mimeType: videoTarget.mimeType, tier: 3 as const,
  };
  if (path === "disk") useDisk();
  else if (path === "local") {
    record.targetsByFid.set("315", { ...local, kind: "local", filePath: "test.webm" });
  } else {
    record.targetsByFid.set("315", {
      ...local, kind: "progressive",
      source: { getStatus: () => "downloading" } as ProgressiveStreamSource,
    });
  }
  const peak = await drain("315", 114 * MIB, 180 * MIB - 1);
  expect(peak.totalRead).toBe(66 * MIB);
  expect(peak.tier).toBe(path === "progressive" ? "3-stream" : "3-buffer");
  expect(peak.elapsedMs).toBeCloseTo(HARD_PACE_MS);
  expect(peak.cacheControl).toBe("no-store");
  expect(lines.filter(line => line.level === "info")).toHaveLength(1);
  expect(lines.at(-1)).toMatchObject({
    level: "info", msg: "Playback body ended",
    meta: {
      tier: peak.tier, windowBytes: 175 * MIB, targetDurationMs: HARD_PACE_MS,
      paceWaitMs: HARD_PACE_MS, bodyMs: HARD_PACE_MS, bytesSent: 66 * MIB, outcome: "complete",
    },
  });
});
