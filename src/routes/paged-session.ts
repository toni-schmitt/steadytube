import type { TtlLruCache } from "../cache/memory-cache.ts";

export interface CachedSearchSession {
  pages: Array<Array<Record<string, unknown>>>;
  lastResult: any;
  seenKeys?: Set<string>;
  exhausted?: boolean;
  consecutiveEmptyPages?: number;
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

async function tryAwaitRefresh<T>(refreshPromise: Promise<T> | undefined): Promise<T | null> {
  if (!refreshPromise) return null;
  try {
    return await refreshPromise;
  } catch {
    return null;
  }
}

// How many times one request may move to a newer session generation before it answers from the
// generation it holds, so a stream of page=1 refreshes cannot keep a later page waiting forever.
const MAX_GEN_HOPS = 3;

/**
 * Returns the cached session for `key`, or starts `initFn` and caches its result. Concurrent callers
 * share one `initFn` run through `initInflight`; `forceRefresh` replaces a cached session.
 */
export async function getOrInitSession<S>(
  sessions: TtlLruCache<string, S>,
  initInflight: Map<string, Promise<S>>,
  key: string,
  forceRefresh: boolean,
  initFn: () => Promise<NoInfer<S>>,
): Promise<S> {
  // Always join an active refresh first so overlapping page 1 + page 2 requests stay
  // on the same result generation rather than mixing stale and fresh sessions.
  // If an optional refresh fails while a healthy warm session exists, non-refresh
  // callers keep serving the warm session instead of failing with 500.
  const inflight = initInflight.get(key);
  if (inflight) {
    if (!forceRefresh) {
      const existing = sessions.get(key);
      if (existing) {
        const refreshed = await tryAwaitRefresh(inflight);
        return refreshed ?? existing;
      }
    }
    return inflight;
  }
  if (!forceRefresh) {
    const existing = sessions.get(key);
    if (existing) return existing;
  }

  const promise = initFn()
    .then((session) => {
      sessions.set(key, session);
      return session;
    })
    .finally(() => {
      if (initInflight.get(key) === promise) {
        initInflight.delete(key);
      }
    });
  initInflight.set(key, promise);
  return promise;
}

/**
 * Fetches continuation steps into `session` until `targetReached(session)` holds, and returns the
 * session generation the caller should answer from.
 *
 * A generator, not an async function: it yields every promise it would await, and the caller awaits
 * each one in its own async frame and hands back the result with `next()` or the rejection with
 * `throw()`, so it builds its response in the same microtask as the last check here. Behind an async
 * function, or an async helper that drives this generator, the response would come one microtask
 * later and overlapping requests could run in between: a page-3 request would answer from an older
 * generation, and a playlist answer would count a batch another request appended meanwhile.
 *
 * - `fetchStep(session)` starts one continuation fetch that updates the session, or returns
 *   `undefined` when the session has nothing left to fetch. It must start the fetch synchronously:
 *   the returned promise is stored on the session so that concurrent requests join it instead of
 *   fetching the same page again.
 * - A refresh running in `initInflight` or a newer generation in `sessions` replaces `session`, at
 *   most MAX_GEN_HOPS times per call. A failed step is retried on a newer generation if there is
 *   one; otherwise its error is thrown.
 */
export function* advanceSession<S extends { inflightContinuation?: Promise<void> }>(
  sessions: TtlLruCache<string, S>,
  initInflight: Map<string, Promise<S>>,
  key: string,
  session: S,
  targetReached: (session: S) => boolean,
  fetchStep: (session: S) => Promise<void> | undefined,
): Generator<Promise<unknown>, S, unknown> {
  for (let hops = 0; ; ) {
    let switchedGeneration = false;
    while (!targetReached(session)) {
      const activeRefresh = initInflight.get(key);
      if (activeRefresh && hops < MAX_GEN_HOPS) {
        const refreshed = (yield tryAwaitRefresh(activeRefresh)) as S | null;
        if (refreshed) {
          session = refreshed;
          hops++;
          switchedGeneration = true;
          break;
        }
      }
      const currentCached = sessions.get(key);
      if (currentCached && currentCached !== session && hops < MAX_GEN_HOPS) {
        session = currentCached;
        hops++;
        switchedGeneration = true;
        break;
      }
      if (session.inflightContinuation) {
        try {
          yield session.inflightContinuation;
        } catch (contErr) {
          if (hops < MAX_GEN_HOPS) {
            const refreshed = (yield tryAwaitRefresh(initInflight.get(key))) as S | null;
            if (refreshed) {
              session = refreshed;
              hops++;
              switchedGeneration = true;
              break;
            }
            const newerCached = sessions.get(key);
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
      const step = fetchStep(activeSession);
      if (!step) {
        break;
      }
      activeSession.inflightContinuation = step;
      try {
        yield step;
      } catch (contErr) {
        if (hops < MAX_GEN_HOPS) {
          const refreshed = (yield tryAwaitRefresh(initInflight.get(key))) as S | null;
          if (refreshed) {
            session = refreshed;
            hops++;
            switchedGeneration = true;
            break;
          }
          const newerCached = sessions.get(key);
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
      const trailingRefresh = initInflight.get(key);
      if (trailingRefresh) {
        const refreshed = (yield tryAwaitRefresh(trailingRefresh)) as S | null;
        if (refreshed) {
          session = refreshed;
          hops++;
          continue;
        }
      }
      const latestCached = sessions.get(key);
      if (latestCached && latestCached !== session) {
        session = latestCached;
        hops++;
        continue;
      }
    }
    break;
  }
  return session;
}
