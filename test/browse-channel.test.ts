import { describe, expect, test } from "bun:test";
import { TtlLruCache } from "../src/cache/memory-cache.ts";
import { noopLogger } from "../src/logger.ts";
import { ChannelRoutes } from "../src/routes/browse-channel.ts";
import { MAX_SEARCH_PAGES, MAX_SEARCH_QUERY_LEN } from "../src/routes/browse-search.ts";

const origin = "http://127.0.0.1:8787";
const channelId = "UCchannel000000000000001";

function makeRoutes(channel: Record<string, unknown>) {
  const calls = { getClient: 0, getChannel: 0 };
  const innertube = {
    getClient: async () => {
      calls.getClient++;
      return {
        getChannel: async () => {
          calls.getChannel++;
          return channel;
        },
      };
    },
  };
  const routes = new ChannelRoutes(innertube as any, noopLogger, new TtlLruCache(100, 60_000), new Map());
  return { routes, calls };
}

const channelMeta = { metadata: { external_id: channelId, title: "Channel" } };

describe("channel search", () => {
  test.each([
    ["an over-long query", `q=${"a".repeat(MAX_SEARCH_QUERY_LEN + 1)}`, 400],
    ["a page past the limit", `q=cats&page=${MAX_SEARCH_PAGES + 1}`, 200],
    ["an empty query", "q=", 200],
  ])("rejects %s before any upstream call", async (_name, query, status) => {
    const { routes, calls } = makeRoutes(channelMeta);
    const url = new URL(`${origin}/api/v1/channels/${channelId}/search?${query}`);

    const res = await routes.handleChannelTab(channelId, "search", url, origin);

    expect(res.status).toBe(status);
    if (status === 200) expect(await res.json()).toEqual([]);
    expect(calls).toEqual({ getClient: 0, getChannel: 0 });
  });

  test("answers an empty array for a channel without a search tab and for an unknown continuation", async () => {
    const { routes } = makeRoutes({
      ...channelMeta,
      search: async () => {
        // The message youtubei.js throws when the channel page has no search tab.
        throw new Error("Search tab not found");
      },
    });

    const search = await routes.handleChannelTab(
      channelId,
      "search",
      new URL(`${origin}/api/v1/channels/${channelId}/search?q=cats`),
      origin,
    );
    const continuation = await routes.handleChannelTab(
      channelId,
      "search",
      new URL(`${origin}/api/v1/channels/${channelId}/search?q=cats&continuation=unknown`),
      origin,
    );

    expect([search.status, await search.json()]).toEqual([200, []]);
    expect([continuation.status, await continuation.json()]).toEqual([200, []]);
  });
});

describe("empty channel tabs", () => {
  const videosShape = { videos: [], continuation: null };
  const playlistsShape = { playlists: [], continuation: null };
  const commentsShape = { comments: [], continuation: null };

  test.each([
    ["videos", videosShape],
    ["shorts", videosShape],
    ["playlists", playlistsShape],
    ["courses", playlistsShape],
    ["community", commentsShape],
    ["posts", commentsShape],
    ["search", []],
  ])("an unknown %s continuation answers the tab's empty shape", async (tab, expected) => {
    const { routes, calls } = makeRoutes(channelMeta);
    const url = new URL(`${origin}/api/v1/channels/${channelId}/${tab}?q=cats&continuation=unknown`);

    const res = await routes.handleChannelTab(channelId, tab, url, origin);

    expect([res.status, await res.json()]).toEqual([200, expected]);
    expect(calls.getChannel).toBe(0);
  });

  test.each([
    ["videos", videosShape],
    ["streams", videosShape],
    ["playlists", playlistsShape],
    ["releases", playlistsShape],
  ])("a channel YouTube reports as not found answers the %s tab's empty shape", async (tab, expected) => {
    const innertube = {
      getClient: async () => ({
        getChannel: async () => {
          throw new Error("This channel does not exist or was not found");
        },
      }),
    };
    const routes = new ChannelRoutes(innertube as any, noopLogger, new TtlLruCache(100, 60_000), new Map());

    const res = await routes.handleChannelTab(
      channelId,
      tab,
      new URL(`${origin}/api/v1/channels/${channelId}/${tab}`),
      origin,
    );

    expect([res.status, await res.json()]).toEqual([200, expected]);
  });

  test("the community tab answers an empty comment list without an upstream call", async () => {
    const { routes, calls } = makeRoutes(channelMeta);

    const res = await routes.handleChannelTab(
      channelId,
      "community",
      new URL(`${origin}/api/v1/channels/${channelId}/community`),
      origin,
    );

    expect([res.status, await res.json()]).toEqual([200, commentsShape]);
    expect(calls).toEqual({ getClient: 0, getChannel: 0 });
  });
});

describe("GET /api/v1/channels/:id", () => {
  // The About tab arrives as ChannelAboutFullMetadata (Text fields) or, behind the header's
  // "more" link, as AboutChannel wrapping an AboutChannelView (plain strings).
  test.each([
    ["ChannelAboutFullMetadata", { view_count: { text: "1,234,567 views" }, description: { text: "About text" } }],
    ["AboutChannel", { metadata: { view_count: "1,234,567 views", description: "About text" } }],
  ])("takes the view count and description from %s", async (_name, about) => {
    const { routes } = makeRoutes({ ...channelMeta, getAbout: async () => about });

    const res = await routes.handleChannel(channelId, origin);
    const body = (await res.json()) as any;

    expect(res.status).toBe(200);
    expect(body.totalViews).toBe(1_234_567);
    expect(body.description).toBe("About text");
    expect(body.descriptionHtml).toBe("About text");
  });
});
