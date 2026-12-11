import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { TtlLruCache } from "../cache/memory-cache.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import { ContinuationStore } from "../innertube/continuation-store.ts";
import {
  CACHE_ORIGIN,
  descriptionToHtml,
  mapChannelHeaderAndMeta,
  mapYoutubeiPlaylistCard,
  mapYoutubeiVideoNode,
  normalizeAuthorThumbnails,
  parseCompactNumber,
  parseRelativeTimeToUnixSec,
  rebindThumbnailsOrigin,
  textOf,
} from "../innertube/mappers.ts";
import { CommentRoutes } from "./browse-comments.ts";
import { rebindBrowseItemsOrigin } from "./browse-origin.ts";
import {
  MAX_CONSECUTIVE_EMPTY_SEARCH_PAGES,
  MAX_SEARCH_PAGES,
  MAX_SEARCH_QUERY_LEN,
  SearchRoutes,
} from "./browse-search.ts";
import {
  advanceSession,
  type CachedPlaylistSession,
  type CachedSearchSession,
  getOrInitSession,
} from "./paged-session.ts";

export { mapSearchFilters } from "./search-filters.ts";

const MAX_PLAYLIST_OFFSET = 5000;
const MAX_CONSECUTIVE_EMPTY_PLAYLIST_PAGES = 3;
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

interface ChannelTabContinuation {
  kind: "videos" | "playlists";
  channelId: string;
  channelParam: string;
  tab: string;
  channelAuthor: string;
  feed: any;
}

export class BrowseRoutes {
  private readonly playlistSessions = new TtlLruCache<string, CachedPlaylistSession>(100, 10 * 60 * 1000);
  private readonly playlistInitInflight = new Map<string, Promise<CachedPlaylistSession>>();
  private readonly channelContinuations = new ContinuationStore<ChannelTabContinuation>(300, 15 * 60 * 1000);
  private readonly commentRoutes: CommentRoutes;
  private readonly searchRoutes: SearchRoutes;
  private readonly searchSessions: TtlLruCache<string, CachedSearchSession>;
  private readonly searchInitInflight: Map<string, Promise<CachedSearchSession>>;

  constructor(
    private readonly innertube: AnonymousInnertubeProvider,
    private readonly logger: Logger = noopLogger,
  ) {
    this.commentRoutes = new CommentRoutes(innertube, logger);
    this.searchRoutes = new SearchRoutes(innertube, logger);
    // Channel search shares the search session cache and its in-flight map with the search routes.
    this.searchSessions = this.searchRoutes.searchSessions;
    this.searchInitInflight = this.searchRoutes.searchInitInflight;
  }

  /**
   * GET /api/v1/search?q=...&page=1&sort_by=...&date=...&duration=...&type=...
   *
   * Not async, so the router awaits the search module's own promise with no extra microtask.
   */
  handleSearch(url: URL, origin: string): Promise<Response> {
    return this.searchRoutes.handleSearch(url, origin);
  }

  /**
   * GET /api/v1/search/suggestions?q=...
   */
  handleSearchSuggestions(url: URL): Promise<Response> {
    return this.searchRoutes.handleSearchSuggestions(url);
  }

  /**
   * GET /api/v1/resolveurl?url=...
   */
  async handleResolveUrl(url: URL): Promise<Response> {
    const targetUrl = (url.searchParams.get("url") || "").trim();
    if (!targetUrl) {
      return Response.json({ error: "Missing url parameter" }, { status: 400 });
    }

    try {
      const client = await this.innertube.getClient();
      const resolved: any = await client.resolveURL(targetUrl);
      const payload = resolved?.payload || {};

      if (payload.browseId) {
        const browseId = String(payload.browseId);
        if (browseId.startsWith("UC")) {
          return Response.json({
            pageType: "WEB_PAGE_TYPE_CHANNEL",
            ucid: browseId,
          });
        }
        return Response.json({
          pageType: "WEB_PAGE_TYPE_BROWSE",
          browseId,
        });
      }

      if (payload.videoId) {
        return Response.json({
          pageType: "WEB_PAGE_TYPE_WATCH",
          videoId: String(payload.videoId),
          ...(payload.params ? { params: String(payload.params) } : {}),
        });
      }

      if (payload.playlistId) {
        return Response.json({
          pageType: "WEB_PAGE_TYPE_PLAYLIST",
          playlistId: String(payload.playlistId),
        });
      }

      return Response.json({ error: "Could not resolve URL" }, { status: 404 });
    } catch (err) {
      this.logger.warn("resolveURL failed", {
        targetUrl,
        error: err instanceof Error ? err.message : String(err),
      });
      return Response.json(
        { error: err instanceof Error ? err.message : "Failed to resolve URL" },
        { status: 404 },
      );
    }
  }

