import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { Semaphore, TtlLruCache } from "../cache/memory-cache.ts";
import {
  ipv4Fetch,
  ipv4FetchRaw,
  readBoundedResponseBytes,
  type FetchLike,
} from "../net/ipv4-fetch.ts";
import { getAbortError, sleepWithAbort } from "../net/abort.ts";
import { runSharedCached, type SharedInflightEntry } from "./shared-inflight.ts";
import { ImageProxyRoutes } from "./image-proxy.ts";
import { MAX_SEMAPHORE_QUEUE_SIZE, SEMAPHORE_WAIT_TIMEOUT_MS } from "./proxy-limits.ts";
import { FeedFamilyHistory, VALID_FEED_ID, type FeedKind } from "./feed-families.ts";

interface CachedFeed {
  status: number;
  contentType: string;
  body: string;
}

const ALLOWED_FEED_HOST = /^(?:www\.)?youtube\.com$/i;
// RSS feeds are tiny (~4-40 KiB) and normally finish in ~350 ms (p99 ~1 s).
// Hedge slow/stalled attempts on a fresh connection + alternate IPv4 after 2.5 s so a single
// hung socket doesn't stretch a 300-channel refresh to 20+ s, while keeping attempt 0 alive for
// legitimately slow channels (~3 s) instead of discarding its progress.
const FEED_ATTEMPT_TIMEOUT_MS = 10_000;
const FEED_HEDGE_DELAY_MS = 2_500;
const FEED_RETRY_BACKOFF_MS = 250;
const FEED_HEDGE_WINS_TO_ROTATE_IP = 3;
const MAX_FEED_BODY_BYTES = 5 * 1024 * 1024; // 5 MiB cap for Atom/XML RSS feeds
const MAX_FEED_CACHE_BYTES = 32 * 1024 * 1024; // 32 MiB total RAM cap for RSS feed cache

// A channel's own playlists: "UU" (all uploads) or "UU" + two letters (UULF videos, UUSH shorts,
// UULV live, ...) followed by the 22 characters that follow "UC" in its channel id.
const CHANNEL_PLAYLIST_ID = /^UU(?:[A-Z]{2})?([A-Za-z0-9_-]{22})$/;

type FeedAttemptOutcome =
  | {
      kind: "response";
      status: number;
      contentType: string;
      body: string;
      attemptElapsedMs: number;
    }
  | {
      kind: "error";
      error: unknown;
      attemptElapsedMs: number;
    };

export interface MediaProxyOptions {
  feedHedgeDelayMs?: number;
  feedAttemptTimeoutMs?: number;
  feedRetryBackoffMs?: number;
  persistFeedFamilies?: boolean;
  canPersistFeedFamilies?: () => boolean;
}

export class MediaProxyRoutes {
  private readonly imageProxy: ImageProxyRoutes;
  private readonly feedCache: TtlLruCache<string, CachedFeed>;
  private readonly feedInflight = new Map<string, SharedInflightEntry<CachedFeed>>();
  private readonly feedSemaphore: Semaphore;
  private readonly feedFamilyHistory: FeedFamilyHistory;
  private readonly prefetchQueue: Array<{ kind: FeedKind; id: string }> = [];
  private readonly prefetchQueuedKeys = new Set<string>();
  private prefetchWorkers = 0;
  private activeFeedHedges = 0;
  private consecutiveHedgeWins = 0;
  private readonly hedgeSlotWaiters = new Set<() => void>();
  private readonly maxConcurrentFeedHedges: number;
  private readonly feedHedgeDelayMs: number;
  private readonly feedAttemptTimeoutMs: number;
  private readonly feedRetryBackoffMs: number;

