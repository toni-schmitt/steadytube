import { Mixins, YTNodes, type Types } from "youtubei.js";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { TtlLruCache } from "../cache/memory-cache.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import { ContinuationStore } from "../innertube/continuation-store.ts";
import {
  CACHE_ORIGIN,
  descriptionToHtml,
  mapChannelHeaderAndMeta,
  mapCommentThreadToInvidious,
  mapSearchResultsList,
  mapYoutubeiPlaylistCard,
  mapYoutubeiVideoNode,
  normalizeAuthorThumbnails,
  parseCompactNumber,
  parseRelativeTimeToUnixSec,
  rebindThumbnailsOrigin,
  rebindUrlOrigin,
  textOf,
} from "../innertube/mappers.ts";

const MAX_SEARCH_PAGES = 25;
const MAX_SEARCH_QUERY_LEN = 500;
const MAX_CONSECUTIVE_EMPTY_SEARCH_PAGES = 3;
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

interface CachedSearchSession {
  pages: Array<Array<Record<string, unknown>>>;
  lastResult: any;
  seenKeys?: Set<string>;
  inflightContinuation?: Promise<void>;
}

interface CachedPlaylistSession {
  meta: {
    title: string;
    playlistId: string;
    author: string;
    authorId: string;
    authorUrl: string;
    authorThumbnails: Array<{ url: string; width: number; height: number }>;
    description: string;
    descriptionHtml: string;
    videoCount: number;
    viewCount: number;
    updated: number;
  };
  videos: Array<Record<string, unknown>>;
  lastFeed: any;
  exhausted?: boolean;
  consecutiveEmptyPages?: number;
  inflightContinuation?: Promise<void>;
}

interface ChannelTabContinuation {
  kind: "videos" | "playlists";
  channelId: string;
  channelParam: string;
  tab: string;
  channelAuthor: string;
  feed: any;
}

interface CommentContinuation {
  kind: "comments" | "replies" | "replies_page";
  videoId: string;
  source: any;
}

const VALID_SEARCH_FEATURES = new Set<Types.Feature>([
  "hd",
  "subtitles",
  "creative_commons",
  "3d",
  "live",
  "purchased",
  "4k",
  "360",
  "location",
  "hdr",
  "vr180",
]);

const SEARCH_FEATURE_ALIASES: Record<string, Types.Feature> = {
  commons: "creative_commons",
  cc: "creative_commons",
  livestream: "live",
  fourk: "4k",
};

export function mapSearchFilters(url: URL): Types.SearchFilters {
  const filters: Types.SearchFilters = {};
  const sortBy = (
    url.searchParams.get("sort_by") ||
    url.searchParams.get("sort") ||
    url.searchParams.get("prioritize") ||
    ""
  ).toLowerCase();
  if (sortBy === "view_count" || sortBy === "views" || sortBy === "popularity") {
    filters.prioritize = "popularity";
  } else if (sortBy === "relevance") {
    filters.prioritize = "relevance";
  }

  const date = (url.searchParams.get("date") || "").toLowerCase();
  if (date === "today" || date === "week" || date === "month" || date === "year") {
    filters.upload_date = date;
  }

  const duration = (url.searchParams.get("duration") || "").toLowerCase();
  if (duration === "short" || duration === "under_three_mins") {
    filters.duration = "under_three_mins";
  } else if (duration === "medium" || duration === "three_to_twenty_mins") {
    filters.duration = "three_to_twenty_mins";
  } else if (duration === "long" || duration === "over_twenty_mins") {
    filters.duration = "over_twenty_mins";
  }

  const type = (url.searchParams.get("type") || "").toLowerCase();
  if (
    type === "video" ||
    type === "shorts" ||
    type === "channel" ||
    type === "playlist" ||
    type === "movie"
  ) {
    filters.type = type;
  } else if (type === "film") {
    filters.type = "movie";
  }

  const rawFeatures = url.searchParams.getAll("features");
  if (rawFeatures.length > 0) {
    const parsed = new Set<Types.Feature>();
    for (const entry of rawFeatures) {
      for (const token of entry.split(",")) {
        const raw = token.trim().toLowerCase();
        const normalized = (SEARCH_FEATURE_ALIASES[raw] ?? raw) as Types.Feature;
        if (VALID_SEARCH_FEATURES.has(normalized)) {
          parsed.add(normalized);
        }
      }
    }
    if (parsed.size > 0) {
      filters.features = [...parsed].sort();
    }
  }

  return filters;
}

