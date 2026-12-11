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

describe("Tier 3 recovery after a fresh yt-dlp lookup", () => {
  test("a non-DASH target whose fresh lookup reports a new revision of the same length gets 503 without a download, and reloading the video then returns the new revision", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-a-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origLen = 1000;
      const wrongBytes = Buffer.alloc(origLen, 0xbb);
      let extractPhase = 1;
      let downloadCalls = 0;

      const ytDlpNonDash: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          const lmt = extractPhase === 1 ? "1700000100" : "1700000200";
          return {
            id: videoId,
            title: "Non-DASH Revision Drift",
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
                filesize: origLen,
                url: `https://rr1---p${extractPhase}.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origLen}&lmt=${lmt}`,
              },
            ],
          };
        },
        async downloadFormat(_id, _sel, outPath) {
          downloadCalls++;
          fs.writeFileSync(outPath, wrongBytes);
          return outPath;
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "non-dash"), { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: ytDlpNonDash,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes1 = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/nonDashRev1"));
      expect(vidRes1.status).toBe(200);
      const vidJson1 = (await vidRes1.json()) as any;
      const muxedUrl = vidJson1.formatStreams[0].url as string;
      expect(muxedUrl).toContain("rev=1700000100");

      // Age the Tier 1 yt-dlp target so Step 1b performs a fresh yt-dlp lookup
      const cached = app.resolver.getCached("nonDashRev1")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("18");
      if (target?.kind === "remote") {
        target.resolvedAt = Date.now() - 30_000;
      }

      // Upstream now serves a different revision (lmt=1700000200) of equal byte length
      extractPhase = 2;
      const segRes = await app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(503);
      expect(downloadCalls).toBe(0);
      expect(app.ephemeralStore.findEntriesForVideo("nonDashRev1")).toEqual([]);

      // Metadata refresh was flagged so reloading video metadata surfaces the new revision
      const vidRes2 = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/nonDashRev1"));
      expect(vidRes2.status).toBe(200);
      const vidJson2 = (await vidRes2.json()) as any;
      expect(vidJson2.formatStreams[0].url).toContain("rev=1700000200");
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an aged Tier 1 DASH target whose fresh lookup reports a different clen gets 503 without starting a download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-b-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(800);
      let extractPhase = 1;
      let downloadCalls = 0;
      let progressiveCalls = 0;

      const ytDlpDash: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          const clen = extractPhase === 1 ? mp4Bytes.byteLength : mp4Bytes.byteLength + 500;
          return {
            id: videoId,
            title: "DASH Clen Drift",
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
                url: `https://rr1---p${extractPhase}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${clen}`,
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
                url: `https://rr1---p${extractPhase}.googlevideo.com/videoplayback?itag=140&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat(_id, _sel, outPath) {
          downloadCalls++;
          fs.writeFileSync(outPath, Buffer.alloc(mp4Bytes.byteLength + 500));
          return outPath;
        },
        async startProgressiveDownload() {
          progressiveCalls++;
          throw new Error("Should not start progressive Tier 3 when fresh lookup unmatched");
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "dash-step1b"), { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: ytDlpDash,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/dashStep1b1"));
      expect(vidRes.status).toBe(200);
      const vidJson = (await vidRes.json()) as any;
      const videoUrl = vidJson.adaptiveFormats.find((f: any) => f.itag === "137").url as string;

      const cached = app.resolver.getCached("dashStep1b1")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("137");
      if (target?.kind === "remote") {
        target.resolvedAt = Date.now() - 30_000;
      }

      extractPhase = 2;
      const segRes = await app.fetch(new Request(videoUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(503);
      expect(downloadCalls).toBe(0);
      expect(progressiveCalls).toBe(0);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an aged Tier 2 target whose fresh signed-in lookup reports a new revision gets 503 without a download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-c-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origLen = 1000;
      let authExtractCount = 0;
      let downloadCalls = 0;

      const ytDlpTier2: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (!useAuth) {
            throw new YtDlpError("Sign in to confirm you're not a bot", "bot_check", "", 1);
          }
          authExtractCount++;
          const lmt = authExtractCount === 1 ? "1700000100" : "1700000200";
          return {
            id: videoId,
            title: "Tier 2 Revision Drift",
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
                filesize: origLen,
                url: `https://rr1---t2p${authExtractCount}.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origLen}&lmt=${lmt}`,
              },
            ],
          };
        },
        async downloadFormat(_id, _sel, outPath) {
          downloadCalls++;
          fs.writeFileSync(outPath, Buffer.alloc(origLen, 0xcc));
          return outPath;
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "tier2-step2"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpTier2,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/tier2Drift1"));
      expect(vidRes.status).toBe(200);
      const vidJson = (await vidRes.json()) as any;
      const muxedUrl = vidJson.formatStreams[0].url as string;

      const cached = app.resolver.getCached("tier2Drift1")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("18");
      if (target?.kind === "remote") {
        target.resolvedAt = Date.now() - 30_000;
      }

      const segRes = await app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(503);
      expect(authExtractCount).toBe(2);
      expect(downloadCalls).toBe(0);
      expect(app.ephemeralStore.findEntriesForVideo("tier2Drift1")).toEqual([]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an aged target whose fresh lookup lists the format only through HLS with a new revision gets 503 without a download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-d-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origLen = 1000;
      let extractPhase = 1;
      let downloadCalls = 0;

      const ytDlpHlsOnly: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          if (extractPhase === 1) {
            return {
              id: videoId,
              title: "HLS Drift",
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
                  filesize: origLen,
                  url: `https://rr1---p1.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origLen}&lmt=1700000100`,
                },
              ],
            };
          }
          return {
            id: videoId,
            title: "HLS Drift",
            duration: 60,
            formats: [
              {
                format_id: "18",
                ext: "mp4",
                protocol: "m3u8_native",
                vcodec: "avc1.42001E",
                acodec: "mp4a.40.2",
                width: 640,
                height: 360,
                fps: 30,
                tbr: 500,
                filesize: origLen,
                url: `https://manifest.googlevideo.com/api/manifest/hls_playlist?itag=18&dur=60&expire=1999999999&clen=${origLen}&lmt=1700000200`,
              },
            ],
          };
        },
        async downloadFormat(_id, _sel, outPath) {
          downloadCalls++;
          fs.writeFileSync(outPath, Buffer.alloc(origLen, 0xdd));
          return outPath;
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "hls-only-drift"), { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: ytDlpHlsOnly,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/hlsDrift001"));
      expect(vidRes.status).toBe(200);
      const muxedUrl = ((await vidRes.json()) as any).formatStreams[0].url as string;

      const cached = app.resolver.getCached("hlsDrift001")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("18");
      if (target?.kind === "remote") target.resolvedAt = Date.now() - 30_000;

      extractPhase = 2;
      const segRes = await app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(503);
      expect(downloadCalls).toBe(0);
      expect(app.ephemeralStore.findEntriesForVideo("hlsDrift001")).toEqual([]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a format dropped from the direct record because its range probe got 403 still matches the yt-dlp listing and is served through Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-e-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(800);
      let probeMode: "ok" | "403" = "ok";
      let downloadCalls = 0;

      const noHintInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return { streaming_data: { adaptive_formats: [] }, basic_info: {}, watch_next_feed: [] };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const ytDlpProbe403: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Probe 403 Recovery",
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
                url: `https://rr1---p403.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}&lmt=1700000100`,
              },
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
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---p403.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}&lmt=1700000100`,
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outPath) {
          expect(selector).toBe("137");
          downloadCalls++;
          fs.writeFileSync(outPath, mp4Bytes);
          return outPath;
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "probe-403"), { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: ytDlpProbe403,
        innertube: noHintInnertube,
        fetchRawFn: async (_u, init) => {
          if (probeMode === "ok") {
            const rangeHdr = new Headers(init?.headers).get("range") || "bytes=0-16383";
            const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHdr)!;
            const start = Number(m[1]);
            const end = Math.min(Number(m[2]), mp4Bytes.byteLength - 1);
            return new Response(mp4Bytes.subarray(start, end + 1), {
              status: 206,
              headers: {
                "Content-Type": "video/mp4",
                "Content-Range": `bytes ${start}-${end}/${mp4Bytes.byteLength}`,
                "Content-Length": String(end - start + 1),
              },
            });
          }
          return new Response("Forbidden", { status: 403 });
        },
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/probe403001"));
      expect(vidRes.status).toBe(200);
      const videoUrl = ((await vidRes.json()) as any).adaptiveFormats.find((f: any) => f.itag === "137").url as string;

      const cached = app.resolver.getCached("probe403001")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("137");
      if (target?.kind === "remote") target.resolvedAt = Date.now() - 30_000;

      // Direct fetches + range probes now return 403 -> Step 1b drops 137 from direct record,
      // but raw listing still matches 137 so Tier 3 MUST proceed and serve 206!
      probeMode = "403";
      const segRes = await app.fetch(new Request(videoUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(206);
      expect(downloadCalls).toBe(1);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
