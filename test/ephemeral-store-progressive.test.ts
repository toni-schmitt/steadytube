import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore, type ProgressiveStreamSource } from "../src/cache/ephemeral-store.ts";

// A download that has written `written` of `expectedSize` bytes and writes no more. A wait for
// more bytes stays pending until the request aborts or the test calls `stall`, which rejects it
// the way the source's stall timeout does. `fail` marks the download failed and rejects pending
// waits with its error, as the source does when its poll fails the download.
function makeStalledSource(filePath: string, videoId: string, expectedSize: number, written: number) {
  fs.writeFileSync(filePath, new Uint8Array(written).fill(7));
  const counts = { readerStarts: 0, readerEnds: 0 };
  const pendingWaits = new Set<(err: Error) => void>();
  let failure: Error | null = null;
  const source: ProgressiveStreamSource = {
    videoId,
    formatId: "137",
    mimeType: "video/mp4",
    expectedSize,
    getReadablePath: () => filePath,
    getAvailableBytes: () => written,
    getStatus: () => (failure ? "failed" : "downloading"),
    getError: () => failure,
    touch: () => {},
    onReaderStart: () => {
      counts.readerStarts++;
    },
    onReaderEnd: () => {
      counts.readerEnds++;
    },
    waitForBytes(minBytes, signal) {
      if (written >= minBytes) return Promise.resolve();
      return new Promise<void>((_, reject) => {
        const fail = (err: Error) => {
          pendingWaits.delete(fail);
          reject(err);
        };
        signal?.addEventListener("abort", () => fail(new DOMException("Aborted", "AbortError")), { once: true });
        pendingWaits.add(fail);
      });
    },
  };
  const stall = () => {
    for (const fail of [...pendingWaits]) fail(new Error("stalled"));
  };
  const fail = (err: Error) => {
    failure = err;
    for (const rejectWait of [...pendingWaits]) rejectWait(err);
  };
  return { source, counts, pendingWaits, stall, fail };
}

// Throws after the deadline: a loop that kept polling would outlive a timed-out test and keep
// the test process from exiting
async function until(condition: () => boolean, deadlineMs = 2000): Promise<void> {
  const deadline = Date.now() + deadlineMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`condition not met within ${deadlineMs}ms`);
    await Bun.sleep(1);
  }
}

