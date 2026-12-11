import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { createYtDlpRunner, YtDlpError } from "../src/media/ytdlp.ts";
import { makeTestConfig, YTDLP_CONFIG_OVERRIDES } from "./helpers/app.ts";

// Writes a yt-dlp stand-in that marks each start with a file in `started/` and then sleeps,
// so every call it serves stays in flight until the runner stops it.
function writeSleepStub(tmpRoot: string): { sleepStub: string; startedDir: string } {
  const startedDir = path.join(tmpRoot, "started");
  fs.mkdirSync(startedDir, { recursive: true });
  const sleepStub = path.join(tmpRoot, "stub-sleep.sh");
  fs.writeFileSync(
    sleepStub,
    `#!/bin/sh
touch "${startedDir}/active-$$"
exec sleep 10
`,
    { mode: 0o755 },
  );
  return { sleepStub, startedDir };
}

// Returns a runner whose yt-dlp is a POSIX sh script that runs `body`.
function makeScriptRunner(tmpRoot: string, body: string, ytDlpTimeoutMs?: number) {
  const script = path.join(tmpRoot, "stub.sh");
  fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
  config.binaries.ytDlp = script;
  config.playback.enableBgutilPot = false;
  if (ytDlpTimeoutMs !== undefined) config.playback.ytDlpTimeoutMs = ytDlpTimeoutMs;
  return createYtDlpRunner(config);
}

