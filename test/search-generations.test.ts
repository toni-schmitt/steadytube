import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES } from "./helpers/app.ts";

describe("search session generations", () => {
  test("a page-2 request started on the first search generation answers from the second generation that a page-1 request installs while it waits", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-gen-race-"));
    let appBrowse: ReturnType<typeof createApp> | undefined;
    try {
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

      appBrowse = createApp(makeTestConfig(path.join(tmpDir, "browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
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

      const s1Gen1 = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=1"))).json()) as any[];
      expect(s1Gen1[0].videoId).toBe("gen1_page1");

      const p2Req = appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=2"));
      await gen1ContStartedPromise;
      const p1Gen2 = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=1"))).json()) as any[];
      expect(p1Gen2[0].videoId).toBe("gen2_page1");

      releaseGen1Cont();
      const p2Result = (await (await p2Req).json()) as any[];
      expect(p2Result[0].videoId).toBe("gen2_page2");
    } finally {
      appBrowse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when the first generation's page-2 continuation rejects after a second page-1 request has answered, page 2 answers 200 with the second generation's page", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-gen-reject-"));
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

      await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=1"));
      const p2ErrHop = appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=2"));
      await errGen1ContStartedP;
      await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=1"));
      rejectGen1Cont(new Error("expired gen1 token"));
      const p2ErrHopRes = await p2ErrHop;
      expect(p2ErrHopRes.status).toBe(200);
      const p2ErrHopJson = (await p2ErrHopRes.json()) as any[];
      expect(p2ErrHopJson[0].videoId).toBe("gen2_page2");
    } finally {
      appR5Browse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a page-2 request made while a page-1 refresh is pending answers 200 with page 2 when that refresh fails with 500", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-refresh-fail-"));
    let appR6Browse: ReturnType<typeof createApp> | undefined;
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

      let failRefreshStarted!: () => void;
      const failRefreshStartedP = new Promise<void>((r) => { failRefreshStarted = r; });
      let rejectRefreshNow!: (err: Error) => void;
      let searchCalls15 = 0;

      appR6Browse = createApp(makeTestConfig(path.join(tmpDir, "r6-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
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
    } finally {
      appR6Browse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a page-1 refresh and a page-2 request made while it is pending both answer from the refreshed generation", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-refresh-overlap-"));
    let app: ReturnType<typeof createApp> | undefined;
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

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const p1Warm = (await (await app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=1"))).json()) as any[];
      expect(p1Warm[0].videoId).toBe("gen1_p1");

      const p1RefreshReq = app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=1"));
      await refreshStartedPromise;
      const p2OverlapReq = app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=2"));
      releaseRefresh();

      const [p1NewRes, p2NewRes] = await Promise.all([p1RefreshReq, p2OverlapReq]);
      expect(((await p1NewRes.json()) as any[])[0].videoId).toBe("gen2_p1");
      expect(((await p2NewRes.json()) as any[])[0].videoId).toBe("gen2_p2");
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
