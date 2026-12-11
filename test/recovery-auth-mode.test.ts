import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("Tier 3 recovery auth mode", () => {
  test("when the anonymous refresh confirms the selector and the signed-in refresh does not, Tier 3 downloads anonymously and serves 206", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-f1-"));
    let app1: ReturnType<typeof createApp> | undefined;
    try {
      const origBytes = Buffer.alloc(1000, 0xaa);
      const downloadCalls: Array<{ useAuth: boolean; selector: string }> = [];
      let failAnonDownload = false;

      const ytDlpAnonVerifiedAuthMismatch: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          const lmt = useAuth ? "1700000200" : "1700000100";
          return {
            id: videoId,
            title: "Anon Verified Auth Mismatch",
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
                // Anonymous refresh returns the same failed URL; signed-in returns a different rev
                url: `https://rr1---${useAuth ? "auth" : "anon"}.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origBytes.byteLength}&lmt=${lmt}`,
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outPath, { useAuth }) {
          downloadCalls.push({ useAuth, selector });
          if (failAnonDownload) {
            throw new Error("anon download failed");
          }
          fs.writeFileSync(outPath, origBytes);
          return outPath;
        },
      };

      app1 = createApp(makeTestConfig(path.join(tmpDir, "anon-ok-auth-miss-1"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpAnonVerifiedAuthMismatch,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes1 = await app1.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/anonOkAuth1"));
      expect(vidRes1.status).toBe(200);
      const muxedUrl1 = ((await vidRes1.json()) as any).formatStreams[0].url as string;
      const cached1 = app1.resolver.getCached("anonOkAuth1")!;
      cached1.resolvedAt = Date.now() - 30_000;
      const target1 = cached1.targetsByFid.get("18");
      if (target1?.kind === "remote") target1.resolvedAt = Date.now() - 30_000;

      const segRes1 = await app1.fetch(new Request(muxedUrl1, { headers: { Range: "bytes=0-99" } }));
      expect(segRes1.status).toBe(206);
      expect(downloadCalls).toEqual([{ useAuth: false, selector: "18" }]);
      const metrics1 = app1.resolver.getMetrics();
      expect(metrics1.totalRequests).toBe(3);
      expect(metrics1.tier1Hits + metrics1.tier2Hits).toBe(3);
    } finally {
      app1?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when the anonymous download fails after the signed-in refresh did not confirm the selector, the request gets 503 without a signed-in download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-f2-"));
    let app2: ReturnType<typeof createApp> | undefined;
    try {
      const origBytes = Buffer.alloc(1000, 0xaa);
      const downloadCalls: Array<{ useAuth: boolean; selector: string }> = [];
      let failAnonDownload = false;

      const ytDlpAnonVerifiedAuthMismatch: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          const lmt = useAuth ? "1700000200" : "1700000100";
          return {
            id: videoId,
            title: "Anon Verified Auth Mismatch",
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
                // Anonymous refresh returns the same failed URL; signed-in returns a different rev
                url: `https://rr1---${useAuth ? "auth" : "anon"}.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origBytes.byteLength}&lmt=${lmt}`,
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outPath, { useAuth }) {
          downloadCalls.push({ useAuth, selector });
          if (failAnonDownload) {
            throw new Error("anon download failed");
          }
          fs.writeFileSync(outPath, origBytes);
          return outPath;
        },
      };

      failAnonDownload = true;
      app2 = createApp(makeTestConfig(path.join(tmpDir, "anon-ok-auth-miss-2"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpAnonVerifiedAuthMismatch,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes2 = await app2.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/anonOkAuth2"));
      const muxedUrl2 = ((await vidRes2.json()) as any).formatStreams[0].url as string;
      const cached2 = app2.resolver.getCached("anonOkAuth2")!;
      cached2.resolvedAt = Date.now() - 30_000;
      const target2 = cached2.targetsByFid.get("18");
      if (target2?.kind === "remote") target2.resolvedAt = Date.now() - 30_000;

      const segRes2 = await app2.fetch(new Request(muxedUrl2, { headers: { Range: "bytes=0-99" } }));
      expect(segRes2.status).toBe(503);
      expect(downloadCalls).toEqual([{ useAuth: false, selector: "18" }]);
    } finally {
      app2?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when the anonymous refresh misses and the signed-in refresh confirms the selector, Tier 3 downloads signed in", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-g-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(800);
      let phase = 1;
      const downloadCalls: Array<{ useAuth: boolean; selector: string }> = [];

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

      const ytDlpAnonMissAuthOk: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          const lmt = phase === 2 && !useAuth ? "1700000200" : "1700000100";
          return {
            id: videoId,
            title: "Anon Miss Auth Ok",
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
                url: `https://rr1---${useAuth ? "auth" : "anon"}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}&lmt=${lmt}`,
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outPath, { useAuth }) {
          downloadCalls.push({ useAuth, selector });
          fs.writeFileSync(outPath, mp4Bytes);
          return outPath;
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "anon-miss-auth-ok"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpAnonMissAuthOk,
        innertube: noHintInnertube,
        fetchRawFn: async (_u, init) => {
          if (phase === 1) {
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

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/authOnlyOk1"));
      const videoUrl = ((await vidRes.json()) as any).adaptiveFormats.find((f: any) => f.itag === "137").url as string;
      const cached = app.resolver.getCached("authOnlyOk1")!;
      cached.resolvedAt = Date.now() - 30_000;
      const target = cached.targetsByFid.get("137");
      if (target?.kind === "remote") target.resolvedAt = Date.now() - 30_000;

      phase = 2;
      const segRes = await app.fetch(new Request(videoUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(206);
      expect(downloadCalls).toEqual([{ useAuth: true, selector: "137" }]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a fresh Tier 1 target's recovery downloads signed in with the selector the signed-in lookup verified, not anonymously", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-h-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origBytes = Buffer.alloc(1000, 0xee);
      const downloadCalls: Array<{ useAuth: boolean; selector: string }> = [];

      const ytDlpPreferVerifiedAuth: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Prefer Verified Auth",
            duration: 60,
            formats: [
              {
                format_id: "18",
                ext: "mp4",
                protocol: useAuth ? "m3u8_native" : "https",
                vcodec: "avc1.42001E",
                acodec: "mp4a.40.2",
                width: 640,
                height: 360,
                fps: 30,
                tbr: 500,
                filesize: origBytes.byteLength,
                url: `https://rr1---${useAuth ? "auth" : "anon"}.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origBytes.byteLength}&lmt=1700000100`,
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outPath, { useAuth }) {
          downloadCalls.push({ useAuth, selector });
          fs.writeFileSync(outPath, origBytes);
          return outPath;
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "prefer-verified-auth"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpPreferVerifiedAuth,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/prefAuth001"));
      const muxedUrl = ((await vidRes.json()) as any).formatStreams[0].url as string;

      // Target is <20s old so Step 1b is skipped (anon stays unchecked), Step 2 verifies selector 18
      const segRes = await app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(206);
      expect(downloadCalls).toEqual([{ useAuth: true, selector: "18" }]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("after the anonymous download fails, recovery does not switch to a signed-in download whose selector it could not verify, and the request gets 503", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-i-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(800);
      const downloadCalls: Array<{ useAuth: boolean; selector: string }> = [];
      let authExtractCalls = 0;

      const ytDlpVerifyBeforeSwitch: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (useAuth) {
            authExtractCalls++;
            throw new Error("signed-in lookup failed");
          }
          return {
            id: videoId,
            title: "Verify Before Auth Switch",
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
                url: `https://rr1---anon.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat(_id, selector, _outPath, { useAuth }) {
          downloadCalls.push({ useAuth, selector });
          throw new Error("download failed");
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "verify-before-switch"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpVerifyBeforeSwitch,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/verifySw001"));
      const videoUrl = ((await vidRes.json()) as any).adaptiveFormats.find((f: any) => f.itag === "137").url as string;

      const segRes = await app.fetch(new Request(videoUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(503);
      // Step 2 signed-in attempt + Tier 3 pre-switch signed-in verification
      expect(authExtractCalls).toBe(2);
      expect(downloadCalls).toEqual([{ useAuth: false, selector: "137" }]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when the signed-in download of a verified selector fails, recovery verifies the selector anonymously and serves the anonymous download", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-selector-j-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const origBytes = Buffer.alloc(1000, 0xaa);
      const extractCalls: boolean[] = [];
      const downloadCalls: Array<{ useAuth: boolean; selector: string }> = [];

      const ytDlpAuthFailFallbackAnon: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          extractCalls.push(useAuth);
          return {
            id: videoId,
            title: "Auth Fail Fallback Anon",
            duration: 60,
            formats: [
              {
                format_id: "18",
                ext: "mp4",
                protocol: useAuth ? "m3u8_native" : "https",
                vcodec: "avc1.42001E",
                acodec: "mp4a.40.2",
                width: 640,
                height: 360,
                fps: 30,
                tbr: 500,
                filesize: origBytes.byteLength,
                url: `https://rr1---${useAuth ? "auth" : "anon"}.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999&clen=${origBytes.byteLength}&lmt=1700000100`,
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outPath, { useAuth }) {
          downloadCalls.push({ useAuth, selector });
          if (useAuth) {
            throw new Error("signed-in download failed");
          }
          fs.writeFileSync(outPath, origBytes);
          return outPath;
        },
      };

      app = createApp(makeTestConfig(path.join(tmpDir, "auth-fail-fallback-anon"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: ytDlpAuthFailFallbackAnon,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/authFailAn1"));
      const muxedUrl = ((await vidRes.json()) as any).formatStreams[0].url as string;

      const segRes = await app.fetch(new Request(muxedUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(206);
      // Initial Tier 1 anon -> Step 2 auth match -> anon verification before fallback
      expect(extractCalls).toEqual([false, true, false]);
      expect(downloadCalls).toEqual([
        { useAuth: true, selector: "18" },
        { useAuth: false, selector: "18" },
      ]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
