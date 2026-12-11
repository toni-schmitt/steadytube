import { describe, expect, test } from "bun:test";
import { Parser } from "youtubei.js";
// Importing client registers the ChannelAwareLockupView runtime parser with youtubei.js
import "../src/innertube/client.ts";
import { mapSearchResultNode, parseScheduledTimeToUnixSec } from "../src/innertube/mappers.ts";

describe("upcoming and premiere cards", () => {
  test("handles upcoming premiereTimestamp, badge-only upcoming cards, and live PREMIERE badge_style", () => {
    // 1. Upcoming LockupView with scheduled timestamp emits premiereTimestamp in UTC seconds
    const scheduledUpcoming = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "upcom123456",
      metadata: {
        title: { text: "Big Launch Event" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: null, avatar_stack: { text: { text: "Creator", endpoint: { payload: { browseId: "UC1111111111111111111111" } } } } },
                { text: { text: "450 waiting" } },
                { text: { text: "Premieres Dec 5, 2026, 3:00 PM" } },
              ],
            },
          ],
        },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const mappedScheduled = mapSearchResultNode(scheduledUpcoming, "http://127.0.0.1:8787");
    expect(mappedScheduled).not.toBeNull();
    if (mappedScheduled!.type !== "video") throw new Error("expected video");
    const expectedTs = Math.floor(Date.UTC(2026, 11, 5, 15, 0, 0) / 1000);
    expect(mappedScheduled!.isUpcoming).toBe(true);
    expect(mappedScheduled!.liveNow).toBe(false);
    expect(mappedScheduled!.premiereTimestamp).toBe(expectedTs);
    expect(mappedScheduled!.published).toBe(expectedTs);

    // 1b. Regional DD/MM/YYYY 24h format ("Premieres 14/08/2025, 13:00") and timezone-free ISO ("2026-12-05T15:00:00")
    const regionalUpcoming = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "upcomReg001",
      metadata: {
        title: { text: "Regional Premiere" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "EU Creator" } }] },
            { metadata_parts: [{ text: { text: "Premieres 14/08/2025, 13:00" } }] },
          ],
        },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const mappedRegional = mapSearchResultNode(regionalUpcoming, "http://127.0.0.1:8787");
    if (!mappedRegional || mappedRegional.type !== "video") throw new Error("expected video");
    const expectedRegTs = Math.floor(Date.UTC(2025, 7, 14, 13, 0, 0) / 1000);
    expect(mappedRegional.isUpcoming).toBe(true);
    expect(mappedRegional.premiereTimestamp).toBe(expectedRegTs);

    const isoNoTzUpcoming = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "upcomIso001",
      metadata: {
        title: { text: "ISO Premiere" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "UTC Creator" } }] },
            { metadata_parts: [{ text: { text: "Scheduled for 2026-12-05T15:00:00" } }] },
          ],
        },
      },
    };
    const mappedIso = mapSearchResultNode(isoNoTzUpcoming, "http://127.0.0.1:8787");
    if (!mappedIso || mappedIso.type !== "video") throw new Error("expected video");
    expect(mappedIso.isUpcoming).toBe(true);
    expect(mappedIso.premiereTimestamp).toBe(expectedTs);

    // 1c. Raw videoRenderer with future upcomingEventData.startTime and NO time-status overlay
    //     (youtubei.js Video.is_live returns true heuristically without an overlay; must stay upcoming unless explicitly LIVE)
    const futureSec = Math.floor(Date.now() / 1000) + 7200;
    const rawUpcomingVideo = Parser.parseItem({
      videoRenderer: {
        videoId: "rawUpcom001",
        title: { simpleText: "Scheduled Stream" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/rawUpcom001/hqdefault.jpg", width: 480, height: 360 }] },
        thumbnailOverlays: [],
        ownerText: { runs: [{ text: "Live Creator", navigationEndpoint: { browseEndpoint: { browseId: "UC4444444444444444444444" } } }] },
        upcomingEventData: { startTime: String(futureSec) },
      },
    });
    const mappedRawUpcoming = mapSearchResultNode(rawUpcomingVideo, "http://127.0.0.1:8787");
    if (!mappedRawUpcoming || mappedRawUpcoming.type !== "video") throw new Error("expected video");
    expect(mappedRawUpcoming.isUpcoming).toBe(true);
    expect(mappedRawUpcoming.liveNow).toBe(false);
    expect(mappedRawUpcoming.premiereTimestamp).toBe(futureSec);

    const rawLiveOverrideVideo = Parser.parseItem({
      videoRenderer: {
        videoId: "rawLive0001",
        title: { simpleText: "Now Live Stream" },
        thumbnail: { thumbnails: [{ url: "https://i.ytimg.com/vi/rawLive0001/hqdefault.jpg", width: 480, height: 360 }] },
        thumbnailOverlays: [],
        badges: [{ metadataBadgeRenderer: { style: "BADGE_STYLE_TYPE_LIVE_NOW", label: "LIVE" } }],
        ownerText: { runs: [{ text: "Live Creator" }] },
        upcomingEventData: { startTime: String(futureSec) },
      },
    });
    const mappedRawLive = mapSearchResultNode(rawLiveOverrideVideo, "http://127.0.0.1:8787");
    if (!mappedRawLive || mappedRawLive.type !== "video") throw new Error("expected video");
    expect(mappedRawLive.liveNow).toBe(true);
    expect(mappedRawLive.isUpcoming).toBe(false);

    // 2. Badge-only upcoming card without a scheduled time never emits undefined premiereTimestamp
    const badgeOnlyUpcoming = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "upcomBadge1",
      metadata: {
        title: { text: "Unscheduled Teaser" },
        metadata: { metadata_rows: [] },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const mappedBadgeOnly = mapSearchResultNode(badgeOnlyUpcoming, "http://127.0.0.1:8787");
    expect(mappedBadgeOnly).not.toBeNull();
    if (mappedBadgeOnly!.type !== "video") throw new Error("expected video");
    expect(mappedBadgeOnly!.isUpcoming).toBe(false);
    expect(mappedBadgeOnly!.premiereTimestamp).toBeUndefined();

    // 3. Raw parsed lockupViewModel with PREMIERE badge + THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE as sole live signal
    const rawOnAirPremiere = {
      lockupViewModel: {
        contentId: "onAirPrem01",
        contentType: "LOCKUP_CONTENT_TYPE_VIDEO",
        contentImage: {
          thumbnailViewModel: {
            image: { sources: [{ url: "https://i.ytimg.com/vi/onAirPrem01/hqdefault.jpg", width: 480, height: 360 }] },
            overlays: [
              {
                thumbnailBottomOverlayViewModel: {
                  badges: [
                    {
                      thumbnailBadgeViewModel: {
                        text: "PREMIERE",
                        badgeStyle: "THUMBNAIL_OVERLAY_BADGE_STYLE_LIVE",
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
        metadata: {
          lockupMetadataViewModel: {
            title: { content: "Live Premiere Now" },
            metadata: {
              contentMetadataViewModel: {
                metadataRows: [
                  {
                    metadataParts: [{ text: { content: "Premiere Channel" } }],
                  },
                ],
              },
            },
          },
        },
      },
    };
    const parsedPremiere = Parser.parseItem(rawOnAirPremiere);
    const mappedPremiere = mapSearchResultNode(parsedPremiere, "http://127.0.0.1:8787");
    expect(mappedPremiere).not.toBeNull();
    if (mappedPremiere!.type !== "video") throw new Error("expected video");
    expect(mappedPremiere!.liveNow).toBe(true);
    expect(mappedPremiere!.isUpcoming).toBe(false);
  });

  test("handles collaborator bylines, 3rd-row upcoming schedules, US numeric dates, day-first Premiered dates, and count-like bios", () => {
    // Collaborator multi-part byline [Creator, Partner] + [102K views, 3d ago]
    const collabCard = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "collabVid01",
      metadata: {
        title: { text: "Collab Episode" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: { text: "Creator", endpoint: { payload: { browseId: "UCcollab0000000000000001" } } } },
                { text: { text: "Partner" } },
              ],
            },
            {
              metadata_parts: [
                { text: { text: "102K views" } },
                { text: { text: "3d ago" } },
              ],
            },
          ],
        },
      },
    };
    const mappedCollab = mapSearchResultNode(collabCard, "http://127.0.0.1:8787");
    if (!mappedCollab || mappedCollab.type !== "video") throw new Error("expected video");
    expect(mappedCollab.author).toBe("Creator, Partner");
    expect(mappedCollab.authorId).toBe("UCcollab0000000000000001");
    expect(mappedCollab.viewCount).toBe(102_000);
    expect(mappedCollab.publishedText).toBe("3d ago");
    expect(mappedCollab.description).toBe("");

    // UPCOMING card with schedule on a 3rd row
    const thirdRowSchedule = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "schedRow301",
      metadata: {
        title: { text: "Keynote Stream" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "Keynote Channel" } }] },
            { metadata_parts: [{ text: { text: "450 waiting" } }] },
            { metadata_parts: [{ text: { text: "Premieres Dec 5, 2026, 3:00 PM" } }] },
          ],
        },
      },
      content_image: { overlays: [{ badges: [{ text: "UPCOMING" }] }] },
    };
    const mappedRow3 = mapSearchResultNode(thirdRowSchedule, "http://127.0.0.1:8787");
    if (!mappedRow3 || mappedRow3.type !== "video") throw new Error("expected video");
    const dec5Utc = Math.floor(Date.UTC(2026, 11, 5, 15, 0, 0) / 1000);
    expect(mappedRow3.isUpcoming).toBe(true);
    expect(mappedRow3.premiereTimestamp).toBe(dec5Utc);
    expect(mappedRow3.description).toBe("");

    const fixedNow = 1_700_000_000_999;
    expect(parseScheduledTimeToUnixSec("Premieres in 30 seconds", fixedNow)).toBe(1_700_000_000 + 30);
    expect(parseScheduledTimeToUnixSec("Premieres in 45 minutes", fixedNow)).toBe(1_700_000_000 + 45 * 60);
    expect(parseScheduledTimeToUnixSec("Premieres in 3 hours", fixedNow)).toBe(1_700_000_000 + 3 * 3600);
    expect(parseScheduledTimeToUnixSec("in 2 days", fixedNow)).toBe(1_700_000_000 + 2 * 86400);
    expect(parseScheduledTimeToUnixSec("in 2 weeks", fixedNow)).toBe(1_700_000_000 + 14 * 86400);
    expect(parseScheduledTimeToUnixSec("in 2mo", fixedNow)).toBe(1_700_000_000 + 60 * 86400);
    expect(parseScheduledTimeToUnixSec("in 1 year", fixedNow)).toBe(1_700_000_000 + 365 * 86400);

    // US-formatted numeric schedule "Scheduled for 12/5/2026" -> Dec 5, 2026 (not May 12)
    expect(parseScheduledTimeToUnixSec("Scheduled for 12/5/2026")).toBe(
      Math.floor(Date.UTC(2026, 11, 5, 0, 0, 0) / 1000),
    );

    // Day-first Premiered date "Premiered 15 Aug 2025"
    const dayFirstCard = {
      type: "LockupView",
      content_type: "VIDEO",
      content_id: "dayFirst001",
      metadata: {
        title: { text: "Retro Premiere" },
        metadata: {
          metadata_rows: [
            { metadata_parts: [{ text: { text: "Archive Channel" } }] },
            {
              metadata_parts: [
                { text: { text: "8K views" } },
                { text: { text: "Premiered 15 Aug 2025" } },
              ],
            },
          ],
        },
      },
    };
    const mappedDayFirst = mapSearchResultNode(dayFirstCard, "http://127.0.0.1:8787");
    if (!mappedDayFirst || mappedDayFirst.type !== "video") throw new Error("expected video");
    expect(mappedDayFirst.publishedText).toBe("Premiered 15 Aug 2025");
    expect(mappedDayFirst.published).toBe(Math.floor(Date.parse("15 Aug 2025") / 1000));

    // Channel whose bio is literally "200 videos" must stay description, not videoCount
    const exactCountBioChannel = {
      type: "LockupView",
      content_type: "CHANNEL",
      content_id: "UCbioCount00000000000001",
      metadata: {
        title: { text: "Minimalist" },
        metadata: {
          metadata_rows: [
            {
              metadata_parts: [
                { text: { text: "@creator" } },
                { text: { text: "45K subscribers" } },
              ],
            },
            {
              metadata_parts: [{ text: { text: "200 videos" } }],
            },
          ],
        },
      },
    };
    const mappedBioCh = mapSearchResultNode(exactCountBioChannel, "http://127.0.0.1:8787");
    if (!mappedBioCh || mappedBioCh.type !== "channel") throw new Error("expected channel");
    expect(mappedBioCh.videoCount).toBe(0);
    expect(mappedBioCh.description).toBe("200 videos");
  });
});
