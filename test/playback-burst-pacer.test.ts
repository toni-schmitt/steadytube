import { expect, test } from "bun:test";
import type { EphemeralStore, ProgressiveStreamSource } from "../src/cache/ephemeral-store.ts";
import { noopLogger } from "../src/logger.ts";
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

// A 4K60 VP9 track with ~10 MiB cue segments (e.g. I3yPlzREZEU: 150 cues over
// 827 s, 9.9 MiB average) never pushes a three-range window past the burst
// thresholds, yet a post-seek refill of seventeen segments appends ~170 MiB
// within seconds and stopped Shaka with error 3017 in stock FreeTube.
test("a small-segment refill is paced once its cumulative bytes cross the soft threshold", () => {
  const pacer = new VideoBurstPacer(makeVirtualClock().now);
  const seg = 10 * MIB;
  const plans: number[] = [];
  for (let i = 0; i < 17; i++) {
    plans.push(pacer.planSegment(TRACK, i * seg, (i + 1) * seg - 1).targetDurationMs);
  }
  // 13 x 10 MiB = 130 MiB stay free so playback resumes at line speed
  expect(plans.slice(0, 13)).toEqual(Array<number>(13).fill(0));
  // the fourteenth crosses the threshold cumulatively; no window of three ranges ever does
  expect(plans[13]!).toBe(SOFT_PACE_MS);
  // the wait resets the budget, so the burst's remaining segments stay free
  expect(plans.slice(14)).toEqual([0, 0, 0]);
});

test("cumulative refill bytes trigger the shared refill budget when no window does", () => {
  for (const [elapsed, expected] of [[0, 5_300], [3_700, 1_600]] as const) {
    const clock = makeVirtualClock();
    const pacer = new VideoBurstPacer(clock.now);
    let pos = 0;
    const plan = (mib: number, advanceMs = 0) => {
      clock.advance(advanceMs);
      const start = pos;
      pos += mib * MIB;
      return pacer.planSegment(TRACK, start, pos - 1).targetDurationMs;
    };
    expect(plan(50)).toBe(0);
    expect(plan(50)).toBe(0);
    expect(plan(40)).toBe(0);
    expect(plan(40, elapsed)).toBe(expected);
  }
});

test("a consumption-paced cadence never accumulates a burst, a line-speed refill still does", () => {
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  const seg = 10 * MIB;
  // 4K playback that arrives as fast as it is consumed: 10 MiB every 5.5 s
  for (let i = 0; i < 40; i++) {
    clock.advance(5_500);
    expect(pacer.planSegment(TRACK, i * seg, (i + 1) * seg - 1).targetDurationMs).toBe(0);
  }

  // the same volume at line speed, every range well inside the burst window
  const burstClock = makeVirtualClock();
  const burst = new VideoBurstPacer(burstClock.now);
  const waits: number[] = [];
  for (let i = 0; i < 17; i++) {
    burstClock.advance(300);
    waits.push(burst.planSegment(TRACK, i * seg, (i + 1) * seg - 1).targetDurationMs);
  }
  expect(waits.filter(ms => ms > 0)).toEqual([SOFT_PACE_MS]);
});

test("a tiny contiguous range never spends the cumulative budget on a wait", () => {
  const clock = makeVirtualClock();
  const pacer = new VideoBurstPacer(clock.now);
  const seg = 10 * MIB;
  for (let i = 0; i < 13; i++) {
    expect(pacer.planSegment(TRACK, i * seg, (i + 1) * seg - 1).targetDurationMs).toBe(0);
  }
  // 130 MiB of free delivery plus a 0.5 MiB range: the gate keeps tiny ranges unpaced
  const tinyStart = 13 * seg;
  expect(pacer.planSegment(TRACK, tinyStart, tinyStart + MIB / 2 - 1).targetDurationMs).toBe(0);
  // the next full segment still crosses the threshold cumulatively
  const next = tinyStart + MIB / 2;
  expect(pacer.planSegment(TRACK, next, next + seg - 1).targetDurationMs).toBe(SOFT_PACE_MS);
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

function routeFixture() {
  const clock = makeVirtualClock();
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
    noopLogger,
    { now: clock.now, sleep: clock.sleep },
  );

  async function drain(fid: string, start: number, end: number) {
    const url = new URL(`http://localhost/videoplayback?v=wlclo93UulA&fid=${fid}`);
    const req = new Request(url, { headers: { Range: `bytes=${start}-${end}` } });
    const t0 = clock.now();
    const res = await route.handle(req, url, url.origin);
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes ${start}-${end}/${total}`);
    expect(res.headers.get("content-length")).toBe(String(end - start + 1));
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

  async function drainRange(fid: string, rangeHeader: string) {
    const url = new URL(`http://localhost/videoplayback?v=wlclo93UulA&fid=${fid}`);
    const req = new Request(url, { headers: { Range: rangeHeader } });
    const res = await route.handle(req, url, url.origin);
    const reader = res.body!.getReader();
    let totalRead = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalRead += value.byteLength;
    }
    return {
      status: res.status,
      contentRange: res.headers.get("content-range"),
      totalRead,
    };
  }

  return { drain, drainRange, record, videoTarget, useDisk: () => { disk = true; } };
}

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
  const { drain, record, videoTarget, useDisk } = routeFixture();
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
});

test("a small-segment refill through the route paces the fourteenth segment", async () => {
  const { drain } = routeFixture();
  const seg = 10 * MIB;
  for (let i = 0; i < 13; i++) {
    const free = await drain("315", i * seg, (i + 1) * seg - 1);
    expect(free.elapsedMs).toBe(0);
    expect(free.cacheControl).toBe("private, max-age=300");
  }
  const paced = await drain("315", 13 * seg, 14 * seg - 1);
  expect(paced.totalRead).toBe(seg);
  expect(paced.elapsedMs).toBeCloseTo(SOFT_PACE_MS);
  expect(paced.cacheControl).toBe("no-store");
  const after = await drain("315", 14 * seg, 15 * seg - 1);
  expect(after.elapsedMs).toBe(0);
});

test("a suffix range is resolved against the known total instead of failing upstream", async () => {
  const { drainRange } = routeFixture();
  const total = 400 * MIB;
  const res = await drainRange("315", `bytes=-${MIB}`);
  expect(res.status).toBe(206);
  expect(res.contentRange).toBe(`bytes ${total - MIB}-${total - 1}/${total}`);
  expect(res.totalRead).toBe(MIB);
});
