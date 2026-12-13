import type { Logger } from "../logger.ts";
import { TtlLruCache } from "../cache/memory-cache.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import { ContinuationStore } from "../innertube/continuation-store.ts";
import {
  CACHE_ORIGIN,
  descriptionToHtml,
  mapChannelHeaderAndMeta,
  mapYoutubeiPlaylistCard,
  mapYoutubeiVideoNode,
  parseCompactNumber,
  parseRelativeTimeToUnixSec,
  textOf,
} from "../innertube/mappers.ts";
import { rebindBrowseItemsOrigin } from "./browse-origin.ts";
import {
  MAX_CONSECUTIVE_EMPTY_SEARCH_PAGES,
  MAX_SEARCH_PAGES,
  MAX_SEARCH_QUERY_LEN,
} from "./browse-search.ts";
import { advanceSession, type CachedSearchSession, getOrInitSession } from "./paged-session.ts";

const SUPPORTED_CHANNEL_TABS = new Set([
  "home",
  "videos",
  "latest",
  "streams",
  "live",
  "shorts",
  "playlists",
  "releases",
  "podcasts",
  "courses",
  "community",
  "posts",
  "search",
]);

/** The channel id and author a channel search takes from getChannel(): its session key and mapped videos use them. */
interface ChannelIdentity {
  channelId: string;
  channelAuthor: string;
}

function channelIdentity(channel: any, resolvedId: string): ChannelIdentity {
  return {
    channelId: String(channel.metadata?.external_id || resolvedId),
    channelAuthor: textOf(channel.metadata?.title || channel.header?.author?.name || ""),
  };
}

/** The answer for a channel tab with nothing to list, in the shape that tab's items take. */
function emptyTabResponse(tab: string, isPlaylistTab: boolean): Response {
  if (tab === "search") return Response.json([]);
  if (isPlaylistTab) return Response.json({ playlists: [], continuation: null });
  if (tab === "community" || tab === "posts") return Response.json({ comments: [], continuation: null });
  return Response.json({ videos: [], continuation: null });
}

interface ChannelTabContinuation {
  kind: "videos" | "playlists";
  channelId: string;
  channelParam: string;
  tab: string;
  channelAuthor: string;
  feed: any;
}

export class ChannelRoutes {
  private readonly channelContinuations = new ContinuationStore<ChannelTabContinuation>(300, 15 * 60 * 1000);
  // The identity per channel id or handle from the request path. With it, a channel search finds and
  // pages its session without looking the channel up, so a failing lookup cannot fail a page the
  // session can answer; getChannel() runs only to create or refresh a session. Same size and
  // lifetime as the search sessions, but evicted and expired on its own: without an entry, a request
  // looks the channel up before it reads its session.
  private readonly searchChannelIdentities = new TtlLruCache<string, ChannelIdentity>(100, 10 * 60 * 1000);

  constructor(
    private readonly innertube: AnonymousInnertubeProvider,
    private readonly logger: Logger,
    private readonly searchSessions: TtlLruCache<string, CachedSearchSession>,
    private readonly searchInitInflight: Map<string, Promise<CachedSearchSession>>,
  ) {}

  /**
   * GET /api/v1/channels/:id
   */
  async handleChannel(channelIdOrHandle: string, origin: string): Promise<Response> {
    try {
      const client = await this.innertube.getClient();
      const resolvedId = await this.normalizeChannelId(client, channelIdOrHandle);
      const channel: any = await client.getChannel(resolvedId);
      const base = mapChannelHeaderAndMeta(channel, resolvedId, origin);
      let aboutFailed = false;

      // Enrich with About tab metadata when available
      try {
        const about: any = await channel.getAbout();
        const details = about?.metadata || about;
        if (!base.subCount && details?.subscriber_count) base.subCount = parseCompactNumber(details.subscriber_count);
        if (details?.view_count) base.totalViews = parseCompactNumber(details.view_count);
        if (details?.joined_date) base.joined = parseRelativeTimeToUnixSec(details.joined_date);
        if (details?.description && !base.description) {
          base.description = textOf(details.description);
          base.descriptionHtml = descriptionToHtml(base.description);
        }
      } catch {
        aboutFailed = true;
      }

      if (!base.subCount) {
        this.logger.debug("Channel returned without a positive subscriber count", {
          channelIdOrHandle, aboutFailed, headerType: channel.header?.type,
        });
      }
      return Response.json(base);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn("Channel fetch failed", { channelIdOrHandle, error: msg });
      const status = /does not exist|not found|404/i.test(msg) ? 404 : 500;
      return Response.json(
        { error: status === 404 ? "This channel does not exist." : msg },
        { status },
      );
    }
  }

