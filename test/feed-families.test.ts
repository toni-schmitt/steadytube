import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { noopLogger } from "../src/logger.ts";
import { FeedFamilyHistory } from "../src/routes/feed-families.ts";

// The playlist ids of a channel are "UU" (all uploads) or "UU" plus a type (LF videos, SH shorts,
// LV live), followed by the 22 characters after "UC" in the channel id.
const plainUploads = (channelSuffix: string) => `UU${channelSuffix}`;
const typedUploads = (type: string, channelSuffix: string) => `UU${type}${channelSuffix}`;

function makeHistory() {
  const config = { cacheDir: "/nonexistent", rss: { maxConcurrentUpstream: 8 } };
  return new FeedFamilyHistory(config as any, noopLogger, false, () => true);
}

afterEach(() => setSystemTime());

describe("feed families", () => {
  test("plain uploads playlists form one family apart from the typed ones", () => {
    const history = makeHistory();
    const aa = plainUploads("aaaaaaaaaaaaaaaaaaaaaa");
    const bb = plainUploads("bbbbbbbbbbbbbbbbbbbbbb");
    // The plain uploads playlist of a channel id that starts with "UCLF".
    const lfChannel = plainUploads("LFcccccccccccccccccccc");
    const typedVideos = typedUploads("LF", "dddddddddddddddddddddd");
    const otherTypedVideos = typedUploads("LF", "eeeeeeeeeeeeeeeeeeeeee");

    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    for (const id of [aa, bb, lfChannel, typedVideos, otherTypedVideos]) {
      history.prefetchFeedFamily("playlist", id);
    }

    // The next refresh starts after the family has been idle for over a minute.
    setSystemTime(new Date("2026-01-01T00:05:00Z"));
    expect(history.prefetchFeedFamily("playlist", aa).sort()).toEqual([bb, lfChannel].sort());
    expect(history.prefetchFeedFamily("playlist", typedVideos)).toEqual([otherTypedVideos]);
  });
});
