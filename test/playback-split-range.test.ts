import { expect, spyOn, test } from "bun:test";
import type { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import { noopLogger } from "../src/logger.ts";
import type { ResolvedVideoRecord, StreamTargetRemote, VideoResolver } from "../src/media/video-resolver.ts";
import * as abort from "../src/net/abort.ts";
import type { FetchLike } from "../src/net/ipv4-fetch.ts";
import { VideoPlaybackRoute } from "../src/routes/videoplayback.ts";
import { makeTestConfig } from "./helpers/app.ts";

// 4K VP9 segment at 18:21.533. A single upstream request took longer than Shaka's deadline.
const START = 505596479;
const END = 548446777;
const TOTAL = 805037690;
const PART = 8 * 1024 * 1024;
const RANGE = `bytes=${START}-${END}`;

function fixture(fetchRaw: FetchLike, clen = TOTAL) {
  const target: StreamTargetRemote = {
    kind: "remote", videoId: "abc123XYZ99", formatId: "313", itag: 313,
    mimeType: "video/webm", url: "https://rr1.googlevideo.com/videoplayback",
    clen, httpHeaders: { "If-Range": "old", Range: "bytes=0-9" },
    tier: 1, resolvedBy: "innertube", resolvedAt: Date.now(),
  };
  const record = { targetsByFid: new Map([[target.formatId, target]]) } as ResolvedVideoRecord;
  const resolver: Partial<VideoResolver> = {
    getCached: () => record,
    markTargetStale: () => { target.stale = true; },
    recoverFormatMidPlayback: async () => null,
    markNeedsMetadataRefresh: () => { record.needsMetadataRefresh = true; },
  };
  const url = new URL(`http://localhost/videoplayback?v=${target.videoId}&fid=313`);
  const config = makeTestConfig(".", { authEnabled: false });
  const warnings: Array<Record<string, unknown> | undefined> = [];
  const route = new VideoPlaybackRoute(config, resolver as VideoResolver, {} as EphemeralStore, fetchRaw, {
    ...noopLogger,
    warn: (_, meta) => { warnings.push(meta); },
  });
  const get = (range = RANGE, signal?: AbortSignal) =>
    route.handle(new Request(url, { headers: { Range: range }, signal }), url, url.origin);
  return { get, target, record, config, resolver, warnings };
}

function partial(start: number, end: number, body: BodyInit, total = TOTAL) {
  return new Response(body, {
    status: 206,
    headers: { "Content-Range": `bytes ${start}-${end}/${total}`, "Content-Length": String(end - start + 1) },
  });
}

// Three adjacent 4K60 VP9 segments at 39:31–39:47. The last append exhausted
// Shaka's quota retries even when every upstream request succeeded.
const VIDEO_SIZE = 7_605_531_094;
const FIRST = 7_073_544_826;
const SECOND = 7_131_650_064;
const PEAK = 7_188_226_425;
const AFTER_PEAK = 7_257_892_906;

function videoFixture(onPart?: (start: number, end: number) => Response | void) {
  const bytes = new Uint8Array(PART);
  const fx = fixture(async (_, init) => {
    const range = new Headers(init?.headers).get("range")!;
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(a), end = Number(b);
    return onPart?.(start, end) ?? partial(start, end, new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, end - start + 1));
        controller.close();
      },
    }), VIDEO_SIZE);
  }, VIDEO_SIZE);
  fx.config.playback.streamStallTimeoutMs = 15_000;
  fx.target.dashRanges = { init: "0-219", index: "220-8923" };
  const read = async (start: number, next: number) => {
    const res = await fx.get(`bytes=${start}-${next - 1}`);
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe(`bytes ${start}-${next - 1}/${VIDEO_SIZE}`);
    const reader = res.body!.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
    }
    expect(received).toBe(next - start);
  };
  return { ...fx, read };
}