  /**
   * GET /api/v1/channels/:id/:tab (videos, streams, shorts, playlists, releases, podcasts, courses, community, search)
   */
  async handleChannelTab(
    channelIdOrHandle: string,
    tab: string,
    url: URL,
    origin: string,
  ): Promise<Response> {
    if (!SUPPORTED_CHANNEL_TABS.has(tab)) {
      return Response.json({ error: `Unsupported channel tab: ${tab}` }, { status: 404 });
    }

    const continuationToken = url.searchParams.get("continuation") || "";
    const sortBy = (url.searchParams.get("sort_by") || "newest").toLowerCase();
    const isPlaylistTab =
      tab === "playlists" || tab === "releases" || tab === "podcasts" || tab === "courses";

    // The parts are awaited inside this try (`return await`, the search driver), so their rejections
    // reach the error mapping below.
    try {
      // Handle continuation pagination first (strictly bound to channel + tab)
      if (continuationToken) {
        return await this.continueChannelTab(channelIdOrHandle, tab, continuationToken, isPlaylistTab, origin);
      }

      if (tab === "community" || tab === "posts") {
        return emptyTabResponse(tab, isPlaylistTab);
      }

      if (tab === "search") {
        // Driven here, not awaited as an async method, so the response is returned in the same
        // microtask as the last paging check; see searchChannel.
        const search = this.searchChannel(channelIdOrHandle, url, origin);
        let progress = search.next();
        while (!progress.done) {
          let settled: unknown;
          try {
            settled = await progress.value;
          } catch (err) {
            progress = search.throw(err);
            continue;
          }
          progress = search.next(settled);
        }
        return progress.value;
      }

      const client = await this.innertube.getClient();
      const resolvedId = await this.normalizeChannelId(client, channelIdOrHandle);
      const channel: any = await client.getChannel(resolvedId);
      const { channelId, channelAuthor } = channelIdentity(channel, resolvedId);

      const feed = await this.fetchChannelTabFeed(channel, tab, sortBy, isPlaylistTab);
      return this.serializeChannelTab(feed, channelIdOrHandle, tab, isPlaylistTab, channelAuthor, channelId, origin);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/does not have|no videos|not found/i.test(msg)) {
        // youtubei.js throws "Search tab not found" for a channel without a search tab.
        this.logger.debug("Channel tab unavailable", { channelIdOrHandle, tab });
        return emptyTabResponse(tab, isPlaylistTab);
      }
      this.logger.warn("Channel tab fetch failed", {
        channelIdOrHandle, tab, continuation: Boolean(continuationToken),
        error: tab === "search" ? (err instanceof Error ? err.name : "unknown") : msg,
      });
      return Response.json({ error: msg }, { status: 500 });
    }
  }

  private async continueChannelTab(
    channelIdOrHandle: string,
    tab: string,
    continuationToken: string,
    isPlaylistTab: boolean,
    origin: string,
  ): Promise<Response> {
    const state = this.channelContinuations.get(continuationToken);
    const matchesOwner =
      Boolean(state) &&
      state!.tab === tab &&
      (state!.channelId === channelIdOrHandle || state!.channelParam === channelIdOrHandle);
    if (!state || !matchesOwner) {
      return emptyTabResponse(tab, isPlaylistTab);
    }
    const nextFeed = await state.feed.getContinuation();
    const nextToken = nextFeed?.has_continuation
      ? this.channelContinuations.put({
          kind: state.kind,
          channelId: state.channelId,
          channelParam: state.channelParam,
          tab: state.tab,
          channelAuthor: state.channelAuthor,
          feed: nextFeed,
        })
      : null;

    if (state.kind === "playlists") {
      const items = (nextFeed.playlists || nextFeed.videos || [])
        .map((p: unknown) =>
          mapYoutubeiPlaylistCard(p, origin, {
            author: state.channelAuthor,
            authorId: state.channelId,
          }),
        )
        .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
      return Response.json({ playlists: items, continuation: nextToken });
    }

    const items = (nextFeed.videos || [])
      .map((v: unknown) =>
        mapYoutubeiVideoNode(v, origin, {
          author: state.channelAuthor,
          authorId: state.channelId,
        }),
      )
      .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
    return Response.json({ videos: items, continuation: nextToken });
  }

  /**
   * A generator for the same reason as advanceSession: it yields every promise it waits on, and
   * handleChannelTab awaits them and returns the response this builds right after the last paging
   * check. Awaited as an async method, the response would reach the caller one microtask later; when
   * the caller starts a refresh right after that answer, an overlapping page request can then answer
   * from a different session generation.
   */
  private *searchChannel(
    channelIdOrHandle: string,
    url: URL,
    origin: string,
  ): Generator<Promise<unknown>, Response, unknown> {
    // Checked before any upstream call, so an invalid request costs no channel lookup and cannot
    // fail with that lookup's error.
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) return Response.json([]);
    if (q.length > MAX_SEARCH_QUERY_LEN) {
      return Response.json({ error: "Search query too long" }, { status: 400 });
    }
    const page = Math.max(1, Math.floor(Number(url.searchParams.get("page") || 1) || 1));
    if (page > MAX_SEARCH_PAGES) {
      return Response.json([]);
    }

    const client: any = yield this.innertube.getClient();
    let channel: any;
    let identity = this.searchChannelIdentities.get(channelIdOrHandle);
    if (!identity) {
      const resolvedId = (yield this.normalizeChannelId(client, channelIdOrHandle)) as string;
      channel = yield client.getChannel(resolvedId);
      identity = channelIdentity(channel, resolvedId);
      this.searchChannelIdentities.set(channelIdOrHandle, identity);
    }
    const { channelId, channelAuthor } = identity;
    const sessionKey = `chsearch:${channelId}:${q}`;
    let session = (yield getOrInitSession(this.searchSessions, this.searchInitInflight, sessionKey, page === 1, async () => {
      if (!channel) {
        const lookup = await this.lookUpSearchChannel(client, channelIdOrHandle);
        // A session under chsearch:<id> holds results for <id> only. If the id or handle from the
        // request path now names another channel, fail this initialisation; the map already points
        // to the new channel, so the next request uses that channel's own session.
        if (lookup.identity.channelId !== channelId) {
          // A constant message: the request path could match the catch's not-found patterns.
          throw new Error("Channel search identity changed");
        }
        channel = lookup.channel;
      }
      const searchFeed: any = await channel.search(q);
      const items = (searchFeed.videos || searchFeed.posts || [])
        .map((n: unknown) =>
          mapYoutubeiVideoNode(n, CACHE_ORIGIN, { author: channelAuthor, authorId: channelId }),
        )
        .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
      return { pages: [items], lastResult: searchFeed };
    })) as CachedSearchSession;

    session = yield* advanceSession(
      this.searchSessions,
      this.searchInitInflight,
      sessionKey,
      session,
      (s) => s.pages.length >= page,
      (activeSession) => {
        if (activeSession.exhausted || !activeSession.lastResult?.has_continuation) {
          return undefined;
        }
        return (async () => {
          const next: any = await activeSession.lastResult.getContinuation();
          const more = (next.videos || next.posts || [])
            .map((n: unknown) =>
              mapYoutubeiVideoNode(n, CACHE_ORIGIN, { author: channelAuthor, authorId: channelId }),
            )
            .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
          activeSession.pages.push(more);
          activeSession.lastResult = next;
          if (more.length === 0) {
            const emptyCount = (activeSession.consecutiveEmptyPages ?? 0) + 1;
            activeSession.consecutiveEmptyPages = emptyCount;
            if (emptyCount >= MAX_CONSECUTIVE_EMPTY_SEARCH_PAGES) {
              activeSession.exhausted = true;
            }
            return;
          }
          activeSession.consecutiveEmptyPages = 0;
        })();
      },
    );

    return Response.json(rebindBrowseItemsOrigin(session.pages[page - 1] || [], CACHE_ORIGIN, origin));
  }

  private async fetchChannelTabFeed(channel: any, tab: string, sortBy: string, isPlaylistTab: boolean): Promise<any> {
    let feed: any;
    if (tab === "home" || tab === "videos" || tab === "latest") {
      feed = await channel.getVideos();
    } else if (tab === "streams" || tab === "live") {
      feed = await channel.getLiveStreams();
    } else if (tab === "shorts") {
      feed = await channel.getShorts();
    } else if (tab === "playlists") {
      feed = await channel.getPlaylists();
    } else if (tab === "releases") {
      feed = await channel.getReleases();
    } else if (tab === "podcasts") {
      feed = await channel.getPodcasts();
    } else {
      feed = await channel.getCourses();
    }

    // Apply sort filter if requested (newest / popular / oldest)
    if (!isPlaylistTab && feed && Array.isArray(feed.filters) && feed.filters.length > 1) {
      if (sortBy === "popular") {
        const popFilter = feed.filters.find((f: string) => /popular/i.test(f));
        if (popFilter) feed = await feed.applyFilter(popFilter);
      } else if (sortBy === "oldest") {
        const oldFilter = feed.filters.find((f: string) => /oldest/i.test(f));
        if (oldFilter) feed = await feed.applyFilter(oldFilter);
      }
    }
    return feed;
  }

  private serializeChannelTab(
    feed: any,
    channelIdOrHandle: string,
    tab: string,
    isPlaylistTab: boolean,
    channelAuthor: string,
    channelId: string,
    origin: string,
  ): Response {
    const nextToken = feed?.has_continuation
      ? this.channelContinuations.put({
          kind: isPlaylistTab ? "playlists" : "videos",
          channelId,
          channelParam: channelIdOrHandle,
          tab,
          channelAuthor,
          feed,
        })
      : null;

    if (isPlaylistTab) {
      const rawPlaylists = feed?.playlists || [];
      const playlists = rawPlaylists
        .map((p: unknown) =>
          mapYoutubeiPlaylistCard(p, origin, { author: channelAuthor, authorId: channelId }),
        )
        .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
      return Response.json({ playlists, continuation: nextToken });
    }

    const rawVideos = feed?.videos || [];
    const videos = rawVideos
      .map((v: unknown) =>
        mapYoutubeiVideoNode(v, origin, { author: channelAuthor, authorId: channelId }),
      )
      .filter((x: unknown): x is NonNullable<typeof x> => x !== null);

    return Response.json({ videos, continuation: nextToken });
  }

  private async lookUpSearchChannel(
    client: any,
    channelIdOrHandle: string,
  ): Promise<{ channel: any; identity: ChannelIdentity }> {
    const resolvedId = await this.normalizeChannelId(client, channelIdOrHandle);
    const channel: any = await client.getChannel(resolvedId);
    const identity = channelIdentity(channel, resolvedId);
    this.searchChannelIdentities.set(channelIdOrHandle, identity);
    return { channel, identity };
  }

  private async normalizeChannelId(client: any, idOrHandle: string): Promise<string> {
    if (idOrHandle.startsWith("UC") && idOrHandle.length === 24) {
      return idOrHandle;
    }
    if (idOrHandle.startsWith("@")) {
      const resolved = await client.resolveURL(`https://www.youtube.com/${idOrHandle}`);
      if (resolved?.payload?.browseId) {
        return String(resolved.payload.browseId);
      }
    }
    return idOrHandle;
  }
}
