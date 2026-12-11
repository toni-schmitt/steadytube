import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeGlobalSidxMp4Bytes, makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("resolved video records", () => {
  test("a slower resolveVideo without a complete DASH pair does not overwrite a faster complete record", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-primary-record-"));
    let appM6: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let releaseSlowMuxed!: () => void;
      let slowMuxedStarted!: () => void;
      const slowStartedPromise = new Promise<void>((r) => { slowMuxedStarted = r; });
      let extractIdx = 0;
      appM6 = createApp(makeTestConfig(path.join(tmpDir, "m6"), { authEnabled: false }), {
        logger: noopLogger,
        innertube: {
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
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            const myCall = ++extractIdx;
            if (myCall === 1) {
              slowMuxedStarted();
              await new Promise<void>((r) => { releaseSlowMuxed = r; });
              // Slow call returns muxed-only (no complete DASH pair!)
              return {
                id: videoId,
                title: "Slow Muxed",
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
                    url: "https://rr1---muxed.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999",
                  },
                ],
              };
            }
            // Fast DASH call returns complete video + audio DASH pair
            return {
              id: videoId,
              title: "Fast Complete DASH",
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
                  url: `https://rr1---dash.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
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
                  url: `https://rr1---dash.googlevideo.com/videoplayback?itag=140&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const slowVideoPromise = appM6.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787");
      await slowStartedPromise;
      const fastDashRec = await appM6.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", {
        requireDashPair: true,
      });
      expect(fastDashRec.adaptiveFormats.length).toBe(2);
      releaseSlowMuxed();
      const slowResolved = await slowVideoPromise;
      // Primary cache MUST remain the complete DASH record (NOT overwritten by slower muxed-only call!)
      expect(slowResolved.adaptiveFormats.length).toBe(2);
      expect(appM6.resolver.getCached("abc123XYZ99")?.adaptiveFormats.length).toBe(2);
    } finally {
      appM6?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an older, slower Tier 2 resolveVideo does not overwrite a newer complete Tier 1 record", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-slow-tier2-"));
    let appR3: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let slowStarted!: () => void;
      const slowStartedP = new Promise<void>((r) => { slowStarted = r; });
      let releaseSlowTier2!: () => void;
      appR3 = createApp(makeTestConfig(path.join(tmpDir, "r3"), { authEnabled: true }), {
        logger: noopLogger,
        innertube: {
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
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
            if (useAuth) {
              slowStarted();
              await new Promise<void>((r) => { releaseSlowTier2 = r; });
            }
            return {
              id: videoId,
              title: useAuth ? "Older Slow Tier 2" : "Newer Fast Tier 1",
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
                  url: `https://rr1---${useAuth ? "slow-t2" : "fast-t1"}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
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
                  url: `https://rr1---${useAuth ? "slow-t2" : "fast-t1"}.googlevideo.com/videoplayback?itag=140&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const olderSlowTier2 = appR3.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", {
        minTier: 2,
        maxTier: 2,
      });
      await slowStartedP;
      const newerFastTier1 = await appR3.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", {
        requireDashPair: true,
      });
      expect(newerFastTier1.tier).toBe(1);
      releaseSlowTier2();
      const slowOut = await olderSlowTier2;
      expect(slowOut.tier).toBe(1);
      expect(appR3.resolver.getCached("abc123XYZ99")?.tier).toBe(1);
    } finally {
      appR3?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a late forceRefresh waiter that joins an older in-flight resolveVideo does not overwrite a newer cached record", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-late-waiter-"));
    let appSeq7: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeGlobalSidxMp4Bytes(400);
      const audBytes = makeGlobalSidxMp4Bytes(280);

      let t2InFlightStarted!: () => void;
      const t2InFlightStartedP = new Promise<void>((r) => { t2InFlightStarted = r; });
      let releaseT2InFlight!: () => void;
      appSeq7 = createApp(makeTestConfig(path.join(tmpDir, "r6-seq7"), { authEnabled: true }), {
        logger: noopLogger,
        innertube: {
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
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
            if (useAuth) {
              t2InFlightStarted();
              await new Promise<void>((r) => { releaseT2InFlight = r; });
            }
            return {
              id: videoId,
              title: useAuth ? "Old T2" : "New T1",
              duration: 60,
              formats: [
                { format_id: "137", ext: "mp4", protocol: "https", container: "mp4_dash", vcodec: "avc1.640028", acodec: "none", width: 1920, height: 1080, fps: 30, filesize: mp4Bytes.byteLength, url: `https://rr1---${useAuth ? "old-t2" : "new-t1"}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}` },
                { format_id: "140", ext: "m4a", protocol: "https", container: "m4a_dash", vcodec: "none", acodec: "mp4a.40.2", tbr: 128, filesize: audBytes.byteLength, url: `https://rr1---${useAuth ? "old-t2" : "new-t1"}.googlevideo.com/videoplayback?itag=140&dur=60&expire=1999999999&clen=${audBytes.byteLength}` },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const olderT2 = appSeq7.resolver.resolveVideo("vidSeq71111", "http://127.0.0.1:8787", { minTier: 2, maxTier: 2 });
      await t2InFlightStartedP;
      const newerT1 = await appSeq7.resolver.resolveVideo("vidSeq71111", "http://127.0.0.1:8787", { requireDashPair: true });
      expect(newerT1.tier).toBe(1);
      // Late waiter joins the ALREADY in-flight olderT2 with forceRefresh: true!
      const lateForceWaiter = appSeq7.resolver.resolveVideo("vidSeq71111", "http://127.0.0.1:8787", {
        minTier: 2,
        maxTier: 2,
        forceRefresh: true,
      });
      releaseT2InFlight();
      const [outOld, outLate] = await Promise.all([olderT2, lateForceWaiter]);
      // Neither may overwrite newerT1 in the cache!
      expect(outOld.tier).toBe(1);
      expect(outLate.tier).toBe(1);
      expect(appSeq7.resolver.getCached("vidSeq71111")?.tier).toBe(1);
    } finally {
      appSeq7?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