test("paces the 69.7 MB append across its nine parts and credits time already spent fetching", async () => {
  let now = 0;
  let fetchMs = 0;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  const waits = spyOn(abort, "sleepWithAbort").mockImplementation(async (ms) => { now += ms; });
  try {
    const { read, target, config } = videoFixture(() => { now += fetchMs; });
    await read(FIRST, SECOND);
    now += 5_300;
    await read(SECOND, PEAK);
    expect(waits).not.toHaveBeenCalled();
    now += 5_300;
    const started = now;
    fetchMs = 100;
    await read(PEAK, AFTER_PEAK);
    expect(waits).toHaveBeenCalledTimes(9);
    expect(waits.mock.calls.every(([ms]) => ms > 0 && ms < 1_000)).toBe(true);
    expect(now - started).toBeCloseTo(6_000);
    expect(target.stale).toBeFalsy();

    // On a fast link all three segments can be requested back-to-back.
    for (const [timeout, cap] of [[15_000, 6_000], [2_000, 1_000]] as const) {
      config.playback.streamStallTimeoutMs = timeout;
      fetchMs = 0;
      await read(FIRST, SECOND);
      await read(SECOND, PEAK);
      const before = now;
      await read(PEAK, AFTER_PEAK);
      expect(now - before).toBeCloseTo(cap);
    }

    waits.mockClear();
    config.playback.streamStallTimeoutMs = 15_000;
    fetchMs = 1_000;
    await read(FIRST, SECOND);
    await read(SECOND, PEAK);
    await read(PEAK, AFTER_PEAK);
    expect(waits).not.toHaveBeenCalled();
  } finally {
    waits.mockRestore();
    clock.mockRestore();
  }
});

test("retries, an interrupted request and DASH header probes preserve the last completed ranges", async () => {
  const waits = spyOn(abort, "sleepWithAbort").mockResolvedValue(undefined);
  try {
    const { get, read } = videoFixture();
    await read(FIRST, SECOND);
    await read(SECOND, PEAK);
    await read(SECOND, PEAK);
    expect(waits).not.toHaveBeenCalled();
    await read(PEAK, AFTER_PEAK);
    expect(waits).toHaveBeenCalled();

    waits.mockClear();
    await read(PEAK, AFTER_PEAK);
    expect(waits).toHaveBeenCalled();

    await read(FIRST, SECOND);
    await read(SECOND, PEAK);
    await read(0, 220);
    await read(220, 8924);
    const interrupted = await get(`bytes=${PEAK}-${AFTER_PEAK - 1}`);
    await interrupted.body!.cancel();
    waits.mockClear();
    await read(PEAK, AFTER_PEAK);
    expect(waits).toHaveBeenCalled();
  } finally {
    waits.mockRestore();
  }
});

test("pacing follows the same representation through a cache refresh and a first-part 403", async () => {
  const waits = spyOn(abort, "sleepWithAbort").mockResolvedValue(undefined);
  try {
    let attempts = 0;
    const { read, target, record, resolver } = videoFixture(start => {
      if (start === PEAK && ++attempts === 1) return new Response(null, { status: 403 });
    });
    await read(FIRST, SECOND);
    record.targetsByFid.set(target.formatId, { ...target });
    await read(SECOND, PEAK);
    resolver.recoverFormatMidPlayback = async () => ({
      ...target, tier: 2, resolvedBy: "ytdlp", url: "https://rr2.googlevideo.com/videoplayback",
    });
    await read(PEAK, AFTER_PEAK);
    expect(attempts).toBe(2);
    expect(waits).toHaveBeenCalled();

    waits.mockClear();
    record.targetsByFid.set(target.formatId, { ...target, rev: "new" });
    await read(PEAK, AFTER_PEAK);
    expect(waits).not.toHaveBeenCalled();
  } finally {
    waits.mockRestore();
  }
});

