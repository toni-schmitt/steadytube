import type { Logger } from "../logger.ts";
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
import { rebindBrowseItemsOrigin } from "./browse-origin.ts";
import { advanceSession, type CachedPlaylistSession, getOrInitSession } from "./paged-session.ts";

const MAX_PLAYLIST_OFFSET = 5000;
const MAX_CONSECUTIVE_EMPTY_PLAYLIST_PAGES = 3;

export class PlaylistRoutes {
  private readonly playlistSessions = new TtlLruCache<string, CachedPlaylistSession>(100, 10 * 60 * 1000);
  private readonly playlistInitInflight = new Map<string, Promise<CachedPlaylistSession>>();

  constructor(
    private readonly innertube: AnonymousInnertubeProvider,
    private readonly logger: Logger,
  ) {}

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