/**
 * Advance a youtubei.js Search feed to its next continuation page safely.
 * youtubei.js v18.3.0's `Search` constructor throws when a headerless continuation
 * returns `AppendContinuationItemsAction` (e.g. `type=shorts` pagination) because it
 * casts `on_response_received_commands` to `ReloadContinuationItemsCommand`.
 * Reading `getContinuationData()` via `Mixins.Feed` avoids that cast crash.
 */
async function getNextSearchPage(lastResult: any): Promise<any> {
  if (typeof lastResult?.getContinuationData === "function" && lastResult.actions) {
    const data = await lastResult.getContinuationData();
    if (!data) {
      return { results: [], has_continuation: false };
    }
    const feed = new Mixins.Feed(lastResult.actions, data, true);
    const page: any = feed.page;
    const rawContents: any =
      page?.contents_memo?.getType?.(YTNodes.SectionList)?.[0]?.contents ||
      page?.on_response_received_commands_memo?.getType?.(YTNodes.SectionList)?.[0]?.contents ||
      page?.on_response_received_commands?.find?.(
        (cmd: any) => Array.isArray(cmd?.contents) && cmd.contents.length > 0,
      )?.contents ||
      [];
    const results: unknown[] = [];
    for (const entry of rawContents) {
      if (entry?.type === "ItemSection" && Array.isArray(entry.contents)) {
        results.push(...entry.contents);
      } else if (
        entry &&
        entry.type !== "ContinuationItem" &&
        entry.type !== "ContinuationItemView"
      ) {
        results.push(entry);
      }
    }
    return {
      results,
      has_continuation: feed.has_continuation,
      actions: feed.actions,
      getContinuationData: () => feed.getContinuationData(),
    };
  }
  return await lastResult.getContinuation();
}

function rebindBrowseItemOrigin(
  item: Record<string, unknown>,
  fromOrigin: string,
  toOrigin: string,
): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...item };
  if (Array.isArray(item.videoThumbnails)) {
    copy.videoThumbnails = rebindThumbnailsOrigin(
      item.videoThumbnails as Array<{ url: string }>,
      fromOrigin,
      toOrigin,
    );
  }
  if (Array.isArray(item.authorThumbnails)) {
    copy.authorThumbnails = rebindThumbnailsOrigin(
      item.authorThumbnails as Array<{ url: string }>,
      fromOrigin,
      toOrigin,
    );
  }
  if (typeof item.playlistThumbnail === "string") {
    copy.playlistThumbnail = rebindUrlOrigin(item.playlistThumbnail, fromOrigin, toOrigin);
  }
  if (Array.isArray(item.videos)) {
    copy.videos = (item.videos as Array<Record<string, unknown>>).map((v) =>
      Array.isArray(v.videoThumbnails)
        ? {
            ...v,
            videoThumbnails: rebindThumbnailsOrigin(
              v.videoThumbnails as Array<{ url: string }>,
              fromOrigin,
              toOrigin,
            ),
          }
        : v,
    );
  }
  return copy;
}

function rebindBrowseItemsOrigin(
  items: Array<Record<string, unknown>>,
  fromOrigin: string,
  toOrigin: string,
): Array<Record<string, unknown>> {
  return items.map((item) => rebindBrowseItemOrigin(item, fromOrigin, toOrigin));
}

