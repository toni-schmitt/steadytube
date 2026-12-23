import { expect, jest, test } from "bun:test";
import type { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import type { ResolvedVideoRecord, StreamTargetRemote, VideoResolver } from "../src/media/video-resolver.ts";
import type { FetchLike } from "../src/net/ipv4-fetch.ts";
import { VideoPlaybackRoute } from "../src/routes/videoplayback.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { captureLogger } from "./helpers/capture-logger.ts";

const videoId = "abc123XYZ99";
const url = new URL(`http://localhost/videoplayback?v=${videoId}&fid=315&itag=315&private=SECRET`);

function fixture(fetchRaw: FetchLike) {
  const { logger, lines } = captureLogger();
  const target: StreamTargetRemote = {
    videoId, formatId: "315", itag: 315, kind: "remote", mimeType: "video/webm",
    url: "https://rr1.googlevideo.com/videoplayback?sig=SECRET", httpHeaders: {},
    tier: 1, resolvedBy: "innertube", resolvedAt: Date.now(), recordGen: 1, clen: 100,
  };
  const record = {
    targetsByFid: new Map([["315", target]]),
    adaptiveFormats: [{ itag: "315", size: "3840x2160", fps: 60, encoding: "vp9" }],
  } as ResolvedVideoRecord;
  const resolver: Partial<VideoResolver> = {
    getCached: () => record,
    markTargetStale: () => { target.stale = true; },
    recoverFormatMidPlayback: async () => null,
    findTargetInOtherSources: async () => null,
  };
  const ephemeralStore: Partial<EphemeralStore> = { makeKey: () => "", findEntriesForVideo: () => [] };
  let now = 0;
  const route = new VideoPlaybackRoute(
    makeTestConfig("."), resolver as VideoResolver, ephemeralStore as EphemeralStore, fetchRaw, logger,
    { now: () => now },
  );
  const get = (range: string, signal?: AbortSignal, requestUrl = url) =>
    route.handle(new Request(requestUrl, { headers: { Range: range }, signal }), requestUrl, url.origin);
  const head = () => route.handle(new Request(url, { method: "HEAD" }), url, url.origin);
  return { lines, get, head, target, resolver, advance: (ms: number) => { now += ms; } };
}

function partial(start: number, body: BodyInit) {
  return new Response(body, {
    status: 206,
    headers: { "Content-Range": `bytes ${start}-${start + 2}/100`, "Content-Length": "3" },
  });
}

test("a satisfiable 416, recovery and body share one request id even with another range in flight", async () => {
  let calls = 0;
  const { lines, get, target, resolver, advance } = fixture(async () => {
    advance(10);
    if (++calls === 1) return new Response(null, { status: 416, headers: { "Content-Range": "bytes */100" } });
    return partial(calls === 2 ? 10 : 20, "abc");
  });
  resolver.recoverFormatMidPlayback = async () => {
    advance(1200);
    return { ...target, tier: 2, resolvedBy: "ytdlp", recordGen: 2 };
  };

  const a = await get("bytes=10-12");
  const b = await get("bytes=20-22");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    level: "info", msg: "Recovering playback request",
    meta: {
      videoId, formatId: "315", tier: 1, attempt: 1, requestedRange: "bytes=10-12",
      source: "innertube", upstreamStatus: 416, upstreamRange: "bytes */100",
      reason: "satisfiable_range", expectedTotal: 100, elapsedMs: 10,
    },
  });
  const requestId = lines[0]!.meta.requestId;
  expect(requestId).toBeNumber();
  expect(await b.text()).toBe("abc");
  expect(await a.text()).toBe("abc");
  expect(lines).toHaveLength(3);
  expect(lines[1]).toMatchObject({ level: "debug", meta: { requestedRange: "bytes=20-22", outcome: "complete" } });
  expect(lines[1]!.meta.requestId).not.toBe(requestId);
  expect(lines[2]).toMatchObject({
    level: "info", msg: "Playback body ended",
    meta: {
      requestId, status: 206, tier: 2, source: "ytdlp", recordGen: 2, outcome: "complete",
      size: "3840x2160", fps: 60, codec: "vp9",
      range: "bytes 10-12/100", bytesSent: 3, expectedBytes: 3, headersMs: 1220,
      recoveryMs: 1200, firstByteMs: 1230, maxGapMs: 10, bodyMs: 10, elapsedMs: 1230,
    },
  });
  expect(JSON.stringify(lines)).not.toContain("SECRET");
});

test("a fast HEAD recovery logs its result alongside the attempt at info", async () => {
  const { head, target, resolver, lines } = fixture(async () =>
    new Response(null, { headers: { "Content-Length": "100" } }));
  target.stale = true;
  resolver.recoverFormatMidPlayback = async () => ({ ...target, stale: false, tier: 2 });
  expect((await head()).status).toBe(200);
  expect(lines).toHaveLength(2);
  expect(lines[0]).toMatchObject({ level: "info", msg: "Recovering playback request" });
  expect(lines[1]).toMatchObject({
    level: "info", msg: "Playback response",
    meta: { requestId: lines[0]!.meta.requestId, method: "HEAD", status: 200, tier: 2, recoveryMs: 0 },
  });
});

