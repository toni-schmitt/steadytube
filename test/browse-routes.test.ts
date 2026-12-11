import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES } from "./helpers/app.ts";

describe("channel tabs and playlists", () => {
  test("an unknown channel tab gets 404 without asking the InnerTube provider for a client", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-channel-tab-unknown-"));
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

      const badTab = await appBrowse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/nonexistent_tab"),
      );
      expect(badTab.status).toBe(404);
      expect(getClientCalls).toBe(0);
    } finally {
      appBrowse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("the home tab's continuation token returns the next page for the same channel and tab, and an empty list for another channel or tab", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-channel-home-token-"));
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

      const homeRes = await appBrowse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/home"),
      );
      expect(homeRes.status).toBe(200);
      const homeJson = (await homeRes.json()) as any;
      expect(homeJson.videos[0].videoId).toBe("vid_home_1");
      const token = homeJson.continuation as string;
      expect(typeof token).toBe("string");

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

      const rightContRes = (await (
        await appBrowse.fetch(
          new Request(`http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/home?continuation=${encodeURIComponent(token)}`),
        )
      ).json()) as any;
      expect(rightContRes.videos[0].videoId).toBe("vid_home_2");
    } finally {
      appBrowse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a playlist's descriptionHtml escapes HTML and links URLs", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-playlist-description-"));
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

      const plJson = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLxss123"))).json()) as any;
      expect(plJson.descriptionHtml).toContain("&lt;script&gt;");
      expect(plJson.descriptionHtml).not.toContain("<script>");
      expect(plJson.descriptionHtml).toContain('<a href="https://example.com"');
    } finally {
      appBrowse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an encoded slash in a channel tab path gets 400 and an unknown channel tab gets 404, and neither loads the channel's videos", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-channel-tab-path-"));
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

      const sepRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1234567890123456789012/videos%2Fextra"),
      );
      expect(sepRes.status).toBe(400);

      const badTabRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1234567890123456789012/unknown_tab"),
      );
      expect(badTabRes.status).toBe(404);
      expect(getVideosCalls).toBe(0);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
