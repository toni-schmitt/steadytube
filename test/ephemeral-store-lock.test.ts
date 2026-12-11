import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import * as osFlock from "../src/cache/os-flock.ts";
import { noopLogger } from "../src/logger.ts";
import { spawnLockHolder } from "./helpers/lock-holder.ts";

// Root ignores directory permissions, so the chmod-based tests cannot make an unlink or a listing fail.
const isRoot = process.getuid?.() === 0;

const refusal = (dir: string) => `Could not lock cache directory "${dir}"`;

describe("EphemeralStore cache directory scan, lock and ownership", () => {
  test("scanExistingFiles removes orphaned .stage-* dirs and -FragN sidecars on startup", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-stage-scan-"));
    let store: EphemeralStore | undefined;
    try {
      new EphemeralStore(tmpDir, 10_000, 60_000).close();
      const vidDir = path.join(tmpDir, "vidStage1");
      const stageDir = path.join(vidDir, ".stage-99999999-456-1");
      fs.mkdirSync(stageDir, { recursive: true });
      fs.writeFileSync(path.join(stageDir, "media.mp4-Frag1"), new Uint8Array(500));
      fs.writeFileSync(path.join(vidDir, "137.mp4-Frag2"), new Uint8Array(500));

      store = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(fs.existsSync(stageDir)).toBe(false);
      expect(fs.existsSync(path.join(vidDir, "137.mp4-Frag2"))).toBe(false);
      expect(store.getStats().fileCount).toBe(0);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("startup scan keeps the staging directory of another live process while it owns the lock", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-foreign-stage-"));
    // A child stands in for the foreign owner: the parent PID is 0 when the tests run as PID 1 in a container
    const owner = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"]);
    let store: EphemeralStore | undefined;
    try {
      new EphemeralStore(tmpDir, 10_000, 60_000).close();
      const liveStageDir = path.join(tmpDir, "vidForeign", `.stage-${owner.pid}-1-1`);
      // Above the PID range of Linux and macOS, so no live process can own it
      const deadStageDir = path.join(tmpDir, "vidForeign", ".stage-99999999-1-1");
      for (const stageDir of [liveStageDir, deadStageDir]) {
        fs.mkdirSync(stageDir, { recursive: true });
        fs.writeFileSync(path.join(stageDir, "media.mp4"), new Uint8Array(500));
      }

      store = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(store.hasExclusiveLock()).toBe(true);
      expect(fs.existsSync(path.join(liveStageDir, "media.mp4"))).toBe(true);
      expect(fs.existsSync(deadStageDir)).toBe(false);
    } finally {
      store?.close();
      owner.kill();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a second store on a locked cacheDir is refused and leaves the owner's files alone", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-lock-"));
    let store1: EphemeralStore | undefined;
    let store3: EphemeralStore | undefined;
    try {
      store1 = new EphemeralStore(tmpDir, 10_000, 60_000);
      const liveStage = path.join(tmpDir, "vidLive", ".stage-live-fixture");
      fs.mkdirSync(liveStage, { recursive: true });
      fs.writeFileSync(path.join(liveStage, "media.mp4"), new Uint8Array(128));
      const p1 = store1.getPathFor("vidLive", "137", "mp4");
      fs.writeFileSync(p1, new Uint8Array(6000).fill(1));
      store1.register("vidLive", "137", p1, "video/mp4");

      // A tiny cap and a 1 ms TTL would evict the owner's file if the second store scanned the directory.
      expect(() => new EphemeralStore(tmpDir, 1000, 1)).toThrow(refusal(tmpDir));
      expect(fs.existsSync(liveStage)).toBe(true);
      expect(fs.existsSync(p1)).toBe(true);
      expect(store1.hasExclusiveLock()).toBe(true);

      // After store1 closes and releases the lock, a new store cleans orphaned staging dirs
      store1.close();
      store3 = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(store3.hasExclusiveLock()).toBe(true);
      expect(fs.existsSync(liveStage)).toBe(false);
    } finally {
      store3?.close();
      store1?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("beginShutdown blocks new reservations but keeps the lock until close()", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-shutdown-lock-"));
    let store: EphemeralStore | undefined;
    let fresh: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 2000, 60_000);
      expect(store.hasExclusiveLock()).toBe(true);

      store.beginShutdown();
      expect(store.isClosed()).toBe(true);
      expect(store.hasExclusiveLock()).toBe(false);
      expect(store.reserveBytes("vidAfterClose:137", 100)).toBe(false);
      expect(store.getAvailableBudgetFor("vidAfterClose:137")).toBe(0);
      // The lock stays held while disk jobs drain, so another store cannot clean their staging files yet
      expect(() => new EphemeralStore(tmpDir, 2000, 60_000)).toThrow(refusal(tmpDir));

      store.close();
      fresh = new EphemeralStore(tmpDir, 2000, 60_000);
      expect(fresh.hasExclusiveLock()).toBe(true);
    } finally {
      fresh?.close();
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a store in another process keeps this process out until it exits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-lock-process-"));
    const holder = await spawnLockHolder(tmpDir, 60_000);
    let store: EphemeralStore | undefined;
    try {
      expect(() => new EphemeralStore(tmpDir, 10_000, 60_000)).toThrow(refusal(tmpDir));
      const waiting = new EphemeralStore(tmpDir, 10_000, 60_000, undefined, { deferScan: true });
      try {
        const startedAt = Date.now();
        expect(() => waiting.acquireLock(300)).toThrow(refusal(tmpDir));
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(300);
      } finally {
        waiting.close();
      }

      holder.kill();
      await holder.exited;
      store = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(store.hasExclusiveLock()).toBe(true);
    } finally {
      store?.close();
      holder.kill();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("acquireLock waits for an exiting owner, as a restart does while the old process drains", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-lock-restart-"));
    const holder = await spawnLockHolder(tmpDir, 300);
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 10_000, 60_000, undefined, { deferScan: true });
      store.acquireLock(5_000);
      expect(store.hasExclusiveLock()).toBe(true);
      store.initialize();
    } finally {
      store?.close();
      holder.kill();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("refuses the cache directory where flock cannot be loaded, without a fallback lock", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-lock-no-flock-"));
    const flock = spyOn(osFlock, "tryOsFlockExNb").mockReturnValue(null);
    try {
      expect(() => new EphemeralStore(tmpDir, 10_000, 60_000)).toThrow(`${refusal(tmpDir)}: flock is not available`);
      expect(fs.existsSync(path.join(tmpDir, ".steadytube.lock"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".steadytube.lock.guard"))).toBe(false);
    } finally {
      flock.mockRestore();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("stale lockfile reclamation rejects live PIDs and takes over dead PIDs cleanly via atomic link", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-lock-stale-"));
    let store: EphemeralStore | undefined;
    try {
      new EphemeralStore(tmpDir, 10_000, 60_000).close();
      const lockPath = path.join(tmpDir, ".steadytube.lock");
      // Write a dead-PID lockfile (PID 99999999 is non-existent)
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, lockId: "dead-owner", ts: 1 }));
      store = new EphemeralStore(tmpDir, 10_000, 60_000);
      expect(store.hasExclusiveLock()).toBe(true);
      const lockBody = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid: number; lockId: string };
      expect(lockBody.pid).toBe(process.pid);
      expect(lockBody.lockId).not.toBe("dead-owner");
      store.close();
      expect(fs.existsSync(lockPath)).toBe(false);
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test.skipIf(isRoot)("failed unlink keeps disk bytes accounted until subsequent cleanup removes the file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-unlink-fail-"));
    let store: EphemeralStore | undefined;
    try {
      store = new EphemeralStore(tmpDir, 2000, 60_000);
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
    } finally {
      store?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an unusable lock file is reported as a lock failure on the cache directory", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-lock-unusable-"));
    try {
      new EphemeralStore(tmpDir, 10_000, 60_000).close();
      const flockPath = path.join(tmpDir, ".steadytube.flock");
      fs.rmSync(flockPath);
      fs.mkdirSync(flockPath);

      expect(() => new EphemeralStore(tmpDir, 10_000, 60_000)).toThrow(`${refusal(tmpDir)}: EISDIR`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a second store in the same process is refused while the owner is open, even with a forged dead-PID lockfile", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-flock-theft-"));
    let store1: EphemeralStore | undefined;
    let store3: EphemeralStore | undefined;
    try {
      const lockDir = path.join(tmpDir, "lock-flock");
      store1 = new EphemeralStore(lockDir, 10_000, 60_000);
      expect(store1.hasExclusiveLock()).toBe(true);
      const lockPath = path.join(lockDir, ".steadytube.lock");
      fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, lockId: "forged-dead", ts: 1 }));
      expect(() => new EphemeralStore(lockDir, 10_000, 60_000)).toThrow(refusal(lockDir));
      store1.close();
      // Once store1 closes, store3 acquires immediately
      store3 = new EphemeralStore(lockDir, 10_000, 60_000);
      expect(store3.hasExclusiveLock()).toBe(true);
    } finally {
      store3?.close();
      store1?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test.skipIf(isRoot)("failed eviction unlink inside reserveBytes stays budgeted until cleanup removes the file", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-evict-unlink-fail-"));
    let storeEvict: EphemeralStore | undefined;
    try {
      // reserveBytes() re-reads retired bytes AFTER cleanup() fails to unlink an unpinned entry
      const evictDir = path.join(tmpDir, "evict-fail");
      storeEvict = new EphemeralStore(evictDir, 2000, 60_000);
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
    } finally {
      storeEvict?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test.skipIf(isRoot)("failed startup unlink of an expired file stays budgeted until cleanup removes it", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-startup-unlink-fail-"));
    let storeStartup: EphemeralStore | null = null;
    try {
      // Failed startup unlink of an expired file stays accounted in totalBytes & blocks over-budget reserveBytes
      const startupDir = path.join(tmpDir, "startup-unlink-fail");
      new EphemeralStore(startupDir, 2000, 60_000).close();
      const expiredVidDir = path.join(startupDir, "vidExpired");
      fs.mkdirSync(expiredVidDir, { recursive: true });
      const expiredPath = path.join(expiredVidDir, "137.mp4");
      fs.writeFileSync(expiredPath, new Uint8Array(1200).fill(4));
      const oldTime = new Date(Date.now() - 3600_000);
      fs.utimesSync(expiredPath, oldTime, oldTime);
      fs.chmodSync(expiredVidDir, 0o555);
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
    } finally {
      storeStartup?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test.skipIf(isRoot)("startup scan skips an unreadable video directory and still scans the others", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-unreadable-dir-"));
    const unreadableDir = path.join(tmpDir, "vidLocked");
    let store: EphemeralStore | undefined;
    try {
      new EphemeralStore(tmpDir, 10_000, 60_000).close();
      for (const videoId of ["vidA", "vidLocked", "vidZ"]) {
        fs.mkdirSync(path.join(tmpDir, videoId));
        fs.writeFileSync(path.join(tmpDir, videoId, "137.mp4"), new Uint8Array(100));
      }
      const emptyDir = path.join(tmpDir, "vidEmpty");
      fs.mkdirSync(emptyDir);
      fs.chmodSync(unreadableDir, 0o000);

      const warnings: string[] = [];
      const logger = { ...noopLogger, warn: (msg: string) => warnings.push(msg) };
      store = new EphemeralStore(tmpDir, 10_000, 60_000, logger);
      expect(store.get("vidA", "137")).not.toBeNull();
      expect(store.get("vidZ", "137")).not.toBeNull();
      expect(store.getStats().fileCount).toBe(2);
      // The cleanup after a completed scan prunes empty video directories, whatever the listing order.
      expect(fs.existsSync(emptyDir)).toBe(false);
      expect(warnings).toContain("Skipping unreadable cache directory");
    } finally {
      store?.close();
      fs.chmodSync(unreadableDir, 0o755);
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("legacy WebM files without a sidecar mimeType infer audio/webm for audio formats", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-legacy-webm-mime-"));
    let storeMime: EphemeralStore | undefined;
    try {
      // Legacy .webm files without sidecar mimeType infer audio/webm for audio itags / tier3-a-*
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
      fs.writeFileSync(path.join(vDir, "251-drc.webm"), new Uint8Array(100));
      fs.writeFileSync(path.join(vDir, "2510.webm"), new Uint8Array(100));

      storeMime = new EphemeralStore(mimeDir, 50_000, 60_000);
      expect(storeMime.get("vidLegacy", "251")?.mimeType).toBe("audio/webm");
      expect(storeMime.get("vidLegacy", "tier3-a-251")?.mimeType).toBe("audio/webm");
      expect(storeMime.get("vidLegacy", "248")?.mimeType).toBe("video/webm");
      // Only the whole leading number counts as the itag
      expect(storeMime.get("vidLegacy", "251-drc")?.mimeType).toBe("audio/webm");
      expect(storeMime.get("vidLegacy", "2510")?.mimeType).toBe("video/webm");
    } finally {
      storeMime?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("explicit cacheDir refuses non-empty unmarked directory without deleting or creating any files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-unowned-"));
    try {
      const oldTime = new Date(Date.now() - 2 * 3600_000);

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

      const expectedError = new RegExp(
        `${path.resolve(tmpDir).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*STEADYTUBE_CACHE_DIR.*empty directory`,
      );
      expect(() => new EphemeralStore(tmpDir, 100, 60_000)).toThrow(expectedError);
      expect(() => new EphemeralStore(tmpDir, 100, 60_000, undefined, { deferScan: true })).toThrow(expectedError);

      // Every existing file and empty subdirectory remains untouched
      expect(fs.readFileSync(oldDoc, "utf8")).toBe("important tax notes");
      expect(fs.readFileSync(partFile, "utf8")).toBe("in-progress browser download");
      expect(fs.readFileSync(tmpFile, "utf8")).toBe("scratch work");
      expect(fs.readFileSync(ytdlFile, "utf8")).toBe("user ytdl state");
      expect(fs.readFileSync(fragFile, "utf8")).toBe("fragment data");
      expect(fs.readFileSync(dashFile, "utf8")).toBe("user dash render");
      expect(fs.readFileSync(oldMovie, "utf8")).toBe("home movie");
      expect(fs.readFileSync(freshNote, "utf8")).toBe("x".repeat(500));
      expect(fs.existsSync(emptySubdir)).toBe(true);

      // No marker or lockfiles are created
      expect(fs.existsSync(path.join(tmpDir, ".steadytube.cache-v1"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".steadytube.flock"))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, ".steadytube.lock"))).toBe(false);

      // Leftover .steadytube.flock or invalid/symlink marker still does not authorize an explicit unmarked cacheDir
      const flockOnlyDir = path.join(tmpDir, "explicit-with-flock");
      fs.mkdirSync(flockOnlyDir, { recursive: true });
      fs.writeFileSync(path.join(flockOnlyDir, ".steadytube.flock"), "");
      expect(() => new EphemeralStore(flockOnlyDir, 10_000, 60_000)).toThrow(/STEADYTUBE_CACHE_DIR/);

      const badMarkerDir = path.join(tmpDir, "bad-marker");
      fs.mkdirSync(badMarkerDir, { recursive: true });
      fs.writeFileSync(path.join(badMarkerDir, ".steadytube.cache-v1"), "non-empty");
      expect(() => new EphemeralStore(badMarkerDir, 10_000, 60_000)).toThrow(/STEADYTUBE_CACHE_DIR/);

      const validMarkedDir = path.join(tmpDir, "valid-marked");
      new EphemeralStore(validMarkedDir, 10_000, 60_000).close();
      const symlinkMarkerDir = path.join(tmpDir, "symlink-marker");
      fs.mkdirSync(symlinkMarkerDir, { recursive: true });
      fs.symlinkSync(
        path.join(validMarkedDir, ".steadytube.cache-v1"),
        path.join(symlinkMarkerDir, ".steadytube.cache-v1"),
      );
      expect(() => new EphemeralStore(symlinkMarkerDir, 10_000, 60_000)).toThrow(/STEADYTUBE_CACHE_DIR/);

      const regularFile = path.join(tmpDir, "not-a-dir");
      fs.writeFileSync(regularFile, "file");
      expect(() => new EphemeralStore(regularFile, 10_000, 60_000)).toThrow(/not a directory.*STEADYTUBE_CACHE_DIR/);
      expect(() => new EphemeralStore(path.join(regularFile, "nested"), 10_000, 60_000)).toThrow(
        /not a directory.*STEADYTUBE_CACHE_DIR/,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("marks missing/empty explicit cacheDirs, adopts unmarked default cacheDirs, and ignores non-media files", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-ownership-rules-"));
    let freshStore: EphemeralStore | undefined;
    let reopened: EphemeralStore | undefined;
    let dsStore: EphemeralStore | undefined;
    let defaultStore: EphemeralStore | undefined;
    let ownedStore: EphemeralStore | undefined;
    try {
      const oldTime = new Date(Date.now() - 2 * 3600_000);

      // 1) Missing explicit dir is created and marked, then accepted on restart
      const freshDir = path.join(tmpDir, "brand-new", "cache");
      freshStore = new EphemeralStore(freshDir, 10_000, 60_000);
      expect(fs.existsSync(path.join(freshDir, ".steadytube.cache-v1"))).toBe(true);
      expect(fs.statSync(path.join(freshDir, ".steadytube.cache-v1")).size).toBe(0);
      freshStore.close();

      reopened = new EphemeralStore(freshDir, 10_000, 60_000);
      expect(reopened.hasExclusiveLock()).toBe(true);
      reopened.close();

      // 2) Empty (or .DS_Store-only) explicit dir is claimed and marked
      const dsStoreDir = path.join(tmpDir, "ds-store-only");
      fs.mkdirSync(dsStoreDir, { recursive: true });
      fs.writeFileSync(path.join(dsStoreDir, ".DS_Store"), "finder");
      dsStore = new EphemeralStore(dsStoreDir, 10_000, 60_000);
      expect(fs.existsSync(path.join(dsStoreDir, ".steadytube.cache-v1"))).toBe(true);
      expect(fs.existsSync(path.join(dsStoreDir, ".DS_Store"))).toBe(true);
      dsStore.close();

      // 3) Default cacheDir (adoptUnmarked: true) always adopts an existing unmarked cache and writes the marker
      const defaultDir = path.join(tmpDir, "default-legacy");
      const warmVidDir = path.join(defaultDir, "dQw4w9WgXcQ");
      const expiredVidDir = path.join(defaultDir, "oldVid12345");
      const orphanStageDir = path.join(defaultDir, "crashedVid1", ".stage-99999999-1-1");
      fs.mkdirSync(warmVidDir, { recursive: true });
      fs.mkdirSync(expiredVidDir, { recursive: true });
      fs.mkdirSync(orphanStageDir, { recursive: true });

      const warmMedia = path.join(warmVidDir, "137.mp4");
      fs.writeFileSync(warmMedia, new Uint8Array(256).fill(1));
      const expiredMedia = path.join(expiredVidDir, "140.m4a");
      fs.writeFileSync(expiredMedia, new Uint8Array(128).fill(2));
      fs.utimesSync(expiredMedia, oldTime, oldTime);
      fs.writeFileSync(path.join(orphanStageDir, "media.mp4-Frag1"), new Uint8Array(64));

      defaultStore = new EphemeralStore(defaultDir, 50_000, 60_000, undefined, {
        deferScan: true,
        adoptUnmarked: true,
      });
      expect(fs.existsSync(path.join(defaultDir, ".steadytube.cache-v1"))).toBe(false);
      defaultStore.initialize();
      expect(fs.existsSync(path.join(defaultDir, ".steadytube.cache-v1"))).toBe(true);
      expect(defaultStore.get("dQw4w9WgXcQ", "137")?.filePath).toBe(warmMedia);
      expect(fs.existsSync(expiredMedia)).toBe(false);
      expect(fs.existsSync(expiredVidDir)).toBe(false);
      expect(fs.existsSync(orphanStageDir)).toBe(false);
      defaultStore.close();

      // 4) Inside an owned cacheDir, non-media files, hidden files, and hidden empty dirs are ignored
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

      ownedStore = new EphemeralStore(ownedDir, 50_000, 60_000);
      expect(fs.existsSync(nonMediaFile)).toBe(true);
      expect(fs.existsSync(hiddenFile)).toBe(true);
      expect(fs.existsSync(hiddenEmptyDir)).toBe(true);
      expect(ownedStore.get("vid1", "notes")).toBeNull();
      expect(fs.existsSync(customWithMeta)).toBe(false);
    } finally {
      ownedStore?.close();
      defaultStore?.close();
      dsStore?.close();
      reopened?.close();
      freshStore?.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
