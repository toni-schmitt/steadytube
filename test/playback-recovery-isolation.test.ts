import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("Mid-playback recovery state machine", () => {
  test("skips mid-playback Tier 3 when requested Range offset is too far ahead without poisoning byte-0 fallback", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-far-offset-"));
    try {
      const totalClen = MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES + 10 * 1024 * 1024; // 74 MiB (< 100 MiB cap)
      let progressiveStarts = 0;

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Far Offset Video",
            duration: 600,
            channel: "Creator",
            channel_id: "UC1234567890123456789012",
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
                filesize: totalClen,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=600.000&expire=1999999999&clen=${totalClen}`,
              },
            ],
          };
        },
        async downloadFormat() {
          throw new Error("unused");
        },
        async startProgressiveDownload(videoId, formatSelector, outputPath, opts): Promise<ProgressiveDownloadHandle> {
          progressiveStarts++;
          const tmpPath = `${outputPath}.near.tmp.mp4`;
          const validPrefix = makeMp4StreamBytes(720); // valid 0..231 init + 232..303 sidx
          fs.writeFileSync(tmpPath, validPrefix);
          const done = new Promise<{ filePath: string; size: number }>(() => {});
          return {
            videoId,
            formatId: opts.cacheFormatId || formatSelector,
            mimeType: opts.mimeType,
            expectedSize: opts.expectedSize,
            done,
            getReadablePath: () => tmpPath,
            getAvailableBytes: () => validPrefix.byteLength,
            getStatus: () => "downloading",
            getError: () => null,
            touch: () => {},
            cancel: () => {},
            waitForBytes: () => Promise.resolve(),
          };
        },
      };

      const fakeInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      content_length: totalClen,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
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

      const mockFetchRaw = async () => new Response("Forbidden", { status: 403 });

      const app = createApp(
        makeTestConfig(tmpDir, { authEnabled: false, maxCacheBytes: 200 * 1024 * 1024 }),
        {
          logger: noopLogger,
          ytDlp: mockYtDlp,
          innertube: fakeInnertube,
          fetchRawFn: mockFetchRaw,
        },
      );

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const vidJson = (await vidRes.json()) as any;
      const playUrl = vidJson.adaptiveFormats[0].url as string;

      // Request far ahead (> 64 MiB): must skip Tier 3 and return 503 without starting download
      const farStart = MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES + 1024;
      const farRes = await app.fetch(
        new Request(playUrl, { headers: { Range: `bytes=${farStart}-${farStart + 99}` } }),
      );
      expect(farRes.status).toBe(503);
      expect(progressiveStarts).toBe(0);

      // Subsequent request near byte 0: MUST NOT be blocked by cooldown -> starts progressive Tier 3!
      const nearRes = await app.fetch(
        new Request(playUrl, { headers: { Range: "bytes=0-99" } }),
      );
      expect(nearRes.status).toBe(206);
      expect(nearRes.headers.get("x-steadytube-tier")).toBe("3-stream");
      expect(progressiveStarts).toBe(1);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("incompatible mid-playback recovery never poisons cache or clobbers parallel Tier 3 tracks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-compat-"));
    try {
      const mp4Bytes = makeMp4StreamBytes(1000);
      let extractCalls = 0;

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          extractCalls++;
          // Initial Tier 1 gives clen=mp4Bytes.byteLength; Tier 2 returns an INCOMPATIBLE clen (+500)!
          const clen = useAuth ? mp4Bytes.byteLength + 500 : mp4Bytes.byteLength;
          return {
            id: videoId,
            title: "Compat Isolation Test",
            duration: 120,
            channel: "Creator",
            channel_id: "UC1234567890123456789012",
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
                url: `https://rr1---${useAuth ? "tier2-bad" : "tier1"}.googlevideo.com/videoplayback?itag=137&dur=120.000&expire=1999999999&clen=${clen}`,
              },
              {
                format_id: "140",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                asr: 44100,
                audio_channels: 2,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---${useAuth ? "tier2-bad" : "tier1"}.googlevideo.com/videoplayback?itag=140&dur=120.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() {
          throw new Error("tier3 disabled for this assertion");
        },
      };

      const fakeInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    { itag: 137, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    { itag: 140, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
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

      const cfg = makeTestConfig(tmpDir, { authEnabled: true });
      cfg.playback.ephemeralBuffer.enabled = false;
      const app = createApp(cfg, {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: fakeInnertube,
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(vidRes.status).toBe(200);
      const vidJson = (await vidRes.json()) as any;
      const videoUrl = vidJson.adaptiveFormats.find((f: any) => f.itag === "137").url as string;

      // Simulate audio track 140 already promoted to Tier 3 local buffer on the live record
      const audioPath = app.ephemeralStore.getPathFor("abc123XYZ99", "140", "m4a");
      fs.writeFileSync(audioPath, mp4Bytes);
      app.ephemeralStore.register("abc123XYZ99", "140", audioPath, "audio/mp4");
      const liveRec = app.resolver.getCached("abc123XYZ99")!;
      liveRec.targetsByFid.set("140", {
        kind: "local",
        videoId: "abc123XYZ99",
        formatId: "140",
        itag: 140,
        filePath: audioPath,
        mimeType: "audio/mp4",
        size: mp4Bytes.byteLength,
        tier: 3,
      });

      // Video 137 hits 403 -> Tier 2 returns incompatible clen -> must fail cleanly WITHOUT poisoning cache!
      const res = await app.fetch(new Request(videoUrl, { headers: { Range: "bytes=0-99" } }));
      expect(res.status).toBe(503);
      expect(extractCalls).toBe(2);

      // Cached 137 must STILL point to original Tier 1 URL (NOT tier2-bad)
      const cached137 = app.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(cached137?.kind).toBe("remote");
      if (cached137?.kind === "remote") {
        expect(cached137.url).toContain("tier1");
        expect(cached137.url).not.toContain("tier2-bad");
      }

      // Parallel audio track 140 must STILL be Tier 3 local!
      const cached140 = app.resolver.getStreamTarget("abc123XYZ99", "140", 140);
      expect(cached140?.kind).toBe("local");

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
