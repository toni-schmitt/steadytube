import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { YtDlpError, type YtDlpRunner, type YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeGlobalSidxMp4Bytes } from "./helpers/media-bytes.ts";

describe("Tier 3 audio language", () => {
  test("Tier 3 audio of an original-track listing whose downloaded size differs from the declared filesize has neither a language nor audio roles", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-5-"));
    let appTier3: ReturnType<typeof createApp> | undefined;
    try {
      const tier3Bytes = makeGlobalSidxMp4Bytes(200);
      const unverifiedTier3YtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Tier 3 Unverified Audio",
            duration: 60,
            formats: [
              {
                format_id: "137",
                ext: "mp4",
                protocol: "m3u8_native",
                vcodec: "avc1.640028",
                acodec: "none",
                width: 1920,
                height: 1080,
                fps: 30,
                filesize: tier3Bytes.byteLength,
                url: "https://rr1---sn-t3.googlevideo.com/videoplayback?itag=137",
              },
              {
                format_id: "140",
                ext: "m4a",
                protocol: "m3u8_native",
                vcodec: "none",
                acodec: "mp4a.40.2",
                abr: 128,
                language: "ja",
                filesize: tier3Bytes.byteLength + 500, // Mismatch clears audioSourceVerified
                url: "https://rr1---sn-t3.googlevideo.com/videoplayback?itag=140&xtags=acont%3Doriginal%3Alang%3Dja",
              },
            ],
          };
        },
        async downloadFormat(_id, _sel, outPath) {
          fs.writeFileSync(outPath, tier3Bytes);
          return outPath;
        },
      };

      appTier3 = createApp(makeTestConfig(path.join(tmpDir, "t3-lang"), { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: unverifiedTier3YtDlp,
        innertube: {
          async getClient() {
            return {
              async getInfo() {
                return { streaming_data: null, basic_info: {}, watch_next_feed: [] };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });
      const tier3Rec = await appTier3.resolver.resolveVideo("multiLang06", "http://127.0.0.1:8787", { minTier: 3 });
      const tier3Audio = tier3Rec.adaptiveFormats.find((f) => f.type.startsWith("audio/"));
      expect(tier3Audio).toBeDefined();
      expect(tier3Audio?.language).toBeUndefined();
      expect(tier3Audio?.audioRoles).toBeUndefined();
    } finally {
      appTier3?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("with signed-in Tier 3 downloads enabled, a video whose listing names ja audio reports no audio language, also on a later request that downloads nothing new", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-9-"));
    let appTier3Cache: ReturnType<typeof createApp> | undefined;
    try {
      const tier3Bytes = makeGlobalSidxMp4Bytes(200);

      let authFallbackDlCalls = 0;
      const authFallbackYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Tier 3 Auth Fallback Cache Hit",
            duration: 60,
            formats: [
              {
                format_id: "137",
                ext: "mp4",
                protocol: "m3u8_native",
                vcodec: "avc1.640028",
                acodec: "none",
                width: 1920,
                height: 1080,
                fps: 30,
                url: "https://rr1---sn-t3.googlevideo.com/videoplayback?itag=137",
              },
              {
                format_id: "140",
                ext: "m4a",
                protocol: "m3u8_native",
                vcodec: "none",
                acodec: "mp4a.40.2",
                abr: 128,
                language: "ja",
                url: "https://rr1---sn-t3.googlevideo.com/videoplayback?itag=140",
              },
            ],
          };
        },
        async downloadFormat(_id, sel, outPath, opts) {
          authFallbackDlCalls++;
          if (sel === "140" && opts.useAuth) {
            throw new YtDlpError("auth failed", "unknown", "auth failed", 1);
          }
          fs.writeFileSync(outPath, tier3Bytes);
          return outPath;
        },
      };

      appTier3Cache = createApp(makeTestConfig(path.join(tmpDir, "t3-cache-lang"), { authEnabled: true }), {
        logger: noopLogger,
        ytDlp: authFallbackYtDlp,
        innertube: {
          async getClient() {
            return {
              async getInfo() {
                return { streaming_data: null, basic_info: {}, watch_next_feed: [] };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });
      const t3First = await appTier3Cache.resolver.resolveVideo("multiLang11", "http://127.0.0.1:8787", { minTier: 3 });
      expect(t3First.adaptiveFormats.find((f) => f.type.startsWith("audio/"))?.language).toBeUndefined();
      const callsAfterFirst = authFallbackDlCalls;
      appTier3Cache.resolver.invalidateVideo("multiLang11");
      const t3Second = await appTier3Cache.resolver.resolveVideo("multiLang11", "http://127.0.0.1:8787", { minTier: 3 });
      expect(authFallbackDlCalls).toBe(callsAfterFirst); // Served from cached Tier 3 files
      expect(t3Second.adaptiveFormats.find((f) => f.type.startsWith("audio/"))?.language).toBeUndefined();
    } finally {
      appTier3Cache?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Tier 3 audio cached without a revision and first labelled en reports no audio language on a second request that downloads nothing new", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-10-"));
    let appLenOnly: ReturnType<typeof createApp> | undefined;
    try {
      const tier3Bytes = makeGlobalSidxMp4Bytes(200);

      let lenOnlyLang = "en";
      let lenOnlyDlCalls = 0;
      const lenOnlyYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Tier 3 Length-Only Cache Hit",
            duration: 60,
            formats: [
              {
                format_id: "137",
                ext: "mp4",
                protocol: "m3u8_native",
                vcodec: "avc1.640028",
                acodec: "none",
                width: 1920,
                height: 1080,
                fps: 30,
                filesize: tier3Bytes.byteLength,
                url: "https://rr1---sn-t3.googlevideo.com/videoplayback?itag=137",
              },
              {
                format_id: "140",
                ext: "m4a",
                protocol: "m3u8_native",
                vcodec: "none",
                acodec: "mp4a.40.2",
                abr: 128,
                language: lenOnlyLang,
                filesize: tier3Bytes.byteLength,
                url: "https://rr1---sn-t3.googlevideo.com/videoplayback?itag=140",
              },
            ],
          };
        },
        async downloadFormat(_id, _sel, outPath) {
          lenOnlyDlCalls++;
          fs.writeFileSync(outPath, tier3Bytes);
          return outPath;
        },
      };

      appLenOnly = createApp(makeTestConfig(path.join(tmpDir, "t3-len-only"), { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: lenOnlyYtDlp,
        innertube: {
          async getClient() {
            return {
              async getInfo() {
                return { streaming_data: null, basic_info: {}, watch_next_feed: [] };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });
      const lenFirst = await appLenOnly.resolver.resolveVideo("multiLang13", "http://127.0.0.1:8787", { minTier: 3 });
      expect(lenFirst.adaptiveFormats.find((f) => f.type.startsWith("audio/"))?.language).toBe("en");
      const lenCallsAfterFirst = lenOnlyDlCalls;
      lenOnlyLang = "ja";
      appLenOnly.resolver.invalidateVideo("multiLang13");
      const lenSecond = await appLenOnly.resolver.resolveVideo("multiLang13", "http://127.0.0.1:8787", { minTier: 3 });
      expect(lenOnlyDlCalls).toBe(lenCallsAfterFirst); // Reused cached bytes on length-only match
      expect(lenSecond.adaptiveFormats.find((f) => f.type.startsWith("audio/"))?.language).toBeUndefined();
    } finally {
      appLenOnly?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
