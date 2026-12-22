import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import type { AnonymousInnertubeProvider } from "../innertube/client.ts";
import { ChannelRoutes } from "./browse-channel.ts";
import { CommentRoutes } from "./browse-comments.ts";
import { PlaylistRoutes } from "./browse-playlist.ts";
import { SearchRoutes } from "./browse-search.ts";

export { mapSearchFilters } from "./search-filters.ts";

export class BrowseRoutes {
  private readonly commentRoutes: CommentRoutes;
  private readonly searchRoutes: SearchRoutes;
  private readonly channelRoutes: ChannelRoutes;
  private readonly playlistRoutes: PlaylistRoutes;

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
    this.playlistRoutes = new PlaylistRoutes(innertube, logger);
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
        if (
          resolved.metadata?.page_type === "WEB_PAGE_TYPE_PLAYLIST" &&
          browseId.startsWith("VL") &&
          browseId.length > 2
        ) {
          return Response.json({
            pageType: "WEB_PAGE_TYPE_PLAYLIST",
            playlistId: browseId.slice(2),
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
      this.logger.debug("resolveURL failed", {
        error: err instanceof Error ? err.name : "unknown",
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
   *
   * Not async, so the router awaits the playlist module's own promise with no extra microtask.
   */
  handlePlaylist(playlistId: string, url: URL, origin: string): Promise<Response> {
    return this.playlistRoutes.handlePlaylist(playlistId, url, origin);
  }
}