describe("EphemeralStore progressive serving", () => {
  test("serveProgressive streams bytes live as file grows and across atomic rename", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-prog-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
      const finalPath = store.getPathFor("progVid1", "137", "mp4");
      const tmpPath = `${finalPath}.1234.tmp.mp4`;

      const fullData = new Uint8Array(400);
      for (let i = 0; i < fullData.byteLength; i++) fullData[i] = i % 256;

      // Start with only first 120 bytes written
      fs.writeFileSync(tmpPath, fullData.subarray(0, 120));

      let currentPath = tmpPath;
      let available = 120;
      let status: "downloading" | "completed" | "failed" = "downloading";
      const waiters: Array<() => void> = [];

      const wakeAll = () => {
        for (const fn of waiters.splice(0)) fn();
      };

      const source: ProgressiveStreamSource = {
        videoId: "progVid1",
        formatId: "137",
        mimeType: "video/mp4",
        expectedSize: fullData.byteLength,
        getReadablePath: () => currentPath,
        getAvailableBytes: () => available,
        getStatus: () => status,
        getError: () => null,
        touch: () => {},
        waitForBytes(minBytes, signal, timeoutMs) {
          if (status !== "downloading" || available >= minBytes) return Promise.resolve();
          return new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("timeout")), timeoutMs);
            const onAbort = () => {
              clearTimeout(timer);
              reject(new DOMException("Aborted", "AbortError"));
            };
            signal?.addEventListener("abort", onAbort, { once: true });
            const check = () => {
              if (status !== "downloading" || available >= minBytes) {
                clearTimeout(timer);
                signal?.removeEventListener("abort", onAbort);
                resolve();
              } else {
                waiters.push(check);
              }
            };
            waiters.push(check);
          });
        },
      };

      // HEAD returns 200 with full expected length
      const headRes = await store.serveProgressive(
        source,
        new Request("http://127.0.0.1/videoplayback", { method: "HEAD" }),
        1000,
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-length")).toBe("400");
      expect(headRes.headers.get("x-steadytube-tier")).toBe("3-stream");

      // Out-of-bounds range returns 416
      const oobRes = await store.serveProgressive(
        source,
        new Request("http://127.0.0.1/videoplayback", { headers: { Range: "bytes=400-450" } }),
        1000,
      );
      expect(oobRes.status).toBe(416);
      expect(oobRes.headers.get("content-range")).toBe("bytes */400");

      // Request bytes 100-299 while only 0..119 exist
      const rangeRes = await store.serveProgressive(
        source,
        new Request("http://127.0.0.1/videoplayback", { headers: { Range: "bytes=100-299" } }),
        2000,
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe("bytes 100-299/400");
      expect(rangeRes.headers.get("content-length")).toBe("200");
      expect(rangeRes.headers.get("x-steadytube-tier")).toBe("3-stream");

      // The bytes already on disk arrive before the download writes any more; a stream that
      // buffered until completion would hang here
      const reader = rangeRes.body!.getReader();
      const first = await reader.read();
      expect(first.value!.byteLength).toBeGreaterThan(0);
      const chunks = [first.value!];
      const rest = (async () => {
        for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
      })();

      // Append the remaining bytes, each time once the stream waits for them, and rename mid-stream
      await until(() => waiters.length > 0);
      fs.appendFileSync(tmpPath, fullData.subarray(120, 260));
      available = 260;
      wakeAll();
      await until(() => waiters.length > 0);
      fs.appendFileSync(tmpPath, fullData.subarray(260, 400));
      fs.renameSync(tmpPath, finalPath);
      currentPath = finalPath;
      available = 400;
      status = "completed";
      wakeAll();
      await rest;
      expect(new Uint8Array(Buffer.concat(chunks))).toEqual(fullData.subarray(100, 300));
      expect(store.isPinned(store.makeKey("progVid1", "137"))).toBe(false);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive fails fast without hanging when staging file is truncated mid-stream", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-trunc-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
      const finalPath = store.getPathFor("truncVid1", "313", "webm");
      const tmpPath = `${finalPath}.1234.tmp.webm`;

      // Case A: File truncated BEFORE stream start (advertised 200 bytes, disk inode only has 80 bytes)
      fs.writeFileSync(tmpPath, new Uint8Array(80).fill(0x55));
      let preCancelReason: string | null = null;
      const preTruncSource: ProgressiveStreamSource = {
        videoId: "truncVid1",
        formatId: "313",
        mimeType: "video/webm",
        expectedSize: 400,
        getReadablePath: () => tmpPath,
        getAvailableBytes: () => 200,
        getStatus: () => "downloading",
        getError: () => null,
        touch: () => {},
        cancel: (reason) => {
          preCancelReason = reason ?? "cancelled";
        },
        waitForBytes: () => Promise.resolve(),
      };
      const preRes = await store.serveProgressive(
        preTruncSource,
        new Request("http://127.0.0.1/videoplayback", { headers: { Range: "bytes=100-199" } }),
        1000,
      );
      expect(preRes.status).toBe(503);
      expect(preCancelReason).not.toBeNull();

      // Case B: File starts with 120 bytes (requested 0-399), then shrinks to 80 while producer
      // still advertises 250 bytes -> second pull MUST fail immediately instead of spinning!
      fs.writeFileSync(tmpPath, new Uint8Array(120).fill(0x55));
      let advertised = 120;
      let cancelReason: string | null = null;
      let readerStarts = 0;
      let readerEnds = 0;
      const waiters: Array<() => void> = [];
      const source: ProgressiveStreamSource = {
        videoId: "truncVid1",
        formatId: "313",
        mimeType: "video/webm",
        expectedSize: 400,
        getReadablePath: () => tmpPath,
        getAvailableBytes: () => advertised,
        getStatus: () => "downloading",
        getError: () => null,
        touch: () => {},
        onReaderStart: () => {
          readerStarts++;
        },
        onReaderEnd: () => {
          readerEnds++;
        },
        cancel: (reason) => {
          cancelReason = reason ?? "cancelled";
        },
        waitForBytes(minBytes) {
          if (advertised >= minBytes) return Promise.resolve();
          return new Promise<void>((resolve) => {
            waiters.push(resolve);
          });
        },
      };

      const res = await store.serveProgressive(
        source,
        new Request("http://127.0.0.1/videoplayback", { headers: { Range: "bytes=0-399" } }),
        1000,
      );
      expect(res.status).toBe(206);

      const reader = res.body!.getReader();
      const first = await reader.read();
      expect(first.done).toBe(false);
      expect(first.value?.byteLength).toBe(120);

      // Now truncate disk file to 80 bytes while producer falsely advertises 250 bytes
      fs.truncateSync(tmpPath, 80);
      advertised = 250;
      for (const wake of waiters.splice(0)) wake();

      let caught: Error | null = null;
      try {
        await reader.read();
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).not.toBeNull();
      expect(caught!.message).toContain("truncated");
      expect(cancelReason).not.toBeNull();
      expect(readerStarts).toBe(1);
      expect(readerEnds).toBe(1);
      expect(store.isPinned(store.makeKey("truncVid1", "313"))).toBe(false);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive rejects seeks >64 MiB ahead of download frontier immediately", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-seek-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 200 * 1024 * 1024, 60_000);
      const finalPath = store.getPathFor("seekVid1", "313", "webm");
      let waited = false;
      const source: ProgressiveStreamSource = {
        videoId: "seekVid1",
        formatId: "313",
        mimeType: "video/webm",
        expectedSize: 120 * 1024 * 1024,
        getReadablePath: () => finalPath,
        getAvailableBytes: () => 1024 * 1024, // 1 MiB downloaded
        getStatus: () => "downloading",
        getError: () => null,
        touch: () => {},
        waitForBytes: async () => {
          waited = true;
        },
      };

      const res = await store.serveProgressive(
        source,
        new Request("http://127.0.0.1/videoplayback", {
          headers: { Range: `bytes=${80 * 1024 * 1024}-${80 * 1024 * 1024 + 1023}` },
        }),
        1000,
      );
      expect(res.status).toBe(503);
      expect(waited).toBe(false);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive answers 499 for an aborted request and 503 when the first byte stalls", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-prog-wait-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
      const filePath = store.getPathFor("waitVid1", "137", "mp4");
      const { source, counts, pendingWaits, stall } = makeStalledSource(filePath, "waitVid1", 400, 50);
      const url = "http://127.0.0.1/videoplayback";

      // Aborted before the call, with the first byte already on disk
      const preAborted = await store.serveProgressive(
        source,
        new Request(url, { headers: { Range: "bytes=0-49" }, signal: AbortSignal.abort() }),
        1000,
      );
      expect(preAborted.status).toBe(499);

      // Aborted while waiting for the first requested byte
      const abort = new AbortController();
      const aborting = store.serveProgressive(
        source,
        new Request(url, { headers: { Range: "bytes=100-199" }, signal: abort.signal }),
        1000,
      );
      await until(() => pendingWaits.size === 1);
      abort.abort();
      expect((await aborting).status).toBe(499);

      // The first requested byte stalls
      const stalling = store.serveProgressive(source, new Request(url, { headers: { Range: "bytes=100-199" } }), 1000);
      await until(() => pendingWaits.size === 1);
      stall();
      expect((await stalling).status).toBe(503);

      expect(counts.readerEnds).toBe(counts.readerStarts);
      expect(store.isPinned(store.makeKey("waitVid1", "137"))).toBe(false);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive releases its pin and reader when the request aborts or the body is cancelled mid-stream", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-prog-abort-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
      const url = "http://127.0.0.1/videoplayback";

      // Abort while the next chunk is already queued and no wait is pending: the abort alone has to
      // release the pin and the reader. The 4 MiB keep the body open after the first chunk.
      const fullPath = store.getPathFor("abortVid1", "137", "mp4");
      const full = makeStalledSource(fullPath, "abortVid1", 4 * 1024 * 1024, 4 * 1024 * 1024);
      const abortKey = store.makeKey("abortVid1", "137");
      const abort = new AbortController();
      const aborted = await store.serveProgressive(full.source, new Request(url, { signal: abort.signal }), 1000);
      expect(aborted.status).toBe(200);
      const abortedReader = aborted.body!.getReader();
      expect((await abortedReader.read()).value!.byteLength).toBeGreaterThan(0);
      expect(store.isPinned(abortKey)).toBe(true);
      expect(full.counts.readerStarts - full.counts.readerEnds).toBe(1);
      abort.abort();
      expect(store.isPinned(abortKey)).toBe(false);
      expect(full.counts.readerStarts - full.counts.readerEnds).toBe(0);
      let drained: unknown = null;
      try {
        while (!(await abortedReader.read()).done) {}
      } catch (err) {
        drained = err;
      }
      expect(drained).toMatchObject({ name: "AbortError" });

      // Cancel the body while the stream waits for bytes past the 120 on disk
      const partialPath = store.getPathFor("cancelVid1", "137", "mp4");
      const partial = makeStalledSource(partialPath, "cancelVid1", 400, 120);
      const cancelKey = store.makeKey("cancelVid1", "137");
      const cancelled = await store.serveProgressive(partial.source, new Request(url), 1000);
      const cancelledReader = cancelled.body!.getReader();
      expect((await cancelledReader.read()).value!.byteLength).toBeGreaterThan(0);
      expect(store.isPinned(cancelKey)).toBe(true);
      expect(partial.counts.readerStarts - partial.counts.readerEnds).toBe(1);
      await cancelledReader.cancel();
      expect(store.isPinned(cancelKey)).toBe(false);
      expect(partial.counts.readerStarts - partial.counts.readerEnds).toBe(0);
      partial.stall();
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive ends the stream with the download's error once the download fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-prog-fail-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 20 * 1024 * 1024, 60_000);
      const filePath = store.getPathFor("failVid1", "137", "mp4");
      // 4 MiB on disk, far more than one read, so the stream is still behind the disk when it fails
      const { source, counts, fail } = makeStalledSource(filePath, "failVid1", 8 * 1024 * 1024, 4 * 1024 * 1024);
      const res = await store.serveProgressive(source, new Request("http://127.0.0.1/videoplayback"), 1000);
      expect(res.status).toBe(200);
      const reader = res.body!.getReader();
      let received = (await reader.read()).value!.byteLength;
      expect(received).toBeGreaterThan(0);

      const failure = new Error("Tier 3 progressive download exceeded expected size");
      const readSpy = spyOn(fs, "readSync");
      fail(failure);
      let caught: unknown = null;
      try {
        for (let next = await reader.read(); !next.done; next = await reader.read()) received += next.value.byteLength;
      } catch (err) {
        caught = err;
      }
      // Counted before mockRestore, which also clears the recorded calls
      const readsAfterFailure = readSpy.mock.calls.length;
      readSpy.mockRestore();
      expect(caught).toBe(failure);
      // The stream reads nothing from disk after the failure
      expect(readsAfterFailure).toBe(0);
      // Only what the stream had read before the failure arrives, not the rest of the file on disk
      expect(received).toBeLessThan(4 * 1024 * 1024);
      expect(store.isPinned(store.makeKey("failVid1", "137"))).toBe(false);
      expect(counts.readerStarts - counts.readerEnds).toBe(0);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
