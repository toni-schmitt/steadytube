import { describe, expect, test } from "bun:test";
import { Parser } from "youtubei.js";
import { noopLogger } from "../src/logger.ts";
import { PlaylistRoutes } from "../src/routes/browse-playlist.ts";

const guestVideo = (videoId: string) =>
  Parser.parseItem({
    playlistVideoRenderer: {
      videoId,
      title: {
        runs: [{ text: "Guest Upload" }],
        accessibility: { accessibilityData: { label: "Guest Upload 1 minute, 5 seconds" } },
      },
      shortBylineText: { runs: [{ text: "Other Creator" }] },
      lengthSeconds: "65",
    },
  });

describe("PlaylistRoutes", () => {
  test("a video by another creator does not take the playlist owner's channel", async () => {
    const playlist = {
      info: { title: "Mixed Playlist", author: { name: "List Owner", id: "UClistowner0000000000001" } },
      items: [guestVideo("guestvid001")],
      has_continuation: true,
      getContinuation: async () => ({ items: [guestVideo("guestvid002")], has_continuation: false }),
    };
    const innertube = { getClient: async () => ({ getPlaylist: async () => playlist }) };
    const routes = new PlaylistRoutes(innertube as any, noopLogger);

    const origin = "http://127.0.0.1:8787";
    const res = await routes.handlePlaylist("PLmixed", new URL(`${origin}/api/v1/playlists/PLmixed`), origin);
    const body = (await res.json()) as any;

    expect(body.authorId).toBe("UClistowner0000000000001");
    expect(body.videos.map((v: any) => [v.videoId, v.author, v.authorId])).toEqual([
      ["guestvid001", "Other Creator", ""],
      ["guestvid002", "Other Creator", ""],
    ]);
  });
});
