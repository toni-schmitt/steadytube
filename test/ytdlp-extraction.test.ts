import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";
import { createYtDlpRunner, YtDlpError } from "../src/media/ytdlp.ts";
import { makeTestConfig } from "./helpers/app.ts";

describe("yt-dlp extraction queue", () => {
  test("extractVideoInfo maps extraction semaphore timeout and full queue to YtDlpError('timeout')", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-extract-queue-"));
    try {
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

      // 1) Semaphore wait timeout -> YtDlpError("timeout")
      {
        const cfg = makeTestConfig();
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
      }

      // 2) Full extraction queue (4 active + 256 queued) -> immediate YtDlpError("timeout"),
      //    while runner.stop() still rejects queued callers with kind "unknown"
      {
        const cfg = makeTestConfig();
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
      }

      // 3) startProgressiveDownload waitForBytes deadline -> YtDlpError("timeout")
      {
        const cfg = makeTestConfig();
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
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
