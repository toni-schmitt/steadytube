import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { Semaphore, SemaphoreBusyError, TtlLruCache } from "../cache/memory-cache.ts";
import { ipv4Fetch, ipv4FetchRaw, type FetchLike } from "../net/ipv4-fetch.ts";
import { runSharedCached, type SharedInflightEntry } from "./shared-inflight.ts";
import { ImageProxyRoutes } from "./image-proxy.ts";
import { MAX_SEMAPHORE_QUEUE_SIZE, SEMAPHORE_WAIT_TIMEOUT_MS } from "./proxy-limits.ts";
import { FeedFamilyHistory, VALID_FEED_ID, type FeedKind } from "./feed-families.ts";
import { FeedUpstream } from "./feed-upstream.ts";

interface CachedFeed {
  status: number;
  contentType: string;
  body: string;
}

const MAX_FEED_CACHE_BYTES = 32 * 1024 * 1024; // 32 MiB total RAM cap for RSS feed cache

// A channel's own playlists: "UU" (all uploads) or "UU" + two letters (UULF videos, UUSH shorts,
// UULV live, ...) followed by the 22 characters that follow "UC" in its channel id.
const CHANNEL_PLAYLIST_ID = /^UU(?:[A-Z]{2})?([A-Za-z0-9_-]{22})$/;

export interface MediaProxyOptions {
  feedHedgeDelayMs?: number;
  feedAttemptTimeoutMs?: number;
  feedRetryBackoffMs?: number;
  persistFeedFamilies?: boolean;
}

export class MediaProxyRoutes {
  private readonly imageProxy: ImageProxyRoutes;
  private readonly feedCache: TtlLruCache<string, CachedFeed>;
  private readonly feedInflight = new Map<string, SharedInflightEntry<CachedFeed>>();
  private readonly feedSemaphore: Semaphore;
  private readonly feedUpstream: FeedUpstream;
  private readonly feedFamilyHistory: FeedFamilyHistory;
  private readonly prefetchQueue: Array<{ kind: FeedKind; id: string }> = [];
  private readonly prefetchQueuedKeys = new Set<string>();
  private prefetchWorkers = 0;
  private stopped = false;

  constructor(
    private readonly config: AppConfig,
    fetchFn: FetchLike = ipv4Fetch,
    fetchRawFn: FetchLike = ipv4FetchRaw,
    private readonly logger: Logger = noopLogger,
    options: MediaProxyOptions = {},
  ) {
    this.imageProxy = new ImageProxyRoutes(config, fetchRawFn, logger);
    this.feedCache = new TtlLruCache<string, CachedFeed>(
      2000,
      config.rss.cacheTtlSec * 1000,
      {
        maxTotalBytes: MAX_FEED_CACHE_BYTES,
        sizeOf: (v) => v.body.length * 2,
      },
    );
    this.feedSemaphore = new Semaphore(config.rss.maxConcurrentUpstream, MAX_SEMAPHORE_QUEUE_SIZE);
    this.feedUpstream = new FeedUpstream(config, this.feedSemaphore, fetchFn, logger, options);
    this.feedFamilyHistory = new FeedFamilyHistory(config, logger, options.persistFeedFamilies ?? true);
  }

  /** Drops the queued prefetches and starts no new ones; requests already running finish. */
  stop(): void {
    this.stopped = true;
    this.prefetchQueue.length = 0;
    this.prefetchQueuedKeys.clear();
    this.feedFamilyHistory.stop();
  }

  handleVideoThumbnail(
    pathname: string,
    method: string,
    reqSignal?: AbortSignal,
  ): Promise<Response> {
    return this.imageProxy.handleVideoThumbnail(pathname, method, reqSignal);
  }

  handleGgphtProxy(
    pathname: string,
    search: string,
    method: string,
    reqSignal?: AbortSignal,
  ): Promise<Response> {
    return this.imageProxy.handleGgphtProxy(pathname, search, method, reqSignal);
  }