  constructor(
    private readonly config: AppConfig,
    private readonly fetchFn: FetchLike = ipv4Fetch,
    fetchRawFn: FetchLike = ipv4FetchRaw,
    private readonly logger: Logger = noopLogger,
    options: MediaProxyOptions = {},
  ) {
    this.feedHedgeDelayMs = options.feedHedgeDelayMs ?? FEED_HEDGE_DELAY_MS;
    this.feedAttemptTimeoutMs = options.feedAttemptTimeoutMs ?? FEED_ATTEMPT_TIMEOUT_MS;
    this.feedRetryBackoffMs = options.feedRetryBackoffMs ?? FEED_RETRY_BACKOFF_MS;
    this.maxConcurrentFeedHedges = Math.max(1, Math.floor(config.rss.maxConcurrentUpstream / 4));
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
    this.feedFamilyHistory = new FeedFamilyHistory(
      config,
      logger,
      options.persistFeedFamilies ?? true,
      options.canPersistFeedFamilies ?? (() => true),
    );
  }

  stop(): void {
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
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes("Semaphore")) {
        return new Response("Upstream feed proxy busy", {
          status: 503,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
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

  private tryAcquireHedgePermit(): (() => void) | null {
    if (this.activeFeedHedges >= this.maxConcurrentFeedHedges) {
      return null;
    }
    const releaseSemaphore = this.feedSemaphore.tryAcquireSparePermit();
    if (!releaseSemaphore) {
      return null;
    }
    this.activeFeedHedges++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.activeFeedHedges--;
      if (this.hedgeSlotWaiters.size > 0) {
        const waiters = [...this.hedgeSlotWaiters];
        this.hedgeSlotWaiters.clear();
        for (const wake of waiters) wake();
      }
      releaseSemaphore();
    };
  }

  private waitForHedgeSlot(signal: AbortSignal): Promise<boolean> {
    if (this.activeFeedHedges < this.maxConcurrentFeedHedges) {
      return Promise.resolve(true);
    }
    if (signal.aborted) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      const cleanup = () => {
        this.hedgeSlotWaiters.delete(onFree);
        signal.removeEventListener("abort", onAbort);
      };
      const onFree = () => {
        cleanup();
        resolve(true);
      };
      const onAbort = () => {
        cleanup();
        resolve(false);
      };
      this.hedgeSlotWaiters.add(onFree);
      signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async waitForHedgePermit(signal: AbortSignal): Promise<(() => void) | null> {
    const immediate = this.tryAcquireHedgePermit();
    if (immediate) return immediate;
    // A concurrent hedge requires spare upstream capacity beyond attempt 0's own permit.
    if (this.config.rss.maxConcurrentUpstream < 2) {
      return null;
    }
    while (!signal.aborted) {
      const ready =
        this.activeFeedHedges >= this.maxConcurrentFeedHedges
          ? await this.waitForHedgeSlot(signal)
          : await this.feedSemaphore.waitForSpareCapacity(signal);
      if (!ready || signal.aborted) {
        return null;
      }
      const permit = this.tryAcquireHedgePermit();
      if (permit) return permit;
    }
    return null;
  }

  private async fetchFeedUpstream(
    kind: FeedKind,
    id: string,
    upstreamUrl: string,
    sharedSignal: AbortSignal,
  ): Promise<{ status: number; contentType: string; body: string; attemptElapsedMs: number }> {
    if (sharedSignal.aborted) {
      throw getAbortError(sharedSignal);
    }

    const logOutcome = (message: string, outcome: FeedAttemptOutcome, attempt?: 0 | 1) => {
      this.logger.debug(message, {
        kind,
        id,
        ...(attempt !== undefined ? { attempt } : {}),
        ...(outcome.kind === "response"
          ? { status: outcome.status }
          : { error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) }),
        elapsedMs: outcome.attemptElapsedMs,
      });
    };

    const finishOutcome = (outcome: FeedAttemptOutcome) => {
      if (sharedSignal.aborted) {
        throw getAbortError(sharedSignal);
      }
      if (outcome.kind === "response") {
        return {
          status: outcome.status,
          contentType: outcome.contentType,
          body: outcome.body,
          attemptElapsedMs: outcome.attemptElapsedMs,
        };
      }
      throw outcome.error instanceof Error
        ? outcome.error
        : new Error(String(outcome.error ?? "Upstream feed fetch failed"));
    };

    const outcomeRank = (outcome: FeedAttemptOutcome): number => {
      if (outcome.kind !== "response") return 0;
      if (outcome.status === 200) return 4;
      if (outcome.status === 404) return 3;
      if (outcome.status < 500) return 2;
      return 1;
    };

    const pickBestOutcome = (
      first: FeedAttemptOutcome | undefined,
      second: FeedAttemptOutcome | undefined,
    ): FeedAttemptOutcome => {
      if (!first) {
        return second ?? { kind: "error", error: new Error("Upstream feed fetch failed"), attemptElapsedMs: 0 };
      }
      if (!second) return first;
      return outcomeRank(second) >= outcomeRank(first) ? second : first;
    };

    const runAttempt = async (
      ctrl: AbortController,
      opts: { freshConnection: boolean; alternateIpv4: boolean },
    ): Promise<FeedAttemptOutcome> => {
      const attemptStartedAt = Date.now();
      const timeoutSignal = AbortSignal.timeout(this.feedAttemptTimeoutMs);
      const attemptSignal = AbortSignal.any([sharedSignal, ctrl.signal, timeoutSignal]);
      try {
        const res = await this.fetchFn(upstreamUrl, {
          method: "GET",
          timeoutMs: this.feedAttemptTimeoutMs,
          signal: attemptSignal,
          httpsOnly: true,
          publicIpv4Only: true,
          freshConnection: opts.freshConnection,
          alternateIpv4: opts.alternateIpv4,
          allowedHost: (h) => ALLOWED_FEED_HOST.test(h),
          headers: {
            "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
            Accept: "application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8",
          },
        });
        const status = res.status;
        const contentType = res.headers.get("content-type") || "application/atom+xml; charset=utf-8";

        if (status === 404) {
          await res.body?.cancel().catch(() => {});
          return {
            kind: "response",
            status: 404,
            contentType,
            body: "Not Found",
            attemptElapsedMs: Date.now() - attemptStartedAt,
          };
        }
        if (status >= 500) {
          let body = "";
          try {
            const bodyBytes = await readBoundedResponseBytes(res, MAX_FEED_BODY_BYTES);
            body = new TextDecoder("utf-8").decode(bodyBytes);
          } catch {
            // Preserve the upstream 5xx status even if its error body stream fails or exceeds bounds.
          }
          return {
            kind: "response",
            status,
            contentType,
            body,
            attemptElapsedMs: Date.now() - attemptStartedAt,
          };
        }

        const bodyBytes = await readBoundedResponseBytes(res, MAX_FEED_BODY_BYTES);
        return {
          kind: "response",
          status,
          contentType,
          body: new TextDecoder("utf-8").decode(bodyBytes),
          attemptElapsedMs: Date.now() - attemptStartedAt,
        };
      } catch (err) {
        return {
          kind: "error",
          error: err,
          attemptElapsedMs: Date.now() - attemptStartedAt,
        };
      }
    };

    const ctrl0 = new AbortController();
    const ctrl1 = new AbortController();
    const attempt0Done = new AbortController();
    let attempt0Settled = false;

    const attempt0Promise = runAttempt(ctrl0, {
      freshConnection: false,
      alternateIpv4: false,
    }).then((outcome) => {
      attempt0Settled = true;
      attempt0Done.abort();
      return outcome;
    });

    const handleUnhedgedOutcome = async (r0: FeedAttemptOutcome) => {
      if (sharedSignal.aborted) {
        throw getAbortError(sharedSignal);
      }
      if (r0.kind === "response" && r0.status < 500) {
        this.consecutiveHedgeWins = 0;
        return finishOutcome(r0);
      }
      logOutcome("RSS feed upstream attempt failed; retrying", r0, 0);
      await sleepWithAbort(this.feedRetryBackoffMs, sharedSignal);
      // A transport error/timeout in ipv4Fetch already rotated the sticky IPv4 A -> B, so
      // keep alternateIpv4 false to dial B rather than wrapping back to A on two-IP hosts.
      // An HTTP 5xx did not rotate the sticky IP, so request alternateIpv4: true there.
      const r1 = await runAttempt(ctrl1, {
        freshConnection: true,
        alternateIpv4: r0.kind === "response",
      });
      return finishOutcome(pickBestOutcome(r0, r1));
    };

    const waitSignal = AbortSignal.any([sharedSignal, attempt0Done.signal]);

    try {
      if (this.feedHedgeDelayMs > 0) {
        await sleepWithAbort(this.feedHedgeDelayMs, waitSignal).catch(() => {});
      }

      if (sharedSignal.aborted) {
        throw getAbortError(sharedSignal);
      }
      if (attempt0Settled) {
        return await handleUnhedgedOutcome(await attempt0Promise);
      }

      // Attempt 0 is still pending past the hedge threshold: acquire spare upstream capacity
      // (without blocking normal queued requests or exceeding maxConcurrentUpstream) and launch
      // a hedged attempt on a fresh connection + alternate IPv4 while keeping attempt 0 alive.
      const releaseHedgePermit = await this.waitForHedgePermit(waitSignal);
      if (sharedSignal.aborted) {
        releaseHedgePermit?.();
        throw getAbortError(sharedSignal);
      }
      if (attempt0Settled || !releaseHedgePermit) {
        releaseHedgePermit?.();
        return await handleUnhedgedOutcome(await attempt0Promise);
      }

      this.logger.debug("RSS feed upstream attempt slow; hedging on fresh connection", {
        kind,
        id,
        elapsedMs: this.feedHedgeDelayMs,
      });
      const attempt1Promise = runAttempt(ctrl1, {
        freshConnection: true,
        alternateIpv4: true,
      }).finally(() => {
        releaseHedgePermit();
      });

      let non200Count = 0;
      const toWinning200 = (attemptIndex: 0 | 1, promise: Promise<FeedAttemptOutcome>) =>
        promise.then((outcome) => {
          if (outcome.kind === "response" && outcome.status === 200) {
            return { attemptIndex, outcome };
          }
          if (++non200Count === 1 && !sharedSignal.aborted) {
            logOutcome("RSS feed upstream attempt failed; waiting on other attempt", outcome, attemptIndex);
          }
          throw outcome;
        });

      try {
        const { attemptIndex, outcome } = await Promise.any([
          toWinning200(0, attempt0Promise),
          toWinning200(1, attempt1Promise),
        ]);
        if (attemptIndex === 0) {
          this.consecutiveHedgeWins = 0;
          ctrl1.abort(new DOMException("Primary feed attempt won", "AbortError"));
        } else {
          const rotateStickyIp =
            !attempt0Settled && ++this.consecutiveHedgeWins >= FEED_HEDGE_WINS_TO_ROTATE_IP;
          if (rotateStickyIp) {
            this.consecutiveHedgeWins = 0;
          }
          ctrl0.abort(
            rotateStickyIp
              ? new DOMException("Repeated hedge wins; rotating sticky IPv4", "TimeoutError")
              : new DOMException("Hedged feed attempt won", "AbortError"),
          );
        }
        return finishOutcome(outcome);
      } catch (aggErr) {
        const outcomes =
          aggErr instanceof AggregateError
            ? (aggErr.errors as FeedAttemptOutcome[])
            : [];
        return finishOutcome(pickBestOutcome(outcomes[0], outcomes[1]));
      }
    } finally {
      attempt0Done.abort();
      ctrl0.abort();
      ctrl1.abort();
    }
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
        return await this.feedSemaphore.run(
          async () => {
            const result = await this.fetchFeedUpstream(kind, id, upstreamUrl, sharedSignal);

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
