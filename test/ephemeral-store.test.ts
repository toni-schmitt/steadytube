import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  EphemeralStore,
  parseHttpRangeHeader,
  type ProgressiveStreamSource,
} from "../src/cache/ephemeral-store.ts";

describe("EphemeralStore & HTTP Range parsing", () => {
  test("parses standard, open-ended, suffix, and unsatisfiable byte ranges", () => {
    expect(parseHttpRangeHeader(null, 1000)).toEqual({ start: 0, end: 999, isPartial: false });
    expect(parseHttpRangeHeader("bytes=0-99", 1000)).toEqual({ start: 0, end: 99, isPartial: true });
    expect(parseHttpRangeHeader("bytes=500-", 1000)).toEqual({ start: 500, end: 999, isPartial: true });
    expect(parseHttpRangeHeader("bytes=-100", 1000)).toEqual({ start: 900, end: 999, isPartial: true });
    expect(parseHttpRangeHeader("bytes=500-5000", 1000)).toEqual({ start: 500, end: 999, isPartial: true });
    expect(parseHttpRangeHeader("bytes=1000-1200", 1000)).toBe("unsatisfiable");
    expect(parseHttpRangeHeader("bytes=500-200", 1000)).toBe("unsatisfiable");
    // RFC 9110 §14.2: unknown range units, multi-range lists, and invalid-syntax specs are ignored -> full representation
    expect(parseHttpRangeHeader("items=0-10", 1000)).toEqual({ start: 0, end: 999, isPartial: false });
    expect(parseHttpRangeHeader("bytes=0-10, 20-30", 1000)).toEqual({
      start: 0,
      end: 999,
      isPartial: false,
    });
    expect(parseHttpRangeHeader("bytes=abc", 1000)).toEqual({ start: 0, end: 999, isPartial: false });
    expect(parseHttpRangeHeader("bytes=-", 1000)).toEqual({ start: 0, end: 999, isPartial: false });
  });

  test("rejects path traversal segments and enforces baseDir containment", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-ephem-path-"));
    try {
      const store = new EphemeralStore(tmpDir, 2500, 60_000);
      expect(() => store.getPathFor("../../../etc", "137", "mp4")).toThrow();
      expect(() => store.getPathFor("..", "137", "mp4")).toThrow();
      const safe = store.getPathFor("abc123XYZ99", "140-drc", "m4a");
      expect(safe.startsWith(fs.realpathSync(tmpDir) + path.sep)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serves GET/HEAD 206 Partial Content and evicts old unpinned files past size cap", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-ephem-"));
    try {
      const store = new EphemeralStore(tmpDir, 2500, 60_000);
      const p1 = store.getPathFor("vid1", "137", "mp4");
      const content = new Uint8Array(1000);
      for (let i = 0; i < 1000; i++) content[i] = i % 256;
      fs.writeFileSync(p1, content);
      const e1 = store.register("vid1", "137", p1, "video/mp4");

      // Range GET
      const rangeRes = store.serveFile(
        e1,
        new Request("http://127.0.0.1/videoplayback", {
          method: "GET",
          headers: { Range: "bytes=100-199" },
        }),
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("content-range")).toBe("bytes 100-199/1000");
      expect(rangeRes.headers.get("content-length")).toBe("100");
      const slice = new Uint8Array(await rangeRes.arrayBuffer());
      expect(slice.byteLength).toBe(100);
      expect(slice[0]).toBe(100);
      expect(slice[99]).toBe(199);

      // HEAD (even with Range header) returns 200 per RFC 9110
      const headRes = store.serveFile(
        e1,
        new Request("http://127.0.0.1/videoplayback", {
          method: "HEAD",
          headers: { Range: "bytes=0-99" },
        }),
      );
      expect(headRes.status).toBe(200);
      expect(headRes.headers.get("content-length")).toBe("1000");
      expect(headRes.headers.get("accept-ranges")).toBe("bytes");

      // If-Range without matching validator falls back cleanly to 200 full body
      const ifRangeRes = store.serveFile(
        e1,
        new Request("http://127.0.0.1/videoplayback", {
          method: "GET",
          headers: { Range: "bytes=0-99", "If-Range": '"stale-etag"' },
        }),
      );
      expect(ifRangeRes.status).toBe(200);
      expect((await ifRangeRes.arrayBuffer()).byteLength).toBe(1000);

      // Pin vid1, then add 2 more 1000-byte files (total 3000 > 2500 cap) -> vid1 stays, vid2 evicted
      store.pin(store.makeKey("vid1", "137"));
      const p2 = store.getPathFor("vid2", "137", "mp4");
      fs.writeFileSync(p2, new Uint8Array(1000));
      store.register("vid2", "137", p2, "video/mp4");

      await new Promise((r) => setTimeout(r, 15));
      const p3 = store.getPathFor("vid3", "137", "mp4");
      fs.writeFileSync(p3, new Uint8Array(1000));
      store.register("vid3", "137", p3, "video/mp4");

      expect(fs.existsSync(p1)).toBe(true); // Pinned!
      expect(fs.existsSync(p2)).toBe(false); // Evicted LRU!
      expect(fs.existsSync(p3)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("ref-counts concurrent pin() and unpin() calls safely", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-refpin-"));
    try {
      const store = new EphemeralStore(tmpDir, 1500, 60_000);
      const p1 = store.getPathFor("vid1", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(1000));
      store.register("vid1", "137", p1, "video/mp4");

      const key1 = store.makeKey("vid1", "137");
      const key2 = store.makeKey("vid2", "137");
      store.pin(key1);
      store.pin(key1);
      store.unpin(key1);
      expect(store.isPinned(key1)).toBe(true);

      await new Promise((r) => setTimeout(r, 15));
      store.pin(key2);
      const p2 = store.getPathFor("vid2", "137", "mp4");
      fs.writeFileSync(p2, new Uint8Array(1000));
      store.register("vid2", "137", p2, "video/mp4");
      // Both are pinned (total 2000 > 1500), so neither is evicted
      expect(fs.existsSync(p1)).toBe(true);
      expect(fs.existsSync(p2)).toBe(true);

      // Second unpin on vid1 finally allows cleanup to evict oldest unpinned entry (vid1)
      store.unpin(key1);
      expect(store.isPinned(key1)).toBe(false);
      store.cleanup();
      expect(fs.existsSync(p1)).toBe(false);
      expect(fs.existsSync(p2)).toBe(true);
      store.unpin(key2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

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
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("reserveBytes accounts for concurrent reservations, evicts unpinned entries, and respects pins", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-resv-"));
    try {
      const store = new EphemeralStore(tmpDir, 2000, 60_000);
      const p1 = store.getPathFor("vid1", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(1000));
      store.register("vid1", "137", p1, "video/mp4");

      // Reserving 1500 evicts unpinned vid1 (1000) so 1500 <= 2000 fits
      expect(store.reserveBytes("vid2:137", 1500)).toBe(true);
      expect(fs.existsSync(p1)).toBe(false);
      expect(store.getReservedBytes()).toBe(1500);

      // Second concurrent reservation of 600 exceeds shared 2000 cap -> rejected
      expect(store.reserveBytes("vid3:137", 600)).toBe(false);
      expect(store.getAvailableBudgetFor("vid3:137")).toBe(500);

      // Releasing first reservation frees budget
      store.releaseReservation("vid2:137");
      expect(store.reserveBytes("vid3:137", 1200)).toBe(true);

      // Pinned entry prevents over-reserving without needlessly evicting other unpinned entries
      const p4 = store.getPathFor("vid4", "137", "mp4");
      fs.writeFileSync(p4, new Uint8Array(400));
      store.register("vid4", "137", p4, "video/mp4");
      const p5 = store.getPathFor("vid5", "137", "mp4");
      fs.writeFileSync(p5, new Uint8Array(400));
      store.register("vid5", "137", p5, "video/mp4");
      store.pin(store.makeKey("vid4", "137"));

      // Reserved (1200) + pinned vid4 (400) + requested (500) = 2100 > 2000 -> fails cleanly without evicting vid5
      expect(store.reserveBytes("vid6:137", 500)).toBe(false);
      expect(fs.existsSync(p5)).toBe(true);
      store.unpin(store.makeKey("vid4", "137"));
      store.releaseReservation("vid3:137");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("makeKey matches sanitized filenames across restart scan and serveFile pins active streams", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-keynorm-"));
    try {
      const store1 = new EphemeralStore(tmpDir, 1500, 60_000);
      const p1 = store1.getPathFor("vidA", "251-en.4", "webm");
      fs.writeFileSync(p1, new Uint8Array(1000).fill(7));
      store1.register("vidA", "251-en.4", p1, "audio/webm", {
        formatId: "251-en.4",
        layout: "0-99_100-199",
        rev: "1700000000",
        xtags: "acont=original:lang=en",
      });
      // Cleanly shut down the previous daemon instance before simulating restart
      store1.close();

      // Reopen store from disk: scanExistingFiles must recover normalized key and persisted sidecar metadata
      const store2 = new EphemeralStore(tmpDir, 1500, 60_000);
      expect(store2.hasExclusiveLock()).toBe(true);
      const recovered = store2.get("vidA", "251-en.4");
      expect(recovered).not.toBeNull();
      expect(recovered!.filePath).toBe(p1);
      expect(recovered!.mimeType).toBe("audio/webm");
      expect(recovered!.meta).toEqual({
        formatId: "251-en.4",
        mimeType: "audio/webm",
        layout: "0-99_100-199",
        rev: "1700000000",
        xtags: "acont=original:lang=en",
      });

      // Start serving a partial response; entry must stay pinned until body finishes/cancels
      const res = store2.serveFile(
        recovered!,
        new Request("http://127.0.0.1/videoplayback", { headers: { Range: "bytes=0-499" } }),
      );
      expect(store2.isPinned(recovered!.key)).toBe(true);

      // Registering another 1000-byte entry must NOT evict the currently streaming entry
      const p2 = store2.getPathFor("vidB", "140", "m4a");
      fs.writeFileSync(p2, new Uint8Array(1000).fill(9));
      store2.register("vidB", "140", p2, "audio/mp4");
      expect(fs.existsSync(p1)).toBe(true);

      const bytes = new Uint8Array(await res.arrayBuffer());
      expect(bytes.byteLength).toBe(500);
      // After stream completes, pin is released
      expect(store2.isPinned(recovered!.key)).toBe(false);
      store2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("scanExistingFiles removes orphaned .stage-* dirs and -FragN sidecars on startup", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-stage-scan-"));
    try {
      new EphemeralStore(tmpDir, 10_000, 60_000).close();
      const vidDir = path.join(tmpDir, "vidStage1");
      const stageDir = path.join(vidDir, ".stage-999999-456-1");
      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, "media.mp4-Frag1"), new Uint8Array(500));
      fs.writeFileSync(path.join(vidDir, "137.mp4-Frag2"), new Uint8Array(500));

      const store = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(fs.existsSync(stageDir)).toBe(false);
      expect(fs.existsSync(path.join(vidDir, "137.mp4-Frag2"))).toBe(false);
      expect(store.getStats().fileCount).toBe(0);
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("retires pinned entries on delete without dropping disk accounting or breaking active readers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-retire-pin-"));
    try {
      const store = new EphemeralStore(tmpDir, 200_000, 60_000);
      const p1 = store.getPathFor("vidRetire", "137", "mp4");
      const data = new Uint8Array(150_000).fill(0x42);
      fs.writeFileSync(p1, data);
      const entry = store.register("vidRetire", "137", p1, "video/mp4");

      // Start reading (pins entry synchronously and opens FD)
      const res = store.serveFile(entry, new Request("http://127.0.0.1/videoplayback"));
      expect(res.status).toBe(200);
      expect(store.isPinned(entry.key)).toBe(true);

      // Explicit delete retires from lookup immediately, but keeps file & accounting until reader closes!
      store.delete("vidRetire", "137");
      expect(store.get("vidRetire", "137")).toBeNull();
      expect(fs.existsSync(p1)).toBe(true);
      expect(store.reserveBytes("vidOther:137", 180_000)).toBe(false);
      expect(store.getAvailableBudgetFor("vidOther:137")).toBe(50_000);

      // Reader completes cleanly with all 150_000 bytes
      const received = new Uint8Array(await res.arrayBuffer());
      expect(received.byteLength).toBe(150_000);
      expect(received[0]).toBe(0x42);
      expect(received[149_999]).toBe(0x42);

      // Once reader finishes, pin drops to 0 -> retired file is unlinked & budget is freed!
      expect(store.isPinned(entry.key)).toBe(false);
      expect(fs.existsSync(p1)).toBe(false);
      expect(store.reserveBytes("vidOther:137", 180_000)).toBe(true);
      store.releaseReservation("vidOther:137");
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("second EphemeralStore on an active cacheDir does not delete live staging directories", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-lock-"));
    try {
      const store1 = new EphemeralStore(tmpDir, 10_000, 60_000);
      const liveStage = path.join(tmpDir, "vidLive", ".stage-live-fixture");
      fs.mkdirSync(liveStage, { recursive: true });
      fs.writeFileSync(path.join(liveStage, "media.mp4"), new Uint8Array(128));

      // Second store while store1 holds lock MUST NOT wipe store1's live staging files
      // OR evict store1's pinned/live files via cleanup() OR accept Tier 3 reservations.
      const p1 = store1.getPathFor("vidLive", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(6000).fill(1));
      store1.register("vidLive", "137", p1, "video/mp4");
      store1.pin(store1.makeKey("vidLive", "137"));

      const store2 = new EphemeralStore(tmpDir, 1000, 1); // tiny cap & 1ms TTL!
      expect(store2.hasExclusiveLock()).toBe(false);
      expect(fs.existsSync(liveStage)).toBe(true);
      expect(fs.existsSync(p1)).toBe(true);
      expect(store2.cleanup()).toEqual({ removedCount: 0, freedBytes: 0 });
      expect(store2.reserveBytes("vidOther:137", 100)).toBe(false);
      expect(store2.getAvailableBudgetFor("vidOther:137")).toBe(0);
      expect(fs.existsSync(p1)).toBe(true);
      store2.close();
      store1.unpin(store1.makeKey("vidLive", "137"));

      // After store1 closes and releases lock, a new store cleans orphaned staging dirs
      store1.close();
      const store3 = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(store3.hasExclusiveLock()).toBe(true);
      expect(fs.existsSync(liveStage)).toBe(false);
      store3.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("unpinned different-path register unlinks previous file and refuses re-registering a retired path", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-replace-"));
    try {
      const store = new EphemeralStore(tmpDir, 50_000, 60_000);
      const pMp4 = store.getPathFor("vidSwap", "137", "mp4");
      const pWebm = store.getPathFor("vidSwap", "137", "webm");
      fs.writeFileSync(pMp4, new Uint8Array(500).fill(1));
      store.register("vidSwap", "137", pMp4, "video/mp4", { layout: "0-9_10-19" });
      expect(fs.existsSync(pMp4)).toBe(true);
      expect(fs.existsSync(`${pMp4}.meta.json`)).toBe(true);

      // Replacing unpinned entry with a different path must unlink the previous file & sidecar
      fs.writeFileSync(pWebm, new Uint8Array(600).fill(2));
      const next = store.register("vidSwap", "137", pWebm, "video/webm", { layout: "0-19_20-29" });
      expect(fs.existsSync(pMp4)).toBe(false);
      expect(fs.existsSync(`${pMp4}.meta.json`)).toBe(false);
      expect(fs.existsSync(pWebm)).toBe(true);

      // While pinned & retired via delete(), re-registering the retired path MUST throw
      const res = store.serveFile(next, new Request("http://127.0.0.1/videoplayback"));
      expect(res.status).toBe(200);
      store.delete("vidSwap", "137");
      expect(store.isRetired(next.key, pWebm)).toBe(true);
      expect(() => store.register("vidSwap", "137", pWebm, "video/webm")).toThrow(/retired/i);

      await res.arrayBuffer();
      expect(fs.existsSync(pWebm)).toBe(false);
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("saturates huge positive suffix ranges to full 206 and includes Content-Length: 0 on 416", async () => {
    const hugeSuffix = `bytes=-${"9".repeat(400)}`;
    expect(parseHttpRangeHeader(hugeSuffix, 1000)).toEqual({
      start: 0,
      end: 999,
      isPartial: true,
    });
    expect(parseHttpRangeHeader("bytes=-000000000000000000000", 1000)).toBe("unsatisfiable");

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-416-"));
    try {
      const store = new EphemeralStore(tmpDir, 10_000, 60_000);
      const p1 = store.getPathFor("vid416", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(100).fill(3));
      const entry = store.register("vid416", "137", p1, "video/mp4");

      const hugeRes = store.serveFile(
        entry,
        new Request("http://127.0.0.1/videoplayback", { headers: { Range: hugeSuffix } }),
      );
      expect(hugeRes.status).toBe(206);
      expect(hugeRes.headers.get("content-range")).toBe("bytes 0-99/100");
      expect((await hugeRes.arrayBuffer()).byteLength).toBe(100);

      const oobRes = store.serveFile(
        entry,
        new Request("http://127.0.0.1/videoplayback", { headers: { Range: "bytes=200-300" } }),
      );
      expect(oobRes.status).toBe(416);
      expect(oobRes.headers.get("content-range")).toBe("bytes */100");
      expect(oobRes.headers.get("content-length")).toBe("0");

      // Leading-zero suffix must strip leading zeros before digit-length saturation
      expect(parseHttpRangeHeader("bytes=-00000000000000000001", 100)).toEqual({
        start: 99,
        end: 99,
        isPartial: true,
      });
      const lzRes = store.serveFile(
        entry,
        new Request("http://127.0.0.1/videoplayback", {
          headers: { Range: "bytes=-00000000000000000001" },
        }),
      );
      expect(lzRes.status).toBe(206);
      expect(lzRes.headers.get("content-range")).toBe("bytes 99-99/100");
      expect((await lzRes.arrayBuffer()).byteLength).toBe(1);
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("standby takeover rescans files written by primary and terminal shutdown blocks lock reacquisition", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-takeover-"));
    try {
      const primary = new EphemeralStore(tmpDir, 2000, 60_000);
      expect(primary.hasExclusiveLock()).toBe(true);

      // Start standby while primary owns lock; arm periodic cleanup on standby too
      const standby = new EphemeralStore(tmpDir, 2000, 60_000);
      standby.startPeriodicCleanup(60_000);
      expect(standby.hasExclusiveLock()).toBe(false);

      // Primary writes an entry AFTER standby finished its initial startup scan
      const p1 = primary.getPathFor("vidAfterStart", "251", "webm");
      fs.writeFileSync(p1, new Uint8Array(1500).fill(5));
      primary.register("vidAfterStart", "251", p1, "audio/webm");

      // Standby cannot take over while primary still holds lock
      expect(standby.reserveBytes("vidOther:137", 400)).toBe(false);

      // Primary closes cleanly -> standby takes over on next write, rescans disk inventory,
      // sees the 1500-byte entry (with persisted audio/webm MIME!), and evicts it when reserving 1000
      primary.close();
      expect(standby.getAvailableBudgetFor("vidOther:137")).toBe(2000);
      expect(standby.hasExclusiveLock()).toBe(true);
      const discovered = standby.get("vidAfterStart", "251");
      expect(discovered).not.toBeNull();
      expect(discovered!.mimeType).toBe("audio/webm");
      expect(standby.getStats().totalBytes).toBe(1500);

      // Reserve 1000 bytes -> standby knows about the 1500-byte entry and evicts it to stay under 2000 cap
      expect(standby.reserveBytes("vidOther:137", 1000)).toBe(true);
      expect(fs.existsSync(p1)).toBe(false);
      standby.releaseReservation("vidOther:137");

      // beginShutdown() blocks new reservations/registrations while keeping the lock held until close()
      standby.beginShutdown();
      expect(standby.isClosed()).toBe(true);
      expect(standby.hasExclusiveLock()).toBe(false);
      expect(standby.reserveBytes("vidAfterClose:137", 100)).toBe(false);
      expect(standby.getAvailableBudgetFor("vidAfterClose:137")).toBe(0);
      // Lockfile is STILL held during drain so another store cannot stomp staging files yet
      const contester = new EphemeralStore(tmpDir, 2000, 60_000);
      expect(contester.hasExclusiveLock()).toBe(false);
      contester.close();

      // Once standby calls close(), lockfile is released and a fresh store can take ownership
      standby.close();
      const fresh = new EphemeralStore(tmpDir, 2000, 60_000);
      expect(fresh.hasExclusiveLock()).toBe(true);
      fresh.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("stale lockfile reclamation rejects live PIDs and takes over dead PIDs cleanly via atomic link", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-lock-stale-"));
    try {
      const lockPath = path.join(tmpDir, ".steadytube.lock");
      // Write a dead-PID lockfile (PID 99999999 is non-existent)
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, lockId: "dead-owner", ts: 1 }));
      const store = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(store.hasExclusiveLock()).toBe(true);
      const lockBody = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number; lockId: string };
      expect(lockBody.pid).toBe(process.pid);
      expect(lockBody.lockId).not.toBe("dead-owner");
      store.close();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("failed unlink keeps disk bytes accounted until subsequent cleanup removes the file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-unlink-fail-"));
    try {
      const store = new EphemeralStore(tmpDir, 2000, 60_000);
      const p1 = store.getPathFor("vidLocked", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(1200).fill(9));
      store.register("vidLocked", "137", p1, "video/mp4");

      // Make parent dir read-only so unlinkSync fails with EACCES
      const vidDir = path.dirname(p1);
      fs.chmodSync(vidDir, 0o555);
      try {
        store.delete("vidLocked", "137");
        // Entry is gone from lookup, but file still exists on disk and bytes remain accounted!
        expect(store.get("vidLocked", "137")).toBeNull();
        expect(fs.existsSync(p1)).toBe(true);
        expect(store.getStats().totalBytes).toBe(1200);
        expect(store.getAvailableBudgetFor("vidOther:137")).toBe(800);
        expect(store.reserveBytes("vidOther:137", 1000)).toBe(false);
      } finally {
        fs.chmodSync(vidDir, 0o755);
      }

      // Once directory is writable again, cleanup retries the failed unlink and reclaims budget!
      const cleaned = store.cleanup();
      expect(cleaned.removedCount).toBe(1);
      expect(cleaned.freedBytes).toBe(1200);
      expect(fs.existsSync(p1)).toBe(false);
      expect(store.getStats().totalBytes).toBe(0);
      expect(store.reserveBytes("vidOther:137", 1500)).toBe(true);
      store.releaseReservation("vidOther:137");
      store.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Round 6 #1/#3/#16: OS flock blocks lock theft, failed eviction/startup unlinks stay budgeted, and legacy audio WebM infers audio/webm", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-r6-store-"));
    try {
      // #1: While store1 holds OS flock, even deleting/forging .steadytube.lock with a dead PID
      // MUST NOT allow store2 to steal exclusive ownership!
      const lockDir = path.join(tmpDir, "lock-flock");
      const store1 = new EphemeralStore(lockDir, 10_000, 60_000);
      expect(store1.hasExclusiveLock()).toBe(true);
      const lockPath = path.join(lockDir, ".steadytube.lock");
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, lockId: "forged-dead", ts: 1 }));
      const store2 = new EphemeralStore(lockDir, 10_000, 60_000);
      expect(store2.hasExclusiveLock()).toBe(false);
      store2.close();
      store1.close();
      // Once store1 closes its flock FD, store3 acquires immediately
      const store3 = new EphemeralStore(lockDir, 10_000, 60_000);
      expect(store3.hasExclusiveLock()).toBe(true);
      store3.close();

      // #3a: reserveBytes() re-reads retired bytes AFTER cleanup() fails to unlink an unpinned entry
      const evictDir = path.join(tmpDir, "evict-fail");
      const storeEvict = new EphemeralStore(evictDir, 2000, 60_000);
      const stuckPath = storeEvict.getPathFor("vidStuck", "137", "mp4");
      fs.writeFileSync(stuckPath, new Uint8Array(1200).fill(7));
      storeEvict.register("vidStuck", "137", stuckPath, "video/mp4");
      const stuckParent = path.dirname(stuckPath);
      fs.chmodSync(stuckParent, 0o555);
      try {
        // Need 1000 bytes (1200 + 1000 > 2000) -> triggers eviction inside reserveBytes() -> unlink fails!
        // MUST return false instead of ignoring newly added failedUnlinkEntries!
        expect(storeEvict.reserveBytes("vidOther:137", 1000)).toBe(false);
        expect(storeEvict.getStats().totalBytes).toBe(1200);
      } finally {
        fs.chmodSync(stuckParent, 0o755);
      }
      storeEvict.cleanup();
      expect(storeEvict.reserveBytes("vidOther:137", 1000)).toBe(true);
      storeEvict.releaseReservation("vidOther:137");
      storeEvict.close();

      // #3b: Failed startup unlink of an expired file stays accounted in totalBytes & blocks over-budget reserveBytes
      const startupDir = path.join(tmpDir, "startup-unlink-fail");
      new EphemeralStore(startupDir, 2000, 60_000).close();
      const expiredVidDir = path.join(startupDir, "vidExpired");
      fs.mkdirSync(expiredVidDir, { recursive: true });
      const expiredPath = path.join(expiredVidDir, "137.mp4");
      fs.writeFileSync(expiredPath, new Uint8Array(1200).fill(4));
      const oldTime = new Date(Date.now() - 3600_000);
      fs.utimesSync(expiredPath, oldTime, oldTime);
      fs.chmodSync(expiredVidDir, 0o555);
      let storeStartup: EphemeralStore | null = null;
      try {
        storeStartup = new EphemeralStore(startupDir, 2000, 60_000);
        expect(storeStartup.getStats().totalBytes).toBe(1200);
        expect(storeStartup.reserveBytes("vidNew:137", 1000)).toBe(false);
      } finally {
        fs.chmodSync(expiredVidDir, 0o755);
      }
      const postClean = storeStartup!.cleanup();
      expect(postClean.removedCount).toBe(1);
      expect(postClean.freedBytes).toBe(1200);
      expect(storeStartup!.getStats().totalBytes).toBe(0);
      storeStartup!.close();

      // #16: Legacy .webm files without sidecar mimeType infer audio/webm for audio itags / tier3-a-*
      const mimeDir = path.join(tmpDir, "legacy-webm-mime");
      new EphemeralStore(mimeDir, 50_000, 60_000).close();
      const vDir = path.join(mimeDir, "vidLegacy");
      fs.mkdirSync(vDir, { recursive: true });
      const audio251 = path.join(vDir, "251.webm");
      fs.writeFileSync(audio251, new Uint8Array(100));
      fs.writeFileSync(`${audio251}.meta.json`, JSON.stringify({ formatId: "251" }));
      const audioTier3 = path.join(vDir, "tier3-a-251.webm");
      fs.writeFileSync(audioTier3, new Uint8Array(100));
      const video248 = path.join(vDir, "248.webm");
      fs.writeFileSync(video248, new Uint8Array(100));

      const storeMime = new EphemeralStore(mimeDir, 50_000, 60_000);
      expect(storeMime.get("vidLegacy", "251")?.mimeType).toBe("audio/webm");
      expect(storeMime.get("vidLegacy", "tier3-a-251")?.mimeType).toBe("audio/webm");
      expect(storeMime.get("vidLegacy", "248")?.mimeType).toBe("video/webm");
      storeMime.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("refuses non-empty unowned cacheDir without deleting or creating any files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-unowned-"));
    try {
      const oldTime = new Date(Date.now() - 2 * 3600_000);

      // Populate arbitrary user data one level down matching every destructive startup-scan branch
      const docsDir = path.join(tmpDir, "docs");
      const downloadsDir = path.join(tmpDir, "downloads");
      const moviesDir = path.join(tmpDir, "movies");
      const recentDir = path.join(tmpDir, "recent");
      const emptySubdir = path.join(tmpDir, "empty-folder");
      fs.mkdirSync(docsDir, { recursive: true });
      fs.mkdirSync(downloadsDir, { recursive: true });
      fs.mkdirSync(moviesDir, { recursive: true });
      fs.mkdirSync(recentDir, { recursive: true });
      fs.mkdirSync(emptySubdir, { recursive: true });

      const oldDoc = path.join(docsDir, "report.txt");
      const partFile = path.join(downloadsDir, "archive.part");
      const tmpFile = path.join(downloadsDir, "draft.tmp");
      const ytdlFile = path.join(downloadsDir, "clip.ytdl");
      const fragFile = path.join(downloadsDir, "stream-Frag1");
      const dashFile = path.join(downloadsDir, "edit.dash.mp4");
      const oldMovie = path.join(moviesDir, "vacation.mp4");
      const freshNote = path.join(recentDir, "notes.txt");

      fs.writeFileSync(oldDoc, "important tax notes");
      fs.writeFileSync(partFile, "in-progress browser download");
      fs.writeFileSync(tmpFile, "scratch work");
      fs.writeFileSync(ytdlFile, "user ytdl state");
      fs.writeFileSync(fragFile, "fragment data");
      fs.writeFileSync(dashFile, "user dash render");
      fs.writeFileSync(oldMovie, "home movie");
      fs.writeFileSync(freshNote, "x".repeat(500));

      fs.utimesSync(oldDoc, oldTime, oldTime);
      fs.utimesSync(oldMovie, oldTime, oldTime);

      expect(() => new EphemeralStore(tmpDir, 100, 60_000)).toThrow(/Refusing to use non-empty cache directory/);
      expect(() => new EphemeralStore(tmpDir, 100, 60_000, undefined, { deferScan: true })).toThrow(
        /Refusing to use non-empty cache directory/,
      );

      // Every existing file, content, and empty subdirectory must remain untouched
      expect(fs.readFileSync(oldDoc, "utf8")).toBe("important tax notes");
      expect(fs.readFileSync(partFile, "utf8")).toBe("in-progress browser download");
      expect(fs.readFileSync(tmpFile, "utf8")).toBe("scratch work");
      expect(fs.readFileSync(ytdlFile, "utf8")).toBe("user ytdl state");
      expect(fs.readFileSync(fragFile, "utf8")).toBe("fragment data");
      expect(fs.readFileSync(dashFile, "utf8")).toBe("user dash render");
      expect(fs.readFileSync(oldMovie, "utf8")).toBe("home movie");
      expect(fs.readFileSync(freshNote, "utf8")).toBe("x".repeat(500));
      expect(fs.existsSync(emptySubdir)).toBe(true);

      // No SteadyTube metadata or lockfiles may be created in an unowned directory
      expect(fs.existsSync(path.join(tmpDir, ".steadytube.cache-v1"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".steadytube.flock"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".steadytube.lock"))).toBe(false);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rejects spoofed markers, invalid rss-families.json, and non-directory cache paths", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-bad-markers-"));
    try {
      // Another app's CACHEDIR.TAG must not be treated as SteadyTube ownership
      const otherCacheDir = path.join(tmpDir, "other-app-cache");
      const dataDir = path.join(otherCacheDir, "blobs");
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(path.join(otherCacheDir, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
      const blobFile = path.join(dataDir, "entry.tmp");
      fs.writeFileSync(blobFile, "keep me");
      expect(() => new EphemeralStore(otherCacheDir, 10_000, 60_000)).toThrow(/Refusing to use non-empty cache directory/);
      expect(fs.existsSync(blobFile)).toBe(true);

      // Malformed / unrelated rss-families.json must not unlock ownership
      const badRssDir = path.join(tmpDir, "bad-rss");
      const subDir = path.join(badRssDir, "sub");
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(badRssDir, "rss-families.json"), JSON.stringify({ version: 2, families: [] }));
      const subFile = path.join(subDir, "keep.tmp");
      fs.writeFileSync(subFile, "keep me");
      expect(() => new EphemeralStore(badRssDir, 10_000, 60_000)).toThrow(/Refusing to use non-empty cache directory/);
      expect(fs.existsSync(subFile)).toBe(true);

      // Invalid .steadytube.cache-v1 (directory or non-empty file) must be rejected even if legacy flock exists
      const badMarkerDir = path.join(tmpDir, "bad-marker");
      fs.mkdirSync(path.join(badMarkerDir, ".steadytube.cache-v1"), { recursive: true });
      fs.writeFileSync(path.join(badMarkerDir, ".steadytube.flock"), "");
      expect(() => new EphemeralStore(badMarkerDir, 10_000, 60_000)).toThrow(/Refusing to use non-empty cache directory/);

      const wrongMarkerDir = path.join(tmpDir, "wrong-marker");
      fs.mkdirSync(wrongMarkerDir, { recursive: true });
      const wrongMarkerPath = path.join(wrongMarkerDir, ".steadytube.cache-v1");
      fs.writeFileSync(wrongMarkerPath, "unexpected-data");
      fs.writeFileSync(path.join(wrongMarkerDir, ".steadytube.flock"), "");
      expect(() => new EphemeralStore(wrongMarkerDir, 10_000, 60_000)).toThrow(/Refusing to use non-empty cache directory/);
      // Existing invalid marker must NOT be overwritten
      expect(fs.readFileSync(wrongMarkerPath, "utf8")).toBe("unexpected-data");

      // Future/incompatible marker version must also be rejected even alongside legacy flock
      const futureMarkerDir = path.join(tmpDir, "future-marker");
      fs.mkdirSync(futureMarkerDir, { recursive: true });
      fs.writeFileSync(path.join(futureMarkerDir, ".steadytube.cache-v2"), "");
      fs.writeFileSync(path.join(futureMarkerDir, ".steadytube.flock"), "");
      expect(() => new EphemeralStore(futureMarkerDir, 10_000, 60_000)).toThrow(
        /Refusing to use non-empty cache directory/,
      );
      expect(fs.existsSync(path.join(futureMarkerDir, ".steadytube.cache-v1"))).toBe(false);

      // Symlinked .steadytube.cache-v1 must not bypass ownership check or be overwritten
      const realMarkerDir = path.join(tmpDir, "real-owned");
      new EphemeralStore(realMarkerDir, 10_000, 60_000).close();
      const symlinkMarkerDir = path.join(tmpDir, "symlink-marker");
      fs.mkdirSync(path.join(symlinkMarkerDir, "sub"), { recursive: true });
      fs.writeFileSync(path.join(symlinkMarkerDir, ".steadytube.flock"), "");
      const symlinkMarkerPath = path.join(symlinkMarkerDir, ".steadytube.cache-v1");
      fs.symlinkSync(
        path.join(realMarkerDir, ".steadytube.cache-v1"),
        symlinkMarkerPath,
      );
      expect(() => new EphemeralStore(symlinkMarkerDir, 10_000, 60_000)).toThrow(
        /Refusing to use non-empty cache directory/,
      );
      expect(fs.lstatSync(symlinkMarkerPath).isSymbolicLink()).toBe(true);

      // Regular file passed as cacheDir must fail
      const regularFile = path.join(tmpDir, "not-a-dir");
      fs.writeFileSync(regularFile, "file");
      expect(() => new EphemeralStore(regularFile, 10_000, 60_000)).toThrow(/not a directory/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("marks new/empty cache directories and seamlessly upgrades existing legacy cache directories", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-upgrade-"));
    try {
      const oldTime = new Date(Date.now() - 2 * 3600_000);

      // 1) New nonexistent dir and .DS_Store-only dir are claimed and marked
      const freshDir = path.join(tmpDir, "brand-new", "cache");
      const freshStore = new EphemeralStore(freshDir, 10_000, 60_000);
      expect(fs.existsSync(path.join(freshDir, ".steadytube.cache-v1"))).toBe(true);
      expect(fs.statSync(path.join(freshDir, ".steadytube.cache-v1")).size).toBe(0);
      freshStore.close();

      const dsStoreDir = path.join(tmpDir, "ds-store-only");
      fs.mkdirSync(dsStoreDir, { recursive: true });
      fs.writeFileSync(path.join(dsStoreDir, ".DS_Store"), "finder");
      const dsStore = new EphemeralStore(dsStoreDir, 10_000, 60_000);
      expect(fs.existsSync(path.join(dsStoreDir, ".steadytube.cache-v1"))).toBe(true);
      expect(fs.existsSync(path.join(dsStoreDir, ".DS_Store"))).toBe(true);
      dsStore.close();

      // 2) Existing cache dir from earlier version (.steadytube.flock + cached media + expired + stage, no .steadytube.cache-v1)
      const legacyFlockDir = path.join(tmpDir, "legacy-flock");
      const warmVidDir = path.join(legacyFlockDir, "dQw4w9WgXcQ");
      const expiredVidDir = path.join(legacyFlockDir, "oldVid12345");
      const orphanStageDir = path.join(legacyFlockDir, "crashedVid1", ".stage-999999-1-1");
      fs.mkdirSync(warmVidDir, { recursive: true });
      fs.mkdirSync(expiredVidDir, { recursive: true });
      fs.mkdirSync(orphanStageDir, { recursive: true });
      fs.writeFileSync(path.join(legacyFlockDir, ".steadytube.flock"), "");

      const warmMedia = path.join(warmVidDir, "137.mp4");
      fs.writeFileSync(warmMedia, new Uint8Array(256).fill(1));
      fs.writeFileSync(`${warmMedia}.meta.json`, JSON.stringify({ formatId: "137", mimeType: "video/mp4" }));
      const expiredMedia = path.join(expiredVidDir, "140.m4a");
      fs.writeFileSync(expiredMedia, new Uint8Array(128).fill(2));
      fs.writeFileSync(`${expiredMedia}.meta.json`, JSON.stringify({ formatId: "140", mimeType: "audio/mp4" }));
      fs.utimesSync(expiredMedia, oldTime, oldTime);
      fs.writeFileSync(path.join(orphanStageDir, "media.mp4-Frag1"), new Uint8Array(64));

      // With deferScan: true, constructor verifies ownership without writing marker until initialize() acquires lock
      const legacyStore = new EphemeralStore(legacyFlockDir, 50_000, 60_000, undefined, { deferScan: true });
      expect(fs.existsSync(path.join(legacyFlockDir, ".steadytube.cache-v1"))).toBe(false);
      legacyStore.initialize();
      expect(fs.existsSync(path.join(legacyFlockDir, ".steadytube.cache-v1"))).toBe(true);
      expect(legacyStore.get("dQw4w9WgXcQ", "137")?.filePath).toBe(fs.realpathSync(warmMedia));
      expect(fs.existsSync(expiredMedia)).toBe(false);
      expect(fs.existsSync(expiredVidDir)).toBe(false);
      expect(fs.existsSync(orphanStageDir)).toBe(false);
      legacyStore.close();

      // 3) Existing cache dir with only rss-families.json (no .steadytube.flock or .steadytube.cache-v1)
      const legacyRssDir = path.join(tmpDir, "legacy-rss");
      fs.mkdirSync(legacyRssDir, { recursive: true });
      const rssPath = path.join(legacyRssDir, "rss-families.json");
      fs.writeFileSync(
        rssPath,
        JSON.stringify({ version: 1, families: { UULF: [{ id: "UULFaaaaaaaaaa", requestedAt: Date.now() }] } }),
      );
      const rssStore = new EphemeralStore(legacyRssDir, 50_000, 60_000);
      expect(fs.existsSync(path.join(legacyRssDir, ".steadytube.cache-v1"))).toBe(true);
      expect(fs.existsSync(rssPath)).toBe(true);
      rssStore.close();

      // 4) Inside an owned cache dir, non-media files, hidden files, and hidden empty dirs are ignored
      const ownedDir = path.join(tmpDir, "owned-nonmedia");
      new EphemeralStore(ownedDir, 50_000, 60_000).close();
      const subDir = path.join(ownedDir, "vid1");
      const hiddenEmptyDir = path.join(ownedDir, ".hidden-empty");
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(hiddenEmptyDir, { recursive: true });
      const nonMediaFile = path.join(subDir, "notes.txt");
      const hiddenFile = path.join(subDir, ".DS_Store");
      const customWithMeta = path.join(subDir, "custom.bin");
      fs.writeFileSync(nonMediaFile, "do not delete");
      fs.writeFileSync(hiddenFile, "finder");
      fs.writeFileSync(customWithMeta, new Uint8Array(64));
      fs.writeFileSync(`${customWithMeta}.meta.json`, JSON.stringify({ formatId: "custom", mimeType: "video/mp4" }));
      fs.utimesSync(nonMediaFile, oldTime, oldTime);
      fs.utimesSync(hiddenFile, oldTime, oldTime);
      fs.utimesSync(customWithMeta, oldTime, oldTime);

      const ownedStore = new EphemeralStore(ownedDir, 50_000, 60_000);
      expect(fs.existsSync(nonMediaFile)).toBe(true);
      expect(fs.existsSync(hiddenFile)).toBe(true);
      expect(fs.existsSync(hiddenEmptyDir)).toBe(true);
      expect(ownedStore.get("vid1", "notes")).toBeNull();
      expect(fs.existsSync(customWithMeta)).toBe(false);
      ownedStore.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("refuses lock takeover, marker write, and cleanup if cacheDir symlink is redirected after construction", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-symlink-swap-"));
    try {
      const oldTime = new Date(Date.now() - 2 * 3600_000);
      const realCache = path.join(tmpDir, "real-cache");
      const otherData = path.join(tmpDir, "other-data");
      const cacheLink = path.join(tmpDir, "cache-link");

      fs.mkdirSync(realCache, { recursive: true });
      fs.mkdirSync(path.join(otherData, "movies"), { recursive: true });
      fs.mkdirSync(path.join(otherData, "downloads"), { recursive: true });
      const victimMovie = path.join(otherData, "movies", "vacation.mp4");
      const victimTmp = path.join(otherData, "downloads", "draft.tmp");
      fs.writeFileSync(victimMovie, "keep this movie");
      fs.writeFileSync(victimTmp, "keep this temp");
      fs.utimesSync(victimMovie, oldTime, oldTime);

      fs.symlinkSync(realCache, cacheLink);

      // Start primary and standby (plus a deferScan store) against the validated symlink
      const primary = new EphemeralStore(cacheLink, 10_000, 60_000);
      const standby = new EphemeralStore(cacheLink, 10_000, 60_000);
      const deferred = new EphemeralStore(cacheLink, 10_000, 60_000, undefined, { deferScan: true });
      expect(primary.hasExclusiveLock()).toBe(true);
      expect(standby.hasExclusiveLock()).toBe(false);

      // Paths returned to workers are rooted in the validated physical directory, not through the symlink
      const workerPath = primary.getPathFor("vid1", "137", "mp4");
      expect(workerPath.startsWith(fs.realpathSync(realCache) + path.sep)).toBe(true);
      fs.writeFileSync(workerPath, "real cached bytes");
      const entry = primary.register("vid1", "137", workerPath, "video/mp4");

      // Also create a same-name file inside the replacement directory to verify active owner cannot serve/register it
      fs.mkdirSync(path.join(otherData, "vid1"), { recursive: true });
      const otherSameName = path.join(otherData, "vid1", "137.mp4");
      fs.writeFileSync(otherSameName, "secret replacement file");

      // Redirect the symlink WHILE primary is still the active owner
      fs.unlinkSync(cacheLink);
      fs.symlinkSync(otherData, cacheLink);

      expect(primary.hasExclusiveLock()).toBe(false);
      expect(primary.reserveBytes("vid2:137", 100)).toBe(false);
      expect(primary.getAvailableBudgetFor("vid2:137")).toBe(0);
      expect(primary.get("vid1", "137")).toBeNull();
      expect(() => primary.register("vid1", "137", workerPath, "video/mp4")).toThrow(/replaced base directory/);
      expect(() => primary.getPathFor("vid2", "137", "mp4")).toThrow(/replaced base directory/);
      const blockedServe = primary.serveFile(entry, new Request("http://127.0.0.1/videoplayback"));
      expect(blockedServe.status).toBe(503);

      // Now close primary; standby takeover and deferred init must also refuse the replacement directory
      primary.close();

      expect(standby.reserveBytes("vid1:137", 100)).toBe(false);
      expect(standby.hasExclusiveLock()).toBe(false);
      expect(standby.cleanup()).toEqual({ removedCount: 0, freedBytes: 0 });
      expect(() => standby.getPathFor("vid1", "137", "mp4")).toThrow(/replaced base directory/);

      deferred.initialize();
      expect(deferred.hasExclusiveLock()).toBe(false);

      // Replacement directory must remain completely untouched
      expect(fs.readFileSync(victimMovie, "utf8")).toBe("keep this movie");
      expect(fs.readFileSync(victimTmp, "utf8")).toBe("keep this temp");
      expect(fs.readFileSync(otherSameName, "utf8")).toBe("secret replacement file");
      expect(fs.existsSync(`${otherSameName}.meta.json`)).toBe(false);
      expect(fs.existsSync(path.join(otherData, ".steadytube.cache-v1"))).toBe(false);
      expect(fs.existsSync(path.join(otherData, ".steadytube.flock"))).toBe(false);
      expect(fs.existsSync(path.join(otherData, ".steadytube.lock"))).toBe(false);

      standby.close();
      deferred.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("refuses shared directory with leftover .steadytube.flock alongside personal media or unrelated files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-shared-flock-"));
    try {
      const oldTime = new Date(Date.now() - 2 * 3600_000);

      // Case 1: Shared folder with .steadytube.flock + expired personal MP4 (no .meta.json) + unrelated .tmp
      const sharedMediaDir = path.join(tmpDir, "shared-media");
      fs.mkdirSync(path.join(sharedMediaDir, "movies"), { recursive: true });
      fs.mkdirSync(path.join(sharedMediaDir, "work"), { recursive: true });
      fs.writeFileSync(path.join(sharedMediaDir, ".steadytube.flock"), "");
      const personalMp4 = path.join(sharedMediaDir, "movies", "vacation.mp4");
      const unrelatedTmp = path.join(sharedMediaDir, "work", "draft.tmp");
      fs.writeFileSync(personalMp4, "personal movie");
      fs.writeFileSync(unrelatedTmp, "user temp");
      fs.utimesSync(personalMp4, oldTime, oldTime);

      expect(() => new EphemeralStore(sharedMediaDir, 10_000, 60_000)).toThrow(
        /Refusing to use non-empty cache directory/,
      );
      expect(fs.readFileSync(personalMp4, "utf8")).toBe("personal movie");
      expect(fs.readFileSync(unrelatedTmp, "utf8")).toBe("user temp");
      expect(fs.existsSync(path.join(sharedMediaDir, ".steadytube.cache-v1"))).toBe(false);

      // Case 2: Shared folder with .steadytube.flock + valid SteadyTube entry + unrelated root file
      const mixedRootDir = path.join(tmpDir, "mixed-root");
      const vidDir = path.join(mixedRootDir, "dQw4w9WgXcQ");
      fs.mkdirSync(vidDir, { recursive: true });
      fs.writeFileSync(path.join(mixedRootDir, ".steadytube.flock"), "");
      fs.writeFileSync(path.join(mixedRootDir, "README.md"), "user repo");
      const mediaPath = path.join(vidDir, "137.mp4");
      fs.writeFileSync(mediaPath, new Uint8Array(64));
      fs.writeFileSync(`${mediaPath}.meta.json`, JSON.stringify({ formatId: "137", mimeType: "video/mp4" }));
      fs.utimesSync(mediaPath, oldTime, oldTime);

      expect(() => new EphemeralStore(mixedRootDir, 10_000, 60_000)).toThrow(
        /Refusing to use non-empty cache directory/,
      );
      expect(fs.existsSync(mediaPath)).toBe(true);
      expect(fs.existsSync(path.join(mixedRootDir, ".steadytube.cache-v1"))).toBe(false);

      // Case 3: Shared folder with .steadytube.flock + empty user folder must not adopt or prune it
      const emptyFolderDir = path.join(tmpDir, "shared-empty-sub");
      const userEmptySub = path.join(emptyFolderDir, "projects");
      fs.mkdirSync(userEmptySub, { recursive: true });
      fs.writeFileSync(path.join(emptyFolderDir, ".steadytube.flock"), "");

      expect(() => new EphemeralStore(emptyFolderDir, 10_000, 60_000)).toThrow(
        /Refusing to use non-empty cache directory/,
      );
      expect(fs.existsSync(userEmptySub)).toBe(true);

      // Case 4: Leftover flock + .stage-<digits>-* containing unrelated files or nested dirs must NOT be deleted
      const badStageDir = path.join(tmpDir, "shared-bad-stage");
      const stageWithUserData = path.join(badStageDir, "vid1", ".stage-12345-1700000000-1");
      fs.mkdirSync(stageWithUserData, { recursive: true });
      fs.writeFileSync(path.join(badStageDir, ".steadytube.flock"), "");
      const userFileInStage = path.join(stageWithUserData, "important.txt");
      fs.writeFileSync(userFileInStage, "do not rm -rf");

      expect(() => new EphemeralStore(badStageDir, 10_000, 60_000)).toThrow(
        /Refusing to use non-empty cache directory/,
      );
      expect(fs.readFileSync(userFileInStage, "utf8")).toBe("do not rm -rf");

      // Case 5: Leftover flock + generic .meta.json (missing formatId or extra unknown keys) must NOT adopt or delete
      const genericMetaDir = path.join(tmpDir, "shared-generic-meta");
      const mediaSub = path.join(genericMetaDir, "movies");
      fs.mkdirSync(mediaSub, { recursive: true });
      fs.writeFileSync(path.join(genericMetaDir, ".steadytube.flock"), "");
      const clipPath = path.join(mediaSub, "clip.mp4");
      fs.writeFileSync(clipPath, "personal clip");
      fs.writeFileSync(`${clipPath}.meta.json`, JSON.stringify({ mimeType: "video/mp4" }));
      fs.utimesSync(clipPath, oldTime, oldTime);

      expect(() => new EphemeralStore(genericMetaDir, 10_000, 60_000)).toThrow(
        /Refusing to use non-empty cache directory/,
      );
      expect(fs.readFileSync(clipPath, "utf8")).toBe("personal clip");

      // Extra unknown keys in .meta.json must also be rejected
      fs.writeFileSync(
        `${clipPath}.meta.json`,
        JSON.stringify({ formatId: "137", mimeType: "video/mp4", cameraModel: "Sony" }),
      );
      expect(() => new EphemeralStore(genericMetaDir, 10_000, 60_000)).toThrow(
        /Refusing to use non-empty cache directory/,
      );
      expect(fs.readFileSync(clipPath, "utf8")).toBe("personal clip");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("revalidates unmarked legacy cacheDir under lock on takeover and aborts if foreign files or invalid marker appear", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-takeover-reval-"));
    try {
      const oldTime = new Date(Date.now() - 2 * 3600_000);

      // Case 1: Deferred init on a valid legacy dir where a foreign file is added before initialize() acquires lock
      const dirForeign = path.join(tmpDir, "legacy-foreign-race");
      fs.mkdirSync(dirForeign, { recursive: true });
      fs.writeFileSync(path.join(dirForeign, ".steadytube.flock"), "");

      const deferred1 = new EphemeralStore(dirForeign, 10_000, 60_000, undefined, { deferScan: true });

      // Foreign file + expired personal video appear before lock acquisition
      fs.mkdirSync(path.join(dirForeign, "movies"), { recursive: true });
      const personalMp4 = path.join(dirForeign, "movies", "vacation.mp4");
      fs.writeFileSync(personalMp4, "personal video");
      fs.utimesSync(personalMp4, oldTime, oldTime);

      deferred1.initialize();
      expect(deferred1.hasExclusiveLock()).toBe(false);
      expect(deferred1.reserveBytes("vid1:137", 100)).toBe(false);
      expect(fs.readFileSync(personalMp4, "utf8")).toBe("personal video");
      expect(fs.existsSync(path.join(dirForeign, ".steadytube.cache-v1"))).toBe(false);
      expect(fs.existsSync(path.join(dirForeign, ".steadytube.lock"))).toBe(false);
      deferred1.close();

      // Case 2: Invalid marker appears while waiting for lock takeover -> marker publication fails and lock is released
      const dirBadMarker = path.join(tmpDir, "legacy-invalid-marker-race");
      fs.mkdirSync(dirBadMarker, { recursive: true });
      fs.writeFileSync(path.join(dirBadMarker, ".steadytube.flock"), "");
      const vidDir = path.join(dirBadMarker, "dQw4w9WgXcQ");
      fs.mkdirSync(vidDir, { recursive: true });
      const expiredMedia = path.join(vidDir, "137.mp4");
      fs.writeFileSync(expiredMedia, "existing bytes");
      fs.writeFileSync(`${expiredMedia}.meta.json`, JSON.stringify({ formatId: "137", mimeType: "video/mp4" }));
      fs.utimesSync(expiredMedia, oldTime, oldTime);

      const deferred2 = new EphemeralStore(dirBadMarker, 10_000, 60_000, undefined, { deferScan: true });

      // An invalid non-empty marker appears before lock acquisition
      const invalidMarker = path.join(dirBadMarker, ".steadytube.cache-v1");
      fs.writeFileSync(invalidMarker, "not-valid-v1");

      deferred2.initialize();
      expect(deferred2.hasExclusiveLock()).toBe(false);
      expect(deferred2.cleanup()).toEqual({ removedCount: 0, freedBytes: 0 });
      expect(fs.readFileSync(invalidMarker, "utf8")).toBe("not-valid-v1");
      expect(fs.readFileSync(expiredMedia, "utf8")).toBe("existing bytes");
      expect(fs.existsSync(path.join(dirBadMarker, ".steadytube.lock"))).toBe(false);
      deferred2.close();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
