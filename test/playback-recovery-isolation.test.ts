import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("Mid-playback recovery state machine", () => {
  test("skips mid-playback Tier 3 when requested Range offset is too far ahead without poisoning byte-0 fallback", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-far-offset-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const totalClen = MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES + 10 * 1024 * 1024; // 74 MiB (< 100 MiB cap)
      let progressiveStarts = 0;

      const mockYtDlp: YtDlpRunner = {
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
          // Runs until cancelled, and cancelling fails it, as a real download does when the app stops.
          let rejectDone!: (err: Error) => void;
          const done = new Promise<{ filePath: string; size: number }>((_, reject) => { rejectDone = reject; });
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
            cancel: (reason) => rejectDone(new Error(reason ?? "cancelled")),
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

      app = createApp(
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
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("incompatible mid-playback recovery never poisons cache or clobbers parallel Tier 3 tracks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-compat-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(1000);
      let extractCalls = 0;

      const mockYtDlp: YtDlpRunner = {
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
      app = createApp(cfg, {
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
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("playback URLs bind rev and xtags, and remote recovery accepts a Tier 2 candidate only when its index bytes match those already served", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rev-digest-"));
    let appC2: ReturnType<typeof createApp> | undefined;
    try {
      const mp4A = makeMp4StreamBytes(600);
      const mp4B = makeMp4StreamBytes(600);
      // Same length & same box boundaries (0-231 / 232-303), but different sidx payload byte!
      mp4B[250] = (mp4B[250] ?? 0) ^ 0xff;

      let phase = 1;
      let candidateBytes = mp4B;
      const ytDlpC2: YtDlpRunner = {
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          const hostTag = useAuth ? `tier2-p${phase}` : "tier1";
          return {
            id: videoId,
            title: "Digest Verify Recovery",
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
                filesize: mp4A.byteLength,
                url: `https://rr1---${hostTag}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4A.byteLength}&lmt=1700000111&xtags=acont%3Doriginal`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      let failTier1 = false;
      appC2 = createApp(makeTestConfig(tmpDir, { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpC2,
        innertube: makeMockInnertube(),
        fetchRawFn: async (input, init) => {
          const u = input.toString();
          const range = new Headers(init?.headers).get("range") || "";
          if (u.includes("tier1") && failTier1) {
            return new Response("Forbidden", { status: 403 });
          }
          const src = u.includes("tier1") ? mp4A : candidateBytes;
          const m = /^bytes=(\d+)-(\d+)$/.exec(range);
          if (!m) {
            return new Response(src, {
              status: 200,
              headers: { "Content-Length": String(src.byteLength) },
            });
          }
          const s = Number(m[1]);
          const e = Number(m[2]);
          const slice = src.slice(s, e + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              "Content-Range": `bytes ${s}-${e}/${src.byteLength}`,
              "Content-Length": String(slice.byteLength),
            },
          });
        },
      });
      // Disable Tier 3 so we isolate remote recovery verification
      appC2.config.playback.ephemeralBuffer.enabled = false;

      const vJson = (await (await appC2.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any;
      const playUrl = vJson.adaptiveFormats[0].url as string;
      // C3: Issued URL must bind rev (lmt) and xtags!
      expect(playUrl).toContain("rev=1700000111");
      expect(playUrl).toContain("xtags=acont%3Doriginal");

      // Mismatched rev or xtags MUST return 410 Gone
      const badRevUrl = playUrl.replace("rev=1700000111", "rev=1700000999");
      expect((await appC2.fetch(new Request(badRevUrl, { headers: { Range: "bytes=0-49" } }))).status).toBe(410);
      const badXtagsUrl = playUrl.replace("xtags=acont%3Doriginal", "xtags=acont%3Ddubbed");
      expect((await appC2.fetch(new Request(badXtagsUrl, { headers: { Range: "bytes=0-49" } }))).status).toBe(410);

      // Shaka fetches sidx range 232-303 -> daemon captures authoritative indexHash for mp4A
      const idxRes = await appC2.fetch(new Request(playUrl, { headers: { Range: "bytes=232-303" } }));
      expect(idxRes.status).toBe(206);
      await idxRes.arrayBuffer();

      // Now Tier 1 returns 403; Tier 2 returns SAME clen/layout/lmt/xtags, DIFFERENT sidx bytes (mp4B) -> MUST reject!
      failTier1 = true;
      candidateBytes = mp4B;
      const rejRes = await appC2.fetch(new Request(playUrl, { headers: { Range: "bytes=304-353" } }));
      expect(rejRes.status).toBe(503);
      const tAfterReject = appC2.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(tAfterReject?.kind === "remote" && tAfterReject.url.includes("tier1")).toBe(true);

      // Next, fresh record with matching Tier 2 bytes (mp4A) MUST pass remote digest verification and serve 206!
      phase = 2;
      failTier1 = false;
      appC2.resolver.invalidateVideo("abc123XYZ99");
      const vJson2 = (await (await appC2.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any;
      const playUrl2 = vJson2.adaptiveFormats[0].url as string;
      const idxRes2 = await appC2.fetch(new Request(playUrl2, { headers: { Range: "bytes=232-303" } }));
      expect(idxRes2.status).toBe(206);
      await idxRes2.arrayBuffer();

      failTier1 = true;
      candidateBytes = mp4A;
      const okRes = await appC2.fetch(new Request(playUrl2, { headers: { Range: "bytes=304-353" } }));
      expect(okRes.status).toBe(206);
      expect(okRes.headers.get("x-steadytube-tier")).toBe("2");
    } finally {
      appC2?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
