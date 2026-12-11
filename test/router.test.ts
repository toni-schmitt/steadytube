import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import { createRequestHandler } from "../src/routes/router.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { YtDlpRunner } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import {
  makeMockInnertube,
  makeTestConfig,
  ROUTER_CONFIG_OVERRIDES,
  ROUTER_INNERTUBE_OPTIONS,
} from "./helpers/app.ts";

describe("Router, 3-Tier Escalation, and Media Proxies", () => {
  test("handles trailing slashes across stats, search, suggestions, and resolveurl", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-router-"));
    try {
      const dummyYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo() { throw new Error("unused"); },
        async downloadFormat() { throw new Error("unused"); },
      };
      const app = createApp(makeTestConfig(tmpDir, ROUTER_CONFIG_OVERRIDES), {
        logger: noopLogger,
        ytDlp: dummyYtDlp,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
      });

      const statsRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/stats/"));
      expect(statsRes.status).toBe(200);
      const statsJson = (await statsRes.json()) as any;
      expect(statsJson.software.name).toBe("steadytube");

      const sugRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search/suggestions/?q=bun"),
      );
      expect(sugRes.status).toBe(200);
      expect((await sugRes.json()) as any).toEqual({
        query: "bun",
        suggestions: ["bun tutorial", "bun live"],
      });

      const searchRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search/?q=bun&page=1"),
      );
      expect(searchRes.status).toBe(200);
      const items = (await searchRes.json()) as any[];
      expect(items.length).toBe(1);
      expect(items[0].videoId).toBe("dQw4w9WgXcQ");

      const resolveRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/resolveurl/?url=https://youtube.com/@test"),
      );
      expect(resolveRes.status).toBe(200);
      expect((await resolveRes.json()) as any).toEqual({
        pageType: "WEB_PAGE_TYPE_CHANNEL",
        ucid: "UC1234567890123456789012",
      });

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a Host header or request URL with a non-loopback host gets 403", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-host-guard-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      let ytDlpExtractCalls = 0;
      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
        logger: noopLogger,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() {
            ytDlpExtractCalls++;
            throw new Error("should not be called for cold captions");
          },
          async downloadFormat() {
            throw new Error("should not be called for cold captions");
          },
        },
      });

      // DNS rebinding Host header and non-loopback request URL host rejected
      const badHost = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/stats", {
          headers: { Host: "evil.example.com:8787" },
        }),
      );
      expect(badHost.status).toBe(403);
      const badUrlHost = await app.fetch(
        new Request("http://evil.example.com:8787/api/v1/stats"),
      );
      expect(badUrlHost.status).toBe(403);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a remote or null Origin gets 403, a null Origin gets no Access-Control-Allow-Origin header even on a preflight, and app://bundle, file:// and http://localhost:9080 get 200 with their origin echoed and Vary: Origin", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-origin-guard-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      let ytDlpExtractCalls = 0;
      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
        logger: noopLogger,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() {
            ytDlpExtractCalls++;
            throw new Error("should not be called for cold captions");
          },
          async downloadFormat() {
            throw new Error("should not be called for cold captions");
          },
        },
      });

      // Remote web origin rejected
      const badOrigin = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/stats", {
          headers: { Origin: "https://evil.example.com" },
        }),
      );
      expect(badOrigin.status).toBe(403);

      // Opaque Origin: null (sandboxed iframes / data: docs) rejected on GET and OPTIONS
      const nullOrigin = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/stats", {
          headers: { Origin: "null" },
        }),
      );
      expect(nullOrigin.status).toBe(403);
      expect(nullOrigin.headers.get("access-control-allow-origin")).toBeNull();
      const nullPreflight = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/stats", {
          method: "OPTIONS",
          headers: { Origin: "null" },
        }),
      );
      expect(nullPreflight.status).toBe(403);
      expect(nullPreflight.headers.get("access-control-allow-origin")).toBeNull();

      // FreeTube production (app://bundle), dev (localhost), and file:// origins allowed and echoed
      for (const allowed of ["app://bundle", "file://", "http://localhost:9080"]) {
        const res = await app.fetch(
          new Request("http://127.0.0.1:8787/api/v1/stats", {
            headers: { Origin: allowed },
          }),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("access-control-allow-origin")).toBe(allowed);
        expect(res.headers.get("vary")).toContain("Origin");
      }
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an invalid video ID gets 400 on /api/v1/videos and /videoplayback", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-video-id-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      let ytDlpExtractCalls = 0;
      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
        logger: noopLogger,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() {
            ytDlpExtractCalls++;
            throw new Error("should not be called for cold captions");
          },
          async downloadFormat() {
            throw new Error("should not be called for cold captions");
          },
        },
      });

      // Invalid video IDs rejected with 400
      const badVideo = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/bad!id"));
      expect(badVideo.status).toBe(400);
      const badPlayback = await app.fetch(
        new Request("http://127.0.0.1:8787/videoplayback?v=..%2F..%2Fetc&fid=137"),
      );
      expect(badPlayback.status).toBe(400);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a caption request for an uncached video gets 404 without a yt-dlp extraction call", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-cold-captions-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      let ytDlpExtractCalls = 0;
      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
        logger: noopLogger,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() {
            ytDlpExtractCalls++;
            throw new Error("should not be called for cold captions");
          },
          async downloadFormat() {
            throw new Error("should not be called for cold captions");
          },
        },
      });

      // Cold captions must stay anonymous and never invoke yt-dlp / Tier 2 cookies
      const capRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?lang=en"),
      );
      expect(capRes.status).toBe(404);
      expect(ytDlpExtractCalls).toBe(0);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('router enforces loopback Host header unless allowRemoteBind is strictly true', async () => {
    const stubDeps = {
      resolver: { getMetrics: () => ({}) } as never,
      ephemeralStore: { getStats: () => ({}) } as never,
      mediaProxy: {} as never,
      videoRoutes: {} as never,
      playbackRoute: {} as never,
      browseRoutes: {} as never,
      startedAtSec: 0,
      allowRemoteBind: "false" as unknown as boolean,
    };
    const handler = createRequestHandler(stubDeps);
    const res = await handler(
      new Request("http://127.0.0.1:8787/health", {
        headers: { Host: "evil.example.com" },
      }),
    );
    expect(res.status).toBe(403);
  });

  test("media proxy enforces body timeout signals and rejects oversized RSS/image responses", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-media-bounds-"));
    try {
      const seenSignals: boolean[] = [];
      const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
        seenSignals.push(Boolean(init?.signal));
        const u = input.toString();
        if (u.includes("UULF_HUGE_FEED")) {
          // Exceeds 5 MiB feed cap via Content-Length
          return new Response("x", {
            status: 200,
            headers: {
              "Content-Type": "application/atom+xml",
              "Content-Length": String(6 * 1024 * 1024),
            },
          });
        }
        // Oversized image stream exceeding 10 MiB cap without Content-Length header
        const bigBody = new ReadableStream<Uint8Array>({
          start(controller) {
            const chunk = new Uint8Array(1024 * 1024);
            for (let i = 0; i < 11; i++) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        });
        return new Response(bigBody, {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      };

      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const hugeFeed = await app.fetch(
        new Request("http://127.0.0.1:8787/feed/playlist/UULF_HUGE_FEED"),
      );
      expect(hugeFeed.status).toBe(502);

      const hugeImg = await app.fetch(
        new Request("http://127.0.0.1:8787/vi/dQw4w9WgXcQ/maxresdefault.jpg"),
      );
      expect(hugeImg.status).toBe(502);

      // Every upstream call received an AbortSignal timeout
      expect(seenSignals.length).toBeGreaterThanOrEqual(2);
      expect(seenSignals.every(Boolean)).toBe(true);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a /ggpht path with an encoded slash or encoded dots gets 400", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-ggpht-encoded-"));
    let appM15: ReturnType<typeof createApp> | undefined;
    try {
      let liveFeedCalls = 0;
      let abortedUpstreamSignals = 0;
      let releaseHolder!: () => void;
      const cfgM15 = makeTestConfig(path.join(tmpDir, "m15"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false });
      cfgM15.rss.maxConcurrentUpstream = 1; // 1 slot so we deterministically test semaphore queuing
      appM15 = createApp(cfgM15, {
        logger: noopLogger,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
        fetchFn: async (input, init) => {
          const u = input.toString();
          if (u.includes("UULF_HOLDER")) {
            await new Promise<void>((resolve) => { releaseHolder = resolve; });
            return new Response("<feed>holder</feed>", { status: 200 });
          }
          if (u.includes("UULF_CANCELLED")) {
            abortedUpstreamSignals++;
            return new Response("<feed>should-not-run</feed>", { status: 200 });
          }
          if (u.includes("UULF_SHARED")) {
            await new Promise((r) => setTimeout(r, 25));
            if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            liveFeedCalls++;
            return new Response("<feed>shared</feed>", { status: 200 });
          }
          return new Response("<feed>live</feed>", { status: 200 });
        },
      });

      expect((await appM15.fetch(new Request("http://127.0.0.1:8787/ggpht/a%2fb/secret"))).status).toBe(400);
      expect((await appM15.fetch(new Request("http://127.0.0.1:8787/ggpht/a%2e%2eb/secret"))).status).toBe(400);
    } finally {
      appM15?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a caption request returns the track when label and lang both match it, and 404 when lang does not match the labelled track or both are empty", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-caption-match-"));
    let appCap: ReturnType<typeof createApp> | undefined;
    try {
      appCap = createApp(makeTestConfig(path.join(tmpDir, "cap-match"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async getInfo() {
                return {
                  captions: {
                    caption_tracks: [
                      { name: { text: "English" }, language_code: "en", base_url: "https://www.youtube.com/api/timedtext?lang=en" },
                      { name: { text: "French" }, language_code: "fr", base_url: "https://www.youtube.com/api/timedtext?lang=fr" },
                    ],
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
        fetchFn: async (input) => {
          const u = input.toString();
          return new Response(`WEBVTT\n\n00:00.000 --> 00:01.000\n${u.includes("lang=fr") ? "Bonjour" : "Hello"}`, {
            status: 200,
          });
        },
      });

      const capMismatch = await appCap.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?label=French&lang=en"),
      );
      expect(capMismatch.status).toBe(404);
      const capEmptyParams = await appCap.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?label=&lang="),
      );
      expect(capEmptyParams.status).toBe(404);
      const capExact = await appCap.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?label=French&lang=fr"),
      );
      expect(capExact.status).toBe(200);
      expect(await capExact.text()).toContain("Bonjour");
    } finally {
      appCap?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a search suggestion query of 501 characters gets 400", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-suggest-cap-"));
    let appR5Browse: ReturnType<typeof createApp> | undefined;
    try {
      const makeVid = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Author", id: "UC1111111111111111111111" },
        duration: { seconds: 60 },
        view_count: { text: "100 views" },
        published: { text: "1 day ago" },
      });

      let sGen = 0;
      let errGen1ContStarted!: () => void;
      const errGen1ContStartedP = new Promise<void>((r) => { errGen1ContStarted = r; });
      let rejectGen1Cont!: (err: Error) => void;

      appR5Browse = createApp(makeTestConfig(path.join(tmpDir, "r5-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        fetchFn: async () => new Response("<feed>héllo</feed>", { status: 200, headers: { "Content-Type": "application/atom+xml" } }),
        innertube: {
          async getClient() {
            return {
              async getComments(vid: string) {
                return {
                  header: { count: "2" },
                  contents: [
                    {
                      comment: {
                        comment_id: `c_${vid}_1`,
                        author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                        content: { text: `Comment on ${vid}` },
                        published_time: "1 day ago",
                        like_count: "1",
                      },
                      has_replies: false,
                    },
                  ],
                  has_continuation: true,
                  async getContinuation() {
                    return {
                      header: { count: "2" },
                      contents: [
                        {
                          comment: {
                            comment_id: `c_${vid}_2`,
                            author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                            content: { text: `Page 2 on ${vid}` },
                            published_time: "1 day ago",
                            like_count: "2",
                          },
                          has_replies: false,
                        },
                      ],
                      has_continuation: false,
                    };
                  },
                };
              },
              async search() {
                const g = ++sGen;
                return {
                  results: [makeVid(`gen${g}_page1`, `G${g} P1`)],
                  has_continuation: true,
                  async getContinuation() {
                    if (g === 1) {
                      errGen1ContStarted();
                      await new Promise<void>((_, reject) => { rejectGen1Cont = reject; });
                    }
                    return {
                      results: [makeVid(`gen${g}_page2`, `G${g} P2`)],
                      has_continuation: false,
                    };
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });

      const hugeSugg = await appR5Browse.fetch(
        new Request(`http://127.0.0.1:8787/api/v1/search/suggestions?q=${"a".repeat(501)}`),
      );
      expect(hugeSugg.status).toBe(400);
    } finally {
      appR5Browse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
