import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import {
  createGuardedInnertubeFetch,
  type AnonymousInnertubeProvider,
} from "../src/innertube/client.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES } from "./helpers/app.ts";

describe("search and playlist pagination", () => {
  test("serializes concurrent search and playlist pagination continuations without duplicate fetches", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-pag-"));
    try {
      const searchContCalls: number[] = [];
      const playlistContCalls: number[] = [];

      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const makeSearchPage = (pageNum: number): any => ({
        results: [makeVideoNode(`vid_page_${pageNum}`, `Page ${pageNum}`)],
        has_continuation: pageNum < 3,
        async getContinuation() {
          searchContCalls.push(pageNum + 1);
          await new Promise((r) => setTimeout(r, 25));
          return makeSearchPage(pageNum + 1);
        },
      });

      const makePlaylistFeed = (batchNum: number): any => {
        const items = Array.from({ length: 100 }, (_, i) =>
          makeVideoNode(`pl_${batchNum}_${i}`, `Item ${batchNum}-${i}`),
        );
        return {
          info: {
            title: { text: "Big Playlist" },
            author: { name: { text: "Author" }, id: "UC1234567890123456789012" },
            total_items: "200 videos",
          },
          items,
          has_continuation: batchNum < 2,
          async getContinuation() {
            playlistContCalls.push(batchNum + 1);
            await new Promise((r) => setTimeout(r, 25));
            return makePlaylistFeed(batchNum + 1);
          },
        };
      };

      const fakeInnertube = {
        async getClient() {
          return {
            async search() {
              return makeSearchPage(1);
            },
            async getPlaylist() {
              return makePlaylistFeed(1);
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      // Seed page 1, then request page 2 (twice concurrently) + page 3 concurrently
      const p1 = await (await app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=1"))).json() as any[];
      expect(p1[0].videoId).toBe("vid_page_1");

      const [r2a, r2b, r3] = await Promise.all([
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=2")),
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=2")),
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=3")),
      ]);
      expect(((await r2a.json()) as any[])[0].videoId).toBe("vid_page_2");
      expect(((await r2b.json()) as any[])[0].videoId).toBe("vid_page_2");
      expect(((await r3.json()) as any[])[0].videoId).toBe("vid_page_3");
      // Continuation for page 2 and page 3 must each have been called EXACTLY ONCE!
      expect(searchContCalls).toEqual([2, 3]);

      // Seed playlist page 1 (index=50 -> offset 0..99), then concurrently request index=150 (offset 100..199)
      const pl1 = await (await app.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLtest123?index=50"))).json() as any;
      expect(pl1.videos.length).toBe(100);

      const [pl2a, pl2b] = await Promise.all([
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLtest123?index=150")),
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLtest123?index=150")),
      ]);
      const pl2aJson = (await pl2a.json()) as any;
      const pl2bJson = (await pl2b.json()) as any;
      expect(pl2aJson.videos.length).toBe(100);
      expect(pl2aJson.videos[0].videoId).toBe("pl_2_0");
      expect(pl2bJson.videos[0].videoId).toBe("pl_2_0");
      expect(playlistContCalls).toEqual([2]);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("stops calling upstream for search and channel search sessions after three consecutive empty pages", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-exhaust-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      // Every upstream page fetch is logged as `${q}_g${generation}_p${page}`. Page 1 always has a
      // video; later pages are empty unless listed in `videoPages`, and every page has a continuation.
      const fetches: string[] = [];
      const fetchesFor = (q: string) => fetches.filter((id) => id.startsWith(`${q}_`));
      const videoPages: Record<string, number[]> = {
        third: [4],
        fourth: [5],
        chsparse: [5],
        chgap: [3, 6],
      };
      const generations = new Map<string, number>();
      const makeVideoNode = (id: string) => ({
        type: "Video",
        id,
        title: { text: id },
        author: { name: "Chan", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });
      const makeFeed = (q: string, gen: number, pageNum: number): any => {
        const videos = pageNum === 1 || videoPages[q]?.includes(pageNum) ? [makeVideoNode(`${q}_g${gen}_p${pageNum}`)] : [];
        return {
          results: videos,
          videos,
          has_continuation: true,
          async getContinuation() {
            fetches.push(`${q}_g${gen}_p${pageNum + 1}`);
            return makeFeed(q, gen, pageNum + 1);
          },
        };
      };
      const startFeed = (q: string) => {
        const gen = (generations.get(q) ?? 0) + 1;
        generations.set(q, gen);
        fetches.push(`${q}_g${gen}_p1`);
        return makeFeed(q, gen, 1);
      };

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async search(q: string) {
                return startFeed(q);
              },
              async getChannel() {
                return {
                  metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                  async search(q: string) {
                    return startFeed(q);
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const videoIds = async (path: string) => {
        const res = await app!.fetch(new Request(`http://127.0.0.1:8787${path}`));
        expect(res.status).toBe(200);
        return ((await res.json()) as any[]).map((v) => v.videoId);
      };
      const search = (q: string, page: number) => videoIds(`/api/v1/search?q=${q}&page=${page}`);
      const chSearch = (q: string, page: number) =>
        videoIds(`/api/v1/channels/UC1234567890123456789012/search?q=${q}&page=${page}`);

      // 1) Search tries three continuation pages for one result page: a video on the third is found
      expect(await search("third", 2)).toEqual(["third_g1_p4"]);
      expect(fetchesFor("third")).toEqual(["third_g1_p1", "third_g1_p2", "third_g1_p3", "third_g1_p4"]);

      // 2) Three empty continuation pages end the session: no fourth fetch, and later pages answer []
      //    without calling upstream
      expect(await search("fourth", 2)).toEqual([]);
      expect(await search("fourth", 3)).toEqual([]);
      expect(await search("fourth", 25)).toEqual([]);
      expect(fetchesFor("fourth")).toEqual(["fourth_g1_p1", "fourth_g1_p2", "fourth_g1_p3", "fourth_g1_p4"]);

      // 3) A page=1 refresh starts a new generation that pages again
      expect(await search("fourth", 1)).toEqual(["fourth_g2_p1"]);
      expect(await search("fourth", 2)).toEqual([]);
      expect(fetchesFor("fourth").slice(4)).toEqual(["fourth_g2_p1", "fourth_g2_p2", "fourth_g2_p3", "fourth_g2_p4"]);

      // 4) Channel search pages one continuation per result page, so three consecutive empty result
      //    pages end its session, also when each comes from a separate request; the empty pages keep
      //    their page numbers
      expect(await chSearch("chsparse", 2)).toEqual([]);
      expect(await chSearch("chsparse", 3)).toEqual([]);
      expect(await chSearch("chsparse", 4)).toEqual([]);
      expect(await chSearch("chsparse", 2)).toEqual([]);
      expect(await chSearch("chsparse", 5)).toEqual([]);
      expect(await chSearch("chsparse", 6)).toEqual([]);
      expect(fetchesFor("chsparse")).toEqual(["chsparse_g1_p1", "chsparse_g1_p2", "chsparse_g1_p3", "chsparse_g1_p4"]);

      // 5) A page with videos resets the count: empty, videos, empty, empty does not end the session
      expect(await chSearch("chgap", 6)).toEqual(["chgap_g1_p6"]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("bounds caption fetches, deduplicates cold pagination init, skips unmappable playlist pages, and handles bad percent-encoding with 400", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-r2-misc-"));
    try {
      let searchInitCalls = 0;
      let searchContCalls = 0;
      let captionSignalSeen = false;
      let captionMaxBytesSeen = 0;

      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const fakeInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: null,
                basic_info: {},
                watch_next_feed: [],
                captions: {
                  caption_tracks: [
                    {
                      name: { text: "English" },
                      language_code: "en",
                      base_url: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en",
                    },
                  ],
                },
              };
            },
            async search() {
              searchInitCalls++;
              await new Promise((r) => setTimeout(r, 25));
              return {
                results: [makeVideoNode("cold_p1", "Cold Page 1")],
                has_continuation: true,
                async getContinuation() {
                  searchContCalls++;
                  await new Promise((r) => setTimeout(r, 20));
                  return {
                    results: [makeVideoNode("cold_p2", "Cold Page 2")],
                    has_continuation: false,
                  };
                },
              };
            },
            async getPlaylist() {
              return {
                info: { title: { text: "Sparse Playlist" }, author: { name: { text: "A" }, id: "UC1234567890123456789012" }, total_items: "150" },
                items: Array.from({ length: 100 }, (_, i) =>
                  makeVideoNode(`pl1_${String(i).padStart(3, "0")}`, `P1-${i}`),
                ),
                has_continuation: true,
                async getContinuation() {
                  // Unmappable middle page (0 valid videos) that still has a continuation!
                  return {
                    items: [{ type: "UnsupportedPromoItem" }],
                    has_continuation: true,
                    async getContinuation() {
                      return {
                        items: [makeVideoNode("p3_valid", "Page 3 Valid Video")],
                        has_continuation: false,
                      };
                    },
                  };
                },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const mockFetch = async (_u: string | URL | Request, init?: any) => {
        captionSignalSeen = Boolean(init?.signal);
        captionMaxBytesSeen = Number(init?.maxBodyBytes || 0);
        // Oversized caption exceeding 2 MiB cap
        return new Response("x", {
          status: 200,
          headers: { "Content-Length": String(3 * 1024 * 1024) },
        });
      };

      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      // 1) Captions enforce timeout signal + 2 MiB body cap, and unmatched explicit lang/label returns 404 (not captions[0])
      const missingCap = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?lang=fr"),
      );
      expect(missingCap.status).toBe(404);
      const hugeCap = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?lang=en"),
      );
      expect(hugeCap.status).toBe(502);
      expect(captionSignalSeen).toBe(true);
      expect(captionMaxBytesSeen).toBe(2 * 1024 * 1024);

      // 2) Malformed percent-encoding returns 400 (not 500)
      const badPct = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/%E0%A4%A"));
      expect(badPct.status).toBe(400);

      // 3) Cold concurrent page=2 requests coalesce initial search AND continuation to 1 call each
      const [c2a, c2b] = await Promise.all([
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=coldtest&page=2")),
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=coldtest&page=2")),
      ]);
      expect(((await c2a.json()) as any[])[0].videoId).toBe("cold_p2");
      expect(((await c2b.json()) as any[])[0].videoId).toBe("cold_p2");
      expect(searchInitCalls).toBe(1);
      expect(searchContCalls).toBe(1);

      // 4) Extreme page clamp returns [] immediately without looping
      const clampedSearch = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=coldtest&page=999999"),
      );
      expect(clampedSearch.status).toBe(200);
      expect((await clampedSearch.json()) as any[]).toEqual([]);

      // 5) Unmappable middle playlist continuation page advances to page 3 instead of stopping early
      const plRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/playlists/PLsparse1?index=150"),
      );
      expect(plRes.status).toBe(200);
      const plJson = (await plRes.json()) as any;
      expect(plJson.videos.length).toBe(1);
      expect(plJson.videos[0].videoId).toBe("p3_valid");

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("keeps warm pagination generations consistent, rejects encoded separators/unknown tabs/huge queries, and strips cookies + preserves Request.signal in InnerTube wrapper", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-r3-misc-"));
    try {
      let gen = 0;
      let releaseRefresh!: () => void;
      let refreshStarted!: () => void;
      const refreshStartedPromise = new Promise<void>((r) => { refreshStarted = r; });
      let getVideosCalls = 0;

      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const fakeInnertube = {
        async getClient() {
          return {
            async search() {
              const myGen = ++gen;
              if (myGen === 2) {
                refreshStarted();
                await new Promise<void>((r) => { releaseRefresh = r; });
              }
              return {
                results: [makeVideoNode(`gen${myGen}_p1`, `G${myGen} P1`)],
                has_continuation: true,
                async getContinuation() {
                  return {
                    results: [makeVideoNode(`gen${myGen}_p2`, `G${myGen} P2`)],
                    has_continuation: false,
                  };
                },
              };
            },
            async getChannel() {
              return {
                metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                async getVideos() {
                  getVideosCalls++;
                  return { videos: [], has_continuation: false };
                },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      // 1) Warm session gen 1, then start gen 2 refresh (page=1) concurrently with page=2 -> BOTH must see gen 2!
      const p1Warm = (await (await app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=1"))).json()) as any[];
      expect(p1Warm[0].videoId).toBe("gen1_p1");

      const p1RefreshReq = app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=1"));
      await refreshStartedPromise;
      const p2OverlapReq = app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=2"));
      releaseRefresh();

      const [p1NewRes, p2NewRes] = await Promise.all([p1RefreshReq, p2OverlapReq]);
      expect(((await p1NewRes.json()) as any[])[0].videoId).toBe("gen2_p1");
      expect(((await p2NewRes.json()) as any[])[0].videoId).toBe("gen2_p2");

      // 2) Encoded path separator -> 400; unknown channel tab -> 404 (never falls through to getVideos); oversized query -> 400
      const sepRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1234567890123456789012/videos%2Fextra"),
      );
      expect(sepRes.status).toBe(400);

      const badTabRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1234567890123456789012/unknown_tab"),
      );
      expect(badTabRes.status).toBe(404);
      expect(getVideosCalls).toBe(0);

      const hugeQRes = await app.fetch(
        new Request(`http://127.0.0.1:8787/api/v1/search?q=${"a".repeat(501)}`),
      );
      expect(hugeQRes.status).toBe(400);

      // 3) createGuardedInnertubeFetch preserves Request.signal AND strips Cookie headers
      let seenAborted = false;
      let seenCookie: string | null = "unset";
      const wrapped = createGuardedInnertubeFetch(async (_input, init) => {
        seenAborted = Boolean(init?.signal?.aborted);
        seenCookie = new Headers(init?.headers).get("cookie");
        return new Response("ok", { status: 200 });
      });
      const abortedCtrl = new AbortController();
      abortedCtrl.abort(new DOMException("Pre-aborted", "AbortError"));
      const reqWithSignalAndCookie = new Request("https://www.youtube.com/sw.js_data", {
        headers: { Cookie: "PREF=tz=Europe.Berlin;VISITOR_INFO1_LIVE=abc123" },
        signal: abortedCtrl.signal,
      });
      await wrapped(reqWithSignalAndCookie);
      expect(seenAborted).toBe(true);
      expect(seenCookie).toBeNull();

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
