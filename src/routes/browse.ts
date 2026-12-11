import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { TtlLruCache } from "../cache/memory-cache.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import {
  CACHE_ORIGIN,
  descriptionToHtml,
  mapYoutubeiVideoNode,
  normalizeAuthorThumbnails,
  parseCompactNumber,
  parseRelativeTimeToUnixSec,
  rebindThumbnailsOrigin,
  textOf,
} from "../innertube/mappers.ts";
import { ChannelRoutes } from "./browse-channel.ts";
import { CommentRoutes } from "./browse-comments.ts";
import { rebindBrowseItemsOrigin } from "./browse-origin.ts";
import { SearchRoutes } from "./browse-search.ts";
import {
  advanceSession,
  type CachedPlaylistSession,
  getOrInitSession,
} from "./paged-session.ts";

export { mapSearchFilters } from "./search-filters.ts";

const MAX_PLAYLIST_OFFSET = 5000;
const MAX_CONSECUTIVE_EMPTY_PLAYLIST_PAGES = 3;

export class BrowseRoutes {
  private readonly playlistSessions = new TtlLruCache<string, CachedPlaylistSession>(100, 10 * 60 * 1000);
  private readonly playlistInitInflight = new Map<string, Promise<CachedPlaylistSession>>();
  private readonly commentRoutes: CommentRoutes;
  private readonly searchRoutes: SearchRoutes;
  private readonly channelRoutes: ChannelRoutes;

  constructor(
    private readonly innertube: AnonymousInnertubeProvider,
    private readonly logger: Logger = noopLogger,
  ) {
    this.commentRoutes = new CommentRoutes(innertube, logger);
    this.searchRoutes = new SearchRoutes(innertube, logger);
    // Channel search shares the search session cache and its in-flight map with the search routes.
    this.channelRoutes = new ChannelRoutes(
      innertube,
      logger,
      this.searchRoutes.searchSessions,
      this.searchRoutes.searchInitInflight,
    );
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
   *
   * Not async, so the router awaits the channel module's own promise with no extra microtask.
   */
  handleChannel(channelIdOrHandle: string, origin: string): Promise<Response> {
    return this.channelRoutes.handleChannel(channelIdOrHandle, origin);
  }

  /**
   * GET /api/v1/channels/:id/:tab (videos, streams, shorts, playlists, releases, podcasts, courses, community, search)
   */
  handleChannelTab(channelIdOrHandle: string, tab: string, url: URL, origin: string): Promise<Response> {
    return this.channelRoutes.handleChannelTab(channelIdOrHandle, tab, url, origin);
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
}
