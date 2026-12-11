import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("Mid-playback recovery state machine", () => {
  test("an in-flight recovery for an old representation does not leak its result to a concurrent recovery for a newer one", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-recovery-leak-"));
    let appA: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Old = makeMp4StreamBytes(600); // layout 0-231_232-303, len 912
      const mp4New = makeMp4StreamBytes(800); // layout 0-231_232-303, len 1112
      let phase = 1;
      let releaseOldRecovery!: () => void;
      let oldRecoveryStarted!: () => void;
      const oldStartedPromise = new Promise<void>((r) => { oldRecoveryStarted = r; });

      const ytDlpA: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (useAuth && phase === 1) {
            oldRecoveryStarted();
            await new Promise<void>((r) => { releaseOldRecovery = r; });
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
                  filesize: mp4Old.byteLength,
                  url: `https://rr1---old-tier2.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Old.byteLength}`,
                },
              ],
            };
          }
          const bytes = phase === 1 ? mp4Old : mp4New;
          const tag = useAuth ? "new-tier2" : phase === 1 ? "old-tier1" : "new-tier1";
          return {
            id: videoId,
            title: `Phase ${phase}`,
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
                url: `https://rr1---${tag}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${bytes.byteLength}`,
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
        ytDlp: ytDlpA,
        innertube: makeMockInnertube(),
        fetchRawFn: async (input) => {
          const u = input.toString();
          if (u.includes("tier1")) return new Response("Forbidden", { status: 403 });
          const bytes = u.includes("old-tier2") ? mp4Old : mp4New;
          return new Response(bytes.slice(0, 50), {
            status: 206,
            headers: {
              "Content-Range": `bytes 0-49/${bytes.byteLength}`,
              "Content-Length": "50",
            },
          });
        },
      });

      const oldUrl = (((await (await appA.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url) as string;
      const oldReq = appA.fetch(new Request(oldUrl, { headers: { Range: "bytes=0-49" } }));
      await oldStartedPromise;

      // Refresh cache to new representation while old recovery is still suspended
      phase = 2;
      appA.resolver.invalidateVideo("abc123XYZ99");
      const newUrl = (((await (await appA.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url) as string;

      // Concurrent request for NEW representation MUST NOT receive old representation's Content-Range total!
      const newReq = appA.fetch(new Request(newUrl, { headers: { Range: "bytes=0-49" } }));
      releaseOldRecovery();
      const [oldRes, newRes] = await Promise.all([oldReq, newReq]);
      expect(oldRes.status).toBe(206);
      expect(oldRes.headers.get("content-range")).toBe(`bytes 0-49/${mp4Old.byteLength}`);
      expect(newRes.status).toBe(206);
      expect(newRes.headers.get("content-range")).toBe(`bytes 0-49/${mp4New.byteLength}`);
    } finally {
      appA?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an active progressive download for one DASH layout is not reused or relabeled under another layout", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-progressive-relabel-"));
    let appB: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Old = makeMp4StreamBytes(600);

      let layoutBActive = false;
      const dynInnertubeB = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      content_length: mp4Old.byteLength,
                      init_range: { start: 0, end: layoutBActive ? 199 : 231 },
                      index_range: { start: layoutBActive ? 200 : 232, end: layoutBActive ? 271 : 303 },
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

      const ytDlpB: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Active Prog Identity",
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
                filesize: mp4Old.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Old.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
        async startProgressiveDownload(videoId, formatSelector, outputPath, opts): Promise<ProgressiveDownloadHandle> {
          const tmpPath = `${outputPath}.active.tmp.mp4`;
          fs.writeFileSync(tmpPath, mp4Old);
          return {
            videoId,
            formatId: opts.cacheFormatId || formatSelector,
            mimeType: opts.mimeType,
            expectedSize: opts.expectedSize,
            done: new Promise(() => {}), // Stays active
            getReadablePath: () => tmpPath,
            getAvailableBytes: () => mp4Old.byteLength,
            getStatus: () => "downloading",
            getError: () => null,
            touch: () => {},
            cancel: () => {},
            waitForBytes: () => Promise.resolve(),
          };
        },
      };

      appB = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: ytDlpB,
        innertube: dynInnertubeB,
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const urlLayoutA = (((await (await appB.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url) as string;
      const resLayoutA = await appB.fetch(new Request(urlLayoutA, { headers: { Range: "bytes=0-49" } }));
      expect(resLayoutA.status).toBe(206);
      expect(resLayoutA.headers.get("x-steadytube-tier")).toBe("3-stream");

      // Cache refreshes to same fid + same length, DIFFERENT layout B while layout A download is still active
      layoutBActive = true;
      appB.resolver.invalidateVideo("abc123XYZ99");
      const urlLayoutB = (((await (await appB.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url) as string;
      expect(urlLayoutB).toContain("layout=0-199_200-271");

      // Request for layout B MUST NOT reuse layout A's active progressive bytes or publish it as layout B!
      const resLayoutB = await appB.fetch(new Request(urlLayoutB, { headers: { Range: "bytes=0-49" } }));
      expect(resLayoutB.status).toBe(503);
      const targetB = appB.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(targetB?.kind).toBe("remote");
    } finally {
      appB?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a far-seek cache miss beyond 64 MiB never starts a cold Tier 3 download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-far-seek-miss-"));
    let appM5: ReturnType<typeof createApp> | undefined;
    try {
      let coldDownloads = 0;
      appM5 = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("remote failed"); },
          async downloadFormat() {
            coldDownloads++;
            throw new Error("must not start cold Tier 3 on far-seek cache miss");
          },
        },
      });
      const farMiss = await appM5.fetch(
        new Request(
          "http://127.0.0.1:8787/videoplayback?v=abc123XYZ99&fid=tier3-v-137&itag=137&clen=90000000",
          { headers: { Range: "bytes=70000000-70000999" } },
        ),
      );
      expect(farMiss.status).not.toBe(206);
      expect(coldDownloads).toBe(0);
    } finally {
      appM5?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("running out of compatible recovery targets marks the record for refresh, so a reload gets the new layout", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-recovery-exhausted-"));
    let appM6: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let layoutPhase = 1;
      const dynIt = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      init_range: { start: 0, end: layoutPhase === 1 ? 231 : 199 },
                      index_range: { start: layoutPhase === 1 ? 232 : 200, end: layoutPhase === 1 ? 303 : 271 },
                    },
                    {
                      itag: 140,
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

      const ytDlpM6: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (useAuth) layoutPhase = 2;
          return {
            id: videoId,
            title: "Reload Refresh",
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
                url: `https://rr1---p${layoutPhase}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
              {
                format_id: "140",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---p${layoutPhase}.googlevideo.com/videoplayback?itag=140&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      const cfgM6 = makeTestConfig(tmpDir, { authEnabled: true });
      cfgM6.playback.ephemeralBuffer.enabled = false;
      appM6 = createApp(cfgM6, {
        logger: noopLogger,
        ytDlp: ytDlpM6,
        innertube: dynIt,
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const mpd1 = await (await appM6.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/abc123XYZ99"))).text();
      expect(mpd1).toContain("layout=0-231_232-303");

      // Segment fails 403 -> Tier 2 discovers layout 0-199_200-271 -> Tier 3 disabled -> returns 503
      const url1 = /<BaseURL>([^<]+itag=137[^<]*)<\/BaseURL>/.exec(mpd1)![1]!.replaceAll("&amp;", "&");
      const segFail = await appM6.fetch(new Request(url1, { headers: { Range: "bytes=0-49" } }));
      expect(segFail.status).toBe(503);

      // Fresh MPD request MUST return the NEW layout instead of reissuing the stale broken manifest!
      const mpd2 = await (await appM6.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/abc123XYZ99"))).text();
      expect(mpd2).toContain("layout=0-199_200-271");
    } finally {
      appM6?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an audio-only Tier 1 result escalates the DASH manifest to Tier 2 for a complete video and audio pair", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-mpd-pair-"));
    let appM9: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      const tierCalls: boolean[] = [];
      const ytDlpM9: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          tierCalls.push(useAuth);
          const audioFmt = {
            format_id: "140",
            ext: "m4a",
            protocol: "https",
            container: "m4a_dash",
            vcodec: "none",
            acodec: "mp4a.40.2",
            tbr: 128,
            filesize: mp4Bytes.byteLength,
            url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
          };
          const videoFmt = {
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
          };
          // Tier 1 returns ONLY audio; Tier 2 returns both video + audio
          return {
            id: videoId,
            title: "Incomplete DASH Escalation",
            duration: 60,
            formats: useAuth ? [videoFmt, audioFmt] : [audioFmt],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      const itM9 = {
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

      appM9 = createApp(makeTestConfig(tmpDir, { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpM9,
        innertube: itM9,
      });
      const mpdRes = await appM9.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/abc123XYZ99"));
      expect(mpdRes.status).toBe(200);
      const mpdXml = await mpdRes.text();
      expect(mpdXml).toContain('mimeType="video/mp4"');
      expect(mpdXml).toContain('mimeType="audio/mp4"');
      expect(tierCalls).toEqual([false, true]);
    } finally {
      appM9?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