test.each(["delayed EOF", "extra byte"])("the declared length advances pacing unless invalidated by a late part (%s)", async mode => {
  const waits = spyOn(abort, "sleepWithAbort").mockResolvedValue(undefined);
  let tail!: ReadableStreamDefaultController<Uint8Array>;
  const { get, read } = videoFixture((start, end) => {
    if (end !== PEAK - 1) return;
    return partial(start, end, new ReadableStream<Uint8Array>({
      start(controller) {
        tail = controller;
        controller.enqueue(new Uint8Array(end - start + 1));
      },
    }), VIDEO_SIZE);
  });
  try {
    await read(FIRST, SECOND);
    const second = await get(`bytes=${SECOND}-${PEAK - 1}`);
    const reader = second.body!.getReader();
    let remaining = PEAK - SECOND;
    while (remaining > 0) remaining -= (await reader.read()).value!.byteLength;
    if (mode === "delayed EOF") {
      await read(PEAK, AFTER_PEAK);
      tail.close();
      expect((await reader.read()).done).toBe(true);
      expect(waits).toHaveBeenCalled();
    } else {
      tail.enqueue(new Uint8Array([1]));
      await expect(reader.read()).rejects.toThrow();
      await read(PEAK, AFTER_PEAK);
      expect(waits).not.toHaveBeenCalled();
    }
  } finally {
    waits.mockRestore();
  }
});

test("a seek, a different target, an idle gap and audio do not inherit video pacing", async () => {
  let now = 0;
  const clock = spyOn(Date, "now").mockImplementation(() => now);
  const waits = spyOn(abort, "sleepWithAbort").mockResolvedValue(undefined);
  try {
    const { read, target } = videoFixture();
    await read(FIRST, SECOND);
    await read(SECOND, PEAK);
    await videoFixture().read(PEAK, AFTER_PEAK);
    await read(PEAK + 1, AFTER_PEAK);
    await read(FIRST, SECOND);
    await read(SECOND, PEAK);
    now += 31_000;
    await read(PEAK, AFTER_PEAK);
    target.mimeType = "audio/webm";
    await read(FIRST, SECOND);
    await read(SECOND, PEAK);
    await read(PEAK, AFTER_PEAK);
    expect(waits).not.toHaveBeenCalled();
  } finally {
    waits.mockRestore();
    clock.mockRestore();
  }
});

test.each(["cancel", "abort"])("a paced %s interrupts the wait without another part or a stale target", async action => {
  const client = new AbortController();
  let calls = 0;
  const { get, read, target, warnings } = videoFixture(() => { calls++; });
  await read(FIRST, SECOND);
  await read(SECOND, PEAK);
  const before = calls;
  const waiting = Promise.withResolvers<AbortSignal>();
  const clock = spyOn(performance, "now").mockReturnValue(0);
  const waits = spyOn(abort, "sleepWithAbort").mockImplementation((_, signal) =>
    new Promise<void>((_, reject) => {
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
      waiting.resolve(signal!);
    }));
  try {
    const res = await get(`bytes=${PEAK}-${AFTER_PEAK - 1}`, client.signal);
    const reader = res.body!.getReader();
    const first = reader.read();
    const signal = await Promise.race([waiting.promise, first.then(() => null)]);
    if (action === "abort") {
      client.abort();
      await expect(first).rejects.toThrow();
    } else {
      await reader.cancel();
      expect((await first).done).toBe(true);
    }
    expect(signal?.aborted).toBe(true);
    expect(calls).toBe(before + 1);
    expect(target.stale).toBeFalsy();
    expect(warnings).toBeEmpty();
  } finally {
    waits.mockRestore();
    clock.mockRestore();
  }
});

test("the 42.85 MB segment streams as one 206 from six contiguous bounded requests", async () => {
  const requests: string[] = [];
  const { get, target } = fixture(async (_, init) => {
    const headers = new Headers(init?.headers);
    const range = headers.get("range")!;
    requests.push(range);
    expect(headers.get("if-range")).toBeNull();
    expect(headers.get("accept-encoding")).toBe("identity");
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
    const start = Number(a), end = Number(b);
    if (end - start + 1 > PART) return new Response(null, { status: 503 });
    return partial(start, end, new Uint8Array(end - start + 1).fill(requests.length));
  });
  const res = await get();
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe(`bytes ${START}-${END}/${TOTAL}`);
  expect(res.headers.get("content-length")).toBe(String(END - START + 1));
  expect(res.headers.get("x-steadytube-tier")).toBe("1");
  expect(res.headers.get("content-type")).toBe("video/webm");
  const reader = res.body!.getReader();
  let offset = START;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const n = Math.floor((offset - START) / PART);
    expect(value[0]).toBe(n + 1);
    expect(value[value.length - 1]).toBe(n + 1);
    offset += value.length;
  }
  expect(offset).toBe(END + 1);
  expect(requests).toEqual(Array.from({ length: 6 }, (_, i) =>
    `bytes=${START + i * PART}-${Math.min(START + (i + 1) * PART - 1, END)}`));
  expect(target.stale).toBeFalsy();
});

