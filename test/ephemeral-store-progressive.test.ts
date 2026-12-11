import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore, type ProgressiveStreamSource } from "../src/cache/ephemeral-store.ts";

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

      // Request bytes 100-299 while only 0..119 exist; append remaining bytes & rename mid-stream!
      const resPromise = store.serveProgressive(
        source,
        new Request("http://127.0.0.1/videoplayback", { headers: { Range: "bytes=100-299" } }),
        2000,
      );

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

      const rangeRes = await resPromise;
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe("bytes 100-299/400");
      expect(rangeRes.headers.get("content-length")).toBe("200");
      expect(rangeRes.headers.get("x-steadytube-tier")).toBe("3-stream");

      const received = new Uint8Array(await rangeRes.arrayBuffer());
      expect(received).toEqual(fullData.subarray(100, 300));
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
});
