import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import { createYtDlpRunner, YtDlpError, type YtDlpRunner, type YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import {
  makeMockInnertube,
  makeTestConfig,
  ROUTER_CONFIG_OVERRIDES,
  ROUTER_INNERTUBE_OPTIONS,
} from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("tier escalation", () => {
  test("silently escalates Tier 1 -> Tier 2 on immediate bot-check and serves DASH + Range 206", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-tier2-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const calls: boolean[] = [];

      const mockYtDlp: YtDlpRunner = {
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          calls.push(useAuth);
          if (!useAuth) {
            throw new YtDlpError("Sign in to confirm you're not a bot", "bot_check", "bot", 1);
          }
          return {
            id: videoId,
            title: "Verified Tier 2 Video",
            description: "Hello world",
            duration: 120,
            channel: "Creator",
            channel_id: "UC1234567890123456789012",
            view_count: 5000,
            like_count: 100,
            timestamp: 1700000000,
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
                tbr: 2500,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=120.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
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
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=120.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      const mockFetchRaw = async (_input: string | URL | Request, init?: RequestInit) => {
        const range = new Headers(init?.headers).get("range");
        if (range === "bytes=0-231") {
          return new Response(mp4Bytes.slice(0, 232), {
            status: 206,
            headers: {
              "Content-Type": "video/mp4",
              "Content-Range": `bytes 0-231/${mp4Bytes.byteLength}`,
              "Content-Length": "232",
              "Accept-Ranges": "bytes",
            },
          });
        }
        return new Response(mp4Bytes, { status: 200 });
      };

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        fetchRawFn: mockFetchRaw,
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/dQw4w9WgXcQ?"));
      expect(vidRes.status).toBe(200);
      expect(vidRes.headers.get("x-steadytube-tier")).toBe("2");
      expect(calls).toEqual([false, true]); // Tier 1 tried first, silently escalated to Tier 2!

      const body = (await vidRes.json()) as any;
      expect(body.adaptiveFormats.length).toBe(2);
      expect(body.adaptiveFormats[0].init).toBe("0-231");
      expect(body.adaptiveFormats[0].index).toBe("232-303");
      expect(body.authorThumbnails.length).toBeGreaterThanOrEqual(4);

      // Stream init range through /videoplayback
      const playbackUrl = body.adaptiveFormats[0].url as string;
      expect(playbackUrl.startsWith("http://127.0.0.1:8787/videoplayback?")).toBe(true);
      const segRes = await app.fetch(
        new Request(playbackUrl, { headers: { Range: "bytes=0-231" } }),
      );
      expect(segRes.status).toBe(206);
      expect(segRes.headers.get("content-range")).toBe(`bytes 0-231/${mp4Bytes.byteLength}`);
      expect((await segRes.arrayBuffer()).byteLength).toBe(232);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("transparently recovers mid-playback 403 -> Tier 2 -> Tier 3 ephemeral disk buffer", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-midrec-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();
      let downloadCalls = 0;
      const extractAuth: boolean[] = [];
      const upstreamHosts: string[] = [];

      const makeInfo = (tierTag: string): YtDlpVideoInfo => ({
        id: "abc123XYZ99",
        title: "Mid-Playback Recovery Test",
        duration: 60,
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
            url: `https://rr1---${tierTag}.googlevideo.com/videoplayback?itag=137&dur=60.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
          },
        ],
      });

      const mockYtDlp: YtDlpRunner = {
        async extractVideoInfo(_id, { useAuth }) {
          extractAuth.push(useAuth);
          return makeInfo(useAuth ? "tier2" : "tier1");
        },
        async downloadFormat(_id, _selector, outputPath) {
          downloadCalls++;
          fs.writeFileSync(outputPath, mp4Bytes);
          return outputPath;
        },
      };

      // Simulate upstream returning 403 on BOTH tier1 and tier2 direct URLs -> must escalate transparently to Tier 3 disk!
      const mockFetchRaw = async (input: RequestInfo | URL) => {
        upstreamHosts.push(new URL(String(input)).hostname);
        return new Response("Forbidden", { status: 403 });
      };

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        fetchRawFn: mockFetchRaw,
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(vidRes.status).toBe(200);
      const vidJson = (await vidRes.json()) as any;
      const playUrl = vidJson.adaptiveFormats[0].url as string;

      // Client requests byte range -> upstream 403 triggers Tier 2 -> upstream 403 triggers Tier 3 download -> 206 served!
      const rangeRes = await app.fetch(
        new Request(playUrl, { headers: { Range: "bytes=304-403" } }),
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("x-steadytube-tier")).toBe("3-buffer");
      expect(rangeRes.headers.get("content-range")).toBe(`bytes 304-403/${mp4Bytes.byteLength}`);
      const bytes = new Uint8Array(await rangeRes.arrayBuffer());
      expect(bytes.byteLength).toBe(100);
      expect(bytes[8]).toBe(4); // mdat payload byte
      expect(downloadCalls).toBe(1);
      // The first resolution is anonymous; Tier 2 extracts signed in and its URL is tried before Tier 3.
      expect(extractAuth).toEqual([false, true]);
      expect(upstreamHosts).toEqual(["rr1---tier1.googlevideo.com", "rr1---tier2.googlevideo.com"]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("yt-dlp extraction timeout skips Tier 2 cookies and Tier 3 ephemeral buffer", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-timeout-skip-"));
    try {
      // Subcase A: Anonymous Tier 1b timeout must skip BOTH Tier 2 (cookies) and Tier 3 (ephemeral download)
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: {
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3 after timeout");
            },
          },
        });

        try {
          const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/anonTimeout1"));
          expect(vidRes.status).toBe(500);
          const vidBody = (await vidRes.json()) as { error: string };
          expect(vidBody.error).toContain("timed out");
          expect(extractCalls).toEqual([false]);
          expect(downloadCalls).toBe(0);

          const dashRes = await app.fetch(
            new Request("http://127.0.0.1:8787/api/manifest/dash/id/anonTimeout1"),
          );
          expect(dashRes.status).toBe(500);
          expect(extractCalls).toEqual([false, false]);
          expect(downloadCalls).toBe(0);
        } finally {
          app.stop();
        }
      }

      // Subcase B: Tier 2 timeout (after Tier 1 bot_check) must also skip Tier 3
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: {
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              if (!useAuth) {
                throw new YtDlpError("Sign in to confirm you're not a bot", "bot_check", "", 1);
              }
              throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3 after Tier 2 timeout");
            },
          },
        });

        try {
          const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/tier2Time01"));
          expect(res.status).toBe(500);
          const body = (await res.json()) as { error: string };
          expect(body.error).toContain("timed out");
          expect(extractCalls).toEqual([false, true]);
          expect(downloadCalls).toBe(0);
        } finally {
          app.stop();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("saturated yt-dlp extraction queue is treated as a timeout and does not escalate to Tier 2 or Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-queue-sat-"));
    try {
      const startedDir = path.join(tmpDir, "started");
      fs.mkdirSync(startedDir, { recursive: true });
      const stubPath = path.join(tmpDir, "stub-sleep-ytdlp.sh");
      fs.writeFileSync(
        stubPath,
        `#!/bin/sh
touch "${startedDir}/active-$$"
exec sleep 10
`,
        { mode: 0o755 },
      );

      // Subcase A: Queue wait timeout on real createYtDlpRunner stays at Tier 1 (no Tier 2 / Tier 3 escalation)
      {
        const cfg = makeTestConfig(path.join(tmpDir, "wait-timeout"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true });
        cfg.binaries.ytDlp = stubPath;
        cfg.playback.ytDlpTimeoutMs = 10_000;
        const realRunner = createYtDlpRunner(cfg, noopLogger);
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const spyRunner: YtDlpRunner = {
          extractVideoInfo: (videoId, opts) => {
            extractCalls.push(opts.useAuth);
            return realRunner.extractVideoInfo(videoId, opts);
          },
          downloadFormat: async () => {
            downloadCalls++;
            throw new Error("Should not call Tier 3 when extraction queue is saturated");
          },
          stop: () => realRunner.stop?.(),
          awaitShutdown: (timeoutMs) => realRunner.awaitShutdown?.(timeoutMs) ?? Promise.resolve(),
        };

        const app = createApp(cfg, {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: spyRunner,
        });

        // Occupy all 4 extraction permits with a long (10s) subprocess deadline first
        const blockers = Array.from({ length: 4 }, (_, i) =>
          realRunner.extractVideoInfo(`blkWait000${i}`, { useAuth: false }).catch(() => {}),
        );
        try {
          const waitDeadline = Date.now() + 3_000;
          while (fs.readdirSync(startedDir).length < 4 && Date.now() < waitDeadline) {
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(fs.readdirSync(startedDir).length).toBe(4);

          // Lower the timeout only for the queued request so blockers never release early
          cfg.playback.ytDlpTimeoutMs = 120;
          const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/waitSat0001"));
          expect(res.status).toBe(500);
          const body = (await res.json()) as { error: string };
          expect(body.error).toContain("Semaphore acquire timed out");
          expect(extractCalls).toEqual([false]);
          expect(downloadCalls).toBe(0);
        } finally {
          app.stop();
          await app.awaitShutdown(1000);
          await Promise.allSettled(blockers);
        }
      }

      // Subcase B: Full extraction queue (4 active + 256 queued) fails fast as timeout without Tier 2 / Tier 3
      {
        const cfg = makeTestConfig(path.join(tmpDir, "queue-full"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true });
        cfg.binaries.ytDlp = stubPath;
        cfg.playback.ytDlpTimeoutMs = 10_000;
        const realRunner = createYtDlpRunner(cfg, noopLogger);
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const spyRunner: YtDlpRunner = {
          extractVideoInfo: (videoId, opts) => {
            extractCalls.push(opts.useAuth);
            return realRunner.extractVideoInfo(videoId, opts);
          },
          downloadFormat: async () => {
            downloadCalls++;
            throw new Error("Should not call Tier 3 when extraction queue is saturated");
          },
          stop: () => realRunner.stop?.(),
          awaitShutdown: (timeoutMs) => realRunner.awaitShutdown?.(timeoutMs) ?? Promise.resolve(),
        };

        const app = createApp(cfg, {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: spyRunner,
        });

        // Fill all 4 active permits plus all 256 queue slots
        const fillers = Array.from({ length: 260 }, (_, i) =>
          realRunner
            .extractVideoInfo(`blkQ${String(i).padStart(7, "0")}`, { useAuth: false })
            .catch(() => {}),
        );
        try {
          const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/fullQueue01"));
          expect(res.status).toBe(500);
          const body = (await res.json()) as { error: string };
          expect(body.error).toContain("Semaphore queue full");
          expect(extractCalls).toEqual([false]);
          expect(downloadCalls).toBe(0);
        } finally {
          app.stop();
          await app.awaitShutdown(1000);
          await Promise.allSettled(fillers);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