test("the split clamps the final part at EOF, including a one-byte tail", async () => {
  const ranges: Array<string | null> = [];
  const start = TOTAL - PART - 1;
  const { get } = fixture(async (_, init) => {
    ranges.push(new Headers(init?.headers).get("range"));
    return ranges.length === 1
      ? partial(start, TOTAL - 2, new Uint8Array(PART))
      : partial(TOTAL - 1, TOTAL - 1, new Uint8Array([99]));
  });
  const res = await get(`bytes=${start}-${TOTAL + 10}`);
  expect(res.headers.get("content-range")).toBe(`bytes ${start}-${TOTAL - 1}/${TOTAL}`);
  expect(res.headers.get("content-length")).toBe(String(PART + 1));
  const bytes = new Uint8Array(await res.arrayBuffer());
  expect(bytes.at(-1)).toBe(99);
  expect(ranges).toEqual([`bytes=${start}-${TOTAL - 2}`, `bytes=${TOTAL - 1}-${TOTAL - 1}`]);
});

test("leaves small, open, suffix and unknown-size requests alone", async () => {
  for (const range of [`bytes=0-${PART - 1}`, "bytes=0-", `bytes=-${PART + 1}`, RANGE]) {
    const seen: Array<string | null> = [];
    const { get } = fixture(async (_, init) => {
      seen.push(new Headers(init?.headers).get("range"));
      return new Response(null, { status: 400 });
    }, range === RANGE ? 0 : TOTAL);
    expect((await get(range)).status).toBe(400);
    expect(seen).toEqual([range]);
  }
});

test("a changed total on the first part still requests a metadata refresh", async () => {
  const { get, record } = fixture(async () =>
    partial(START, START + PART - 1, "wrong layout", TOTAL + 1));
  expect((await get()).status).toBe(410);
  expect(record.needsMetadataRefresh).toBe(true);
});

test("a first-part 403 retries the original segment on the recovered tier", async () => {
  const requests: string[] = [];
  const { get, resolver, target } = fixture(async (url, init) => {
    const range = new Headers(init?.headers).get("range");
    requests.push(`${new URL(String(url)).hostname} ${range}`);
    if (requests.length === 1) return new Response(null, { status: 403 });
    return requests.length === 2
      ? partial(0, PART - 1, new Uint8Array(PART))
      : partial(PART, PART, new Uint8Array([99]));
  });
  resolver.recoverFormatMidPlayback = async () => ({
    ...target, tier: 2, resolvedBy: "ytdlp", url: "https://rr2.googlevideo.com/videoplayback",
  });
  const res = await get(`bytes=0-${PART}`);
  expect(res.headers.get("x-steadytube-tier")).toBe("2");
  expect((await res.arrayBuffer()).byteLength).toBe(PART + 1);
  expect(requests).toEqual([
    `rr1.googlevideo.com bytes=0-${PART - 1}`,
    `rr2.googlevideo.com bytes=0-${PART - 1}`,
    `rr2.googlevideo.com bytes=${PART}-${PART}`,
  ]);
});

