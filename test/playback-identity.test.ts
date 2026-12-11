import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { findMatchingYtDlpFormatId } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";
import { makeGlobalSidxMp4Bytes, makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("Mid-playback recovery state machine", () => {
  test("rejects old cold Tier 3 or layout-mismatched URLs with 410 instead of falling back by itag", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-layout-bind-"));
    try {
      const mp4Bytes = makeMp4StreamBytes(600);
      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Layout Bind Test",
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
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      const app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: makeMockInnertube(),
        fetchRawFn: async () =>
          new Response(mp4Bytes.slice(0, 100), {
            status: 206,
            headers: { "Content-Range": `bytes 0-99/${mp4Bytes.byteLength}`, "Content-Length": "100" },
          }),
      });

      // Cold resolve caches remote itag 137 with layout 0-231_232-303
      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(vidRes.status).toBe(200);
      const vidJson = (await vidRes.json()) as any;
      expect(vidJson.adaptiveFormats[0].url).toContain("layout=0-231_232-303");

      // 1) Old cold Tier 3 URL with same itag=137 MUST NOT fall back to remote 137 -> returns 410 Gone!
      const staleTier3Res = await app.fetch(
        new Request(
          "http://127.0.0.1:8787/videoplayback?v=abc123XYZ99&fid=tier3-v-137&itag=137&clen=500&layout=0-143_144-187",
          { headers: { Range: "bytes=144-187" } },
        ),
      );
      expect(staleTier3Res.status).toBe(410);

      // 2) Old remote URL with same fid=137 & same clen but DIFFERENT layout MUST return 410 Gone!
      const staleLayoutRes = await app.fetch(
        new Request(
          `http://127.0.0.1:8787/videoplayback?v=abc123XYZ99&fid=137&itag=137&clen=${mp4Bytes.byteLength}&layout=0-199_200-271`,
          { headers: { Range: "bytes=200-271" } },
        ),
      );
      expect(staleLayoutRes.status).toBe(410);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a request whose recovery finds a same-length target with different DASH ranges gets 503, and the original Tier 1 target stays cached", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-layout-shift-"));
    let appA: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let currentInitEnd = 231;
      let currentIndexStart = 232;
      let currentIndexEnd = 303;
      const dynamicInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      content_length: mp4Bytes.byteLength,
                      init_range: { start: 0, end: currentInitEnd },
                      index_range: { start: currentIndexStart, end: currentIndexEnd },
                    },
                  ],
                },
                basic_info: {},
                watch_next_feed: [],
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const mockYtDlpA: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (useAuth) {
            // Tier 2 returns IDENTICAL clen, but shifted DASH ranges!
            currentInitEnd = 199;
            currentIndexStart = 200;
            currentIndexEnd = 271;
          }
          return {
            id: videoId,
            title: "Same Length Diff Layout",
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
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---${useAuth ? "tier2-shifted" : "tier1"}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      const cfgA = makeTestConfig(tmpDir, { authEnabled: true });
      cfgA.playback.ephemeralBuffer.enabled = false;
      appA = createApp(cfgA, {
        logger: noopLogger,
        ytDlp: mockYtDlpA,
        innertube: dynamicInnertube,
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidResA = await appA.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const urlA = ((await vidResA.json()) as any).adaptiveFormats[0].url as string;
      const segResA = await appA.fetch(new Request(urlA, { headers: { Range: "bytes=232-303" } }));
      expect(segResA.status).toBe(503);
      // Shifted Tier 2 target must NOT have replaced the original target
      const tA = appA.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(tA?.kind).toBe("remote");
      if (tA?.kind === "remote") expect(tA.url).toContain("tier1");
    } finally {
      appA?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a delayed recovery that finishes after a newer manifest is cached does not overwrite its target", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-delayed-recovery-"));
    let appB: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);
      let callCount = 0;
      let releaseDelayedTier2!: () => void;
      let tier2Started!: () => void;
      const tier2StartedPromise = new Promise<void>((r) => { tier2Started = r; });

      const mockYtDlpB: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          callCount++;
          if (useAuth) {
            tier2Started();
            await new Promise<void>((r) => { releaseDelayedTier2 = r; });
            return {
              id: videoId,
              title: "Old Tier 2",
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
                  filesize: mp4Bytes.byteLength,
                  url: `https://rr1---old-tier2.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                },
              ],
            };
          }
          const isNewManifest = callCount >= 2;
          const clen = isNewManifest ? mp4Bytes.byteLength + 500 : mp4Bytes.byteLength;
          return {
            id: videoId,
            title: isNewManifest ? "New Manifest" : "Old Manifest",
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
                filesize: clen,
                url: `https://rr1---${isNewManifest ? "new-manifest" : "old-tier1"}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${clen}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      appB = createApp(makeTestConfig(tmpDir, { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: mockYtDlpB,
        innertube: makeMockInnertube(),
        fetchRawFn: async (input) => {
          if (input.toString().includes("old-tier1")) return new Response("Forbidden", { status: 403 });
          return new Response(mp4Bytes.slice(0, 50), {
            status: 206,
            headers: {
              "Content-Range": `bytes 0-49/${mp4Bytes.byteLength}`,
              "Content-Length": "50",
            },
          });
        },
      });

      const oldVidRes = await appB.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const oldUrl = ((await oldVidRes.json()) as any).adaptiveFormats[0].url as string;

      // Trigger delayed Tier 2 recovery from old manifest
      const oldPlaybackPromise = appB.fetch(new Request(oldUrl, { headers: { Range: "bytes=0-49" } }));
      await tier2StartedPromise;

      // Old record expires -> new manifest is resolved and cached
      appB.resolver.invalidateVideo("abc123XYZ99");
      const newVidRes = await appB.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(newVidRes.status).toBe(200);

      // Now finish delayed old Tier 2 recovery -> MUST NOT overwrite new manifest's target!
      releaseDelayedTier2();
      await oldPlaybackPromise;

      const liveTarget = appB.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(liveTarget?.kind).toBe("remote");
      if (liveTarget?.kind === "remote") {
        expect(liveTarget.url).toContain("new-manifest");
        expect(liveTarget.clen).toBe(mp4Bytes.byteLength + 500);
      }
    } finally {
      appB?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("cold Tier 3 keys cached tracks by selected format_id so AV1 and H.264 representations never collide", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-cold-key-"));
    try {
      const av1Bytes = makeGlobalSidxMp4Bytes(220);
      const h264Bytes = makeGlobalSidxMp4Bytes(300);
      const audioBytes = makeGlobalSidxMp4Bytes(150);
      let phase = 1;
      const downloadedSelectors: string[] = [];

      const coldYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          // Return formats without direct DASH URLs (protocol=m3u8) so Tier 1/2 escalate to cold Tier 3!
          const videoFmts =
            phase === 1
              ? [
                  {
                    format_id: "399",
                    ext: "mp4",
                    protocol: "m3u8_native",
                    vcodec: "av01.0.08M.08",
                    acodec: "none",
                    width: 1920,
                    height: 1080,
                    fps: 30,
                    tbr: 2000,
                  },
                ]
              : [
                  {
                    format_id: "399",
                    ext: "mp4",
                    protocol: "m3u8_native",
                    vcodec: "av01.0.08M.08",
                    acodec: "none",
                    width: 1920,
                    height: 1080,
                    fps: 30,
                    tbr: 2000,
                  },
                  {
                    format_id: "137",
                    ext: "mp4",
                    protocol: "m3u8_native",
                    vcodec: "avc1.640028",
                    acodec: "none",
                    width: 1920,
                    height: 1080,
                    fps: 30,
                    tbr: 2200,
                  },
                ];
          return {
            id: videoId,
            title: "Cold Tier 3 Codec Isolation",
            duration: 60,
            formats: [
              ...videoFmts,
              {
                format_id: "140",
                ext: "m4a",
                protocol: "m3u8_native",
                vcodec: "none",
                acodec: "mp4a.40.2",
                abr: 128,
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outPath) {
          downloadedSelectors.push(selector);
          if (selector === "399") fs.writeFileSync(outPath, av1Bytes);
          else if (selector === "137") fs.writeFileSync(outPath, h264Bytes);
          else fs.writeFileSync(outPath, audioBytes);
          return outPath;
        },
      };

      const app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: coldYtDlp,
        innertube: makeMockInnertube(),
      });

      // Phase 1: only AV1 (399) available -> cached under tier3-v-399
      const r1 = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(r1.status).toBe(200);
      const j1 = (await r1.json()) as any;
      const v1 = j1.adaptiveFormats.find((f: any) => f.type.startsWith("video/"));
      expect(v1.encoding).toBe("av01.0.08M.08");
      expect(v1.url).toContain("fid=tier3-v-399");
      expect(v1.clen).toBe(String(av1Bytes.byteLength));

      // Phase 2: H.264 (137) becomes available after cache expiry -> MUST download 137 into tier3-v-137 (NOT reuse AV1!)
      phase = 2;
      app.resolver.invalidateVideo("abc123XYZ99");
      const r2 = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(r2.status).toBe(200);
      const j2 = (await r2.json()) as any;
      const v2 = j2.adaptiveFormats.find((f: any) => f.type.startsWith("video/"));
      expect(v2.encoding).toBe("avc1.640028");
      expect(v2.url).toContain("fid=tier3-v-137");
      expect(v2.clen).toBe(String(h264Bytes.byteLength));
      expect(downloadedSelectors).toEqual(["399", "140", "137"]);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("marking a replaced target stale does not mark its replacement stale", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-stale-identity-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const { deps } = makeFakeVideoSource();
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), deps);
      await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));

      const rec = app.resolver.getCached("abc123XYZ99")!;
      const oldTarget = rec.targetsByFid.get("137")!;
      expect(oldTarget.kind).toBe("remote");
      const replacement = { ...(oldTarget as Extract<typeof oldTarget, { kind: "remote" }>), url: "https://rr2---new.googlevideo.com/videoplayback" };
      rec.targetsByFid.set("137", replacement);
      app.resolver.markTargetStale("abc123XYZ99", "137", oldTarget as Extract<typeof oldTarget, { kind: "remote" }>);
      expect(Boolean(replacement.stale)).toBe(false);
      app.resolver.markTargetStale("abc123XYZ99", "137", replacement);
      expect(replacement.stale).toBe(true);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("findMatchingYtDlpFormatId rejects a yt-dlp format whose URL lacks the expected lmt and xtags, and accepts one that carries both", async () => {
    const mp4Bytes = makeMp4StreamBytes(600);

    expect(
      findMatchingYtDlpFormatId(
        [
          {
            format_id: "137",
            ext: "mp4",
            protocol: "https",
            filesize: mp4Bytes.byteLength,
            url: `https://rr1---test.googlevideo.com/videoplayback?itag=137&clen=${mp4Bytes.byteLength}`,
          },
        ],
        {
          formatId: "137",
          itag: 137,
          clen: mp4Bytes.byteLength,
          lmt: "1700000111",
          xtags: "acont=original",
        },
      ),
    ).toBeNull();
    expect(
      findMatchingYtDlpFormatId(
        [
          {
            format_id: "137",
            ext: "mp4",
            protocol: "https",
            filesize: mp4Bytes.byteLength,
            url: `https://rr1---test.googlevideo.com/videoplayback?itag=137&clen=${mp4Bytes.byteLength}&lmt=1700000111&xtags=acont%3Doriginal`,
          },
        ],
        {
          formatId: "137",
          itag: 137,
          clen: mp4Bytes.byteLength,
          lmt: "1700000111",
          xtags: "acont=original",
        },
      ),
    ).toBe("137");
  });
});
