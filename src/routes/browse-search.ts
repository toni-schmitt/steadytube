import type { Logger } from "../logger.ts";
import { TtlLruCache } from "../cache/memory-cache.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import { CACHE_ORIGIN, mapSearchResultsList } from "../innertube/mappers.ts";
import { rebindBrowseItemsOrigin } from "./browse-origin.ts";
import { advanceSession, type CachedSearchSession, getOrInitSession } from "./paged-session.ts";
import { getNextSearchPage, mapSearchFilters } from "./search-filters.ts";

export const MAX_SEARCH_PAGES = 25;
export const MAX_SEARCH_QUERY_LEN = 500;
export const MAX_CONSECUTIVE_EMPTY_SEARCH_PAGES = 3;

export class SearchRoutes {
  readonly searchSessions = new TtlLruCache<string, CachedSearchSession>(100, 10 * 60 * 1000);
  readonly searchInitInflight = new Map<string, Promise<CachedSearchSession>>();

  constructor(
    private readonly innertube: AnonymousInnertubeProvider,
    private readonly logger: Logger,
  ) {}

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
      let session = await getOrInitSession(this.searchSessions, this.searchInitInflight, sessionKey, page === 1, async () => {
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

      const paging = advanceSession(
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
            let current = activeSession.lastResult;
            let mapped: Array<Record<string, unknown>> = [];
            for (let emptyAttempt = 0; emptyAttempt < MAX_CONSECUTIVE_EMPTY_SEARCH_PAGES; emptyAttempt++) {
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
            if (mapped.length === 0) {
              activeSession.exhausted = true;
            }
          })();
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

      return Response.json(rebindBrowseItemsOrigin(session.pages[page - 1] || [], CACHE_ORIGIN, origin));
    } catch (err) {
      this.logger.warn("Search failed", {
        queryLength: q.length,
        page,
        error: err instanceof Error ? err.name : "unknown",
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
      this.logger.debug("Search suggestions failed", {
        queryLength: q.length,
        error: err instanceof Error ? err.name : "unknown",
      });
      return Response.json({ query: q, suggestions: [] });
    }
  }
}
