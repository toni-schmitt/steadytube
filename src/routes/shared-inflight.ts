import type { TtlLruCache } from "../cache/memory-cache.ts";
import { getAbortError, raceWithAbort } from "../net/abort.ts";

export interface SharedInflightEntry<T> {
  promise: Promise<T>;
  waiters: number;
  controller: AbortController;
}

/**
 * Single-flight cache compute with ref-counted live waiters:
 * - Concurrent callers share one upstream work item.
 * - If one caller aborts while others remain, the shared work stays alive.
 * - If the LAST caller aborts, the shared AbortController aborts immediately,
 *   cancelling queued semaphore waits and upstream fetches without starving live work.
 */
export async function runSharedCached<T>(
  cache: TtlLruCache<string, T>,
  inflightMap: Map<string, SharedInflightEntry<T>>,
  cacheKey: string,
  reqSignal: AbortSignal | undefined,
  compute: (sharedSignal: AbortSignal) => Promise<{ value: T; ttlMs?: number; cache?: boolean }>,
): Promise<T> {
  const cached = cache.get(cacheKey);
  if (cached !== undefined) return cached;
  if (reqSignal?.aborted) {
    throw getAbortError(reqSignal);
  }

  let entry = inflightMap.get(cacheKey);
  if (!entry || entry.controller.signal.aborted) {
    const controller = new AbortController();
    const created: SharedInflightEntry<T> = {
      waiters: 0,
      controller,
      promise: Promise.resolve(undefined as unknown as T),
    };
    created.promise = (async () => {
      try {
        const result = await compute(controller.signal);
        if (result.cache !== false) {
          cache.set(cacheKey, result.value, result.ttlMs);
        }
        return result.value;
      } finally {
        if (inflightMap.get(cacheKey) === created) {
          inflightMap.delete(cacheKey);
        }
      }
    })();
    // Prevent unhandled rejection if last waiter detaches before rejection settles
    created.promise.catch(() => {});
    inflightMap.set(cacheKey, created);
    entry = created;
  }

  const activeEntry = entry;
  activeEntry.waiters++;
  let detached = false;
  const detach = () => {
    if (detached) return;
    detached = true;
    reqSignal?.removeEventListener("abort", detach);
    activeEntry.waiters = Math.max(0, activeEntry.waiters - 1);
    if (activeEntry.waiters === 0) {
      activeEntry.controller.abort(new DOMException("All callers aborted", "AbortError"));
      if (inflightMap.get(cacheKey) === activeEntry) {
        inflightMap.delete(cacheKey);
      }
    }
  };
  reqSignal?.addEventListener("abort", detach, { once: true });

  try {
    return await raceWithAbort(activeEntry.promise, reqSignal);
  } finally {
    detach();
  }
}