describe("yt-dlp extraction queue and timeout errors", () => {
  test("extractVideoInfo runs at most 4 subprocesses at once", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-extract-conc-"));
    try {
      // extractVideoInfo bounds concurrent subprocesses (<= 4 in flight)
      const concDir = path.join(tmpRoot, "vid-conc-extract");
      fs.mkdirSync(concDir, { recursive: true });
      const concScript = path.join(tmpRoot, "stub-extract-conc.sh");
      fs.writeFileSync(
        concScript,
        `#!/bin/sh
TAG="${concDir}/active-$$"
touch "$TAG"
sleep 0.12
rm -f "$TAG"
echo '{"id":"dQw4w9WgXcQ","formats":[]}'
`,
        { mode: 0o755 },
      );
      const concCfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      concCfg.binaries.ytDlp = concScript;
      concCfg.playback.enableBgutilPot = false;
      const concRunner = createYtDlpRunner(concCfg);
      let peakActive = 0;
      const sampler = setInterval(() => {
        try {
          const count = fs.readdirSync(concDir).length;
          if (count > peakActive) peakActive = count;
        } catch {
          // ignore
        }
      }, 15);
      try {
        await Promise.all(
          Array.from({ length: 10 }, (_, i) =>
            concRunner.extractVideoInfo(`vidTest000${i}`, { useAuth: false }),
          ),
        );
      } finally {
        clearInterval(sampler);
      }
      expect(peakActive).toBeGreaterThan(0);
      expect(peakActive).toBeLessThanOrEqual(4);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("extractVideoInfo rejects invalid JSON, such as output cut off at the size cap, with a YtDlpError that carries stderr", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-extract-bad-json-"));
    try {
      const stub = path.join(tmpRoot, "stub-bad-json.sh");
      fs.writeFileSync(
        stub,
        `#!/bin/sh
echo "WARNING: [youtube] dQw4w9WgXcQ: some formats are missing" >&2
printf '{"id":"dQw4w9WgXcQ","formats":[{"format_id":"137"'
`,
        { mode: 0o755 },
      );
      const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      config.binaries.ytDlp = stub;
      config.playback.enableBgutilPot = false;
      const runner = createYtDlpRunner(config);
      let caught: unknown;
      try {
        await runner.extractVideoInfo("dQw4w9WgXcQ", { useAuth: false });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(YtDlpError);
      expect((caught as YtDlpError).kind).toBe("unknown");
      expect((caught as YtDlpError).stderr).toContain("some formats are missing");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("extractVideoInfo maps a non-zero exit to a classified YtDlpError with the last stderr line", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-extract-exit-"));
    try {
      const lastLine = "ERROR: [youtube] dQw4w9WgXcQ: Video unavailable. This video has been removed";
      // Valid JSON on stdout, so only the exit code can turn this into an error
      const runner = makeScriptRunner(
        tmpRoot,
        `echo '{"id":"dQw4w9WgXcQ","formats":[]}'\necho "WARNING: retrying" >&2\necho "${lastLine}" >&2\nexit 1`,
      );
      const err = await runner.extractVideoInfo("dQw4w9WgXcQ", { useAuth: false }).catch((e) => e);
      expect(err).toBeInstanceOf(YtDlpError);
      expect(err).toMatchObject({ kind: "unavailable", exitCode: 1, message: lastLine });
      expect((err as YtDlpError).stderr).toContain("WARNING: retrying");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("extractVideoInfo rejects an exit without output with YtDlpError", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-extract-empty-"));
    try {
      const runner = makeScriptRunner(tmpRoot, "exit 0");
      const err = await runner.extractVideoInfo("dQw4w9WgXcQ", { useAuth: false }).catch((e) => e);
      expect(err).toBeInstanceOf(YtDlpError);
      expect(err).toMatchObject({
        kind: "unknown",
        exitCode: 0,
        message: "yt-dlp exited with code 0",
      });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("extractVideoInfo kills a subprocess that runs past ytDlpTimeoutMs and rejects with YtDlpError('timeout')", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-extract-timeout-"));
    const runner = makeScriptRunner(tmpRoot, "exec sleep 30", 200);
    try {
      // The stub would run for 30 s, so an answer within 2 s means the runner killed it
      const err = await Promise.race([
        runner.extractVideoInfo("dQw4w9WgXcQ", { useAuth: false }).catch((e) => e),
        Bun.sleep(2_000).then(() => "still running"),
      ]);
      expect(err).toBeInstanceOf(YtDlpError);
      expect(err).toMatchObject({ kind: "timeout", message: "yt-dlp timed out after 200ms" });
    } finally {
      runner.stop?.();
      await runner.awaitShutdown?.(1000);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("extractVideoInfo maps a semaphore wait timeout to YtDlpError('timeout')", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-extract-wait-"));
    try {
      const { sleepStub, startedDir } = writeSleepStub(tmpRoot);

      // Semaphore wait timeout -> YtDlpError("timeout")
      const cfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      cfg.binaries.ytDlp = sleepStub;
      cfg.playback.enableBgutilPot = false;
      cfg.playback.ytDlpTimeoutMs = 10_000;
      const runner = createYtDlpRunner(cfg);

      const active = Array.from({ length: 4 }, (_, i) =>
        runner.extractVideoInfo(`actWait000${i}`, { useAuth: false }).catch((err) => err),
      );
      try {
        const waitDeadline = Date.now() + 3_000;
        while (fs.readdirSync(startedDir).length < 4 && Date.now() < waitDeadline) {
          await new Promise((r) => setTimeout(r, 15));
        }
        expect(fs.readdirSync(startedDir).length).toBe(4);

        cfg.playback.ytDlpTimeoutMs = 120;
        let waitErr: unknown = null;
        try {
          await runner.extractVideoInfo("queuedWait1", { useAuth: false });
        } catch (err) {
          waitErr = err;
        }
        expect(waitErr).toBeInstanceOf(YtDlpError);
        expect((waitErr as YtDlpError).kind).toBe("timeout");
        expect((waitErr as YtDlpError).message).toContain("Semaphore acquire timed out");
        expect((waitErr as YtDlpError).shouldEscalateToAuth).toBe(false);
      } finally {
        runner.stop?.();
        await runner.awaitShutdown?.(1000);
        await Promise.allSettled(active);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("extractVideoInfo rejects at once with YtDlpError('timeout') when the queue is full, and runner.stop() rejects queued callers with 'unknown'", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-extract-full-"));
    try {
      const { sleepStub } = writeSleepStub(tmpRoot);

      // Full extraction queue (4 active + 256 queued) -> immediate YtDlpError("timeout"),
      //    while runner.stop() still rejects queued callers with kind "unknown"
      const cfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      cfg.binaries.ytDlp = sleepStub;
      cfg.playback.enableBgutilPot = false;
      cfg.playback.ytDlpTimeoutMs = 10_000;
      const runner = createYtDlpRunner(cfg);

      const activeAndQueued = Array.from({ length: 260 }, (_, i) =>
        runner
          .extractVideoInfo(`actQ${String(i).padStart(7, "0")}`, { useAuth: false })
          .catch((err) => err),
      );
      try {
        let fullErr: unknown = null;
        try {
          await runner.extractVideoInfo("overflow001", { useAuth: false });
        } catch (err) {
          fullErr = err;
        }
        expect(fullErr).toBeInstanceOf(YtDlpError);
        expect((fullErr as YtDlpError).kind).toBe("timeout");
        expect((fullErr as YtDlpError).message).toContain("Semaphore queue full");
        expect((fullErr as YtDlpError).shouldEscalateToAuth).toBe(false);

        runner.stop?.();
        await runner.awaitShutdown?.(1000);
        const settled = await Promise.all(activeAndQueued);
        const queuedErr = settled[10];
        expect(queuedErr).toBeInstanceOf(YtDlpError);
        expect((queuedErr as YtDlpError).kind).toBe("unknown");
      } finally {
        runner.stop?.();
        await runner.awaitShutdown?.(1000);
        await Promise.allSettled(activeAndQueued);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("waitForBytes on a progressive download that writes nothing rejects with YtDlpError('timeout')", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-wait-timeout-"));
    try {
      const { sleepStub } = writeSleepStub(tmpRoot);

      // startProgressiveDownload waitForBytes deadline -> YtDlpError("timeout")
      const cfg = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      cfg.binaries.ytDlp = sleepStub;
      cfg.playback.enableBgutilPot = false;
      const runner = createYtDlpRunner(cfg);
      const outPath = path.join(tmpRoot, "prog-wait-timeout.mp4");
      const handle = await runner.startProgressiveDownload!("progWait001", "137", outPath, {
        useAuth: false,
        mimeType: "video/mp4",
        expectedSize: 1024,
        maxBytes: 1024 * 1024,
      });
      try {
        let waitErr: unknown = null;
        try {
          await handle.waitForBytes(64, undefined, 80);
        } catch (err) {
          waitErr = err;
        }
        expect(waitErr).toBeInstanceOf(YtDlpError);
        expect((waitErr as YtDlpError).kind).toBe("timeout");
      } finally {
        handle.cancel("test cleanup");
        await handle.done.catch(() => {});
        runner.stop?.();
        await runner.awaitShutdown?.(1000);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
