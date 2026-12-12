import { describe, expect, spyOn, test } from "bun:test";
import { Parser } from "youtubei.js";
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

  test("hints include RFC 3339 published dates, live flags, and premiere timestamps on recommended videos", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const client = {
      async getInfo() {
        return {
          ...INFO_WITHOUT_FORMATS,
          watch_next_feed: [
            // Self video should be filtered out
            {
              type: "CompactVideo",
              id: "abc123XYZ99",
              title: { text: "Current Video" },
              author: { name: "Self", id: "UCself000000000000000000" },
              duration: { seconds: 60 },
              view_count: { text: "100 views" },
              published: { text: "1 day ago" },
            },
            // Recent LockupView uploaded minutes ago
            {
              type: "LockupView",
              content_type: "VIDEO",
              content_id: "recentMin01",
              metadata: {
                title: { text: "Just Uploaded" },
                metadata: {
                  metadata_rows: [
                    { metadata_parts: [{ text: { text: "Fresh Channel", endpoint: { payload: { browseId: "UCfresh00000000000000001" } } } }] },
                    { metadata_parts: [{ text: { text: "1.2K" } }, { text: { text: "5m ago" } }] },
                  ],
                },
              },
              content_image: { overlays: [{ badges: [{ text: "8:15" }] }] },
            },
            // Older LockupView uploaded days ago
            {
              type: "LockupView",
              content_type: "VIDEO",
              content_id: "olderDay002",
              metadata: {
                title: { text: "Older Video" },
                metadata: {
                  metadata_rows: [
                    { metadata_parts: [{ text: { text: "Archive Channel", endpoint: { payload: { browseId: "UCarch000000000000000002" } } } }] },
                    { metadata_parts: [{ text: { text: "45K" } }, { text: { text: "3d ago" } }] },
                  ],
                },
              },
              content_image: { overlays: [{ badges: [{ text: "14:02" }] }] },
            },
            // Legacy CompactVideo uploaded weeks ago
            {
              type: "CompactVideo",
              id: "oldestWk003",
              title: { text: "Oldest Video" },
              author: { name: "Legacy Channel", id: "UCleg0000000000000000003" },
              duration: { seconds: 320 },
              short_view_count: { text: "900K views" },
              published: { text: "2 weeks ago" },
            },
            // Undated LockupView (must omit published instead of emitting "" -> Date.parse("") === NaN)
            {
              type: "LockupView",
              content_type: "VIDEO",
              content_id: "undated0004",
              metadata: {
                title: { text: "Undated Video" },
                metadata: {
                  metadata_rows: [
                    { metadata_parts: [{ text: { text: "No Date Channel" } }] },
                    { metadata_parts: [{ text: { text: "200 views" } }] },
                  ],
                },
              },
              content_image: { overlays: [{ badges: [{ text: "3:10" }] }] },
            },
            // Active livestream (must mark liveNow and omit published)
            {
              type: "LockupView",
              content_type: "VIDEO",
              content_id: "liveRec0005",
              metadata: {
                title: { text: "Live Broadcast" },
                metadata: {
                  metadata_rows: [
                    { metadata_parts: [{ text: { text: "Live Channel" } }] },
                    { metadata_parts: [{ text: { text: "12K watching" } }], badges: [{ text: "LIVE", style: "BADGE_LIVE" }] },
                  ],
                },
              },
              content_image: { overlays: [{ badges: [{ text: "LIVE", style: "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE" }] }] },
            },
            // Upcoming premiere
            {
              type: "LockupView",
              content_type: "VIDEO",
              content_id: "premRec0006",
              metadata: {
                title: { text: "Upcoming Premiere" },
                metadata: {
                  metadata_rows: [
                    { metadata_parts: [{ text: { text: "Premiere Channel" } }] },
                    { metadata_parts: [{ text: { text: "450 waiting" } }] },
                    { metadata_parts: [{ text: { text: "Premieres Dec 20, 2026, 3:00 PM" } }] },
                  ],
                },
              },
              content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
            },
          ],
        };
      },
    };

    const hints = await fetchInnertubeHints("abc123XYZ99", ORIGIN, hintsDeps(client));
    expect(hints.recommendedVideos.map((v) => v.videoId)).toEqual([
      "recentMin01",
      "olderDay002",
      "oldestWk003",
      "undated0004",
      "liveRec0005",
      "premRec0006",
    ]);

    const recs = hints.recommendedVideos as Array<Record<string, any>>;
    const recent = recs[0]!;
    const older = recs[1]!;
    const oldest = recs[2]!;
    const undated = recs[3]!;
    const live = recs[4]!;
    const premiere = recs[5]!;
    const rfc3339UtcRe = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

    for (const [video, expectedText, expectedAgeSec] of [
      [recent, "5m ago", 5 * 60],
      [older, "3d ago", 3 * 86400],
      [oldest, "2 weeks ago", 14 * 86400],
    ] as const) {
      expect(typeof video.published).toBe("string");
      expect(video.published).toMatch(rfc3339UtcRe);
      expect(video.publishedText).toBe(expectedText);
      expect(video.liveNow).toBe(false);
      expect(video.isUpcoming).toBe(false);
      expect("premiereTimestamp" in video).toBe(false);
      const parsedSec = Math.floor(Date.parse(video.published) / 1000);
      expect(nowSec - parsedSec).toBeGreaterThanOrEqual(expectedAgeSec - 5);
      expect(nowSec - parsedSec).toBeLessThanOrEqual(expectedAgeSec + 10);
    }

    // FreeTube parses recommendedVideos[].published with Date.parse() into ms and sorts oldest first
    const sortedOldestFirst = [recent, oldest, older]
      .map((v) => ({ videoId: v.videoId, published: Date.parse(v.published) }))
      .sort((a, b) => a.published - b.published)
      .map((v) => v.videoId);
    expect(sortedOldestFirst).toEqual(["oldestWk003", "olderDay002", "recentMin01"]);

    expect("published" in undated).toBe(false);
    expect(undated.publishedText).toBe("");
    expect(undated.liveNow).toBe(false);
    expect(undated.isUpcoming).toBe(false);

    expect("published" in live).toBe(false);
    expect("premiereTimestamp" in live).toBe(false);
    expect(live.liveNow).toBe(true);
    expect(live.isUpcoming).toBe(false);

    const expectedPremiereSec = Math.floor(Date.UTC(2026, 11, 20, 15, 0, 0) / 1000);
    expect(premiere.liveNow).toBe(false);
    expect(premiere.isUpcoming).toBe(true);
    expect(premiere.premiereTimestamp).toBe(expectedPremiereSec);
    expect(premiere.published).toBe("2026-12-20T15:00:00Z");
    expect(premiere.publishedText).toBe("Premieres Dec 20, 2026, 3:00 PM");
  });

  test("hints omit published on recommended videos whose date text cannot be parsed", async () => {
    const parsedCompact = Parser.parseItem({
      compactVideoRenderer: {
        videoId: "badDate0001",
        title: { simpleText: "Unrecognized Date Video" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/badDate0001/hqdefault.jpg", width: 480, height: 360 }] },
        longBylineText: { runs: [{ text: "Mystery Channel", navigationEndpoint: { browseEndpoint: { browseId: "UCmyst000000000000000001" } } }] },
        shortBylineText: { runs: [{ text: "Mystery Channel" }] },
        publishedTimeText: { simpleText: "Jan 15" },
        shortViewCountText: { simpleText: "10K views" },
        lengthText: { simpleText: "5:00" },
      },
    });
    const unparseablePremiereLockup = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "badPrem0002",
      metadata: {
        title: { text: "Unparseable Premiere" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "Premiere Channel" } }] },
            { metadata_parts: [{ text: { text: "Premieres soon" } }] },
          ],
        },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const client = {
      async getInfo() {
        return {
          ...INFO_WITHOUT_FORMATS,
          watch_next_feed: [parsedCompact, unparseablePremiereLockup],
        };
      },
    };

    const hints = await fetchInnertubeHints("abc123XYZ99", ORIGIN, hintsDeps(client));
    expect(hints.recommendedVideos.map((v) => v.videoId)).toEqual(["badDate0001", "badPrem0002"]);

    const compactRec = hints.recommendedVideos[0]!;
    expect("published" in compactRec).toBe(false);
    expect(compactRec.publishedText).toBe("Jan 15");

    const lockupRec = hints.recommendedVideos[1]!;
    expect("published" in lockupRec).toBe(false);
    expect(lockupRec.publishedText).toBe("Premieres soon");
  });

  test("hints parse scheduled premiere CompactVideo cards while giving live status precedence", async () => {
    const scheduledCompact = Parser.parseItem({
      compactVideoRenderer: {
        videoId: "premCmp0001",
        title: { simpleText: "Compact Scheduled Premiere" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/premCmp0001/hqdefault.jpg", width: 480, height: 360 }] },
        longBylineText: { runs: [{ text: "Premiere Creator", navigationEndpoint: { browseEndpoint: { browseId: "UCprem000000000000000001" } } }] },
        shortBylineText: { runs: [{ text: "Premiere Creator" }] },
        publishedTimeText: { simpleText: "Premieres Dec 20, 2026, 3:00 PM" },
        badges: [{ metadataBadgeRenderer: { style: "PREMIERE", label: "PREMIERE" } }],
      },
    });
    const livePremiereCompact = Parser.parseItem({
      compactVideoRenderer: {
        videoId: "liveCmp0002",
        title: { simpleText: "Compact Live Premiere" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/liveCmp0002/hqdefault.jpg", width: 480, height: 360 }] },
        longBylineText: { runs: [{ text: "Premiere Creator" }] },
        shortBylineText: { runs: [{ text: "Premiere Creator" }] },
        publishedTimeText: { simpleText: "Premieres Dec 20, 2026, 3:00 PM" },
        badges: [
          { metadataBadgeRenderer: { style: "PREMIERE", label: "PREMIERE" } },
          { metadataBadgeRenderer: { style: "BADGE_STYLE_TYPE_LIVE_NOW", label: "LIVE" } },
        ],
      },
    });
    const pastPremiereCompact = Parser.parseItem({
      compactVideoRenderer: {
        videoId: "pastCmp0003",
        title: { simpleText: "Compact Past Premiere" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/pastCmp0003/hqdefault.jpg", width: 480, height: 360 }] },
        longBylineText: { runs: [{ text: "Premiere Creator" }] },
        shortBylineText: { runs: [{ text: "Premiere Creator" }] },
        publishedTimeText: { simpleText: "Premiered 15 Aug 2025" },
        badges: [{ metadataBadgeRenderer: { style: "PREMIERE", label: "PREMIERE" } }],
      },
    });
    const client = {
      async getInfo() {
        return {
          ...INFO_WITHOUT_FORMATS,
          watch_next_feed: [scheduledCompact, livePremiereCompact, pastPremiereCompact],
        };
      },
    };

    const hints = await fetchInnertubeHints("abc123XYZ99", ORIGIN, hintsDeps(client));
    expect(hints.recommendedVideos.map((v) => v.videoId)).toEqual([
      "premCmp0001",
      "liveCmp0002",
      "pastCmp0003",
    ]);

    const scheduled = hints.recommendedVideos[0]!;
    expect(scheduled.isUpcoming).toBe(true);
    expect(scheduled.liveNow).toBe(false);
    expect(scheduled.premiereTimestamp).toBe(Math.floor(Date.UTC(2026, 11, 20, 15, 0, 0) / 1000));
    expect(scheduled.published).toBe("2026-12-20T15:00:00Z");

    const live = hints.recommendedVideos[1]!;
    expect(live.liveNow).toBe(true);
    expect(live.isUpcoming).toBe(false);
    expect("premiereTimestamp" in live).toBe(false);
    expect("published" in live).toBe(false);

    const past = hints.recommendedVideos[2]!;
    expect(past.liveNow).toBe(false);
    expect(past.isUpcoming).toBe(false);
    expect("premiereTimestamp" in past).toBe(false);
    expect(typeof past.published).toBe("string");
    expect(Date.parse(past.published as string)).toBe(Date.parse("15 Aug 2025"));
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
