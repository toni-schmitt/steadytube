import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { noopLogger } from "../src/logger.ts";
import { createYtDlpRunner, YtDlpError } from "../src/media/ytdlp.ts";
import {
  startProgressiveDownload,
  type ProgressiveDownloadHandle,
} from "../src/media/ytdlp-progressive.ts";
import { makeTestConfig, YTDLP_CONFIG_OVERRIDES } from "./helpers/app.ts";

// Writes an executable POSIX sh script into `dir` that stands in for yt-dlp: it reads the path
// after -o into $OUT and then runs `body`, which simulates the download by writing there.
function writeStub(dir: string, name: string, body: string): string {
  const scriptPath = path.join(dir, name);
  fs.writeFileSync(
    scriptPath,
    `#!/bin/sh
OUT=""
while [ "$#" -gt 0 ]; do
  if [ "$1" = "-o" ]; then
    OUT="$2"
    shift 2
    continue
  fi
  shift
done
${body}
`,
    { mode: 0o755 },
  );
  return scriptPath;
}

function makeStubConfig(dir: string, body: string) {
  const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
  config.binaries.ytDlp = writeStub(dir, "stub.sh", body);
  config.playback.enableBgutilPot = false;
  return config;
}

describe("yt-dlp download subprocesses", () => {
  test("startProgressiveDownload rejects a waiter instead of waking it when the bytes that would satisfy it exceed maxBytes", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-over-budget-"));
    try {
      const runner = createYtDlpRunner(
        makeStubConfig(tmpRoot, `head -c 1500 /dev/zero > "$OUT"\nexec sleep 5`),
      );
      const handle = await runner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        path.join(tmpRoot, "over-budget.webm"),
        { useAuth: false, mimeType: "video/webm", expectedSize: 1500, maxBytes: 1000 },
      );
      // Registered before the first poll, so the poll that sees all 1500 bytes decides the waiter
      await expect(handle.waitForBytes(1500, undefined, 2_000)).rejects.toMatchObject({
        name: "BudgetExceededError",
      });
      expect(handle.getAvailableBytes()).toBeLessThanOrEqual(1000);
      await expect(handle.done).rejects.toMatchObject({ name: "BudgetExceededError" });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // On a full cache the shared budget has no room beyond the expected size, so each of these
  // oversizes also fails onStagingBytes
  test("startProgressiveDownload fails with SizeMismatchError when a poll sees more bytes than expected", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-over-expected-"));
    try {
      const runner = createYtDlpRunner(
        makeStubConfig(tmpRoot, `head -c 1500 /dev/zero > "$OUT"\nexec sleep 5`),
      );
      const handle = await runner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        path.join(tmpRoot, "over-expected.webm"),
        {
          useAuth: false,
          mimeType: "video/webm",
          expectedSize: 1000,
          maxBytes: 10_000,
          onStagingBytes: (bytes) => bytes <= 1000,
        },
      );
      await expect(handle.done).rejects.toMatchObject({ name: "SizeMismatchError" });
      expect(handle.getStatus()).toBe("failed");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("startProgressiveDownload fails with SizeMismatchError when yt-dlp exits with more bytes than expected", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-long-exit-"));
    try {
      const runner = createYtDlpRunner(makeStubConfig(tmpRoot, `head -c 1500 /dev/zero > "$OUT"`));
      const handle = await runner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        path.join(tmpRoot, "long-exit.webm"),
        {
          useAuth: false,
          mimeType: "video/webm",
          expectedSize: 1000,
          maxBytes: 10_000,
          onStagingBytes: (bytes) => bytes <= 1000,
        },
      );
      await expect(handle.done).rejects.toMatchObject({ name: "SizeMismatchError" });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("startProgressiveDownload reports SizeMismatchError when the file outgrows the expected size within one poll", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-poll-growth-"));
    const realStatSync = fs.statSync;
    let grown = false;
    // The poll measures the staging file twice per tick, once with its own stat and once in the
    // directory scan. Growing the file from 900 to 1500 bytes right after the first measurement
    // that sees 900 forces growth past the expected size between the two, whichever runs first.
    // The test writes the 900 bytes itself before any tick runs, so every tick sees them in both
    // measurements until the spy grows the file.
    const statSpy = spyOn(fs, "statSync").mockImplementation(((filePath: fs.PathLike, ...rest: unknown[]) => {
      const stats = (realStatSync as (...args: unknown[]) => fs.Stats | undefined)(filePath, ...rest);
      if (!grown && String(filePath).startsWith(tmpRoot) && stats?.size === 900) {
        grown = true;
        fs.appendFileSync(String(filePath), new Uint8Array(600));
      }
      return stats;
    }) as typeof fs.statSync);
    let handle: ProgressiveDownloadHandle | undefined;
    try {
      const runner = createYtDlpRunner(makeStubConfig(tmpRoot, "exec sleep 5"));
      handle = await runner.startProgressiveDownload!("dQw4w9WgXcQ", "313", path.join(tmpRoot, "poll-growth.webm"), {
        useAuth: false,
        mimeType: "video/webm",
        expectedSize: 1000,
        maxBytes: 10_000,
        // A full cache: the shared budget has room for the expected size and nothing more.
        onStagingBytes: (bytes) => bytes <= 1000,
      });
      fs.writeFileSync(handle.getReadablePath(), new Uint8Array(900));
      await expect(handle.done).rejects.toMatchObject({ name: "SizeMismatchError" });
      expect(grown).toBe(true);
    } finally {
      statSpy.mockRestore();
      handle?.cancel("Test finished");
      await Promise.race([handle?.done.catch(() => {}), Bun.sleep(500)]);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("startProgressiveDownload fails with SizeMismatchError when yt-dlp exits with fewer bytes than expected", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-short-exit-"));
    try {
      const runner = createYtDlpRunner(makeStubConfig(tmpRoot, `head -c 800 /dev/zero > "$OUT"`));
      const outPath = path.join(tmpRoot, "short-exit.webm");
      const handle = await runner.startProgressiveDownload!("dQw4w9WgXcQ", "313", outPath, {
        useAuth: false,
        mimeType: "video/webm",
        expectedSize: 1000,
        maxBytes: 10_000,
      });
      await expect(handle.done).rejects.toMatchObject({
        name: "SizeMismatchError",
        message: expect.stringContaining("expected 1000, got 800"),
      });
      expect(fs.existsSync(outPath)).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("a cancel while the exited download waits for stderr rejects with the cancel reason", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-grace-cancel-"));
    try {
      const config = makeStubConfig(tmpRoot, `head -c 1000 /dev/zero > "$OUT"`);
      const outPath = path.join(tmpRoot, "grace-cancel.webm");
      let handle: ProgressiveDownloadHandle | undefined;
      handle = await startProgressiveDownload(
        { config, logger: noopLogger, stopped: false, activeJobs: new Set(), stagingSeq: 0 },
        {
          buildSpawnEnv: () => process.env,
          isBgutilAvailable: async () => false,
          // The download calls this only after yt-dlp exited, to collect its stderr
          awaitWithGrace: (_promise, _graceMs, fallback) => {
            handle!.cancel("Cancelled during the stderr grace period");
            return Promise.resolve(fallback);
          },
        },
        "dQw4w9WgXcQ",
        "313",
        outPath,
        { useAuth: false, mimeType: "video/webm", expectedSize: 1000, maxBytes: 10_000 },
      );
      await expect(handle.done).rejects.toThrow("Cancelled during the stderr grace period");
      expect(handle.getError()?.message).toBe("Cancelled during the stderr grace period");
      expect(fs.existsSync(outPath)).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("startProgressiveDownload fails with a truncation error when the staging file shrinks", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-truncate-"));
    let truncHandle: ProgressiveDownloadHandle | undefined;
    try {
      // The stub shrinks the file only once the go file exists, which the test creates after the
      // poll has published all 200 bytes
      const goFile = path.join(tmpRoot, "go");
      const truncStub = writeStub(
        tmpRoot,
        "stub-truncate.sh",
        `head -c 200 /dev/zero > "$OUT"
while [ ! -e "${goFile}" ]; do sleep 0.01; done
head -c 50 /dev/zero > "$OUT"
exec sleep 5`,
      );
      const truncCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      truncCfg.binaries.ytDlp = truncStub;
      truncCfg.playback.enableBgutilPot = false;
      const truncRunner = createYtDlpRunner(truncCfg);
      const truncOut = path.join(tmpRoot, "trunc.webm");
      truncHandle = await truncRunner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        truncOut,
        {
          useAuth: false,
          mimeType: "video/webm",
          expectedSize: 1000,
          maxBytes: 10_000,
          stallTimeoutMs: 5_000,
          idleTimeoutMs: 5_000,
          maxTotalTimeoutMs: 10_000,
        },
      );
      await truncHandle.waitForBytes(200, undefined, 2_000);
      fs.writeFileSync(goFile, "");
      let truncErr: Error | null = null;
      try {
        await truncHandle.done;
      } catch (err) {
        truncErr = err as Error;
      }
      expect(truncErr).not.toBeNull();
      expect(truncErr!.message).toContain("truncated");
      expect(truncHandle.getStatus()).toBe("failed");
    } finally {
      // Kills the stub, which otherwise waits for the go file forever, when a step above failed
      truncHandle?.cancel("Test finished");
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("startProgressiveDownload holds its idle timeout while a reader is active and cancels once the reader ends", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-idle-"));
    try {
      // Idle timeout: does NOT fire while activeReaders > 0, fires with IdleCancelledError once reader ends
      const slowStub = writeStub(
        tmpRoot,
        "stub-slow.sh",
        `head -c 100 /dev/zero > "$OUT"
sleep 0.08
head -c 100 /dev/zero >> "$OUT"
sleep 0.08
head -c 100 /dev/zero >> "$OUT"
sleep 0.08
head -c 100 /dev/zero >> "$OUT"
exec sleep 5`,
      );
      const idleCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      idleCfg.binaries.ytDlp = slowStub;
      idleCfg.playback.enableBgutilPot = false;
      const idleRunner = createYtDlpRunner(idleCfg);
      const idleOut = path.join(tmpRoot, "idle.webm");
      const idleHandle = await idleRunner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        idleOut,
        {
          useAuth: false,
          mimeType: "video/webm",
          expectedSize: 5000,
          maxBytes: 10_000,
          stallTimeoutMs: 5_000,
          idleTimeoutMs: 150,
          maxTotalTimeoutMs: 10_000,
        },
      );
      idleHandle.onReaderStart?.();
      await new Promise((r) => setTimeout(r, 250));
      // Still downloading after 250ms (> 150ms idleTimeoutMs) because a reader is active!
      expect(idleHandle.getStatus()).toBe("downloading");
      idleHandle.onReaderEnd?.();

      let idleErr: Error | null = null;
      try {
        await idleHandle.done;
      } catch (err) {
        idleErr = err as Error;
      }
      expect(idleErr).not.toBeNull();
      expect(idleErr!.name).toBe("IdleCancelledError");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("cancel() on a progressive download marks it failed and removes the staging file at once", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-cancel-"));
    try {
      // cancel() synchronously marks failed and unlinks staging file
      const cancelStub = writeStub(
        tmpRoot,
        "stub-cancel.sh",
        `head -c 64 /dev/zero > "$OUT"
exec sleep 5`,
      );
      const cancelCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      cancelCfg.binaries.ytDlp = cancelStub;
      cancelCfg.playback.enableBgutilPot = false;
      const cancelRunner = createYtDlpRunner(cancelCfg);
      const cancelOut = path.join(tmpRoot, "cancel.webm");
      const cancelHandle = await cancelRunner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        cancelOut,
        {
          useAuth: false,
          mimeType: "video/webm",
          expectedSize: 5000,
          maxBytes: 10_000,
          stallTimeoutMs: 5_000,
          idleTimeoutMs: 5_000,
          maxTotalTimeoutMs: 10_000,
        },
      );
      await cancelHandle.waitForBytes(1, undefined, 2_000);
      const stagingPath = cancelHandle.getReadablePath();
      expect(fs.existsSync(stagingPath)).toBe(true);
      cancelHandle.cancel("Shutdown test");
      expect(cancelHandle.getStatus()).toBe("failed");
      expect(fs.existsSync(stagingPath)).toBe(false);
      await expect(cancelHandle.done).rejects.toThrow("Shutdown test");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("downloadFormat removes the staging directory, -FragN sidecars included, on timeout", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-dl-frag-timeout-"));
    try {
      // Timeout with -Frag1 / -Frag2 sidecars -> private staging dir is completely removed!
      const fragDir = path.join(tmpRoot, "vid-frag");
      const fragOut = path.join(fragDir, "137.mp4");
      const fragStub = writeStub(
        tmpRoot,
        "stub-frag.sh",
        `head -c 256 /dev/zero > "$OUT"
head -c 256 /dev/zero > "$OUT-Frag1"
head -c 256 /dev/zero > "$OUT-Frag2"
exec sleep 5`,
      );
      const fragCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      fragCfg.binaries.ytDlp = fragStub;
      fragCfg.playback.enableBgutilPot = false;
      const fragRunner = createYtDlpRunner(fragCfg);
      await expect(
        fragRunner.downloadFormat("dQw4w9WgXcQ", "137", fragOut, {
          useAuth: false,
          timeoutMs: 250,
        }),
      ).rejects.toThrow(/timed out/i);
      expect(fs.readdirSync(fragDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("downloadFormat moves a finished download into place and removes its staging directory", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-dl-done-"));
    try {
      const outDir = path.join(tmpRoot, "vid-done");
      const outPath = path.join(outDir, "137.mp4");
      const runner = createYtDlpRunner(makeStubConfig(tmpRoot, `head -c 1000 /dev/zero > "$OUT"`));
      const result = await runner.downloadFormat("dQw4w9WgXcQ", "137", outPath, {
        useAuth: false,
        maxBytes: 10_000,
        onStagingBytes: () => true,
      });
      expect(result).toBe(outPath);
      expect(fs.statSync(outPath).size).toBe(1000);
      expect(fs.readdirSync(outDir)).toEqual(["137.mp4"]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("startProgressiveDownload completes: moves the file into place, wakes every waiter and reports completed", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-done-"));
    try {
      const runner = createYtDlpRunner(makeStubConfig(tmpRoot, `head -c 1000 /dev/zero > "$OUT"`));
      const outPath = path.join(tmpRoot, "done.webm");
      const handle = await runner.startProgressiveDownload!("dQw4w9WgXcQ", "313", outPath, {
        useAuth: false,
        mimeType: "video/webm",
        expectedSize: 1000,
        maxBytes: 10_000,
      });
      // Both ask for more bytes than the file will hold, so only the completion can wake them.
      // The exit is handled on a later event-loop turn, so both are registered while downloading.
      const waiters = [
        handle.waitForBytes(5_000, undefined, 2_000),
        handle.waitForBytes(6_000, undefined, 2_000),
      ];
      expect(handle.getStatus()).toBe("downloading");
      await expect(handle.done).resolves.toEqual({ filePath: outPath, size: 1000 });
      await expect(Promise.all(waiters)).resolves.toEqual([undefined, undefined]);
      expect(handle.getStatus()).toBe("completed");
      expect(handle.getReadablePath()).toBe(outPath);
      expect(handle.getAvailableBytes()).toBe(1000);
      expect(fs.statSync(outPath).size).toBe(1000);
      expect(fs.readdirSync(tmpRoot).filter((name) => name.startsWith(".stage-"))).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("startProgressiveDownload fails when yt-dlp exits without writing any bytes", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-empty-"));
    try {
      const runner = createYtDlpRunner(makeStubConfig(tmpRoot, `: > "$OUT"`));
      const outPath = path.join(tmpRoot, "empty.webm");
      const handle = await runner.startProgressiveDownload!("dQw4w9WgXcQ", "313", outPath, {
        useAuth: false,
        mimeType: "video/webm",
        expectedSize: 1000,
        maxBytes: 10_000,
      });
      await expect(handle.done).rejects.toThrow("empty file");
      expect(handle.getStatus()).toBe("failed");
      expect(fs.existsSync(outPath)).toBe(false);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  // The two tests below pin the clock with setSystemTime. The poll keeps running on real timers
  // but reads the pinned time, so the test decides when each deadline is reached. Their stub
  // writes 100 bytes, waits for the go file, writes 100 more and then hangs.
  //
  // Every wait in these and the abort test is short enough that, with all of them timing out, the
  // test still restores the clock and drains its child well within Bun's 5-second test deadline.
  // A test cut off by that deadline would run its finally block late, while the next test runs.
  // The clock tests share one budget across their waits: each wait ends as soon as its condition
  // holds, so a slow machine uses more of the budget without failing a single fixed window.
  const CLOCK_TEST_WAIT_BUDGET_MS = 3_000;

  // Real time left of a wait budget; Date.now() is pinned in these tests, performance.now() is not.
  function makeWaitBudget(totalMs: number): () => number {
    const start = performance.now();
    return () => Math.max(1, totalMs - (performance.now() - start));
  }

  async function waitUntil(condition: () => boolean, timeoutMs: number): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    while (!condition()) {
      if (performance.now() >= deadline) return false;
      await Bun.sleep(5);
    }
    return true;
  }

  // Counts the poll's ticks: each tick lists the staging directory once to measure its bytes.
  function countPollTicks(stagingDir: string) {
    const realReaddirSync = fs.readdirSync;
    let ticks = 0;
    const spy = spyOn(fs, "readdirSync").mockImplementation(((dirPath: fs.PathLike, ...rest: unknown[]) => {
      if (String(dirPath) === stagingDir) ticks++;
      return (realReaddirSync as (...args: unknown[]) => unknown)(dirPath, ...rest);
    }) as typeof fs.readdirSync);
    return { count: () => ticks, restore: () => spy.mockRestore() };
  }

  // Cancels the download and waits up to 500 ms for its process to exit
  async function cancelAndDrain(handle: ProgressiveDownloadHandle | undefined) {
    handle?.cancel("Test finished");
    await Promise.race([handle?.done.catch(() => {}), Bun.sleep(500)]);
  }

  function makeTwoStepStubConfig(tmpRoot: string, goFile: string) {
    return makeStubConfig(
      tmpRoot,
      `head -c 100 /dev/zero > "$OUT"
while [ ! -e "${goFile}" ]; do sleep 0.01; done
head -c 100 /dev/zero >> "$OUT"
exec sleep 5`,
    );
  }

  test("startProgressiveDownload measures its stall timeout from the last growth and then fails with YtDlpError('timeout')", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-stall-"));
    const goFile = path.join(tmpRoot, "go");
    let handle: ProgressiveDownloadHandle | undefined;
    let pollTicks: ReturnType<typeof countPollTicks> | undefined;
    const remainingMs = makeWaitBudget(CLOCK_TEST_WAIT_BUDGET_MS);
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const runner = createYtDlpRunner(makeTwoStepStubConfig(tmpRoot, goFile));
      handle = await runner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        path.join(tmpRoot, "stall.webm"),
        {
          useAuth: false,
          mimeType: "video/webm",
          expectedSize: 1000,
          maxBytes: 10_000,
          stallTimeoutMs: 1_000,
          idleTimeoutMs: 60_000,
          maxTotalTimeoutMs: 60_000,
        },
      );
      pollTicks = countPollTicks(path.dirname(handle.getReadablePath()));
      await handle.waitForBytes(100, undefined, remainingMs());
      setSystemTime(new Date(t0 + 900));
      fs.writeFileSync(goFile, "");
      await handle.waitForBytes(200, undefined, remainingMs());

      // 1.5 s after the start, but only 0.6 s after the last growth. A tick that starts after the
      // clock step reads the new time, so one tick is enough to know the poll did not fail.
      setSystemTime(new Date(t0 + 1_500));
      const ticksBefore = pollTicks.count();
      expect(await waitUntil(() => pollTicks!.count() > ticksBefore, remainingMs())).toBe(true);
      expect(handle.getStatus()).toBe("downloading");

      setSystemTime(new Date(t0 + 1_900));
      const err = await Promise.race([
        handle.done.catch((e) => e),
        Bun.sleep(remainingMs()).then(() => "still running"),
      ]);
      expect(err).toBeInstanceOf(YtDlpError);
      expect(err).toMatchObject({ kind: "timeout", message: expect.stringContaining("stalled") });
    } finally {
      setSystemTime();
      pollTicks?.restore();
      await cancelAndDrain(handle);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("startProgressiveDownload measures its maximum duration from the start, growth or not, and fails with YtDlpError('timeout')", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-max-duration-"));
    const goFile = path.join(tmpRoot, "go");
    let handle: ProgressiveDownloadHandle | undefined;
    const remainingMs = makeWaitBudget(CLOCK_TEST_WAIT_BUDGET_MS);
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const runner = createYtDlpRunner(makeTwoStepStubConfig(tmpRoot, goFile));
      handle = await runner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        path.join(tmpRoot, "max-duration.webm"),
        {
          useAuth: false,
          mimeType: "video/webm",
          expectedSize: 1000,
          maxBytes: 10_000,
          stallTimeoutMs: 60_000,
          idleTimeoutMs: 60_000,
          maxTotalTimeoutMs: 1_000,
        },
      );
      await handle.waitForBytes(100, undefined, remainingMs());
      setSystemTime(new Date(t0 + 900));
      fs.writeFileSync(goFile, "");
      await handle.waitForBytes(200, undefined, remainingMs());

      // 1 s after the start, only 0.1 s after the last growth
      setSystemTime(new Date(t0 + 1_000));
      const err = await Promise.race([
        handle.done.catch((e) => e),
        Bun.sleep(remainingMs()).then(() => "still running"),
      ]);
      expect(err).toBeInstanceOf(YtDlpError);
      expect(err).toMatchObject({ kind: "timeout", message: expect.stringContaining("max duration") });
    } finally {
      setSystemTime();
      await cancelAndDrain(handle);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("waitForBytes rejects with the signal's reason when the reader aborts, and at once for an aborted signal", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-abort-"));
    let handle: ProgressiveDownloadHandle | undefined;
    try {
      const runner = createYtDlpRunner(
        makeStubConfig(tmpRoot, `head -c 100 /dev/zero > "$OUT"\nexec sleep 5`),
      );
      handle = await runner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "313",
        path.join(tmpRoot, "abort.webm"),
        { useAuth: false, mimeType: "video/webm", expectedSize: 1000, maxBytes: 10_000 },
      );
      const controller = new AbortController();
      const waited = handle.waitForBytes(1000, controller.signal, 500);
      const reason = new Error("Reader went away");
      controller.abort(reason);
      await expect(waited).rejects.toBe(reason);
      await expect(handle.waitForBytes(1000, controller.signal, 500)).rejects.toBe(reason);

      // A reason that is not an Error is replaced by an AbortError
      const stringController = new AbortController();
      const waitedForString = handle.waitForBytes(1000, stringController.signal, 500);
      stringController.abort("reader left");
      const pendingErr = await waitedForString.catch((e) => e);
      expect(pendingErr).toBeInstanceOf(DOMException);
      expect((pendingErr as DOMException).name).toBe("AbortError");
      const preAbortedErr = await handle
        .waitForBytes(1000, stringController.signal, 500)
        .catch((e) => e);
      expect(preAbortedErr).toBeInstanceOf(DOMException);
      expect((preAbortedErr as DOMException).name).toBe("AbortError");
      expect(handle.getStatus()).toBe("downloading");
    } finally {
      await cancelAndDrain(handle);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("downloadFormat rejects an empty output file and leaves no files", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-dl-empty-"));
    try {
      const outDir = path.join(tmpRoot, "vid-empty");
      const outPath = path.join(outDir, "137.mp4");
      const runner = createYtDlpRunner(makeStubConfig(tmpRoot, `: > "$OUT"`));
      await expect(
        runner.downloadFormat("dQw4w9WgXcQ", "137", outPath, { useAuth: false }),
      ).rejects.toThrow("empty file");
      expect(fs.readdirSync(outDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("downloadFormat kills the writer and leaves no files when maxBytes is exceeded mid-download", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-dl-cap-"));
    try {
      // Mid-download maxBytes cap kills writer and leaves zero files on disk
      const capDir = path.join(tmpRoot, "vid-cap");
      const capOut = path.join(capDir, "137.mp4");
      const capStub = writeStub(
        tmpRoot,
        "stub-cap.sh",
        `head -c 1500 /dev/zero > "$OUT"
exec sleep 5`,
      );
      const capCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      capCfg.binaries.ytDlp = capStub;
      capCfg.playback.enableBgutilPot = false;
      const capRunner = createYtDlpRunner(capCfg);
      let capErr: Error | null = null;
      try {
        await capRunner.downloadFormat("dQw4w9WgXcQ", "137", capOut, {
          useAuth: false,
          timeoutMs: 5_000,
          maxBytes: 1000,
        });
      } catch (err) {
        capErr = err as Error;
      }
      expect(capErr).not.toBeNull();
      expect(capErr!.name).toBe("BudgetExceededError");
      expect(fs.readdirSync(capDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("runner.stop() kills an active downloadFormat child and wipes its staging directory", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-dl-stop-"));
    try {
      // runner.stop() + awaitShutdown() kills active downloadFormat child and wipes staging dir
      const stopDir = path.join(tmpRoot, "vid-stop");
      const stopOut = path.join(stopDir, "137.mp4");
      const stopStub = writeStub(
        tmpRoot,
        "stub-stop.sh",
        `head -c 128 /dev/zero > "$OUT"
exec sleep 10`,
      );
      const stopCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      stopCfg.binaries.ytDlp = stopStub;
      stopCfg.playback.enableBgutilPot = false;
      const stopRunner = createYtDlpRunner(stopCfg);
      const pendingDl = stopRunner.downloadFormat("dQw4w9WgXcQ", "137", stopOut, {
        useAuth: false,
        timeoutMs: 10_000,
      });
      await new Promise((r) => setTimeout(r, 120));
      stopRunner.stop?.();
      await stopRunner.awaitShutdown?.(1000);
      await expect(pendingDl).rejects.toThrow();
      expect(fs.readdirSync(stopDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("downloadFormat's final accounting check rejects a download that exits before the first size poll", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-dl-fast-budget-"));
    try {
      // Final shared accounting check catches fast-exiting downloads before 100ms poll
      const fastDir = path.join(tmpRoot, "vid-fast-budget");
      const fastOut = path.join(fastDir, "137.mp4");
      const fastStub = writeStub(tmpRoot, "stub-fast.sh", `head -c 512 /dev/zero > "$OUT"`);
      const fastCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      fastCfg.binaries.ytDlp = fastStub;
      fastCfg.playback.enableBgutilPot = false;
      const fastRunner = createYtDlpRunner(fastCfg);
      let fastErr: Error | null = null;
      try {
        await fastRunner.downloadFormat("dQw4w9WgXcQ", "137", fastOut, {
          useAuth: false,
          maxBytes: 10_000,
          onStagingBytes: () => false, // Shared budget denies immediately
        });
      } catch (err) {
        fastErr = err as Error;
      }
      expect(fastErr).not.toBeNull();
      expect(fastErr!.name).toBe("BudgetExceededError");
      expect(fs.existsSync(fastOut)).toBe(false);
      expect(fs.readdirSync(fastDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("a fast-exiting writer with a small file and a huge -Frag1 sidecar exceeds the budget in downloadFormat and startProgressiveDownload", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-dl-sidecar-"));
    try {
      // Fast-exiting writer leaving small media file + huge -Frag1 sidecar is rejected
      // under BOTH maxBytes and onStagingBytes in downloadFormat AND startProgressiveDownload!
      const sidecarDir = path.join(tmpRoot, "vid-sidecar-fast");
      const sidecarOut = path.join(sidecarDir, "137.mp4");
      const sidecarStub = writeStub(
        tmpRoot,
        "stub-sidecar-fast.sh",
        `head -c 200 /dev/zero > "$OUT"
head -c 1500 /dev/zero > "$OUT-Frag1"`,
      );
      const sidecarCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      sidecarCfg.binaries.ytDlp = sidecarStub;
      sidecarCfg.playback.enableBgutilPot = false;
      const sidecarRunner = createYtDlpRunner(sidecarCfg);

      let dlSidecarErr: Error | null = null;
      try {
        await sidecarRunner.downloadFormat("dQw4w9WgXcQ", "137", sidecarOut, {
          useAuth: false,
          maxBytes: 1000,
        });
      } catch (err) {
        dlSidecarErr = err as Error;
      }
      expect(dlSidecarErr).not.toBeNull();
      expect(dlSidecarErr!.name).toBe("BudgetExceededError");
      expect(fs.existsSync(sidecarOut)).toBe(false);
      expect(fs.readdirSync(sidecarDir)).toEqual([]);

      const progSidecarOut = path.join(sidecarDir, "137-prog.mp4");
      let sawStagingBytes = 0;
      const progSidecarHandle = await sidecarRunner.startProgressiveDownload!(
        "dQw4w9WgXcQ",
        "137",
        progSidecarOut,
        {
          useAuth: false,
          mimeType: "video/mp4",
          expectedSize: 200,
          maxBytes: 10_000,
          onStagingBytes: (bytes) => {
            if (bytes > sawStagingBytes) sawStagingBytes = bytes;
            return bytes <= 1000;
          },
          stallTimeoutMs: 5_000,
          idleTimeoutMs: 5_000,
          maxTotalTimeoutMs: 10_000,
        },
      );
      let progSidecarErr: Error | null = null;
      try {
        await progSidecarHandle.done;
      } catch (err) {
        progSidecarErr = err as Error;
      }
      expect(progSidecarErr).not.toBeNull();
      expect(progSidecarErr!.name).toBe("BudgetExceededError");
      expect(sawStagingBytes).toBeGreaterThanOrEqual(1700);
      expect(fs.existsSync(progSidecarOut)).toBe(false);
      expect(fs.readdirSync(sidecarDir)).toEqual([]);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("runner.stop() also kills processes that the yt-dlp child spawned", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-dl-process-group-"));
    let descRunner: ReturnType<typeof createYtDlpRunner> | undefined;
    try {
      // Shutdown terminates detached descendant processes (process group kill)
      const descDir = path.join(tmpRoot, "vid-desc");
      const descOut = path.join(descDir, "137.mp4");
      const pidFile = path.join(tmpRoot, "grandchild.pid");
      const descStub = writeStub(
        tmpRoot,
        "stub-desc.sh",
        // Written under another name and moved into place, so the PID file never exists empty
        `sleep 30 &
echo $! > "${pidFile}.tmp"
mv "${pidFile}.tmp" "${pidFile}"
wait`,
      );
      const descCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      descCfg.binaries.ytDlp = descStub;
      descCfg.playback.enableBgutilPot = false;
      descRunner = createYtDlpRunner(descCfg);
      const descPending = descRunner.downloadFormat("dQw4w9WgXcQ", "137", descOut, {
        useAuth: false,
        timeoutMs: 10_000,
      });
      // Also handled here, so a failed assertion before the rejects check below leaves no unhandled
      // rejection once the finally block stops the runner
      descPending.catch(() => {});
      // Poll until the stub has forked its grandchild and written its PID
      const waitDeadline = Date.now() + 3_000;
      while (!fs.existsSync(pidFile) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fs.existsSync(pidFile)).toBe(true);
      const grandchildPid = Number(fs.readFileSync(pidFile, "utf8").trim());
      expect(grandchildPid).toBeGreaterThan(0);
      descRunner.stop?.();
      await descRunner.awaitShutdown?.(1000);
      await expect(descPending).rejects.toThrow();
      await new Promise((r) => setTimeout(r, 80));
      let grandchildAlive = false;
      try {
        process.kill(grandchildPid, 0);
        grandchildAlive = true;
      } catch {
        grandchildAlive = false;
      }
      expect(grandchildAlive).toBe(false);
    } finally {
      // Kills the stub and its grandchild when an assertion above failed before the stop
      descRunner?.stop?.();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
