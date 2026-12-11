import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore, type ProgressiveStreamSource } from "../src/cache/ephemeral-store.ts";

// A download that has written `written` of `expectedSize` bytes. Like the real source, a wait
// for more bytes rejects when the request aborts or when the stall timeout passes.
function makeStalledSource(filePath: string, videoId: string, expectedSize: number, written: number) {
  fs.writeFileSync(filePath, new Uint8Array(written).fill(7));
  const counts = { readerStarts: 0, readerEnds: 0 };
  const source: ProgressiveStreamSource = {
    videoId,
    formatId: "137",
    mimeType: "video/mp4",
    expectedSize,
    getReadablePath: () => filePath,
    getAvailableBytes: () => written,
    getStatus: () => "downloading",
    getError: () => null,
    touch: () => {},
    onReaderStart: () => {
      counts.readerStarts++;
    },
    onReaderEnd: () => {
      counts.readerEnds++;
    },
    waitForBytes(minBytes, signal, timeoutMs) {
      if (written >= minBytes) return Promise.resolve();
      return new Promise<void>((_, reject) => {
        const timer = setTimeout(() => reject(new Error("stalled")), timeoutMs);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    },
  };
  return { source, counts };
}

describe("EphemeralStore progressive serving", () => {
  test("serveProgressive streams bytes live as file grows and across atomic rename", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-prog-"));
    try {
      const store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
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
      expect(first.value).toEqual(fullData.subarray(100, 120));

      // Append the remaining bytes and rename mid-stream
      setTimeout(() => {
        fs.appendFileSync(tmpPath, fullData.subarray(120, 260));
        available = 260;
        wakeAll();
      }, 25);

      setTimeout(() => {
        fs.appendFileSync(tmpPath, fullData.subarray(260, 400));
        fs.renameSync(tmpPath, finalPath);
        currentPath = finalPath;
        available = 400;
        status = "completed";
        wakeAll();
      }, 60);

      const chunks = [first.value!];
      for (let next = await reader.read(); !next.done; next = await reader.read()) chunks.push(next.value);
      expect(new Uint8Array(Buffer.concat(chunks))).toEqual(fullData.subarray(100, 300));
      expect(store.isPinned(store.makeKey("progVid1", "137"))).toBe(false);
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive fails fast without hanging when staging file is truncated mid-stream", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-trunc-"));
    try {
      const store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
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
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive rejects seeks >64 MiB ahead of download frontier immediately", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-seek-"));
    try {
      const store = new EphemeralStore(tmpDir, 200 * 1024 * 1024, 60_000);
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
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive answers 499 for an aborted request and 503 when the first byte stalls", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-prog-wait-"));
    try {
      const store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
      const filePath = store.getPathFor("waitVid1", "137", "mp4");
      const { source, counts } = makeStalledSource(filePath, "waitVid1", 400, 50);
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
      const pending = store.serveProgressive(
        source,
        new Request(url, { headers: { Range: "bytes=100-199" }, signal: abort.signal }),
        1000,
      );
      abort.abort();
      expect((await pending).status).toBe(499);

      // The first requested byte never arrives within the stall timeout
      const stalled = await store.serveProgressive(
        source,
        new Request(url, { headers: { Range: "bytes=100-199" } }),
        20,
      );
      expect(stalled.status).toBe(503);

      expect(counts).toEqual({ readerStarts: 3, readerEnds: 3 });
      expect(store.isPinned(store.makeKey("waitVid1", "137"))).toBe(false);
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveProgressive releases its pin and reader when the request aborts or the body is cancelled mid-stream", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-prog-abort-"));
    try {
      const store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
      const filePath = store.getPathFor("abortVid1", "137", "mp4");
      const { source, counts } = makeStalledSource(filePath, "abortVid1", 400, 120);
      const key = store.makeKey("abortVid1", "137");
      const url = "http://127.0.0.1/videoplayback";

      // Abort while the stream waits for bytes past the 120 on disk
      const abort = new AbortController();
      const aborted = await store.serveProgressive(source, new Request(url, { signal: abort.signal }), 1000);
      expect(aborted.status).toBe(200);
      const abortedReader = aborted.body!.getReader();
      expect((await abortedReader.read()).value?.byteLength).toBe(120);
      expect(store.isPinned(key)).toBe(true);
      const waiting = abortedReader.read();
      abort.abort();
      await expect(waiting).rejects.toMatchObject({ name: "AbortError" });
      expect(store.isPinned(key)).toBe(false);
      expect(counts).toEqual({ readerStarts: 1, readerEnds: 1 });

      // Cancel the body while the stream waits for more bytes
      const cancelled = await store.serveProgressive(source, new Request(url), 50);
      const cancelledReader = cancelled.body!.getReader();
      expect((await cancelledReader.read()).value?.byteLength).toBe(120);
      expect(store.isPinned(key)).toBe(true);
      await cancelledReader.cancel();
      expect(store.isPinned(key)).toBe(false);
      expect(counts).toEqual({ readerStarts: 2, readerEnds: 2 });
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
