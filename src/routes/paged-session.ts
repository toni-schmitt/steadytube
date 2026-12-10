import type { TtlLruCache } from "../cache/memory-cache.ts";

export interface CachedSearchSession {
  pages: Array<Array<Record<string, unknown>>>;
  lastResult: any;
  seenKeys?: Set<string>;
  inflightContinuation?: Promise<void>;
}

export interface CachedPlaylistSession {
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

export async function tryAwaitRefresh<T>(refreshPromise: Promise<T> | undefined): Promise<T | null> {
  if (!refreshPromise) return null;
  try {
    return await refreshPromise;
  } catch {
    return null;
  }
}

export async function getOrInitSearchSession(
  searchSessions: TtlLruCache<string, CachedSearchSession>,
  searchInitInflight: Map<string, Promise<CachedSearchSession>>,
  sessionKey: string,
  forceRefresh: boolean,
  initFn: () => Promise<CachedSearchSession>,
): Promise<CachedSearchSession> {
  // Always join an active refresh first so overlapping page 1 + page 2 requests stay
  // on the same result generation rather than mixing stale and fresh sessions.
  // If an optional refresh fails while a healthy warm session exists, non-refresh
  // callers keep serving the warm session instead of failing with 500.
  const inflight = searchInitInflight.get(sessionKey);
  if (inflight) {
    if (!forceRefresh) {
      const existing = searchSessions.get(sessionKey);
      if (existing) {
        const refreshed = await tryAwaitRefresh(inflight);
        return refreshed ?? existing;
      }
    }
    return inflight;
  }
  if (!forceRefresh) {
    const existing = searchSessions.get(sessionKey);
    if (existing) return existing;
  }

  const promise = initFn()
    .then((session) => {
      searchSessions.set(sessionKey, session);
      return session;
    })
    .finally(() => {
      if (searchInitInflight.get(sessionKey) === promise) {
        searchInitInflight.delete(sessionKey);
      }
    });
  searchInitInflight.set(sessionKey, promise);
  return promise;
}

export async function getOrInitPlaylistSession(
  playlistSessions: TtlLruCache<string, CachedPlaylistSession>,
  playlistInitInflight: Map<string, Promise<CachedPlaylistSession>>,
  playlistId: string,
  forceRefresh: boolean,
  initFn: () => Promise<CachedPlaylistSession>,
): Promise<CachedPlaylistSession> {
  const inflight = playlistInitInflight.get(playlistId);
  if (inflight) {
    if (!forceRefresh) {
      const existing = playlistSessions.get(playlistId);
      if (existing) {
        const refreshed = await tryAwaitRefresh(inflight);
        return refreshed ?? existing;
      }
    }
    return inflight;
  }
  if (!forceRefresh) {
    const existing = playlistSessions.get(playlistId);
    if (existing) return existing;
  }

  const promise = initFn()
    .then((session) => {
      playlistSessions.set(playlistId, session);
      return session;
    })
    .finally(() => {
      if (playlistInitInflight.get(playlistId) === promise) {
        playlistInitInflight.delete(playlistId);
      }
    });
  playlistInitInflight.set(playlistId, promise);
  return promise;
}
