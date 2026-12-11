import { describe, expect, test } from "bun:test";
import { Parser, YT } from "youtubei.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES } from "./helpers/app.ts";

describe("search result parsing", () => {
  test("flattens GridShelfView Shorts results on initial search and continuation pages", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-shorts-search-"));
    try {
      const makeShortsShelf = (ids: string[]) =>
        Parser.parseItem({
          gridShelfViewModel: {
            contents: ids.map((id) => ({
              shortsLockupViewModel: {
                entityId: `shorts-shelf-item-${id}`,
                overlayMetadata: {
                  primaryText: { content: `Short ${id}` },
                  secondaryText: { content: "12K views" },
                },
                onTap: {
                  innertubeCommand: {
                    reelWatchEndpoint: { videoId: id },
                  },
                },
              },
            })),
          },
        });

      const seenFilters: any[] = [];
      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async search(_q: string, filters?: any) {
                seenFilters.push(filters);
                return {
                  results: [makeShortsShelf(["short000001", "short000002"])],
                  has_continuation: true,
                  async getContinuation() {
                    return {
                      results: [makeShortsShelf(["short000002", "short000003"])],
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

      const page1Res = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&type=shorts&page=1"),
      );
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as any[];
      expect(page1.map((v) => v.videoId)).toEqual(["short000001", "short000002"]);
      expect(page1[0].title).toBe("Short short000001");
      expect(page1[0].viewCount).toBe(12_000);
      expect(page1[0].published).toBe(0);
      expect(seenFilters[0]).toEqual({ type: "shorts" });

      const page2Res = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&type=shorts&page=2"),
      );
      expect(page2Res.status).toBe(200);
      const page2 = (await page2Res.json()) as any[];
      expect(page2.map((v) => v.videoId)).toEqual(["short000003"]);
      expect(page2[0].published).toBe(0);

      // Without type=shorts, GridShelfView Shorts carousels are NOT flattened into normal search results
      const allTypeRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=1"),
      );
      expect(allTypeRes.status).toBe(200);
      expect((await allTypeRes.json()) as any[]).toEqual([]);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("handles headerless AppendContinuationItemsAction in real youtubei.js Search and skips duplicate-only pages", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-cont-"));
    try {
      const makeRawShortsShelf = (ids: string[]) => ({
        gridShelfViewModel: {
          contents: ids.map((id) => ({
            shortsLockupViewModel: {
              entityId: `shorts-shelf-item-${id}`,
              overlayMetadata: {
                primaryText: { content: `Short ${id}` },
                secondaryText: { content: "5K views" },
              },
              onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: id } } },
            },
          })),
        },
      });

      const makeHeaderlessContinuationResponse = (ids: string[], nextToken?: string) => ({
        onResponseReceivedCommands: [
          {
            appendContinuationItemsAction: {
              targetId: "section-list",
              continuationItems: [
                {
                  itemSectionRenderer: {
                    contents: [makeRawShortsShelf(ids)],
                  },
                },
                ...(nextToken
                  ? [
                      {
                        continuationItemRenderer: {
                          continuationEndpoint: {
                            continuationCommand: { token: nextToken },
                          },
                        },
                      },
                    ]
                  : []),
              ],
            },
          },
        ],
      });

      let contCalls = 0;
      const fakeActions = {
        async execute(_endpoint: string, payload: any) {
          contCalls++;
          // Page 2 upstream returns duplicate-only [shortA00001], page 3 returns fresh [shortB00001]
          const raw =
            contCalls === 1
              ? makeHeaderlessContinuationResponse(["shortA00001"], "tok_page_3")
              : makeHeaderlessContinuationResponse(["shortB00001"]);
          return payload?.parse ? Parser.parseResponse(raw as any) : { data: raw };
        },
      };

      const initialRaw = {
        contents: {
          twoColumnSearchResultsRenderer: {
            primaryContents: {
              sectionListRenderer: {
                contents: [
                  {
                    itemSectionRenderer: {
                      contents: [makeRawShortsShelf(["shortA00001"])],
                    },
                  },
                  {
                    continuationItemRenderer: {
                      continuationEndpoint: {
                        continuationCommand: { token: "tok_page_2" },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      };

      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async search() {
                return new YT.Search(fakeActions as any, { data: initialRaw } as any);
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });

      const p1Res = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&type=shorts&page=1"),
      );
      expect(p1Res.status).toBe(200);
      expect(((await p1Res.json()) as any[]).map((v) => v.videoId)).toEqual(["shortA00001"]);

      // Must NOT throw 500 on headerless AppendContinuationItemsAction, and must skip duplicate-only page 2 to return [shortB00001]
      const p2Res = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&type=shorts&page=2"),
      );
      expect(p2Res.status).toBe(200);
      expect(((await p2Res.json()) as any[]).map((v) => v.videoId)).toEqual(["shortB00001"]);
      expect(contCalls).toBe(2);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("search request validation", () => {
  test("a search query of 501 characters gets 400 and one of 500 characters gets 200", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-query-cap-"));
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
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const hugeQRes = await app.fetch(
        new Request(`http://127.0.0.1:8787/api/v1/search?q=${"a".repeat(501)}`),
      );
      expect(hugeQRes.status).toBe(400);
      // 500 characters is the longest query the route takes.
      const longestQRes = await app.fetch(
        new Request(`http://127.0.0.1:8787/api/v1/search?q=${"a".repeat(500)}`),
      );
      expect(longestQRes.status).toBe(200);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
