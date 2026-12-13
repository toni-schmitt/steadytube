import { describe, expect, test } from "bun:test";
import { type Logger, noopLogger } from "../src/logger.ts";
import type { StreamTargetRemote } from "../src/media/video-resolver.ts";
import { paceResponseStream } from "../src/routes/playback-pacer.ts";
import { buildStreamResponse, type PlaybackUpstreamDeps } from "../src/routes/playback-upstream.ts";
import { tapBodyOutcome } from "../src/routes/stream-guards.ts";

// Delivers the given chunk and then never closes, like an upstream that stalls mid-segment.
function stalledAfter(chunk: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(chunk);
    },
  });
}

describe("tapBodyOutcome", () => {
  test("reports a body read to the end as complete with its byte count", async () => {
    const ended: unknown[][] = [];
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2, 3]));
        controller.enqueue(new Uint8Array([4, 5]));
        controller.close();
      },
    });

    const body = tapBodyOutcome(source, new AbortController().signal, (...args) => ended.push(args));

    expect(new Uint8Array(await new Response(body).arrayBuffer())).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
    expect(ended).toEqual([["complete", 5, undefined]]);
  });

  test("reads its source only when the consumer asks, and reports the end only then", async () => {
    const ended: unknown[][] = [];
    let pulls = 0;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls++;
          if (pulls === 1) controller.enqueue(new Uint8Array(2));
          else controller.close();
        },
      },
      { highWaterMark: 0 },
    );
    const reader = tapBodyOutcome(source, new AbortController().signal, (...args) => ended.push(args)).getReader();

    await new Promise((r) => setTimeout(r, 10));
    expect(pulls).toBe(0);

    await reader.read();
    await new Promise((r) => setTimeout(r, 10));
    expect(pulls).toBe(1);
    expect(ended).toEqual([]);

    await reader.read();
    expect(ended).toEqual([["complete", 2, undefined]]);
  });

  test("reports the bytes sent so far, once, when the client aborts a stalled body", async () => {
    const ended: unknown[][] = [];
    const abort = new AbortController();
    const reader = tapBodyOutcome(stalledAfter(new Uint8Array(3)), abort.signal, (...args) =>
      ended.push(args),
    ).getReader();
    await reader.read();

    abort.abort();
    await reader.cancel();

    expect(ended).toEqual([["aborted", 3, undefined]]);
  });

  test("reports a body whose request was already aborted, even when nobody reads it", () => {
    const ended: unknown[][] = [];
    const abort = new AbortController();
    abort.abort();

    tapBodyOutcome(stalledAfter(new Uint8Array(3)), abort.signal, (...args) => ended.push(args));

    expect(ended).toEqual([["aborted", 0, undefined]]);
  });

  test("does not report a paced body as complete while the pacer holds bytes back", async () => {
    const ended: unknown[][] = [];
    const abort = new AbortController();
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(10));
        controller.close();
      },
    });
    const tapped = tapBodyOutcome(source, abort.signal, (...args) => ended.push(args));
    // A pacing wait that only ends when the request is aborted.
    const sleep = (_ms: number, signal: AbortSignal) =>
      new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const reader = paceResponseStream(tapped, 10, 0, 1000, abort.signal, { now: () => 0, sleep }).getReader();

    expect((await reader.read()).value?.byteLength).toBe(2);
    const held = reader.read();
    await new Promise((r) => setTimeout(r, 10));
    expect(ended).toEqual([]);

    abort.abort();
    await expect(held).rejects.toThrow();
    expect(ended).toEqual([["aborted", 10, undefined]]);
  });

  test("reports an upstream failure as an error with its cause", async () => {
    const ended: unknown[][] = [];
    const failure = new Error("Upstream stream stalled for 15000ms");
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(failure);
      },
    });

    const reader = tapBodyOutcome(source, new AbortController().signal, (...args) => ended.push(args)).getReader();

    await expect(reader.read()).rejects.toThrow("stalled");
    expect(ended).toEqual([["error", 0, failure]]);
  });
});

describe("buildStreamResponse", () => {
  test("logs range and bytes sent at info level when the player drops a segment mid-body", async () => {
    const lines: { msg: string; meta?: Record<string, unknown> }[] = [];
    const logger: Logger = { ...noopLogger, info: (msg, meta) => lines.push({ msg, meta }) };
    const deps: PlaybackUpstreamDeps = {
      fetchRaw: (async () => new Response(null)) as PlaybackUpstreamDeps["fetchRaw"],
      streamStallTimeoutMs: 15_000,
      logger,
    };
    const abort = new AbortController();
    const req = new Request("http://127.0.0.1:8787/videoplayback", { signal: abort.signal });
    const upstream = new Response(stalledAfter(new Uint8Array(4)), {
      status: 206,
      headers: { "Content-Range": "bytes 100-109/5000", "Content-Length": "10" },
    });
    const target = { videoId: "dQw4w9WgXcQ", formatId: "315", tier: 1, mimeType: "video/webm" } as StreamTargetRemote;

    const res = buildStreamResponse(deps, req, upstream, target, 10, () => {});
    const reader = res.body?.getReader();
    await reader?.read();
    abort.abort();
    await reader?.cancel().catch(() => {});

    expect(lines).toHaveLength(1);
    expect(lines[0]?.msg).toBe("Playback body ended");
    expect(lines[0]?.meta).toMatchObject({
      videoId: "dQw4w9WgXcQ",
      formatId: "315",
      tier: 1,
      range: "bytes 100-109/5000",
      outcome: "aborted",
      bytesSent: 4,
      expectedBytes: 10,
    });
  });
});