test("a later part retries a network error or 5xx once without repeating earlier bytes", async () => {
  for (const failure of ["network", "503", "persistent"]) {
    const requests: string[] = [];
    let discarded = 0;
    const { get, target, warnings } = fixture(async (url, init) => {
      requests.push(`${url} ${new Headers(init?.headers).get("range")}`);
      if (requests.length === 1) return partial(0, PART - 1, new Uint8Array(PART));
      if (requests.length === 2 || failure === "persistent") {
        if (failure === "network") throw new Error("connection reset");
        return new Response(new ReadableStream({ cancel() { discarded++; } }), { status: 503 });
      }
      return partial(PART, PART, new Uint8Array([99]));
    });
    const res = await get(`bytes=0-${PART}`);
    if (failure === "persistent") {
      await expect(res.arrayBuffer()).rejects.toThrow();
    } else {
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.length).toBe(PART + 1);
      expect(bytes.at(-1)).toBe(99);
    }
    expect(Boolean(target.stale)).toBe(failure === "persistent");
    if (failure === "persistent") {
      expect(warnings).toContainEqual({
        range: `bytes=${PART}-${PART}`, status: 503, reason: "Invalid upstream range response",
      });
    } else {
      expect(warnings).toBeEmpty();
    }
    expect(discarded).toBe(failure === "persistent" ? 2 : failure === "503" ? 1 : 0);
    expect(requests).toEqual([
      `${target.url} bytes=0-${PART - 1}`,
      `${target.url} bytes=${PART}-${PART}`,
      `${target.url} bytes=${PART}-${PART}`,
    ]);
  }
});

test("the proxy never splices a short or oversized part into the next part", async () => {
  for (const size of [PART - 1, PART + 1]) {
    let calls = 0;
    const { get, target } = fixture(async () => {
      calls++;
      return partial(START, START + PART - 1, new Uint8Array(size));
    });
    const res = await get();
    expect(res.status).toBe(206);
    await expect(res.arrayBuffer()).rejects.toThrow();
    expect(calls).toBe(1);
    expect(target.stale).toBe(true);
  }
});

test("a wrong interval, changed total, ignored range or HTTP failure after the first part marks the target stale", async () => {
  const next = START + PART;
  for (const invalid of [
    () => partial(START, next - 1, "repeated first part"),
    () => partial(next, next + PART - 1, "changed", TOTAL + 1),
    () => new Response("ignored range"),
    () => new Response(null, { status: 403 }),
  ]) {
    let calls = 0;
    const { get, target } = fixture(async () =>
      ++calls === 1 ? partial(START, next - 1, new Uint8Array(PART)) : invalid());
    const res = await get();
    await expect(res.arrayBuffer()).rejects.toThrow();
    expect(target.stale).toBe(true);
    expect(calls).toBe(2);
  }
});

test("client cancellation stops the current part without downloading the rest or marking it stale", async () => {
  let cancelled = false;
  let calls = 0;
  const { get, target } = fixture(async () => {
    calls++;
    return partial(START, START + PART - 1, new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array([1])); },
      cancel() { cancelled = true; },
    }));
  });
  const reader = (await get()).body!.getReader();
  expect((await reader.read()).value).toEqual(new Uint8Array([1]));
  await reader.cancel();
  expect(cancelled).toBe(true);
  expect(calls).toBe(1);
  expect(target.stale).toBeFalsy();
});

test("a seek or a stall interrupts the wait for later headers, only a stall marks the target stale", async () => {
  for (const action of ["cancel", "abort", "stall"]) {
    const client = new AbortController();
    const pending = Promise.withResolvers<void>();
    let interrupted = false;
    let calls = 0;
    const { get, target, config, warnings } = fixture(async (_, init) => {
      if (++calls === 1) return partial(START, START + PART - 1, new Uint8Array(PART));
      return new Promise<Response>((_, reject) => {
        init!.signal!.addEventListener("abort", () => {
          interrupted = true;
          reject(new Error("cancelled"));
        }, { once: true });
        pending.resolve();
      });
    });
    if (action === "stall") config.playback.streamStallTimeoutMs = 50;
    const reader = (await get(RANGE, client.signal)).body!.getReader();
    let remaining = PART;
    while (remaining > 0) remaining -= (await reader.read()).value!.byteLength;
    const second = reader.read();
    await pending.promise;
    if (action === "cancel") {
      await reader.cancel();
      expect((await second).done).toBe(true);
    } else {
      if (action === "abort") client.abort();
      await expect(second).rejects.toThrow();
    }
    expect(interrupted).toBe(true);
    expect(calls).toBe(2);
    expect(Boolean(target.stale)).toBe(action === "stall");
    expect(warnings.length).toBe(action === "stall" ? 1 : 0);
  }
});
