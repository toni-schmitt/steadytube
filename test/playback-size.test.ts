import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes, makeWebmStreamBytes } from "./helpers/media-bytes.ts";

describe("Mid-playback recovery state machine", () => {
  test("does not treat filesize_approx as authoritative clen for HEAD or progressive Tier 3 streaming", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-approx-clen-"));
    let appA: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);
      let headUpstreamCalls = 0;
      let progressiveCalls = 0;
      let downloadFormatCalls = 0;

      const approxYtDlp: YtDlpRunner = {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Approx Only",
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
                filesize: null,
                filesize_approx: 999_999,
                url: "https://rr1---approx.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999",
              },
            ],
          };
        },
        async downloadFormat(_id, _sel, outPath) {
          downloadFormatCalls++;
          fs.writeFileSync(outPath, mp4Bytes);
          return outPath;
        },
        async startProgressiveDownload() {
          progressiveCalls++;
          throw new Error("must not use progressive when only filesize_approx is known");
        },
      };

      appA = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: approxYtDlp,
        innertube: makeMockInnertube(),
        fetchRawFn: async (_u, init) => {
          if (init?.method === "HEAD") {
            headUpstreamCalls++;
            return new Response(null, {
              status: 200,
              headers: { "Content-Type": "video/mp4", "Content-Length": String(mp4Bytes.byteLength) },
            });
          }
          return new Response("Forbidden", { status: 403 });
        },
      });

      const vidResA = await appA.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const urlA = ((await vidResA.json()) as any).adaptiveFormats[0].url as string;
      const targetA = appA.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(targetA?.kind === "remote" && targetA.clen).toBe(0);

      // HEAD must query upstream and return authoritative exact length (NOT 999_999!)
      const headRes = await appA.fetch(new Request(urlA, { method: "HEAD" }));
      expect(headRes.status).toBe(200);
      expect(headUpstreamCalls).toBe(1);
      expect(headRes.headers.get("content-length")).toBe(String(mp4Bytes.byteLength));

      // GET 403 escalates via non-progressive downloadFormat (NOT startProgressiveDownload!)
      const getRes = await appA.fetch(new Request(urlA, { headers: { Range: "bytes=0-99" } }));
      expect(getRes.status).toBe(206);
      expect(progressiveCalls).toBe(0);
      expect(downloadFormatCalls).toBe(1);
      expect(getRes.headers.get("content-range")).toBe(`bytes 0-99/${mp4Bytes.byteLength}`);
    } finally {
      appA?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a byte-0 request still reaches Tier 3 streaming while a concurrent far-seek recovery fails, and a cached copy of the wrong size is not served", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-far-seek-byte0-"));
    let appB: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      // Seed the cache with a 912-byte copy of format 137 in the same DASH layout, as the
      // non-progressive Tier 3 download in the previous test writes it. The target below is
      // 74 MiB, so recovery must not serve that copy.
      new EphemeralStore(tmpDir, 50 * 1024 * 1024, 3_600_000).close();
      const cachedVideoDir = path.join(tmpDir, "abc123XYZ99");
      fs.mkdirSync(cachedVideoDir);
      fs.writeFileSync(path.join(cachedVideoDir, "137-re5cefd81cd6d.mp4"), mp4Bytes);
      fs.writeFileSync(
        path.join(cachedVideoDir, "137-re5cefd81cd6d.mp4.meta.json"),
        JSON.stringify({
          formatId: "137",
          mimeType: "video/mp4",
          layout: "0-231_232-303",
          rev: "h:6c3388d575f1f562",
          xtags: null,
          initHash: "be0b53d26f1d40c6caf9313a4583ab180f0ee3e9d0318af0f6316ec1b314f6e6",
          indexHash: "17c7d1ab9cb68424c5ce20577bd30beda762c148324244ddf1665fcf732c1c1e",
        }),
      );

      const totalClen = MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES + 10 * 1024 * 1024;
      let releaseTier2Fail!: () => void;
      let tier2WaitStarted!: () => void;
      const tier2WaitPromise = new Promise<void>((r) => { tier2WaitStarted = r; });
      let progStartsB = 0;

      const concYtDlp: YtDlpRunner = {
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          if (useAuth) {
            tier2WaitStarted();
            await new Promise<void>((r) => { releaseTier2Fail = r; });
            throw new Error("tier2 failed");
          }
          return {
            id: videoId,
            title: "Concurrent Far + Near",
            duration: 600,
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
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=600&expire=1999999999&clen=${totalClen}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
        async startProgressiveDownload(videoId, formatSelector, outputPath, opts): Promise<ProgressiveDownloadHandle> {
          progStartsB++;
          const tmpPath = `${outputPath}.conc.tmp.mp4`;
          fs.writeFileSync(tmpPath, mp4Bytes);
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
            getAvailableBytes: () => mp4Bytes.byteLength,
            getStatus: () => "downloading",
            getError: () => null,
            touch: () => {},
            cancel: (reason) => rejectDone(new Error(reason ?? "cancelled")),
            waitForBytes: () => Promise.resolve(),
          };
        },
      };

      const fakeItB = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    { itag: 137, content_length: totalClen, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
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

      appB = createApp(
        makeTestConfig(tmpDir, { authEnabled: true, maxCacheBytes: 200 * 1024 * 1024 }),
        {
          logger: noopLogger,
          ytDlp: concYtDlp,
          innertube: fakeItB,
          fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
        },
      );
      expect(
        appB.ephemeralStore
          .findEntriesForVideo("abc123XYZ99")
          .map((e) => ({ size: e.size, formatId: e.meta?.formatId, layout: e.meta?.layout })),
      ).toEqual([{ size: mp4Bytes.byteLength, formatId: "137", layout: "0-231_232-303" }]);

      const vidResB = await appB.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const urlB = ((await vidResB.json()) as any).adaptiveFormats[0].url as string;

      // Start far-seek request FIRST (holds Tier 2 open), then start byte-0 request concurrently
      const farStart = MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES + 4096;
      const farReq = appB.fetch(new Request(urlB, { headers: { Range: `bytes=${farStart}-${farStart + 99}` } }));
      await tier2WaitPromise;
      const nearReq = appB.fetch(new Request(urlB, { headers: { Range: "bytes=0-99" } }));
      await new Promise((r) => setTimeout(r, 15));
      releaseTier2Fail();

      const [farRes, nearRes] = await Promise.all([farReq, nearReq]);
      expect(farRes.status).toBe(503);
      expect(nearRes.status).toBe(206);
      expect(nearRes.headers.get("x-steadytube-tier")).toBe("3-stream");
      expect(progStartsB).toBe(1);
    } finally {
      appB?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rejects a clen=0 target and an upstream Content-Range total that differ from the URL's clen with 410", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-exact-clen-"));
    let appC3: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let omitClen = false;
      let upstreamWrongTotal = false;
      const ytDlpC3: YtDlpRunner = {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Exact Clen Check",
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
                filesize: omitClen ? null : mp4Bytes.byteLength,
                filesize_approx: omitClen ? 123_456 : null,
                url: omitClen
                  ? "https://rr1---nocl.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999"
                  : `https://rr1---exact.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      appC3 = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: ytDlpC3,
        innertube: makeMockInnertube(),
        fetchRawFn: async () =>
          new Response(mp4Bytes.slice(0, 50), {
            status: 206,
            headers: {
              "Content-Range": `bytes 0-49/${upstreamWrongTotal ? mp4Bytes.byteLength + 4 : mp4Bytes.byteLength}`,
              "Content-Length": "50",
            },
          }),
      });

      const v1Json = (await (await appC3.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any;
      const exactUrl = v1Json.adaptiveFormats[0].url as string;

      // Upstream total mismatch (916 !== 912) -> 410 Gone!
      upstreamWrongTotal = true;
      const wrongTotalRes = await appC3.fetch(new Request(exactUrl, { headers: { Range: "bytes=0-49" } }));
      expect(wrongTotalRes.status).toBe(410);
      upstreamWrongTotal = false;

      // Cache refreshes to clen=0 (only filesize_approx=123456) -> JSON clen must be "0" (not approx),
      // and old URL with exact clen=912 MUST be rejected with 410!
      omitClen = true;
      appC3.resolver.invalidateVideo("abc123XYZ99");
      const v2Json = (await (await appC3.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any;
      expect(v2Json.adaptiveFormats[0].clen).toBe("0");
      const oldExactAgainstZero = await appC3.fetch(new Request(exactUrl, { headers: { Range: "bytes=0-49" } }));
      expect(oldExactAgainstZero.status).toBe(410);
    } finally {
      appC3?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a WebM segment request gets 503 rather than progressive bytes whose Cues differ from the index already served", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-webm-cues-hash-"));
    let appC4: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      // MUST be rejected via captured SHA-256 indexHash BEFORE serving a single 206 byte!
      const webmOrig = makeWebmStreamBytes(400);
      const webmTampered = new Uint8Array(webmOrig.bytes);
      // Flip one byte INSIDE the Cues element payload (keeping exact init/index bounds & file length identical!)
      webmTampered[webmOrig.indexEnd] = (webmTampered[webmOrig.indexEnd] ?? 0) ^ 0xff;

      let failUpstreamWebm = false;
      const ytDlpC4: YtDlpRunner = {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "WebM Hash Verify",
            duration: 60,
            formats: [
              {
                format_id: "251",
                ext: "webm",
                protocol: "https",
                container: "webm_dash",
                vcodec: "none",
                acodec: "opus",
                tbr: 128,
                filesize: webmOrig.bytes.byteLength,
                url: `https://rr1---webm.googlevideo.com/videoplayback?itag=251&dur=60&expire=1999999999&clen=${webmOrig.bytes.byteLength}`,
              },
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
                url: `https://rr1---mp4.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
        async startProgressiveDownload(videoId, formatSelector, outputPath, opts): Promise<ProgressiveDownloadHandle> {
          const tmpPath = `${outputPath}.tampered.tmp.webm`;
          fs.writeFileSync(tmpPath, webmTampered);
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
            getAvailableBytes: () => webmTampered.byteLength,
            getStatus: () => "downloading",
            getError: () => null,
            touch: () => {},
            cancel: (reason) => rejectDone(new Error(reason ?? "cancelled")),
            waitForBytes: () => Promise.resolve(),
          };
        },
      };

      const webmInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    { itag: 137, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    {
                      itag: 251,
                      init_range: { start: webmOrig.initStart, end: webmOrig.initEnd },
                      index_range: { start: webmOrig.indexStart, end: webmOrig.indexEnd },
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

      appC4 = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: ytDlpC4,
        innertube: webmInnertube,
        fetchRawFn: async () => {
          if (failUpstreamWebm) return new Response("Forbidden", { status: 403 });
          const slice = webmOrig.bytes.subarray(webmOrig.indexStart, webmOrig.indexEnd + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              "Content-Range": `bytes ${webmOrig.indexStart}-${webmOrig.indexEnd}/${webmOrig.bytes.byteLength}`,
              "Content-Length": String(slice.byteLength),
            },
          });
        },
      });

      const vidWebm = (await (await appC4.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any;
      const webmUrl = vidWebm.adaptiveFormats.find((f: any) => f.itag === "251").url as string;

      // Shaka fetches the original Cues indexRange first -> daemon captures indexHash!
      const idxRes = await appC4.fetch(
        new Request(webmUrl, { headers: { Range: `bytes=${webmOrig.indexStart}-${webmOrig.indexEnd}` } }),
      );
      expect(idxRes.status).toBe(206);
      await idxRes.arrayBuffer();

      // Now upstream returns 403 -> progressive Tier 3 yields tampered Cues bytes with same bounds -> MUST be rejected (503)!
      failUpstreamWebm = true;
      const segRes = await appC4.fetch(
        new Request(webmUrl, { headers: { Range: `bytes=${webmOrig.indexEnd + 1}-${webmOrig.indexEnd + 50}` } }),
      );
      expect(segRes.status).toBe(503);
    } finally {
      appC4?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