export class BrowseRoutes {
  private readonly searchSessions = new TtlLruCache<string, CachedSearchSession>(100, 10 * 60 * 1000);
  private readonly playlistSessions = new TtlLruCache<string, CachedPlaylistSession>(100, 10 * 60 * 1000);
  private readonly searchInitInflight = new Map<string, Promise<CachedSearchSession>>();
  private readonly playlistInitInflight = new Map<string, Promise<CachedPlaylistSession>>();
  private readonly channelContinuations = new ContinuationStore<ChannelTabContinuation>(300, 15 * 60 * 1000);
  private readonly commentContinuations = new ContinuationStore<CommentContinuation>(500, 15 * 60 * 1000);

  constructor(
    private readonly innertube: AnonymousInnertubeProvider,
    private readonly logger: Logger = noopLogger,
  ) {}

  private async tryAwaitRefresh<T>(refreshPromise: Promise<T> | undefined): Promise<T | null> {
    if (!refreshPromise) return null;
    try {
      return await refreshPromise;
    } catch {
      return null;
    }
  }

  private async getOrInitSearchSession(
    sessionKey: string,
    forceRefresh: boolean,
    initFn: () => Promise<CachedSearchSession>,
  ): Promise<CachedSearchSession> {
    // Always join an active refresh first so overlapping page 1 + page 2 requests stay
    // on the same result generation rather than mixing stale and fresh sessions.
    // If an optional refresh fails while a healthy warm session exists, non-refresh
    // callers keep serving the warm session instead of failing with 500.
    const inflight = this.searchInitInflight.get(sessionKey);
    if (inflight) {
      if (!forceRefresh) {
        const existing = this.searchSessions.get(sessionKey);
        if (existing) {
          const refreshed = await this.tryAwaitRefresh(inflight);
          return refreshed ?? existing;
        }
      }
      return inflight;
    }
    if (!forceRefresh) {
      const existing = this.searchSessions.get(sessionKey);
      if (existing) return existing;
    }

    const promise = initFn()
      .then((session) => {
        this.searchSessions.set(sessionKey, session);
        return session;
      })
      .finally(() => {
        if (this.searchInitInflight.get(sessionKey) === promise) {
          this.searchInitInflight.delete(sessionKey);
        }
      });
    this.searchInitInflight.set(sessionKey, promise);
    return promise;
  }

  private async getOrInitPlaylistSession(
    playlistId: string,
    forceRefresh: boolean,
    initFn: () => Promise<CachedPlaylistSession>,
  ): Promise<CachedPlaylistSession> {
    const inflight = this.playlistInitInflight.get(playlistId);
    if (inflight) {
      if (!forceRefresh) {
        const existing = this.playlistSessions.get(playlistId);
        if (existing) {
          const refreshed = await this.tryAwaitRefresh(inflight);
          return refreshed ?? existing;
        }
      }
      return inflight;
    }
    if (!forceRefresh) {
      const existing = this.playlistSessions.get(playlistId);
      if (existing) return existing;
    }

    const promise = initFn()
      .then((session) => {
        this.playlistSessions.set(playlistId, session);
        return session;
      })
      .finally(() => {
        if (this.playlistInitInflight.get(playlistId) === promise) {
          this.playlistInitInflight.delete(playlistId);
        }
      });
    this.playlistInitInflight.set(playlistId, promise);
    return promise;
  }

  /**
   * GET /api/v1/search?q=...&page=1&sort_by=...&date=...&duration=...&type=...
   */
  async handleSearch(url: URL, origin: string): Promise<Response> {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) {
      return Response.json([]);
    }
    if (q.length > MAX_SEARCH_QUERY_LEN) {
      return Response.json({ error: "Search query too long" }, { status: 400 });
    }
    const page = Math.max(1, Math.floor(Number(url.searchParams.get("page") || 1) || 1));
    if (page > MAX_SEARCH_PAGES) {
      return Response.json([]);
    }
    const filters = mapSearchFilters(url);
    const flattenShortsShelves = filters.type === "shorts";
    const sessionKey = JSON.stringify({ q, filters });

