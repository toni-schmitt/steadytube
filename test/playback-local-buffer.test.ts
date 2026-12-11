import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("local buffer reuse", () => {
  test("reuses a matching local WebM buffer registered as video/webm and serves it as audio/webm", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-local-webm-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const { state, webmFixture, deps } = makeFakeVideoSource();
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), deps);

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const vidJson = (await vidRes.json()) as any;
      const playUrl251 = vidJson.adaptiveFormats.find((f: any) => f.itag === "251").url as string;

      const audioPath = app.ephemeralStore.getPathFor("abc123XYZ99", "251", "webm");
      fs.writeFileSync(audioPath, webmFixture.bytes);
      // Simulate startup scan registering audio .webm as video/webm
      app.ephemeralStore.register("abc123XYZ99", "251", audioPath, "video/webm");
      state.failUpstream = true;
      const audioRes = await app.fetch(
        new Request(playUrl251, { headers: { Range: "bytes=0-99" } }),
      );
      expect(audioRes.status).toBe(206);
      expect(audioRes.headers.get("content-type")).toBe("audio/webm");
      expect(audioRes.headers.get("x-steadytube-tier")).toBe("3-buffer");
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("two revisions of one format are stored at distinct paths, a cache miss serves the stored revision, and a retired pinned entry gets 503 and is never re-registered", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rev-storage-"));
    let appC1: ReturnType<typeof createApp> | undefined;
    try {
      const mp4A = makeMp4StreamBytes(600);
      const mp4B = makeMp4StreamBytes(600);
      // Same length & same box boundaries (0-231 / 232-303), but different sidx payload byte!
      mp4B[250] = (mp4B[250] ?? 0) ^ 0xff;

      const subDir = path.join(tmpDir, "c1-m12");
      const writtenPaths: string[] = [];
      let revPhase = 1;
      appC1 = createApp(makeTestConfig(subDir, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            const bytes = revPhase === 1 ? mp4A : mp4B;
            return {
              id: videoId,
              title: "Distinct Rep Storage",
              duration: 60,
              formats: [
                {
                  format_id: "137",
                  ext: "mp4",
                  protocol: "https",
                  container: "mp4_dash",
                  vcodec: "avc1.640028",
                  acodec: "none",
                  width: 1920,
                  height: 1080,
                  fps: 30,
                  tbr: 2000,
                  filesize: bytes.byteLength,
                  url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${bytes.byteLength}&lmt=${revPhase === 1 ? "111" : "222"}`,
                },
              ],
            };
          },
          async downloadFormat(_id, _sel, outPath) {
            writtenPaths.push(outPath);
            fs.writeFileSync(outPath, revPhase === 1 ? mp4A : mp4B);
            return outPath;
          },
        },
      });

      const u1 = ((await (await appC1.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url as string;
      const r1 = await appC1.fetch(new Request(u1, { headers: { Range: "bytes=232-303" } }));
      expect(r1.status).toBe(206);
      expect(new Uint8Array(await r1.arrayBuffer())).toEqual(mp4A.subarray(232, 304));

      revPhase = 2;
      appC1.resolver.invalidateVideo("abc123XYZ99");
      const u2 = ((await (await appC1.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url as string;
      const r2 = await appC1.fetch(new Request(u2, { headers: { Range: "bytes=232-303" } }));
      expect(r2.status).toBe(206);
      expect(new Uint8Array(await r2.arrayBuffer())).toEqual(mp4B.subarray(232, 304));

      // Two distinct immutable paths on disk, and BOTH files survive simultaneously!
      expect(writtenPaths.length).toBe(2);
      expect(writtenPaths[0]).not.toBe(writtenPaths[1]);
      expect(fs.existsSync(writtenPaths[0]!)).toBe(true);
      expect(fs.existsSync(writtenPaths[1]!)).toBe(true);

      // Cache-miss disk shortcut honors persisted rev & serves exact rep without mismatch
      appC1.resolver.invalidateVideo("abc123XYZ99");
      const missR1 = await appC1.fetch(new Request(u1, { headers: { Range: "bytes=232-303" } }));
      expect(missR1.status).toBe(206);
      expect(new Uint8Array(await missR1.arrayBuffer())).toEqual(mp4A.subarray(232, 304));

      // M12: Retire a pinned local entry -> serveLocalTargetOr503 MUST return 503 and NEVER re-register retired path!
      const localRec = await appC1.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787");
      const r2Live = await appC1.fetch(new Request(u2, { headers: { Range: "bytes=0-49" } }));
      expect(r2Live.status).toBe(206);
      await r2Live.arrayBuffer();
      const target2 = localRec.targetsByFid.get("137");
      expect(target2?.kind).toBe("local");
      if (target2?.kind === "local") {
        const key2 = target2.storeKey!;
        appC1.ephemeralStore.pin(key2);
        appC1.ephemeralStore.deleteByKey(key2); // Retired while still on disk!
        expect(fs.existsSync(target2.filePath)).toBe(true);
        const retiredRes = await appC1.fetch(new Request(u2, { headers: { Range: "bytes=0-49" } }));
        expect(retiredRes.status).toBe(503);
        expect(appC1.ephemeralStore.getByKey(key2)).toBeNull();
        appC1.ephemeralStore.unpin(key2);
        expect(fs.existsSync(target2.filePath)).toBe(false);
      }
    } finally {
      appC1?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
