import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore, parseHttpRangeHeader } from "../src/cache/ephemeral-store.ts";
import { getMetaSidecarPath } from "../src/cache/meta-sidecar.ts";
import { noopLogger } from "../src/logger.ts";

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
      try {
        expect(() => store.getPathFor("../../../etc", "137", "mp4")).toThrow();
        expect(() => store.getPathFor("..", "137", "mp4")).toThrow();
        const safe = store.getPathFor("abc123XYZ99", "140-drc", "m4a");
        expect(safe.startsWith(path.resolve(tmpDir) + path.sep)).toBe(true);
      } finally {
        store.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serves GET/HEAD 206 Partial Content and evicts old unpinned files past size cap", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-ephem-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 2500, 60_000);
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
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("ref-counts concurrent pin() and unpin() calls safely", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-refpin-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 1500, 60_000);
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
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("reserveBytes accounts for concurrent reservations, evicts unpinned entries, and respects pins", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-resv-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 2000, 60_000);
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
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("reserveBytes runs cleanup only when the reservation does not fit", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-resv-fit-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 2000, 60_000);
      const p1 = store.getPathFor("vid1", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(1000));
      store.register("vid1", "137", p1, "video/mp4");
      const cleanupSpy = spyOn(store, "cleanup");

      // 1000 registered + 800 reserved fits in 2000, so a download poll re-reserving it evicts nothing
      expect(store.reserveBytes("vid2:137", 800)).toBe(true);
      expect(store.reserveBytes("vid2:137", 800)).toBe(true);
      expect(cleanupSpy).not.toHaveBeenCalled();
      expect(fs.existsSync(p1)).toBe(true);

      // 1000 registered + 1500 reserved does not fit, so cleanup evicts the unpinned vid1
      expect(store.reserveBytes("vid2:137", 1500)).toBe(true);
      expect(cleanupSpy).toHaveBeenCalledTimes(1);
      expect(fs.existsSync(p1)).toBe(false);
      expect(store.getReservedBytes()).toBe(1500);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("reserveBytes retries a failed unlink even when the reservation fits", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-resv-retry-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 2000, 60_000);
      const p1 = store.getPathFor("vidStuck", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(1200));
      store.register("vidStuck", "137", p1, "video/mp4");
      const unlinkSpy = spyOn(fs, "unlinkSync").mockImplementation(() => {
        throw new Error("EBUSY: resource busy or locked");
      });
      try {
        store.delete("vidStuck", "137");
      } finally {
        unlinkSpy.mockRestore();
      }
      expect(store.getStats().totalBytes).toBe(1200);

      // 1200 stuck + 600 fits; the retry it triggers frees the stuck bytes for the larger poll after it
      expect(store.reserveBytes("vid2:137", 600)).toBe(true);
      expect(fs.existsSync(p1)).toBe(false);
      expect(store.reserveBytes("vid2:137", 1000)).toBe(true);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a failed metadata sidecar write is logged, keeps the entry and removes the previous sidecar", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-sidecar-fail-"));
    let store: EphemeralStore | undefined;
    let restarted: EphemeralStore | undefined;
    try {
      const warnings: string[] = [];
      const logger = { ...noopLogger, warn: (msg: string) => warnings.push(msg) };
      store = new EphemeralStore(tmpDir, 10_000, 60_000, logger);
      const p1 = store.getPathFor("vid1", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(100));
      store.register("vid1", "137", p1, "video/mp4", { rev: "old" });
      expect(fs.existsSync(getMetaSidecarPath(p1))).toBe(true);

      const renameSpy = spyOn(fs, "renameSync").mockImplementation(() => {
        throw new Error("ENOSPC: no space left on device");
      });
      try {
        store.register("vid1", "137", p1, "video/mp4", { rev: "new" });
      } finally {
        renameSpy.mockRestore();
      }
      expect(store.get("vid1", "137")?.meta?.rev).toBe("new");
      expect(warnings).toContain("Failed to write cache metadata sidecar");
      expect(fs.existsSync(getMetaSidecarPath(p1))).toBe(false);
      expect(fs.readdirSync(path.dirname(p1))).toEqual([path.basename(p1)]);
      store.close();

      // After a restart the entry carries no identity instead of the previous file's revision
      restarted = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(restarted.get("vid1", "137")?.meta).toBeUndefined();
    } finally {
      restarted?.close();
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serveFile answers 499 for an aborted request and releases its pin on abort or cancel mid-stream", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-serve-abort-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 10 * 1024 * 1024, 60_000);
      const p1 = store.getPathFor("vidServe", "137", "mp4");
      // Large enough that the body is still open after the first chunk
      fs.writeFileSync(p1, new Uint8Array(4 * 1024 * 1024));
      const entry = store.register("vidServe", "137", p1, "video/mp4");
      const url = "http://127.0.0.1/videoplayback";

      expect(store.serveFile(entry, new Request(url, { signal: AbortSignal.abort() })).status).toBe(499);
      expect(store.isPinned(entry.key)).toBe(false);

      const abort = new AbortController();
      const aborted = store.serveFile(entry, new Request(url, { signal: abort.signal }));
      const reader = aborted.body!.getReader();
      expect((await reader.read()).value!.byteLength).toBeGreaterThan(0);
      expect(store.isPinned(entry.key)).toBe(true);
      abort.abort();
      expect(store.isPinned(entry.key)).toBe(false);
      // A chunk read ahead before the abort may still arrive; then the body fails with the abort
      let drained: unknown = null;
      try {
        while (!(await reader.read()).done) {}
      } catch (err) {
        drained = err;
      }
      expect(drained).toMatchObject({ name: "AbortError" });

      const cancelledReader = store.serveFile(entry, new Request(url)).body!.getReader();
      expect((await cancelledReader.read()).value!.byteLength).toBeGreaterThan(0);
      expect(store.isPinned(entry.key)).toBe(true);
      await cancelledReader.cancel();
      expect(store.isPinned(entry.key)).toBe(false);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("makeKey matches sanitized filenames across restart scan and serveFile pins active streams", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-keynorm-"));
    let store1: EphemeralStore | undefined;
    let store2: EphemeralStore | undefined;
    try {
      store1 = new EphemeralStore(tmpDir, 1500, 60_000);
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
      store2 = new EphemeralStore(tmpDir, 1500, 60_000);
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
    } finally {
      store2?.close();
      store1?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("retires pinned entries on delete without dropping disk accounting or breaking active readers", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-retire-pin-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 200_000, 60_000);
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
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("unpinned different-path register unlinks previous file and refuses re-registering a retired path", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-replace-"));
    try {
      const store = new EphemeralStore(tmpDir, 50_000, 60_000);
      try {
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
      } finally {
        store.close();
      }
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
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 10_000, 60_000);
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
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