test("a transfer still making progress at five seconds also logs its completion at info", async () => {
  jest.useFakeTimers();
  try {
    const { get, advance, lines } = fixture(async () => partial(0, new ReadableStream({
      start(controller) {
        for (let i = 0; i < 3; i++) controller.enqueue(new Uint8Array(1));
        controller.close();
      },
    })));
    const reader = (await get("bytes=0-2")).body!.getReader();
    for (let i = 0; i < 3; i++) {
      advance(2000);
      jest.advanceTimersByTime(2000);
      await reader.read();
    }
    expect((await reader.read()).done).toBe(true);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      level: "info", msg: "Playback request pending", meta: { phase: "body", bytesSent: 2 },
    });
    expect(lines[1]).toMatchObject({
      level: "info", msg: "Playback body ended",
      meta: { outcome: "complete", bytesSent: 3, maxGapMs: 2000, elapsedMs: 6000 },
    });
  } finally {
    jest.useRealTimers();
  }
});

test("a slow request is visible before headers and a client abort is not a transport failure", async () => {
  jest.useFakeTimers();
  try {
    const { get, lines, advance } = fixture(async (_, init) => new Promise<Response>((_, reject) => {
      init!.signal!.addEventListener("abort", () => reject(new Error("cancelled")));
    }));
    const client = new AbortController();
    const pending = get("bytes=0-2", client.signal);
    advance(5_000);
    jest.advanceTimersByTime(5_000);
    expect(lines[0]).toMatchObject({
      level: "info", msg: "Playback request pending", meta: { phase: "upstream_headers", tier: 1, elapsedMs: 5000 },
    });
    client.abort();
    expect((await pending).status).toBe(499);
    expect(lines[1]).toMatchObject({
      level: "info", msg: "Playback response",
      meta: { status: 499, phase: "upstream_headers", requestId: lines[0]!.meta.requestId, headersMs: 5000 },
    });
    expect(lines).toHaveLength(2);
  } finally {
    jest.useRealTimers();
  }
});

test("dropping a stalled body records the partial byte count once at info", async () => {
  const { get, lines, target } = fixture(async () => partial(10, new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(2)); },
  })));
  const abort = new AbortController();
  const reader = (await get("bytes=10-12", abort.signal)).body!.getReader();
  await reader.read();
  abort.abort();
  await reader.cancel().catch(() => {});

  expect(target.stale).toBeFalsy();
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    level: "info", msg: "Playback body ended",
    meta: {
      videoId, formatId: "315", tier: 1, range: "bytes 10-12/100",
      outcome: "aborted", bytesSent: 2, expectedBytes: 3,
    },
  });
});

test("a short body reports a single warning with upstream bytes and the wait after the last chunk", async () => {
  let close!: () => void;
  const { get, lines, target, advance } = fixture(async () => partial(0, new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(2));
      close = () => controller.close();
    },
  })));
  const reader = (await get("bytes=0-2")).body!.getReader();
  advance(15);
  expect((await reader.read()).value?.length).toBe(2);
  advance(3600);
  close();
  await expect(reader.read()).rejects.toThrow("truncated");
  expect(target.stale).toBe(true);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    level: "warn", msg: "Playback body ended",
    meta: {
      outcome: "error", status: 206, upstreamFailure: "truncated", bytesSent: 2,
      expectedBytes: 3, upstreamBytes: 2, firstByteMs: 15, maxGapMs: 3600,
    },
  });
});

test("a stale representation and a range refused locally identify the cause without exposing tokens", async () => {
  const { get, lines } = fixture(async () => { throw new Error("unexpected upstream call"); });
  expect((await get("bytes=-3", undefined, new URL(url + "&rev=SECRET"))).status).toBe(403);
  expect((await get("bytes=100-")).status).toBe(416);
  expect(lines[0]?.meta).toMatchObject({ status: 403, reason: "identity_mismatch", field: "rev", requestedRange: "bytes=-3" });
  expect(lines[1]?.meta).toMatchObject({ status: 416, reason: "unsatisfiable_range", range: "bytes */100" });
  expect(JSON.stringify(lines)).not.toContain("SECRET");
});

test("direct proxy body errors omit the signed URL and raw request headers", async () => {
  const { get, lines } = fixture(async (input) => new Response(new ReadableStream({
    start(controller) { controller.error(new Error(`read failed for ${input}`)); },
  })));
  const direct = new URL("http://localhost/videoplayback?host=rr1.googlevideo.com&sig=SECRET");
  const res = await get("SECRET", undefined, direct);
  await expect(res.text()).rejects.toThrow("read failed");
  expect(lines).toHaveLength(1);
  expect(lines[0]).toMatchObject({
    level: "warn", meta: { source: "direct", requestedRange: "invalid", outcome: "error", error: "read failed for [url]" },
  });
  expect(JSON.stringify(lines)).not.toContain("SECRET");
});
