import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../src/config.ts";
import { noopLogger } from "../src/logger.ts";
import {
  createGuardedInnertubeFetch,
  type AnonymousInnertubeProvider,
} from "../src/innertube/client.ts";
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

  test("enforces loopback Host guard, Origin allowlist, videoId validation, and anonymous-only cold captions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-sec-"));
    try {
      let ytDlpExtractCalls = 0;
      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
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

      // Invalid video IDs rejected with 400
      const badVideo = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/bad!id"));
      expect(badVideo.status).toBe(400);
      const badPlayback = await app.fetch(
        new Request("http://127.0.0.1:8787/videoplayback?v=..%2F..%2Fetc&fid=137"),
      );
      expect(badPlayback.status).toBe(400);

      // Cold captions must stay anonymous and never invoke yt-dlp / Tier 2 cookies
      const capRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?lang=en"),
      );
      expect(capRes.status).toBe(404);
      expect(ytDlpExtractCalls).toBe(0);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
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

  test("Round 4 M14/M15/m16/m17/m18/m20: scrubs UTC offset, cancels abandoned media-proxy work, binds channel tabs/tokens, handles page-2-before-page-1 refresh, and escapes playlist HTML", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-r4-misc-"));
    try {
      // 1) m18: createGuardedInnertubeFetch scrubs local utcOffsetMinutes & timeZone on JSON POST Request & init bodies
      let capturedBody = "";
      const guarded = createGuardedInnertubeFetch(async (_input, init) => {
        capturedBody = typeof init?.body === "string" ? init.body : "";
        return new Response("{}", { status: 200 });
      });
      const cfgReq = new Request("https://www.youtube.com/youtubei/v1/config", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: "PREF=tz=Europe.Berlin" },
        body: JSON.stringify({
          context: { client: { clientName: "WEB", timeZone: "Europe/Berlin", utcOffsetMinutes: 120 } },
        }),
      });
      await guarded(cfgReq);
      const parsedBody = JSON.parse(capturedBody);
      expect(parsedBody.context.client.timeZone).toBe("UTC");
      expect(parsedBody.context.client.utcOffsetMinutes).toBe(0);

      // 2) M15 + Q1: Abandoned queued/inflight feed requests abort immediately without starving live work; encoded ggpht traversal returns 400
      let liveFeedCalls = 0;
      let abortedUpstreamSignals = 0;
      let releaseHolder!: () => void;
      const cfgM15 = makeTestConfig(path.join(tmpDir, "m15"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false });
      cfgM15.rss.maxConcurrentUpstream = 1; // 1 slot so we deterministically test semaphore queuing
      const appM15 = createApp(cfgM15, {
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

      // Encoded traversal / separator on /ggpht returns 400
      expect((await appM15.fetch(new Request("http://127.0.0.1:8787/ggpht/a%2fb/secret"))).status).toBe(400);
      expect((await appM15.fetch(new Request("http://127.0.0.1:8787/ggpht/a%2e%2eb/secret"))).status).toBe(400);

      // Hold the single semaphore slot, enqueue a request and abort it while queued -> MUST NOT invoke upstream once slot frees!
      const holderReq = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_HOLDER1"));
      await new Promise((r) => setTimeout(r, 15));
      const cancelCtrl = new AbortController();
      const queuedCancelledReq = appM15.fetch(
        new Request("http://127.0.0.1:8787/feed/playlist/UULF_CANCELLED1", { signal: cancelCtrl.signal }),
      );
      await new Promise((r) => setTimeout(r, 10));
      cancelCtrl.abort();
      expect((await queuedCancelledReq).status).toBe(499);

      releaseHolder();
      expect((await holderReq).status).toBe(200);
      await new Promise((r) => setTimeout(r, 15));
      expect(abortedUpstreamSignals).toBe(0);

      // Shared waiters: aborting 1 of 2 callers keeps shared fetch alive for the 2nd caller!
      const c1 = new AbortController();
      const s1 = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_SHARED1", { signal: c1.signal }));
      const s2 = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_SHARED1"));
      c1.abort();
      expect((await s1).status).toBe(499);
      expect((await s2).status).toBe(200);
      expect(liveFeedCalls).toBe(1);
      appM15.stop();

      // 3) m16 + GLM m4 + m17 + m20: Channel tab allowlist before client init, "home" supported,
      // continuation bound to channel+tab, page-2-before-page-1 switches to gen 2, playlist descriptionHtml escaped!
      let getClientCalls = 0;
      let searchGen = 0;
      let releaseGen1Cont!: () => void;
      let gen1ContStarted!: () => void;
      const gen1ContStartedPromise = new Promise<void>((r) => { gen1ContStarted = r; });

      const makeVid = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Author", id: "UC1111111111111111111111" },
        duration: { seconds: 60 },
        view_count: { text: "100 views" },
        published: { text: "1 day ago" },
      });

      const appBrowse = createApp(makeTestConfig(path.join(tmpDir, "browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
        innertube: {
          async getClient() {
            getClientCalls++;
            return {
              async getChannel(id: string) {
                return {
                  metadata: { title: `Chan ${id}`, external_id: id },
                  async getVideos() {
                    return {
                      videos: [makeVid("vid_home_1", "Home Video 1")],
                      has_continuation: true,
                      async getContinuation() {
                        return { videos: [makeVid("vid_home_2", "Home Video 2")], has_continuation: false };
                      },
                    };
                  },
                };
              },
              async search() {
                const myGen = ++searchGen;
                return {
                  results: [makeVid(`gen${myGen}_page1`, `G${myGen} P1`)],
                  has_continuation: true,
                  async getContinuation() {
                    if (myGen === 1) {
                      gen1ContStarted();
                      await new Promise<void>((r) => { releaseGen1Cont = r; });
                    }
                    return {
                      results: [makeVid(`gen${myGen}_page2`, `G${myGen} P2`)],
                      has_continuation: false,
                    };
                  },
                };
              },
              async getPlaylist() {
                return {
                  info: {
                    title: { text: "XSS Test Playlist" },
                    description: { text: '<script>alert("x")</script> https://example.com' },
                    author: { name: { text: "Auth" }, id: "UC1111111111111111111111" },
                    total_items: "1",
                  },
                  items: [makeVid("pl_vid_001", "PL Video")],
                  has_continuation: false,
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });

      // Unknown tab returns 404 WITHOUT calling innertube.getClient()!
      const badTab = await appBrowse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/nonexistent_tab"),
      );
      expect(badTab.status).toBe(404);
      expect(getClientCalls).toBe(0);

      // "home" tab works and issues continuation token bound to channel+tab
      const homeRes = await appBrowse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/home"),
      );
      expect(homeRes.status).toBe(200);
      const homeJson = (await homeRes.json()) as any;
      expect(homeJson.videos[0].videoId).toBe("vid_home_1");
      const token = homeJson.continuation as string;
      expect(typeof token).toBe("string");

      // Replaying token against a DIFFERENT channel or DIFFERENT tab MUST return empty (not cross-channel leak)
      const wrongChanRes = (await (
        await appBrowse.fetch(
          new Request(`http://127.0.0.1:8787/api/v1/channels/UC2222222222222222222222/home?continuation=${encodeURIComponent(token)}`),
        )
      ).json()) as any;
      expect(wrongChanRes.videos).toEqual([]);

      const wrongTabRes = (await (
        await appBrowse.fetch(
          new Request(`http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/playlists?continuation=${encodeURIComponent(token)}`),
        )
      ).json()) as any;
      expect(wrongTabRes.playlists).toEqual([]);

      // Matching channel + tab succeeds!
      const rightContRes = (await (
        await appBrowse.fetch(
          new Request(`http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/home?continuation=${encodeURIComponent(token)}`),
        )
      ).json()) as any;
      expect(rightContRes.videos[0].videoId).toBe("vid_home_2");

      // m17: Page-2 starts on warm gen-1 BEFORE page-1 installs gen-2 -> page-2 switches to gen-2!
      const s1Gen1 = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=1"))).json()) as any[];
      expect(s1Gen1[0].videoId).toBe("gen1_page1");

      const p2Req = appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=2"));
      await gen1ContStartedPromise;
      const p1Gen2 = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=1"))).json()) as any[];
      expect(p1Gen2[0].videoId).toBe("gen2_page1");

      releaseGen1Cont();
      const p2Result = (await (await p2Req).json()) as any[];
      expect(p2Result[0].videoId).toBe("gen2_page2");

      // m20: Playlist descriptionHtml escapes HTML and linkifies URLs
      const plJson = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLxss123"))).json()) as any;
      expect(plJson.descriptionHtml).toContain("&lt;script&gt;");
      expect(plJson.descriptionHtml).not.toContain("<script>");
      expect(plJson.descriptionHtml).toContain('<a href="https://example.com"');

      appBrowse.stop();

      // Round 5 #22: Caption selection requires BOTH label and lang to match when both are provided (no cross-track fallback)
      const appCap = createApp(makeTestConfig(path.join(tmpDir, "cap-match"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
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
      appCap.stop();

      // Round 5 #21, #23, GLM Minor 3, Mistral Minor 1 & Nit 6b:
      // InnerTube host allowlist, search suggestion query cap, comment videoId token binding,
      // RSS Content-Length, and search generation hop error recovery + full fill on final hop!
      let capturedInnertubeAllowedHost: ((h: string) => boolean) | undefined;
      const guardedFetch = createGuardedInnertubeFetch(async (_input, init) => {
        capturedInnertubeAllowedHost = init?.allowedHost;
        return new Response("{}", { status: 200 });
      });
      await guardedFetch("https://www.youtube.com/youtubei/v1/browse");
      expect(typeof capturedInnertubeAllowedHost).toBe("function");
      expect(capturedInnertubeAllowedHost!("www.youtube.com")).toBe(true);
      expect(capturedInnertubeAllowedHost!("youtubei.googleapis.com")).toBe(true);
      expect(capturedInnertubeAllowedHost!("suggestqueries-clients6.google.com")).toBe(true);
      expect(capturedInnertubeAllowedHost!("evil.example.com")).toBe(false);

      let sGen = 0;
      let errGen1ContStarted!: () => void;
      const errGen1ContStartedP = new Promise<void>((r) => { errGen1ContStarted = r; });
      let rejectGen1Cont!: (err: Error) => void;
      const appR5Browse = createApp(makeTestConfig(path.join(tmpDir, "r5-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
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

      // GLM Minor 3: Oversized search suggestion query returns 400
      const hugeSugg = await appR5Browse.fetch(
        new Request(`http://127.0.0.1:8787/api/v1/search/suggestions?q=${"a".repeat(501)}`),
      );
      expect(hugeSugg.status).toBe(400);

      // Mistral Nit 6b: RSS feed returns exact UTF-8 byte Content-Length for both GET and HEAD
      const feedGet = await appR5Browse.fetch(
        new Request("http://127.0.0.1:8787/feed/channel/UC1234567890123456789012"),
      );
      expect(feedGet.status).toBe(200);
      expect(feedGet.headers.get("content-length")).toBe(String(Buffer.byteLength("<feed>héllo</feed>", "utf8")));
      const feedHead = await appR5Browse.fetch(
        new Request("http://127.0.0.1:8787/feed/channel/UC1234567890123456789012", { method: "HEAD" }),
      );
      expect(feedHead.status).toBe(200);
      expect(feedHead.headers.get("content-length")).toBe(String(Buffer.byteLength("<feed>héllo</feed>", "utf8")));

      // Mistral Minor 1: Comment continuation token is strictly bound to videoId
      const cPage1 = (await (
        await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/comments/dQw4w9WgXcQ"))
      ).json()) as any;
      expect(cPage1.videoId).toBe("dQw4w9WgXcQ");
      expect(typeof cPage1.continuation).toBe("string");
      const crossVidComments = (await (
        await appR5Browse.fetch(
          new Request(
            `http://127.0.0.1:8787/api/v1/comments/abc123XYZ99?continuation=${encodeURIComponent(cPage1.continuation)}`,
          ),
        )
      ).json()) as any;
      expect(crossVidComments.comments).toEqual([]);
      const sameVidComments = (await (
        await appR5Browse.fetch(
          new Request(
            `http://127.0.0.1:8787/api/v1/comments/dQw4w9WgXcQ?continuation=${encodeURIComponent(cPage1.continuation)}`,
          ),
        )
      ).json()) as any;
      expect(sameVidComments.comments[0].commentId).toBe("c_dQw4w9WgXcQ_2");

      // #23: When an old generation's continuation rejects AFTER a newer generation was installed,
      // page=2 switches to the new generation and returns gen2_page2 instead of failing with 500!
      await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=1"));
      const p2ErrHop = appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=2"));
      await errGen1ContStartedP;
      await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=1"));
      rejectGen1Cont(new Error("expired gen1 token"));
      const p2ErrHopRes = await p2ErrHop;
      expect(p2ErrHopRes.status).toBe(200);
      const p2ErrHopJson = (await p2ErrHopRes.json()) as any[];
      expect(p2ErrHopJson[0].videoId).toBe("gen2_page2");

      // Round 6 Mistral Nit 1: Invalid video ID on /api/v1/comments/:id returns 400
      const badCommentId = await appR5Browse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/comments/bad!id"),
      );
      expect(badCommentId.status).toBe(400);

      appR5Browse.stop();

      // Round 6 #15: A failing concurrent page-1 refresh MUST NOT turn a healthy warm page-2 request into 500!
      let failRefreshStarted!: () => void;
      const failRefreshStartedP = new Promise<void>((r) => { failRefreshStarted = r; });
      let rejectRefreshNow!: (err: Error) => void;
      let searchCalls15 = 0;
      const appR6Browse = createApp(makeTestConfig(path.join(tmpDir, "r6-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async search() {
                searchCalls15++;
                if (searchCalls15 === 2) {
                  failRefreshStarted();
                  await new Promise<void>((_, reject) => { rejectRefreshNow = reject; });
                }
                return {
                  results: [makeVid("warm_gen1_p1", "Warm G1 P1")],
                  has_continuation: true,
                  async getContinuation() {
                    return {
                      results: [makeVid("warm_gen1_p2", "Warm G1 P2")],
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
      const warm1 = await appR6Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=steady&page=1"));
      expect(warm1.status).toBe(200);
      const failingRefreshReq = appR6Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=steady&page=1"));
      await failRefreshStartedP;
      const warmPage2Req = appR6Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=steady&page=2"));
      await new Promise((r) => setTimeout(r, 15));
      rejectRefreshNow(new Error("transient upstream 503"));
      const [refreshRes, page2Res] = await Promise.all([failingRefreshReq, warmPage2Req]);
      expect(refreshRes.status).toBe(500);
      expect(page2Res.status).toBe(200);
      expect(((await page2Res.json()) as any[])[0].videoId).toBe("warm_gen1_p2");
      appR6Browse.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("createApp adopts unmarked default cacheDir while refusing explicit non-empty unmarked cacheDir", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-default-vs-explicit-"));
    try {
      // 1) Explicitly configured non-empty unmarked cacheDir is refused without deleting files
      const explicitDir = path.join(tmpDir, "explicit-cache");
      const oldTime = new Date(Date.now() - 2 * 3600_000);
      fs.mkdirSync(path.join(explicitDir, "docs"), { recursive: true });
      const userFile = path.join(explicitDir, "docs", "notes.txt");
      fs.writeFileSync(userFile, "keep me");
      fs.utimesSync(userFile, oldTime, oldTime);

      expect(() =>
        createApp({ ...makeTestConfig(explicitDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), cacheDirIsDefault: false }, {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        }),
      ).toThrow(/STEADYTUBE_CACHE_DIR.*empty directory/);
      expect(fs.readFileSync(userFile, "utf8")).toBe("keep me");
      expect(fs.existsSync(path.join(explicitDir, ".steadytube.cache-v1"))).toBe(false);

      // 2) Default cacheDir (cacheDirIsDefault: true) adopts existing unmarked cache from an earlier version and marks it
      const legacyDefaultDir = path.join(tmpDir, "default-cache");
      const vidDir = path.join(legacyDefaultDir, "dQw4w9WgXcQ");
      fs.mkdirSync(vidDir, { recursive: true });
      const warmMedia = path.join(vidDir, "137.mp4");
      fs.writeFileSync(warmMedia, new Uint8Array(128).fill(7));
      const rssPath = path.join(legacyDefaultDir, "rss-families.json");
      fs.writeFileSync(
        rssPath,
        JSON.stringify({ version: 1, families: { UULF: [{ id: "UULFlegacy0001", requestedAt: Date.now() }] } }),
      );

      const app = createApp(
        { ...makeTestConfig(legacyDefaultDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), cacheDirIsDefault: true },
        {
          logger: noopLogger,
          fetchFn: async () => new Response("<feed/>", { status: 200 }),
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        },
      );
      expect(app.config.cacheDir).toBe(legacyDefaultDir);
      expect(fs.existsSync(path.join(legacyDefaultDir, ".steadytube.cache-v1"))).toBe(true);
      expect(app.ephemeralStore.get("dQw4w9WgXcQ", "137")?.filePath).toBe(warmMedia);
      expect(fs.existsSync(rssPath)).toBe(true);
      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rebinds cached and in-flight resolved video URLs to each caller's request origin", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-origin-vid-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      let extractCalls = 0;
      let releaseExtract!: () => void;
      const extractGate = new Promise<void>((resolve) => {
        releaseExtract = resolve;
      });
      let extractStarted!: () => void;
      const extractStartedP = new Promise<void>((resolve) => {
        extractStarted = resolve;
      });

      const innertubeWithRecs = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                    {
                      itag: 140,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                  ],
                },
                secondary_info: {
                  owner: {
                    author: {
                      thumbnails: [{ url: "https://yt3.ggpht.com/chan=s88", width: 88, height: 88 }],
                    },
                    subscriber_count: { text: "10K subscribers" },
                  },
                },
                watch_next_feed: [
                  {
                    type: "Video",
                    id: "recVid12345",
                    title: { text: "Recommended Video" },
                    author: { name: "Rec Channel", id: "UC1234567890123456789012" },
                    duration: { seconds: 90 },
                    view_count: { text: "500 views" },
                    published: { text: "2 days ago" },
                  },
                ],
                storyboards: { boards: [] },
                captions: { caption_tracks: [] },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: innertubeWithRecs,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId) {
            extractCalls++;
            extractStarted();
            await extractGate;
            return {
              id: videoId,
              title: "Origin Rebind Test",
              duration: 120,
              channel: "Origin Channel",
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
                  filesize: 10000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=137&dur=120&expire=1999999999&clen=10000",
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "https",
                  container: "m4a_dash",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  tbr: 128,
                  filesize: 2000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=2000",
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
                  filesize: 5000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=18&dur=120&expire=1999999999&clen=5000",
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const assertAllUrlsMatchOrigin = (payload: any, expectedOrigin: string) => {
        expect(payload.dashUrl).toBe(`${expectedOrigin}/api/manifest/dash/id/origVid1234`);
        expect(payload.videoThumbnails.every((t: any) => t.url.startsWith(`${expectedOrigin}/vi/`))).toBe(true);
        expect(payload.authorThumbnails.every((t: any) => t.url.startsWith(`${expectedOrigin}/ggpht/`))).toBe(true);
        expect(payload.adaptiveFormats.length).toBe(2);
        expect(payload.adaptiveFormats.every((f: any) => f.url.startsWith(`${expectedOrigin}/videoplayback?`))).toBe(true);
        expect(payload.formatStreams.length).toBe(1);
        expect(payload.formatStreams.every((f: any) => f.url.startsWith(`${expectedOrigin}/videoplayback?`))).toBe(true);
        expect(payload.recommendedVideos.length).toBe(1);
        expect(
          payload.recommendedVideos[0].videoThumbnails.every((t: any) =>
            t.url.startsWith(`${expectedOrigin}/vi/`),
          ),
        ).toBe(true);
      };

      // Concurrent in-flight callers from two origins share ONE upstream extraction yet each gets its own origin
      const reqA = app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/origVid1234"));
      await extractStartedP;
      const reqB = app.fetch(new Request("http://localhost:9090/api/v1/videos/origVid1234"));
      releaseExtract();

      const [resA, resB] = await Promise.all([reqA, reqB]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(extractCalls).toBe(1);

      const jsonA = (await resA.json()) as any;
      const jsonB = (await resB.json()) as any;
      assertAllUrlsMatchOrigin(jsonA, "http://127.0.0.1:8787");
      assertAllUrlsMatchOrigin(jsonB, "http://localhost:9090");

      // Subsequent cache hits under a third host/port rebind both JSON and DASH MPD without re-extracting
      const resC = await app.fetch(new Request("http://[::1]:8787/api/v1/videos/origVid1234"));
      expect(resC.status).toBe(200);
      assertAllUrlsMatchOrigin(await resC.json(), "http://[::1]:8787");

      const dashC = await app.fetch(new Request("http://[::1]:8787/api/manifest/dash/id/origVid1234"));
      expect(dashC.status).toBe(200);
      const dashXml = await dashC.text();
      expect(dashXml).toContain("<BaseURL>http://[::1]:8787/videoplayback?");
      expect(dashXml).not.toContain("127.0.0.1");
      expect(dashXml).not.toContain("localhost");
      expect(extractCalls).toBe(1);

      // Re-reading from the original origin still returns the original origin cleanly
      const resA2 = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/origVid1234"));
      expect(resA2.status).toBe(200);
      assertAllUrlsMatchOrigin(await resA2.json(), "http://127.0.0.1:8787");
      expect(extractCalls).toBe(1);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("isolates cached video, search, channel search, and playlist origins across callers when allowRemoteBind is enabled", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-poison-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const makeChannelNode = (id: string) => ({
        type: "Channel",
        id,
        author: {
          name: "Found Channel",
          id,
          thumbnails: [{ url: "https://yt3.ggpht.com/ch_avatar=s88", width: 88, height: 88 }],
        },
        subscriber_count: { text: "10K subscribers" },
        video_count: { text: "50 videos" },
        description_snippet: { text: "Channel bio" },
      });

      const makePlaylistNode = (id: string) => ({
        type: "Playlist",
        id,
        title: { text: "Found Playlist" },
        author: { name: "List Owner", id: "UC1234567890123456789012" },
        thumbnails: [{ url: "https://i.ytimg.com/vi/plThumb0001/hqdefault.jpg" }],
        video_count: { text: "2 videos" },
        first_videos: [
          {
            id: "plPrev00001",
            title: { text: "Preview Video" },
            duration: { seconds: 45 },
          },
        ],
      });

      const makeSearchPage = (pageNum: number): any => ({
        results:
          pageNum === 1
            ? [
                makeVideoNode("srchVid0001", "Search Video 1"),
                makeChannelNode("UC9999999999999999999999"),
                makePlaylistNode("PLsearch0001"),
              ]
            : [makeVideoNode(`srchVid000${pageNum}`, `Search Video ${pageNum}`)],
        has_continuation: pageNum < 2,
        async getContinuation() {
          return makeSearchPage(pageNum + 1);
        },
      });

      const makeChannelSearchFeed = (pageNum: number): any => ({
        videos: [makeVideoNode(`chSrch000${pageNum}`, `Channel Search ${pageNum}`)],
        has_continuation: pageNum < 2,
        async getContinuation() {
          return makeChannelSearchFeed(pageNum + 1);
        },
      });

      const makePlaylistFeed = (batchNum: number): any => ({
        info: {
          title: { text: "LAN Playlist" },
          author: {
            name: { text: "Playlist Author" },
            id: "UC1234567890123456789012",
            thumbnails: [{ url: "https://yt3.ggpht.com/pl_author=s88", width: 88, height: 88 }],
          },
          total_items: "105 videos",
        },
        items: Array.from({ length: batchNum === 1 ? 100 : 5 }, (_, i) =>
          makeVideoNode(`plItem_${batchNum}_${i}`, `Item ${batchNum}-${i}`),
        ),
        has_continuation: batchNum < 2,
        async getContinuation() {
          return makePlaylistFeed(batchNum + 1);
        },
      });

      const fakeInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                    {
                      itag: 140,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                  ],
                },
                secondary_info: {
                  owner: {
                    author: {
                      thumbnails: [{ url: "https://yt3.ggpht.com/vid_author=s88", width: 88, height: 88 }],
                    },
                  },
                },
                watch_next_feed: [makeVideoNode("recLan00001", "LAN Rec")],
                storyboards: { boards: [] },
                captions: { caption_tracks: [] },
              };
            },
            async search() {
              return makeSearchPage(1);
            },
            async getChannel() {
              return {
                metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                async search() {
                  return makeChannelSearchFeed(1);
                },
              };
            },
            async getPlaylist() {
              return makePlaylistFeed(1);
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const remoteConfig: AppConfig = {
        ...makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }),
        host: "0.0.0.0",
        allowRemoteBind: true,
      };
      app = createApp(remoteConfig, {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId) {
            return {
              id: videoId,
              title: "LAN Video",
              duration: 90,
              channel: "LAN Creator",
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
                  filesize: 10000,
                  url: "https://rr1---lan.googlevideo.com/videoplayback?itag=137&dur=90&expire=1999999999&clen=10000",
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "https",
                  container: "m4a_dash",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  tbr: 128,
                  filesize: 2000,
                  url: "https://rr1---lan.googlevideo.com/videoplayback?itag=140&dur=90&expire=1999999999&clen=2000",
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const evilOrigin = "http://evil.example:9999";
      const lanOrigin = "http://192.168.1.10:8787";

      // 1) Video & DASH manifest: attacker primes cache with forged Host, victim must only see lanOrigin
      const evilVid = await app.fetch(new Request(`${evilOrigin}/api/v1/videos/lanVid12345`));
      expect(evilVid.status).toBe(200);

      const lanVid = await app.fetch(new Request(`${lanOrigin}/api/v1/videos/lanVid12345`));
      expect(lanVid.status).toBe(200);
      const lanVidText = await lanVid.text();
      expect(lanVidText).not.toContain("evil.example");
      expect(lanVidText).not.toContain("steadytube.invalid");
      const lanVidJson = JSON.parse(lanVidText) as any;
      expect(lanVidJson.dashUrl).toBe(`${lanOrigin}/api/manifest/dash/id/lanVid12345`);
      expect(lanVidJson.adaptiveFormats.every((f: any) => f.url.startsWith(`${lanOrigin}/videoplayback?`))).toBe(true);
      expect(lanVidJson.authorThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/ggpht/`))).toBe(true);
      expect(lanVidJson.recommendedVideos[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      const lanDash = await app.fetch(new Request(`${lanOrigin}/api/manifest/dash/id/lanVid12345`));
      expect(lanDash.status).toBe(200);
      const lanDashXml = await lanDash.text();
      expect(lanDashXml).not.toContain("evil.example");
      expect(lanDashXml).toContain(`<BaseURL>${lanOrigin}/videoplayback?`);

      // Edge case: forged origin matching an upstream YouTube image host must not skip /ggpht rewriting
      const spoofImageOriginVid = await app.fetch(
        new Request("https://yt3.ggpht.com/api/v1/videos/lanVid22222"),
      );
      expect(spoofImageOriginVid.status).toBe(200);
      const lanVid2 = await (await app.fetch(new Request(`${lanOrigin}/api/v1/videos/lanVid22222`))).json() as any;
      expect(lanVid2.authorThumbnails[0].url).toStartWith(`${lanOrigin}/ggpht/`);

      // 2) Search: attacker primes page 1 & page 2 with forged Host, victim reads page 2 (and concurrent page 1)
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/search?q=cats&page=1`))).status).toBe(200);
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/search?q=cats&page=2`))).status).toBe(200);

      const lanSearchP2Res = await app.fetch(new Request(`${lanOrigin}/api/v1/search?q=cats&page=2`));
      expect(lanSearchP2Res.status).toBe(200);
      const lanSearchP2Text = await lanSearchP2Res.text();
      expect(lanSearchP2Text).not.toContain("evil.example");
      expect(lanSearchP2Text).not.toContain("steadytube.invalid");
      const lanSearchP2 = JSON.parse(lanSearchP2Text) as any[];
      expect(lanSearchP2[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      const [evilConcurrentP1, lanConcurrentP1] = await Promise.all([
        app.fetch(new Request(`${evilOrigin}/api/v1/search?q=concurrent&page=1`)),
        app.fetch(new Request(`${lanOrigin}/api/v1/search?q=concurrent&page=1`)),
      ]);
      expect(evilConcurrentP1.status).toBe(200);
      expect(lanConcurrentP1.status).toBe(200);
      const lanConcText = await lanConcurrentP1.text();
      expect(lanConcText).not.toContain("evil.example");
      const lanConcItems = JSON.parse(lanConcText) as any[];
      expect(lanConcItems[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);
      expect(lanConcItems[1].authorThumbnails[0].url).toStartWith(`${lanOrigin}/ggpht/`);
      expect(lanConcItems[2].playlistThumbnail).toStartWith(`${lanOrigin}/ggpht/`);
      expect(lanConcItems[2].videos[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      // 3) Channel search: attacker primes page 1 & page 2, victim reads page 2
      expect(
        (await app.fetch(new Request(`${evilOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=1`))).status,
      ).toBe(200);
      expect(
        (await app.fetch(new Request(`${evilOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=2`))).status,
      ).toBe(200);
      const lanChSearchRes = await app.fetch(
        new Request(`${lanOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=2`),
      );
      expect(lanChSearchRes.status).toBe(200);
      const lanChSearchText = await lanChSearchRes.text();
      expect(lanChSearchText).not.toContain("evil.example");
      expect(JSON.parse(lanChSearchText)[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      // 4) Playlist: attacker primes index=50 & index=150, victim reads cached slice (index=51), page 2 (index=150), and past-end (index=6000)
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/playlists/PLpoison123?index=50`))).status).toBe(200);
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/playlists/PLpoison123?index=150`))).status).toBe(200);

      for (const [idx, expectedCount] of [
        [51, 100],
        [150, 5],
        [6000, 0],
      ] as const) {
        const res = await app.fetch(new Request(`${lanOrigin}/api/v1/playlists/PLpoison123?index=${idx}`));
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain("evil.example");
        expect(text).not.toContain("steadytube.invalid");
        const json = JSON.parse(text) as any;
        expect(json.videos.length).toBe(expectedCount);
        expect(json.authorThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/ggpht/`))).toBe(true);
        for (const v of json.videos) {
          expect(v.videoThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/vi/`))).toBe(true);
        }
      }
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
