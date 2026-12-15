import { expect, test } from "bun:test";
import type { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import { noopLogger } from "../src/logger.ts";
import type { ResolvedVideoRecord, StreamTargetRemote, VideoResolver } from "../src/media/video-resolver.ts";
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
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatchObject({
        videoId: target.videoId, formatId: target.formatId, status: 206, outcome: "error",
        partRange: `bytes=${PART}-${PART}`, partStatus: 503, partFailure: "Invalid upstream range response",
        parts: 2, partRetries: 1, bytesSent: PART, expectedBytes: PART + 1,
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

test("a later header timeout leaves room to retry on a fresh connection before FreeTube cancels", async () => {
  let calls = 0;
  let timeout: number | undefined;
  const { get, target } = fixture(async (_, init) => {
    if (++calls === 1) return partial(0, PART - 1, new Uint8Array(PART));
    expect(new Headers(init?.headers).get("range")).toBe(`bytes=${PART}-${PART}`);
    if (calls === 2) {
      timeout = init?.timeoutMs;
      throw new Error("headers timed out");
    }
    expect(init?.freshConnection).toBe(true);
    return partial(PART, PART, new Uint8Array([99]));
  });
  const bytes = new Uint8Array(await (await get(`bytes=0-${PART}`)).arrayBuffer());
  expect(bytes.at(-1)).toBe(99);
  expect(timeout).toBe(2_000);
  expect(calls).toBe(3);
  expect(target.stale).toBeFalsy();
});

test("an idle split body resumes at the next missing byte and validates the replacement", async () => {
  await Promise.all([false, true].map(async wrongStart => {
    let cancelled = false;
    let calls = 0;
    const { get, target, config } = fixture(async (_, init) => {
      if (++calls === 1) return partial(0, PART - 1, new Uint8Array(PART));
      if (calls === 2) {
        return partial(PART, PART + 2, new ReadableStream({
          start(controller) { controller.enqueue(new Uint8Array([41])); },
          cancel() { cancelled = true; },
        }));
      }
      expect(cancelled).toBe(true);
      expect(init?.freshConnection).toBe(true);
      expect(new Headers(init?.headers).get("range")).toBe(`bytes=${PART + 1}-${PART + 2}`);
      return wrongStart ? partial(PART, PART + 2, new Uint8Array([41, 42, 43]))
        : partial(PART + 1, PART + 2, new Uint8Array([42, 43]));
    });
    config.playback.streamStallTimeoutMs = 15_000;
    const res = await get(`bytes=0-${PART + 2}`);
    if (wrongStart) {
      await expect(res.arrayBuffer()).rejects.toThrow("Invalid upstream range response");
    } else {
      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.subarray(PART)).toEqual(new Uint8Array([41, 42, 43]));
    }
    expect(calls).toBe(3);
    expect(Boolean(target.stale)).toBe(wrongStart);
  }));
});

test("a header retry spends the part's only retry even if its body then falls silent", async () => {
  let calls = 0;
  const { get, config, target } = fixture(async () => {
    if (++calls === 1) return partial(0, PART - 1, new Uint8Array(PART));
    if (calls === 2) throw Error("headers timed out");
    return partial(PART, PART, new ReadableStream());
  });
  config.playback.streamStallTimeoutMs = 2_500;
  const res = await get(`bytes=0-${PART}`);
  await expect(res.arrayBuffer()).rejects.toThrow("Upstream stream stalled");
  expect(calls).toBe(3);
  expect(target.stale).toBe(true);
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