  /**
   * GET /api/v1/channels/:id
   */
  async handleChannel(channelIdOrHandle: string, origin: string): Promise<Response> {
    try {
      const client = await this.innertube.getClient();
      const resolvedId = await this.normalizeChannelId(client, channelIdOrHandle);
      const channel: any = await client.getChannel(resolvedId);
      const base = mapChannelHeaderAndMeta(channel, resolvedId, origin);

      // Enrich with About tab metadata (totalViews, joined date) when available
      try {
        const about: any = await channel.getAbout();
        const details = about?.metadata || about;
        if (details?.views) base.totalViews = parseCompactNumber(details.views);
        if (details?.joined_date) base.joined = parseRelativeTimeToUnixSec(details.joined_date);
        if (details?.description && !base.description) {
          base.description = textOf(details.description);
        }
      } catch {
        // Optional enrichment; non-fatal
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
        return Response.json({ comments: [], continuation: null });
      }

      const client = await this.innertube.getClient();
      const resolvedId = await this.normalizeChannelId(client, channelIdOrHandle);
      const channel: any = await client.getChannel(resolvedId);
      const channelAuthor = textOf(channel.metadata?.title || channel.header?.author?.name || "");
      const channelId = String(channel.metadata?.external_id || resolvedId);

      if (tab === "search") {
        // Driven here, not awaited as an async method, so the response is returned in the same
        // microtask as the last paging check; see searchChannel.
        const search = this.searchChannel(channel, channelAuthor, channelId, url, origin);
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

      const feed = await this.fetchChannelTabFeed(channel, tab, sortBy, isPlaylistTab);
      return this.serializeChannelTab(feed, channelIdOrHandle, tab, isPlaylistTab, channelAuthor, channelId, origin);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn("Channel tab fetch failed", { channelIdOrHandle, tab, error: msg });
      if (/does not have|no videos|not found/i.test(msg)) {
        return Response.json(
          tab === "playlists" || tab === "releases" || tab === "podcasts" || tab === "courses"
            ? { playlists: [], continuation: null }
            : { videos: [], continuation: null },
        );
      }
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
      return Response.json(
        isPlaylistTab
          ? { playlists: [], continuation: null }
          : tab === "community" || tab === "posts"
            ? { comments: [], continuation: null }
            : { videos: [], continuation: null },
      );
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
    channel: any,
    channelAuthor: string,
    channelId: string,
    url: URL,
    origin: string,
  ): Generator<Promise<unknown>, Response, unknown> {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) return Response.json([]);
    if (q.length > MAX_SEARCH_QUERY_LEN) {
      return Response.json({ error: "Search query too long" }, { status: 400 });
    }
    const page = Math.max(1, Math.floor(Number(url.searchParams.get("page") || 1) || 1));
    if (page > MAX_SEARCH_PAGES) {
      return Response.json([]);
    }
    const sessionKey = `chsearch:${channelId}:${q}`;
    let session = (yield getOrInitSession(this.searchSessions, this.searchInitInflight, sessionKey, page === 1, async () => {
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

  /**
   * GET /api/v1/comments/:id?sort_by=top|new&continuation=...
   */
  async handleComments(videoId: string, url: URL, origin: string): Promise<Response> {
    return this.commentRoutes.handleComments(videoId, url, origin);
  }

  /**
   * GET /api/v1/playlists/:id?index=50
   */
  async handlePlaylist(playlistId: string, url: URL, origin: string): Promise<Response> {
    // FreeTube calls xq(id, t=0) with params: { index: t + 50 }
    const requestedIndex = Math.max(0, Math.floor(Number(url.searchParams.get("index") || 50) || 50));
    const startOffset = Math.max(0, requestedIndex - 50);
    const pageSize = 100;

    try {
      const client = await this.innertube.getClient();
      let session = await getOrInitSession(this.playlistSessions, this.playlistInitInflight, playlistId, startOffset === 0, async () => {
        const pl: any = await client.getPlaylist(playlistId);
        const info = pl.info || {};
        const authorName = textOf(info.author?.name || "");
        const authorId = String(info.author?.id || "");
        const totalCount = parseCompactNumber(info.total_items) || (pl.items?.length ?? 0);

        const initialVideos = (pl.items || [])
          .map((v: unknown) => mapYoutubeiVideoNode(v, CACHE_ORIGIN, { author: authorName, authorId }))
          .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
        const descText = textOf(info.description);

        return {
          meta: {
            title: textOf(info.title) || playlistId,
            playlistId,
            author: authorName,
            authorId,
            authorUrl: authorId ? `/channel/${authorId}` : "",
            authorThumbnails: normalizeAuthorThumbnails(info.author?.thumbnails, CACHE_ORIGIN),
            description: descText,
            descriptionHtml: descriptionToHtml(descText),
            videoCount: Math.max(totalCount, initialVideos.length),
            viewCount: parseCompactNumber(info.views),
            updated: parseRelativeTimeToUnixSec(info.last_updated),
          },
          videos: initialVideos,
          lastFeed: pl,
        };
      });

      if (startOffset > MAX_PLAYLIST_OFFSET) {
        return Response.json({
          ...session.meta,
          authorThumbnails: rebindThumbnailsOrigin(session.meta.authorThumbnails, CACHE_ORIGIN, origin),
          videoCount: Math.max(session.meta.videoCount, session.videos.length),
          videos: [],
        });
      }

      // Fetch continuations if caller asked past currently buffered items (serialized per session)
      const targetLen = Math.min(startOffset + pageSize, MAX_PLAYLIST_OFFSET + pageSize);
      const paging = advanceSession(
        this.playlistSessions,
        this.playlistInitInflight,
        playlistId,
        session,
        (s) => !(s.videos.length < targetLen && !s.exhausted && (s.inflightContinuation || s.lastFeed?.has_continuation)),
        async (activeSession) => {
          const next: any = await activeSession.lastFeed.getContinuation();
          const more = (next.items || [])
            .map((v: unknown) =>
              mapYoutubeiVideoNode(v, CACHE_ORIGIN, {
                author: activeSession.meta.author,
                authorId: activeSession.meta.authorId,
              }),
            )
            .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
          activeSession.lastFeed = next;
          if (more.length === 0) {
            const emptyCount = (activeSession.consecutiveEmptyPages ?? 0) + 1;
            activeSession.consecutiveEmptyPages = emptyCount;
            if (!next?.has_continuation || emptyCount >= MAX_CONSECUTIVE_EMPTY_PLAYLIST_PAGES) {
              activeSession.exhausted = true;
            }
            return;
          }
          activeSession.consecutiveEmptyPages = 0;
          activeSession.videos.push(...more);
        },
      );
      // Awaited here, not in a helper, so the response is built in the same microtask as the last
      // paging check; see advanceSession.
      let progress = paging.next();
      while (!progress.done) {
        let settled: unknown;
        try {
          settled = await progress.value;
        } catch (err) {
          progress = paging.throw(err);
          continue;
        }
        progress = paging.next(settled);
      }
      session = progress.value;

      const slice = session.videos.slice(startOffset, startOffset + pageSize);
      return Response.json({
        ...session.meta,
        authorThumbnails: rebindThumbnailsOrigin(session.meta.authorThumbnails, CACHE_ORIGIN, origin),
        videoCount: Math.max(session.meta.videoCount, session.videos.length),
        videos: rebindBrowseItemsOrigin(slice, CACHE_ORIGIN, origin),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn("Playlist fetch failed", { playlistId, error: msg });
      return Response.json({ error: msg }, { status: 500 });
    }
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