    try {
      const client = await this.innertube.getClient();
      let session = await this.getOrInitSearchSession(sessionKey, page === 1, async () => {
        const res: any = await client.search(
          q,
          Object.keys(filters).length > 0 ? filters : undefined,
        );
        const seenKeys = new Set<string>();
        const mapped = mapSearchResultsList(res.results, CACHE_ORIGIN, seenKeys, {
          flattenShortsShelves,
        });
        return {
          pages: [mapped as unknown as Array<Record<string, unknown>>],
          lastResult: res,
          seenKeys,
        };
      });

      const MAX_GEN_HOPS = 3;
      for (let hops = 0; ; ) {
        let switchedGeneration = false;
        while (session.pages.length < page) {
          const activeRefresh = this.searchInitInflight.get(sessionKey);
          if (activeRefresh && hops < MAX_GEN_HOPS) {
            const refreshed = await this.tryAwaitRefresh(activeRefresh);
            if (refreshed) {
              session = refreshed;
              hops++;
              switchedGeneration = true;
              break;
            }
          }
          const currentCached = this.searchSessions.get(sessionKey);
          if (currentCached && currentCached !== session && hops < MAX_GEN_HOPS) {
            session = currentCached;
            hops++;
            switchedGeneration = true;
            break;
          }
          if (session.inflightContinuation) {
            try {
              await session.inflightContinuation;
            } catch (contErr) {
              if (hops < MAX_GEN_HOPS) {
                const refreshed = await this.tryAwaitRefresh(this.searchInitInflight.get(sessionKey));
                if (refreshed) {
                  session = refreshed;
                  hops++;
                  switchedGeneration = true;
                  break;
                }
                const newerCached = this.searchSessions.get(sessionKey);
                if (newerCached && newerCached !== session) {
                  session = newerCached;
                  hops++;
                  switchedGeneration = true;
                  break;
                }
              }
              throw contErr;
            }
            continue;
          }
          if (!session.lastResult?.has_continuation) {
            break;
          }
          const activeSession = session;
          const step = (async () => {
            let current = activeSession.lastResult;
            let mapped: Array<Record<string, unknown>> = [];
            for (let emptyAttempt = 0; emptyAttempt <= MAX_CONSECUTIVE_EMPTY_SEARCH_PAGES; emptyAttempt++) {
              if (!current?.has_continuation) break;
              const next: any = await getNextSearchPage(current);
              current = next;
              const pageItems = mapSearchResultsList(next.results, CACHE_ORIGIN, activeSession.seenKeys, {
                flattenShortsShelves,
              });
              if (pageItems.length > 0) {
                mapped = pageItems as unknown as Array<Record<string, unknown>>;
                break;
              }
            }
            activeSession.lastResult = current;
            activeSession.pages.push(mapped);
          })();
          activeSession.inflightContinuation = step;
          try {
            await step;
          } catch (contErr) {
            if (hops < MAX_GEN_HOPS) {
              const refreshed = await this.tryAwaitRefresh(this.searchInitInflight.get(sessionKey));
              if (refreshed) {
                session = refreshed;
                hops++;
                switchedGeneration = true;
                break;
              }
              const newerCached = this.searchSessions.get(sessionKey);
              if (newerCached && newerCached !== session) {
                session = newerCached;
                hops++;
                switchedGeneration = true;
                break;
              }
            }
            throw contErr;
          } finally {
            if (activeSession.inflightContinuation === step) {
              activeSession.inflightContinuation = undefined;
            }
          }
        }
        if (switchedGeneration) continue;
        // Re-check after completing continuations in case page=1 started/installed a newer generation;
        // if an optional refresh fails, keep serving our already-filled healthy warm session.
        if (hops < MAX_GEN_HOPS) {
          const trailingRefresh = this.searchInitInflight.get(sessionKey);
          if (trailingRefresh) {
            const refreshed = await this.tryAwaitRefresh(trailingRefresh);
            if (refreshed) {
              session = refreshed;
              hops++;
              continue;
            }
          }
          const latestCached = this.searchSessions.get(sessionKey);
          if (latestCached && latestCached !== session) {
            session = latestCached;
            hops++;
            continue;
          }
        }
        break;
      }

      return Response.json(rebindBrowseItemsOrigin(session.pages[page - 1] || [], CACHE_ORIGIN, origin));
    } catch (err) {
      this.logger.warn("Search failed", {
        q,
        page,
        error: err instanceof Error ? err.message : String(err),
      });
      return Response.json(
        { error: err instanceof Error ? err.message : "Search failed" },
        { status: 500 },
      );
    }
  }

  /**
   * GET /api/v1/search/suggestions?q=...
   */
  async handleSearchSuggestions(url: URL): Promise<Response> {
    const q = (url.searchParams.get("q") || "").trim();
    if (!q) {
      return Response.json({ query: "", suggestions: [] });
    }
    if (q.length > MAX_SEARCH_QUERY_LEN) {
      return Response.json({ error: "Search query too long" }, { status: 400 });
    }
    try {
      const client = await this.innertube.getClient();
      const suggestions = await client.getSearchSuggestions(q);
      return Response.json({
        query: q,
        suggestions: Array.isArray(suggestions) ? suggestions : [],
      });
    } catch (err) {
      this.logger.warn("Search suggestions failed", {
        q,
        error: err instanceof Error ? err.message : String(err),
      });
      return Response.json({ query: q, suggestions: [] });
    }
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

    try {
      // Handle continuation pagination first (strictly bound to channel + tab)
      if (continuationToken) {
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

      if (tab === "community" || tab === "posts") {
        return Response.json({ comments: [], continuation: null });
      }

      const client = await this.innertube.getClient();
      const resolvedId = await this.normalizeChannelId(client, channelIdOrHandle);
      const channel: any = await client.getChannel(resolvedId);
      const channelAuthor = textOf(channel.metadata?.title || channel.header?.author?.name || "");
      const channelId = String(channel.metadata?.external_id || resolvedId);

      if (tab === "search") {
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
        let session = await this.getOrInitSearchSession(sessionKey, page === 1, async () => {
          const searchFeed: any = await channel.search(q);
          const items = (searchFeed.videos || searchFeed.posts || [])
            .map((n: unknown) =>
              mapYoutubeiVideoNode(n, CACHE_ORIGIN, { author: channelAuthor, authorId: channelId }),
            )
            .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
          return { pages: [items], lastResult: searchFeed };
        });

        const MAX_GEN_HOPS = 3;
        for (let hops = 0; ; ) {
          let switchedGeneration = false;
          while (session.pages.length < page) {
            const activeRefresh = this.searchInitInflight.get(sessionKey);
            if (activeRefresh && hops < MAX_GEN_HOPS) {
              const refreshed = await this.tryAwaitRefresh(activeRefresh);
              if (refreshed) {
                session = refreshed;
                hops++;
                switchedGeneration = true;
                break;
              }
            }
            const currentCached = this.searchSessions.get(sessionKey);
            if (currentCached && currentCached !== session && hops < MAX_GEN_HOPS) {
              session = currentCached;
              hops++;
              switchedGeneration = true;
              break;
            }
            if (session.inflightContinuation) {
              try {
                await session.inflightContinuation;
              } catch (contErr) {
                if (hops < MAX_GEN_HOPS) {
                  const refreshed = await this.tryAwaitRefresh(this.searchInitInflight.get(sessionKey));
                  if (refreshed) {
                    session = refreshed;
                    hops++;
                    switchedGeneration = true;
                    break;
                  }
                  const newerCached = this.searchSessions.get(sessionKey);
                  if (newerCached && newerCached !== session) {
                    session = newerCached;
                    hops++;
                    switchedGeneration = true;
                    break;
                  }
                }
                throw contErr;
              }
              continue;
            }
            if (!session.lastResult?.has_continuation) {
              break;
            }
            const activeSession = session;
            const step = (async () => {
              const next: any = await activeSession.lastResult.getContinuation();
              const more = (next.videos || next.posts || [])
                .map((n: unknown) =>
                  mapYoutubeiVideoNode(n, CACHE_ORIGIN, { author: channelAuthor, authorId: channelId }),
                )
                .filter((x: unknown): x is NonNullable<typeof x> => x !== null);
              activeSession.pages.push(more);
              activeSession.lastResult = next;
            })();
            activeSession.inflightContinuation = step;
            try {
              await step;
            } catch (contErr) {
              if (hops < MAX_GEN_HOPS) {
                const refreshed = await this.tryAwaitRefresh(this.searchInitInflight.get(sessionKey));
                if (refreshed) {
                  session = refreshed;
                  hops++;
                  switchedGeneration = true;
                  break;
                }
                const newerCached = this.searchSessions.get(sessionKey);
                if (newerCached && newerCached !== session) {
                  session = newerCached;
                  hops++;
                  switchedGeneration = true;
                  break;
                }
              }
              throw contErr;
            } finally {
              if (activeSession.inflightContinuation === step) {
                activeSession.inflightContinuation = undefined;
              }
            }
          }
          if (switchedGeneration) continue;
          if (hops < MAX_GEN_HOPS) {
            const trailingRefresh = this.searchInitInflight.get(sessionKey);
            if (trailingRefresh) {
              const refreshed = await this.tryAwaitRefresh(trailingRefresh);
              if (refreshed) {
                session = refreshed;
                hops++;
                continue;
              }
            }
            const latestCached = this.searchSessions.get(sessionKey);
            if (latestCached && latestCached !== session) {
              session = latestCached;
              hops++;
              continue;
            }
          }
          break;
        }

        return Response.json(rebindBrowseItemsOrigin(session.pages[page - 1] || [], CACHE_ORIGIN, origin));
      }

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

  /**
   * GET /api/v1/comments/:id?sort_by=top|new&continuation=...
   */
  async handleComments(videoId: string, url: URL, origin: string): Promise<Response> {
    const continuationToken = url.searchParams.get("continuation") || "";
    const sortBy = (url.searchParams.get("sort_by") || "top").toLowerCase();

    try {
      // Handle pagination or reply thread expansion (strictly bound to videoId)
      if (continuationToken) {
        const state = this.commentContinuations.get(continuationToken);
        if (!state || state.videoId !== videoId) {
          return Response.json({ comments: [], continuation: null });
        }

        if (state.kind === "replies" || state.kind === "replies_page") {
          const repliesObj: any =
            state.kind === "replies"
              ? await state.source.getReplies()
              : await state.source.getContinuation();
          const replyItems: unknown[] = repliesObj?.replies || repliesObj?.contents || [];
          const comments = replyItems
            .map((r: unknown) => mapCommentThreadToInvidious(r as Record<string, any>, origin))
            .filter((x): x is NonNullable<typeof x> => x !== null);
          const nextToken = repliesObj?.has_continuation
            ? this.commentContinuations.put({ kind: "replies_page", videoId, source: repliesObj })
            : null;
          return Response.json({ comments, continuation: nextToken });
        }

        const nextPage: any = await state.source.getContinuation();
        return Response.json(this.serializeCommentsPage(nextPage, origin, videoId));
      }

      const client = await this.innertube.getClient();
      const sortMode = sortBy === "new" ? "NEWEST_FIRST" : "TOP_COMMENTS";
      const page: any = await client.getComments(videoId, sortMode);
      return Response.json(this.serializeCommentsPage(page, origin, videoId));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.warn("Comments fetch failed", { videoId, error: msg });
      if (/disabled|not found|turned off/i.test(msg)) {
        return Response.json({ error: "Comments not found" }, { status: 404 });
      }
      return Response.json({ error: msg }, { status: 500 });
    }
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
      let session = await this.getOrInitPlaylistSession(playlistId, startOffset === 0, async () => {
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
      const MAX_GEN_HOPS = 3;
      for (let hops = 0; ; ) {
        let switchedGeneration = false;
        while (
          session.videos.length < targetLen &&
          !session.exhausted &&
          (session.inflightContinuation || session.lastFeed?.has_continuation)
        ) {
          const activeRefresh = this.playlistInitInflight.get(playlistId);
          if (activeRefresh && hops < MAX_GEN_HOPS) {
            const refreshed = await this.tryAwaitRefresh(activeRefresh);
            if (refreshed) {
              session = refreshed;
              hops++;
              switchedGeneration = true;
              break;
            }
          }
          const currentCached = this.playlistSessions.get(playlistId);
          if (currentCached && currentCached !== session && hops < MAX_GEN_HOPS) {
            session = currentCached;
            hops++;
            switchedGeneration = true;
            break;
          }
          if (session.inflightContinuation) {
            try {
              await session.inflightContinuation;
            } catch (contErr) {
              if (hops < MAX_GEN_HOPS) {
                const refreshed = await this.tryAwaitRefresh(this.playlistInitInflight.get(playlistId));
                if (refreshed) {
                  session = refreshed;
                  hops++;
                  switchedGeneration = true;
                  break;
                }
                const newerCached = this.playlistSessions.get(playlistId);
                if (newerCached && newerCached !== session) {
                  session = newerCached;
                  hops++;
                  switchedGeneration = true;
                  break;
                }
              }
              throw contErr;
            }
            continue;
          }
          const activeSession = session;
          const step = (async () => {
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
          })();
          activeSession.inflightContinuation = step;
          try {
            await step;
          } catch (contErr) {
            if (hops < MAX_GEN_HOPS) {
              const refreshed = await this.tryAwaitRefresh(this.playlistInitInflight.get(playlistId));
              if (refreshed) {
                session = refreshed;
                hops++;
                switchedGeneration = true;
                break;
              }
              const newerCached = this.playlistSessions.get(playlistId);
              if (newerCached && newerCached !== session) {
                session = newerCached;
                hops++;
                switchedGeneration = true;
                break;
              }
            }
            throw contErr;
          } finally {
            if (activeSession.inflightContinuation === step) {
              activeSession.inflightContinuation = undefined;
            }
          }
        }
        if (switchedGeneration) continue;
        if (hops < MAX_GEN_HOPS) {
          const trailingRefresh = this.playlistInitInflight.get(playlistId);
          if (trailingRefresh) {
            const refreshed = await this.tryAwaitRefresh(trailingRefresh);
            if (refreshed) {
              session = refreshed;
              hops++;
              continue;
            }
          }
          const latestCached = this.playlistSessions.get(playlistId);
          if (latestCached && latestCached !== session) {
            session = latestCached;
            hops++;
            continue;
          }
        }
        break;
      }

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

  private serializeCommentsPage(page: any, origin: string, videoId: string) {
    const threads: any[] = page?.contents || [];
    const comments = [];

    for (const thread of threads) {
      let replyToken: string | undefined;
      if (thread?.has_replies) {
        replyToken = this.commentContinuations.put({
          kind: "replies",
          videoId,
          source: thread,
        });
      }
      const mapped = mapCommentThreadToInvidious(thread, origin, replyToken);
      if (mapped) comments.push(mapped);
    }

    const nextToken = page?.has_continuation
      ? this.commentContinuations.put({ kind: "comments", videoId, source: page })
      : null;

    return {
      commentCount: parseCompactNumber(page?.header?.count),
      videoId,
      comments,
      continuation: nextToken,
    };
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
