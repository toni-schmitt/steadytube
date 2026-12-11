import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { YtDlpError, type YtDlpRunner, type YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("Tier 3 recovery after a yt-dlp lookup timeout", () => {
  test("when the anonymous fresh lookup of an aged target times out, recovery skips the signed-in lookup, starts no Tier 3 download, and the request gets 503", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-extract-timeout-a-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origBytes = Buffer.alloc(1000, 0xaa);

      const recoveryExtractCalls: boolean[] = [];
      let phase = 1;
      let downloadCalls = 0;

      const ytDlpTimeout1b: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (phase === 2) {
            recoveryExtractCalls.push(useAuth);
            throw new YtDlpError("yt-dlp extraction queue busy: Semaphore queue full (256)", "timeout", "", null);
          }
          return {
            id: videoId,
            title: "Mid-Playback Timeout 1b",
            duration: 60,
            formats: [
              {
                format_id: "18",
                ext: "mp4",
                protocol: "https",
                vcodec: "avc1.42001E",
                acodec: "mp4a.40.2",
                width: 640,
                height: 360,
                fps: 30,
                tbr: 500,
                filesize: origBytes.byteLength,
                url: `https://rr1---t1.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origBytes.byteLength}&lmt=1700000100`,
              },
            ],
          };
        },
        async downloadFormat() {
          downloadCalls++;
          throw new Error("Should not start Tier 3 download after extraction timeout");
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "timeout-1b"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpTimeout1b,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/midTime1b01"));
      const muxedUrl = ((await vidRes.json()) as any).formatStreams[0].url as string;
      const cached = app.resolver.getCached("midTime1b01")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("18");
      if (target?.kind === "remote") target.resolvedAt = Date.now() - 30_000;

      phase = 2;
      const segRes = await app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(503);
      expect(recoveryExtractCalls).toEqual([false]);
      expect(downloadCalls).toBe(0);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when the signed-in lookup for a fresh target times out, recovery starts no Tier 3 download, and the request gets 503", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-extract-timeout-b-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origBytes = Buffer.alloc(1000, 0xaa);

      const recoveryExtractCalls: boolean[] = [];
      let phase = 1;
      let downloadCalls = 0;

      const ytDlpTimeout2: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (phase === 2) {
            recoveryExtractCalls.push(useAuth);
            throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
          }
          return {
            id: videoId,
            title: "Mid-Playback Timeout Step 2",
            duration: 60,
            formats: [
              {
                format_id: "18",
                ext: "mp4",
                protocol: "https",
                vcodec: "avc1.42001E",
                acodec: "mp4a.40.2",
                width: 640,
                height: 360,
                fps: 30,
                tbr: 500,
                filesize: origBytes.byteLength,
                url: `https://rr1---t1.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origBytes.byteLength}&lmt=1700000100`,
              },
            ],
          };
        },
        async downloadFormat() {
          downloadCalls++;
          throw new Error("Should not start Tier 3 download after Step 2 timeout");
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "timeout-step2"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpTimeout2,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/midTime2001"));
      const muxedUrl = ((await vidRes.json()) as any).formatStreams[0].url as string;

      phase = 2;
      const segRes = await app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(503);
      expect(recoveryExtractCalls).toEqual([true]);
      expect(downloadCalls).toBe(0);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when the anonymous fresh lookup times out and a compatible local buffer is cached, the request gets 206 without a download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-extract-timeout-c-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origBytes = Buffer.alloc(1000, 0xaa);

      const recoveryExtractCalls: boolean[] = [];
      let phase = 1;
      let downloadCalls = 0;

      const ytDlpTimeoutLocal: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (phase === 2) {
            recoveryExtractCalls.push(useAuth);
            throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
          }
          return {
            id: videoId,
            title: "Mid-Playback Timeout Reuse Local",
            duration: 60,
            formats: [
              {
                format_id: "18",
                ext: "mp4",
                protocol: "https",
                vcodec: "avc1.42001E",
                acodec: "mp4a.40.2",
                width: 640,
                height: 360,
                fps: 30,
                tbr: 500,
                filesize: origBytes.byteLength,
                url: `https://rr1---t1.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origBytes.byteLength}&lmt=1700000100`,
              },
            ],
          };
        },
        async downloadFormat() {
          downloadCalls++;
          throw new Error("Should reuse existing local file instead of downloading");
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "timeout-reuse-local"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpTimeoutLocal,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/midReuse001"));
      const muxedUrl = ((await vidRes.json()) as any).formatStreams[0].url as string;
      const cached = app.resolver.getCached("midReuse001")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("18");
      if (target?.kind === "remote") target.resolvedAt = Date.now() - 30_000;

      // Pre-populate a compatible local file in ephemeralStore for the same representation
      const localPath = app.ephemeralStore.getPathFor("midReuse001", "18-cached", "mp4");
      fs.writeFileSync(localPath, origBytes);
      app.ephemeralStore.register("midReuse001", "18-cached", localPath, "video/mp4", {
        formatId: "18",
        rev: "1700000100",
        xtags: null,
      });

      phase = 2;
      const segRes = await app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(206);
      expect(recoveryExtractCalls).toEqual([false]);
      expect(downloadCalls).toBe(0);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when the anonymous yt-dlp lookup for an aged InnerTube target times out, recovery skips the signed-in lookup, starts no Tier 3 download, and the request gets 503", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-extract-timeout-d-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(800);
      let phase = 1;
      const extractCalls: boolean[] = [];
      let downloadCalls = 0;

      const fastInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              if (phase === 2) {
                return { playability_status: { status: "ERROR" }, streaming_data: {} };
              }
              return {
                playability_status: { status: "OK" },
                basic_info: { title: "Fast InnerTube Aged", duration: 60 },
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                      mime_type: 'video/mp4; codecs="avc1.640028"',
                      width: 1920,
                      height: 1080,
                      fps: 30,
                      bitrate: 2000000,
                      content_length: mp4Bytes.byteLength,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                    {
                      itag: 140,
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=140&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                      mime_type: 'audio/mp4; codecs="mp4a.40.2"',
                      bitrate: 128000,
                      content_length: mp4Bytes.byteLength,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                  ],
                },
              };
            },
            async getInfo() {
              return { streaming_data: { adaptive_formats: [] }, basic_info: {}, watch_next_feed: [] };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      app = createApp(makeTestConfig(path.join(tmpDir, "aged-it-step1a-timeout"), { authEnabled: true }), {
        logger: noopLogger,
        innertube: fastInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(_id, { useAuth }) {
            extractCalls.push(useAuth);
            throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
          },
          async downloadFormat() {
            downloadCalls++;
            throw new Error("Should not call Tier 3 after Step 1a timeout");
          },
        },
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/agedItTime1"));
      expect(vidRes.status).toBe(200);
      const videoUrl = ((await vidRes.json()) as any).adaptiveFormats.find((f: any) => f.itag === "137").url as string;

      const cached = app.resolver.getCached("agedItTime1")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("137");
      if (target?.kind === "remote") target.resolvedAt = Date.now() - 30_000;

      phase = 2;
      const segRes = await app.fetch(new Request(videoUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(503);
      expect(extractCalls).toEqual([false]);
      expect(downloadCalls).toBe(0);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when a second request's fresh lookup times out while a Tier 3 download is running, both requests get 206 and only one download is made", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-extract-timeout-e-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origBytes = Buffer.alloc(1000, 0xaa);

      let phase = 1;
      let downloadCalls = 0;
      let downloadStarted!: () => void;
      let releaseDownload!: () => void;
      const downloadStartedPromise = new Promise<void>((r) => { downloadStarted = r; });
      const releaseDownloadPromise = new Promise<void>((r) => { releaseDownload = r; });
      let timedOutExtractCalls = 0;

      const ytDlpJoinInflight: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          if (phase === 2) {
            timedOutExtractCalls++;
            throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
          }
          return {
            id: videoId,
            title: "Join Inflight Tier 3 On Timeout",
            duration: 60,
            formats: [
              {
                format_id: "18",
                ext: "mp4",
                protocol: "https",
                vcodec: "avc1.42001E",
                acodec: "mp4a.40.2",
                width: 640,
                height: 360,
                fps: 30,
                tbr: 500,
                filesize: origBytes.byteLength,
                url: `https://rr1---join.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origBytes.byteLength}&lmt=1700000100`,
              },
            ],
          };
        },
        async downloadFormat(_id, _sel, outPath) {
          downloadCalls++;
          downloadStarted();
          await releaseDownloadPromise;
          fs.writeFileSync(outPath, origBytes);
          return outPath;
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "timeout-join-inflight"), { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: ytDlpJoinInflight,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/joinInf0001"));
      const muxedUrl = ((await vidRes.json()) as any).formatStreams[0].url as string;

      // Request 1 starts a non-progressive Tier 3 download (target is <20s old so Step 1b is skipped)
      const req1Promise = app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      let req2Promise: Promise<Response> | null = null;
      try {
        let startTimer: ReturnType<typeof setTimeout> | null = null;
        const started = await Promise.race([
          downloadStartedPromise.then(() => true),
          new Promise<boolean>((resolve) => {
            startTimer = setTimeout(() => resolve(false), 2_000);
          }),
        ]);
        if (startTimer) clearTimeout(startTimer);
        expect(started).toBe(true);

        // Age the target while Request 1's download is still in flight; Request 2 hits a Step 1b timeout
        const cached = app.resolver.getCached("joinInf0001")!;
        cached.resolvedAt = Date.now() - 30_000;
        const target = cached.targetsByFid.get("18");
        if (target?.kind === "remote") target.resolvedAt = Date.now() - 30_000;
        phase = 2;

        req2Promise = app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=100-199" } }));
        // Wait for Request 2's Step 1b timeout to run and join the in-flight Tier 3 promise
        const waitDeadline = Date.now() + 2_000;
        while (timedOutExtractCalls < 1 && Date.now() < waitDeadline) {
          await new Promise((r) => setTimeout(r, 10));
        }
        expect(timedOutExtractCalls).toBe(1);

        releaseDownload();
        const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
        expect(res1.status).toBe(206);
        expect(res2.status).toBe(206);
        expect(downloadCalls).toBe(1);
      } finally {
        releaseDownload();
        await Promise.allSettled(req2Promise ? [req1Promise, req2Promise] : [req1Promise]);
        app.stop();
      }
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
