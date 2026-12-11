import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import { noopLogger } from "../src/logger.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";
import { makeGlobalSidxMp4Bytes } from "./helpers/media-bytes.ts";

describe("shutdown", () => {
  test("stop() cancels a progressive download that has not delivered its first byte, and the request gets 503", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-stop-startup-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const { state, webmFixture, deps } = makeFakeVideoSource();
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), deps);

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const vidJson = (await vidRes.json()) as any;
      const playUrl137 = vidJson.adaptiveFormats.find((f: any) => f.itag === "137").url as string;
      const playUrl251 = vidJson.adaptiveFormats.find((f: any) => f.itag === "251").url as string;

      // An upstream 403 sends the request to a progressive Tier 3 download. The cache already
      // holds a buffered copy of another format, the WebM audio, which recovery has to pass over.
      // It is set up as in the local-buffer test: registered as video/webm, then served once,
      // which corrects its MIME type to audio/webm.
      state.failUpstream = true;
      const audioPath = app.ephemeralStore.getPathFor("abc123XYZ99", "251", "webm");
      fs.writeFileSync(audioPath, webmFixture.bytes);
      app.ephemeralStore.register("abc123XYZ99", "251", audioPath, "video/webm");
      await app.fetch(new Request(playUrl251, { headers: { Range: "bytes=0-99" } }));

      const startupDone = new Promise<void>((resolve) => {
        state.releaseStartup = resolve;
      });
      const pendingRes = app.fetch(
        new Request(playUrl137, { headers: { Range: "bytes=0-99" } }),
      );
      await new Promise((r) => setTimeout(r, 20));
      app.stop();
      await Promise.race([
        startupDone,
        Bun.sleep(2_000).then(() => {
          throw new Error("the progressive startup did not settle within 2 s of stop()");
        }),
      ]);
      const resAfterStop = await pendingRes;
      expect(state.startupCancelCalled).toBe(true);
      expect(resAfterStop.status).toBe(503);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when awaitShutdown times out during a cold Tier 3 download, the cache lock stays held until the download finishes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-shutdown-lock-timeout-"));
    let app2: ReturnType<typeof createApp> | undefined;
    let releaseDl2: (() => void) | undefined;
    try {
      const mp4Bytes = makeGlobalSidxMp4Bytes(400);
      const audBytes = makeGlobalSidxMp4Bytes(280);

      let dl2Started!: () => void;
      const dl2StartedP = new Promise<void>((r) => { dl2Started = r; });
      const lockDir2 = path.join(tmpDir, "r6-lock-timeout");
      app2 = createApp(makeTestConfig(lockDir2, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Lock Timeout Drain",
              duration: 60,
              formats: [
                { format_id: "137", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1.640028", acodec: "none", width: 1920, height: 1080, fps: 30, url: "https://rr1---sn.googlevideo.com/videoplayback?itag=137" },
                { format_id: "140", ext: "m4a", protocol: "m3u8_native", vcodec: "none", acodec: "mp4a.40.2", abr: 128, url: "https://rr1---sn.googlevideo.com/videoplayback?itag=140" },
              ],
            };
          },
          async downloadFormat(_id, sel, outPath) {
            if (sel === "137") {
              dl2Started();
              await new Promise<void>((r) => { releaseDl2 = r; });
              fs.writeFileSync(outPath, mp4Bytes);
            } else {
              fs.writeFileSync(outPath, audBytes);
            }
            return outPath;
          },
        },
      });
      const pendingCold2 = app2.resolver
        .resolveVideo("vidLockTo11", "http://127.0.0.1:8787", { minTier: 3 })
        .catch(() => null);
      await dl2StartedP;
      app2.stop();
      // Short timeout expires while download is still active -> lock MUST STILL BE HELD!
      await app2.awaitShutdown(25);
      expect(fs.existsSync(path.join(lockDir2, ".steadytube.lock"))).toBe(true);
      expect(() => new EphemeralStore(lockDir2, 10_000, 60_000)).toThrow(`Could not lock cache directory "${lockDir2}"`);
      // Once download settles, lock is released automatically!
      releaseDl2!();
      await pendingCold2;
      await app2.awaitShutdown(1000);
      expect(fs.existsSync(path.join(lockDir2, ".steadytube.lock"))).toBe(false);
    } finally {
      releaseDl2?.();
      app2?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
