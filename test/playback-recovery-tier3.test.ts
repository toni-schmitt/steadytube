import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import { TtlLruCache } from "../src/cache/memory-cache.ts";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { DiskWorkTracker } from "../src/media/disk-work.ts";
import { createRecoveryContext } from "../src/media/recovery-identity.ts";
import { createTier3RecoveryState, runTier3Phase } from "../src/media/recovery-tier3.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { findMatchingYtDlpFormatId } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes, makeWebmStreamBytes } from "./helpers/media-bytes.ts";

describe("Mid-playback recovery state machine", () => {
  test("Tier 3 fallback that skips a non-DASH rev/xtags target without exact clen leaves its store key unpinned", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-tier3-pin-"));
    const ephemeralStore = new EphemeralStore(tmpDir, 50 * 1024 * 1024, 3_600_000);
    try {
      const config = makeTestConfig(tmpDir);
      let downloadCalls = 0;
      const ytDlp = {
        async extractVideoInfo() {
          throw new Error("selector is already matched");
        },
        async downloadFormat() {
          downloadCalls++;
          throw new Error("must not download without an exact clen to verify rev/xtags");
        },
      } as unknown as YtDlpRunner;
      const diskWork = new DiskWorkTracker(ephemeralStore, ytDlp);
      const videoId = "abc123XYZ99";
      for (const identity of [{ rev: "1700000111" }, { xtags: "acont=original" }]) {
        const ctx = createRecoveryContext(
          videoId,
          "140",
          140,
          "http://127.0.0.1:8787",
          {
            kind: "remote",
            videoId,
            formatId: "140",
            itag: 140,
            url: "https://rr1---test.googlevideo.com/videoplayback?itag=140",
            mimeType: "audio/mp4",
            clen: 0,
            ...identity,
            expireSec: 1_999_999_999,
            httpHeaders: {},
            tier: 1,
            resolvedBy: "innertube",
            resolvedAt: Date.now(),
          },
          ephemeralStore,
        );
        const target = await runTier3Phase(
          ctx,
          {
            target: null,
            anonSelector: { status: "matched", selector: "140" },
            authSelector: { status: "unmatched" },
            sawIncompatibleRefresh: false,
            timedOut: false,
          },
          {
            config,
            cache: new TtlLruCache(10, 60_000),
            ytDlp,
            ephemeralStore,
            diskWork,
            logger: noopLogger,
            metrics: { totalRequests: 0, tier1Hits: 0, tier2Hits: 0, tier3Hits: 0, midPlaybackRecoveries: 0 },
            ...createTier3RecoveryState(),
            invalidateVideoIfTargetMatches: () => {},
            markNeedsMetadataRefresh: () => {},
          },
        );
        expect(target).toBeNull();
        // The rev/xtags guard skipped the download; a failed download would also unpin the key
        expect(downloadCalls).toBe(0);
        // A pin left behind would keep a later file under this key from ever being evicted
        expect(ephemeralStore.isPinned(ctx.baseStoreKey)).toBe(false);
      }
    } finally {
      ephemeralStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("streams Tier 3 progressively before full download finishes, then promotes to local buffer", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-tier3-prog-"));
    try {
      const mp4Bytes = makeMp4StreamBytes(1000);
      let finishDownload!: () => void;
      let cancelCount = 0;

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Progressive Tier 3 Test",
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
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=120.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() {
          throw new Error("should use startProgressiveDownload");
        },
        async startProgressiveDownload(videoId, formatSelector, outputPath, opts): Promise<ProgressiveDownloadHandle> {
          const tmpPath = `${outputPath}.prog.tmp.mp4`;
          // Write first 450 bytes immediately, hold rest until finishDownload() is called
          fs.writeFileSync(tmpPath, mp4Bytes.subarray(0, 450));
          let readablePath = tmpPath;
          let available = 450;
          let status: "downloading" | "completed" | "failed" = "downloading";
          const waiters: Array<() => void> = [];
          const wake = () => {
            for (const fn of waiters.splice(0)) fn();
          };

          const done = new Promise<{ filePath: string; size: number }>((resolve) => {
            finishDownload = () => {
              fs.appendFileSync(tmpPath, mp4Bytes.subarray(450));
              fs.renameSync(tmpPath, outputPath);
              readablePath = outputPath;
              available = mp4Bytes.byteLength;
              status = "completed";
              wake();
              resolve({ filePath: outputPath, size: mp4Bytes.byteLength });
            };
          });

          return {
            videoId,
            formatId: opts.cacheFormatId || formatSelector,
            mimeType: opts.mimeType,
            expectedSize: opts.expectedSize,
            done,
            getReadablePath: () => readablePath,
            getAvailableBytes: () => available,
            getStatus: () => status,
            getError: () => null,
            touch: () => {},
            cancel: () => {
              cancelCount++;
            },
            waitForBytes(minBytes, _sig, timeoutMs) {
              if (status !== "downloading" || available >= minBytes) return Promise.resolve();
              return new Promise<void>((resolve, reject) => {
                const t = setTimeout(() => reject(new Error("timeout")), timeoutMs);
                const check = () => {
                  if (status !== "downloading" || available >= minBytes) {
                    clearTimeout(t);
                    resolve();
                  } else {
                    waiters.push(check);
                  }
                };
                waiters.push(check);
              });
            },
          };
        },
      };

      const mockFetchRaw = async () => new Response("Forbidden", { status: 403 });

      const app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: makeMockInnertube(),
        fetchRawFn: mockFetchRaw,
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const vidJson = (await vidRes.json()) as any;
      const playUrl = vidJson.adaptiveFormats[0].url as string;

      // Range 304..403 is already in the first 450 bytes -> streams immediately as 3-stream BEFORE download completes!
      const res1 = await app.fetch(new Request(playUrl, { headers: { Range: "bytes=304-403" } }));
      expect(res1.status).toBe(206);
      expect(res1.headers.get("x-steadytube-tier")).toBe("3-stream");
      expect(new Uint8Array(await res1.arrayBuffer())).toEqual(mp4Bytes.subarray(304, 404));

      // Now finish download -> target upgrades to local 3-buffer and serves trailing bytes!
      finishDownload();
      await new Promise((r) => setTimeout(r, 25));

      const res2 = await app.fetch(new Request(playUrl, { headers: { Range: "bytes=900-999" } }));
      expect(res2.status).toBe(206);
      expect(res2.headers.get("x-steadytube-tier")).toBe("3-buffer");
      expect(new Uint8Array(await res2.arrayBuffer())).toEqual(mp4Bytes.subarray(900, 1000));
      expect(cancelCount).toBe(0);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("resolves synthetic InnerTube formatId to verified yt-dlp format_id before progressive Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-synfid-"));
    try {
      const webmFixture = makeWebmStreamBytes(400);
      const audioBytes = webmFixture.bytes;
      const passedSelectors: string[] = [];

      // Fast InnerTube emits synthetic multi-audio formatId: "251-en-US-en-US.4"
      const fastInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              return {
                playability_status: { status: "OK" },
                basic_info: { title: "Multi-Audio Video", duration: 120, author: "Creator", channel_id: "UC1234567890123456789012" },
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      mime_type: 'video/mp4; codecs="avc1.640028"',
                      width: 1920,
                      height: 1080,
                      fps: 30,
                      bitrate: 2000000,
                      content_length: 1000,
                      init_range: { start: 0, end: 200 },
                      index_range: { start: 201, end: 300 },
                      url: "https://rr1---it.googlevideo.com/videoplayback?itag=137&dur=120&expire=1999999999&clen=1000",
                    },
                    {
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      language: "en-US",
                      audio_track: { id: "en-US.4" },
                      content_length: audioBytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${audioBytes.byteLength}`,
                    },
                  ],
                },
              };
            },
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 251,
                      content_length: audioBytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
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

      // yt-dlp names the exact same byte-length audio track "251-0"
      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Multi-Audio Video",
            duration: 120,
            formats: [
              {
                format_id: "251-0",
                ext: "webm",
                protocol: "https",
                container: "webm_dash",
                vcodec: "none",
                acodec: "opus",
                tbr: 128,
                filesize: audioBytes.byteLength,
                url: `https://rr1---ytdlp.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${audioBytes.byteLength}`,
              },
              {
                format_id: "251-1",
                ext: "webm",
                protocol: "https",
                container: "webm_dash",
                vcodec: "none",
                acodec: "opus",
                tbr: 128,
                filesize: audioBytes.byteLength + 123, // Different language track
                url: `https://rr1---ytdlp-es.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${audioBytes.byteLength + 123}`,
              },
            ],
          };
        },
        async downloadFormat() {
          throw new Error("should use progressive");
        },
        async startProgressiveDownload(videoId, formatSelector, outputPath, opts): Promise<ProgressiveDownloadHandle> {
          passedSelectors.push(formatSelector);
          const tmpPath = `${outputPath}.syn.tmp.webm`;
          fs.writeFileSync(tmpPath, audioBytes);
          const done = Promise.resolve({ filePath: outputPath, size: audioBytes.byteLength });
          fs.renameSync(tmpPath, outputPath);
          return {
            videoId,
            formatId: opts.cacheFormatId || formatSelector,
            mimeType: opts.mimeType,
            expectedSize: opts.expectedSize,
            done,
            getReadablePath: () => outputPath,
            getAvailableBytes: () => audioBytes.byteLength,
            getStatus: () => "completed",
            getError: () => null,
            touch: () => {},
            cancel: () => {},
            waitForBytes: () => Promise.resolve(),
          };
        },
      };

      const app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: fastInnertube,
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(vidRes.status).toBe(200);
      const vidJson = (await vidRes.json()) as any;
      const audioFormat = vidJson.adaptiveFormats.find((f: any) => f.itag === "251");
      expect(audioFormat.url).toContain("fid=251-en-US-en-US.4");

      const segRes = await app.fetch(
        new Request(audioFormat.url, { headers: { Range: "bytes=0-99" } }),
      );
      expect(segRes.status).toBe(206);
      expect(passedSelectors).toEqual(["251-0"]); // Real yt-dlp selector, NOT synthetic InnerTube ID!

      // Also verify findMatchingYtDlpFormatId rejects mismatched clen
      expect(
        findMatchingYtDlpFormatId(
          [{ format_id: "251-0", filesize: 9999 }],
          { formatId: "251-en-US-en-US.4", itag: 251, clen: 600, isDrc: false },
        ),
      ).toBeNull();

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a progressive download reused by a newer record restores that record's remote target when it fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-progressive-settle-"));
    let appC5: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let rejectProg!: (err: Error) => void;
      let progStarts = 0;
      appC5 = createApp(makeTestConfig(path.join(tmpDir, "c5"), { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Progressive Multi-Binding",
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
          async startProgressiveDownload(videoId, sel, outPath, opts): Promise<ProgressiveDownloadHandle> {
            progStarts++;
            const tmpPath = `${outPath}.c5.tmp.mp4`;
            fs.writeFileSync(tmpPath, mp4Bytes);
            let status: "downloading" | "completed" | "failed" = "downloading";
            const done = new Promise<{ filePath: string; size: number }>((_, reject) => {
              rejectProg = (err) => {
                status = "failed";
                reject(err);
              };
            });
            return {
              videoId,
              formatId: opts.cacheFormatId || sel,
              mimeType: opts.mimeType,
              expectedSize: opts.expectedSize,
              done,
              getReadablePath: () => tmpPath,
              getAvailableBytes: () => mp4Bytes.byteLength,
              getStatus: () => status,
              getError: () => (status === "failed" ? new Error("idle") : null),
              touch: () => {},
              cancel: () => { status = "failed"; },
              waitForBytes: () => Promise.resolve(),
            };
          },
        },
      });

      const uC5 = ((await (await appC5.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url as string;
      const pRes1 = await appC5.fetch(new Request(uC5, { headers: { Range: "bytes=0-49" } }));
      expect(pRes1.status).toBe(206);
      expect(progStarts).toBe(1);

      // Invalidate cache & resolve fresh record gen 2 -> reuses the SAME active progressive handle!
      appC5.resolver.invalidateVideo("abc123XYZ99");
      await appC5.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const pRes2 = await appC5.fetch(new Request(uC5, { headers: { Range: "bytes=0-49" } }));
      expect(pRes2.status).toBe(206);
      expect(progStarts).toBe(1); // Reused!

      // Fail progressive handle with IdleCancelledError -> MUST restore gen 2's cache slot back to remote target!
      const idleErr = new Error("idle cancelled");
      idleErr.name = "IdleCancelledError";
      rejectProg(idleErr);
      await new Promise((r) => setTimeout(r, 20));
      const slotAfterFail = appC5.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(slotAfterFail?.kind).toBe("remote");
    } finally {
      appC5?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