  /**
   * GET/HEAD /feed/playlist/:id and /feed/channel/:id
   * Concurrency-safe for 200+ simultaneous FreeTube subscription refreshes.
   */
  async handleFeed(
    kind: FeedKind,
    id: string,
    method: string,
    reqSignal?: AbortSignal,
  ): Promise<Response> {
    if (!VALID_FEED_ID.test(id)) {
      return Response.json({ error: `Invalid ${kind} feed id` }, { status: 400 });
    }
    if (reqSignal?.aborted) {
      return new Response(null, { status: 499 });
    }

    try {
      // Started before the prefetch so the triggering request is first in the semaphore queue.
      const pending = this.loadFeed(kind, id, reqSignal);
      for (const candidateId of this.feedFamilyHistory.prefetchFeedFamily(kind, id)) {
        this.queuePrefetch(kind, candidateId);
      }
      const entry = await pending;

      return new Response(method === "HEAD" ? null : entry.body, {
        status: entry.status,
        headers: {
          "Content-Type": entry.contentType,
          "Content-Length": String(Buffer.byteLength(entry.body, "utf8")),
          "Cache-Control": entry.status === 200 ? `public, max-age=${this.config.rss.cacheTtlSec}` : "no-store",
        },
      });
    } catch (err) {
      if (reqSignal?.aborted) {
        return new Response(null, { status: 499 });
      }
      if (err instanceof SemaphoreBusyError) {
        this.logger.warn("RSS feed queue busy", {
          kind, id, limit: this.config.rss.maxConcurrentUpstream, error: err.message,
        });
        return new Response("Upstream feed proxy busy", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn("RSS feed IPv4 proxy error", {
        kind,
        id,
        error: errMsg,
      });
      return new Response("Upstream feed fetch failed", {
        status: 502,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }
  }

  /**
   * Prefetches run on at most `maxConcurrentUpstream` workers, so they hold at most that many
   * feed-semaphore slots. Calling loadFeed for every feed of a 300-channel refresh at once would
   * overflow the semaphore's bounded queue and turn FreeTube's own requests into 503 "proxy busy".
   * `first` jumps the queue, for a feed FreeTube is about to ask for.
   */
  private queuePrefetch(kind: FeedKind, id: string, first = false): void {
    if (this.stopped) return;
    const cacheKey = `feed:${kind}:${id}`;
    if (this.feedCache.get(cacheKey) !== undefined || this.feedInflight.has(cacheKey)) {
      return;
    }
    const queueKey = `${kind}:${id}`;
    if (this.prefetchQueuedKeys.has(queueKey)) {
      if (first) {
        const idx = this.prefetchQueue.findIndex((item) => item.kind === kind && item.id === id);
        if (idx > 0) {
          const [item] = this.prefetchQueue.splice(idx, 1);
          this.prefetchQueue.unshift(item!);
        }
      }
      return;
    }
    this.prefetchQueuedKeys.add(queueKey);
    if (first) this.prefetchQueue.unshift({ kind, id });
    else this.prefetchQueue.push({ kind, id });
    if (this.prefetchWorkers >= this.config.rss.maxConcurrentUpstream) return;
    this.prefetchWorkers++;
    void (async () => {
      for (let job = this.prefetchQueue.shift(); job; job = this.prefetchQueue.shift()) {
        this.prefetchQueuedKeys.delete(`${job.kind}:${job.id}`);
        // A failed prefetch is not cached, so FreeTube's own request for that feed retries it.
        await this.loadFeed(job.kind, job.id).catch(() => {});
      }
      this.prefetchWorkers--;
    })();
  }

  private async loadFeed(kind: FeedKind, id: string, reqSignal?: AbortSignal): Promise<CachedFeed> {
    const paramKey = kind === "playlist" ? "playlist_id" : "channel_id";
    const upstreamUrl = `https://www.youtube.com/feeds/videos.xml?${paramKey}=${encodeURIComponent(id)}`;

    return await runSharedCached(
      this.feedCache,
      this.feedInflight,
      `feed:${kind}:${id}`,
      reqSignal,
      async (sharedSignal) => {
        const queuedAt = performance.now();
        return await this.feedSemaphore.run(
          async () => {
            const startedAt = performance.now();
            const result = await this.feedUpstream.fetchFeedUpstream(kind, id, upstreamUrl, sharedSignal);
            const end = performance.now();
            if (end - queuedAt >= 1000 || (result.status !== 200 && result.status !== 404)) {
              const level = result.status === 429 || result.status >= 500 ? "warn" : "debug";
              this.logger[level]("RSS feed upstream response", {
                kind, id, status: result.status,
                queueMs: Math.round(startedAt - queuedAt),
                upstreamMs: Math.round(end - startedAt),
                attemptMs: result.attemptElapsedMs,
              });
            }

            if (result.status === 200) {
              this.feedFamilyHistory.recordFeedLatency(kind, id, result.attemptElapsedMs);
              return {
                value: { status: 200, contentType: result.contentType, body: result.body },
                ttlMs: this.config.rss.cacheTtlSec * 1000,
                cache: true,
              };
            }
            if (result.status === 404) {
              this.feedFamilyHistory.recordFeedLatency(kind, id, result.attemptElapsedMs);
              // FreeTube falls back to the channel feed when a channel's UU… playlist 404s; start it now
              // so it is ready when FreeTube asks, instead of costing another upstream round trip then.
              const channelSuffix = kind === "playlist" ? CHANNEL_PLAYLIST_ID.exec(id)?.[1] : undefined;
              if (channelSuffix) this.queuePrefetch("channel", `UC${channelSuffix}`, true);
              return {
                value: { status: 404, contentType: "text/plain; charset=utf-8", body: "Not Found" },
                ttlMs: this.config.rss.negativeCacheTtlSec * 1000,
                cache: true,
              };
            }
            return {
              value: { status: result.status, contentType: result.contentType, body: result.body },
              cache: false,
            };
          },
          SEMAPHORE_WAIT_TIMEOUT_MS,
          sharedSignal,
        );
      },
    );
  }
}
