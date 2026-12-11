import { describe, expect, spyOn, test } from "bun:test";
import { Semaphore } from "../src/cache/memory-cache.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { noopLogger } from "../src/logger.ts";
import { fetchInnertubeHints } from "../src/media/innertube-hints.ts";

const ORIGIN = "http://127.0.0.1:8787";
const INFO_WITHOUT_FORMATS = { streaming_data: { adaptive_formats: [] }, basic_info: { title: "Hints Title" }, watch_next_feed: [] };

function hintsDeps(client: object, hintsSemaphore = new Semaphore(1)) {
  return {
    hintsSemaphore,
    innertubeProvider: { async getClient() { return client; }, reset() {} } as unknown as AnonymousInnertubeProvider,
    logger: noopLogger,
  };
}

describe("InnerTube hints", () => {
  test("hints take the byte ranges from the ANDROID client when getInfo lists no adaptive formats", async () => {
    const basicInfoCalls: unknown[][] = [];
    const client = {
      async getInfo() {
        return INFO_WITHOUT_FORMATS;
      },
      async getBasicInfo(...args: unknown[]) {
        basicInfoCalls.push(args);
        return {
          streaming_data: {
            adaptive_formats: [
              {
                itag: 137,
                init_range: { start: 0, end: 739 },
                index_range: { start: 740, end: 1983 },
                content_length: "52000",
                url: "https://rr1---sn.googlevideo.com/videoplayback?itag=137",
              },
            ],
          },
        };
      },
    };

    const hints = await fetchInnertubeHints("abc123XYZ99", ORIGIN, hintsDeps(client));

    expect(basicInfoCalls).toEqual([["abc123XYZ99", { client: "ANDROID" }]]);
    expect(hints.rangesByItag.get(137)).toMatchObject({ init: "0-739", index: "740-1983", clen: 52000 });
  });

  test("hints map the storyboards of the getInfo response", async () => {
    const board = { template_url: "https://i.ytimg.com/sb/abc123XYZ99/storyboard3_L1/M$M.jpg", thumbnail_count: "100", interval: "1000" };
    const client = {
      async getInfo() {
        return { ...INFO_WITHOUT_FORMATS, storyboards: { boards: [board] } };
      },
    };

    const hints = await fetchInnertubeHints("abc123XYZ99", ORIGIN, hintsDeps(client));

    expect(hints.storyboards).toEqual([
      { template_url: board.template_url, thumbnail_width: 160, thumbnail_height: 90, thumbnail_count: 100, interval: 1000, columns: 5, rows: 5 },
    ]);
  });

  test.each(["getInfo", "getBasicInfo"] as const)(
    "a %s request that times out keeps the hints permit until it settles",
    async (slowCall) => {
      let settle!: (value: unknown) => void;
      const slow = new Promise((resolve) => {
        settle = resolve;
      });
      const client = {
        getInfo: () => (slowCall === "getInfo" ? slow : Promise.resolve(INFO_WITHOUT_FORMATS)),
        getBasicInfo: () => slow,
      };
      const semaphore = new Semaphore(1);
      // The hints wait 6 s for getInfo and 3 s for getBasicInfo; shorten every timer to keep the test fast
      const realSetTimeout = globalThis.setTimeout;
      const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms = 0,
        ...args: unknown[]
      ) => realSetTimeout(fn, ms / 1000, ...args)) as unknown as typeof setTimeout);
      try {
        const hints = await fetchInnertubeHints("abc123XYZ99", ORIGIN, hintsDeps(client, semaphore));

        expect(hints.rangesByItag.size).toBe(0);
        // A slow fallback must not cost the metadata getInfo already returned
        expect(hints.title).toBe(slowCall === "getBasicInfo" ? "Hints Title" : undefined);
        expect(semaphore.tryAcquireSparePermit()).toBeNull();
        settle({});
        await slow;
        const permit = semaphore.tryAcquireSparePermit();
        expect(permit).not.toBeNull();
        permit?.();
      } finally {
        timers.mockRestore();
      }
    },
  );
});
