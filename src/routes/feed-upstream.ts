import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import type { Semaphore } from "../cache/memory-cache.ts";
import { readBoundedResponseBytes, type FetchLike } from "../net/ipv4-fetch.ts";
import { getAbortError, sleepWithAbort } from "../net/abort.ts";
import type { FeedKind } from "./feed-families.ts";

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

type FeedAttemptOutcome =
  | {
      kind: "response";
      status: number;
      contentType: string;
      body: string;
      attemptElapsedMs: number;
    }
  | {
      kind: "error" | "invalid-response";
      error: unknown;
      attemptElapsedMs: number;
    };

// The values every attempt and log line of one upstream feed fetch share.
interface FeedFetch {
  kind: FeedKind;
  id: string;
  upstreamUrl: string;
  sharedSignal: AbortSignal;
}

function isHtmlPage(body: string): boolean {
  // Feeds can be mislabeled as text/html and entries can contain HTML. Check only the document opening.
  let start = body.trimStart();
  while (start.startsWith("<!--") || start.startsWith("<?")) {
    const marker = start.startsWith("<!--") ? "-->" : "?>";
    const end = start.indexOf(marker);
    if (end === -1) return false;
    start = start.slice(end + marker.length).trimStart();
  }
  return /^<(?:!doctype\s+html|html|head|meta|title|style|script|body|h[1-6]|div|p)(?:[\s/>]|$)/i.test(start);
}

function finishOutcome(outcome: FeedAttemptOutcome, sharedSignal: AbortSignal) {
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
}

function outcomeRank(outcome: FeedAttemptOutcome): number {
  if (outcome.kind !== "response") return 0;
  if (outcome.status === 200) return 4;
  if (outcome.status === 404) return 3;
  if (outcome.status < 500) return 2;
  return 1;
}

function pickBestOutcome(
  first: FeedAttemptOutcome | undefined,
  second: FeedAttemptOutcome | undefined,
): FeedAttemptOutcome {
  if (!first) {
    return second ?? { kind: "error", error: new Error("Upstream feed fetch failed"), attemptElapsedMs: 0 };
  }
  if (!second) return first;
  return outcomeRank(second) >= outcomeRank(first) ? second : first;
}

export interface FeedUpstreamOptions {
  feedHedgeDelayMs?: number;
  feedAttemptTimeoutMs?: number;
  feedRetryBackoffMs?: number;
}

export class FeedUpstream {
  private activeFeedHedges = 0;
  private consecutiveHedgeWins = 0;
  private readonly hedgeSlotWaiters = new Set<() => void>();
  private readonly maxConcurrentFeedHedges: number;
  private readonly feedHedgeDelayMs: number;
  private readonly feedAttemptTimeoutMs: number;
  private readonly feedRetryBackoffMs: number;

  constructor(
    private readonly config: AppConfig,
    private readonly feedSemaphore: Semaphore,
    private readonly fetchFn: FetchLike,
    private readonly logger: Logger,
    options: FeedUpstreamOptions,
  ) {
    this.feedHedgeDelayMs = options.feedHedgeDelayMs ?? FEED_HEDGE_DELAY_MS;
    this.feedAttemptTimeoutMs = options.feedAttemptTimeoutMs ?? FEED_ATTEMPT_TIMEOUT_MS;
    this.feedRetryBackoffMs = options.feedRetryBackoffMs ?? FEED_RETRY_BACKOFF_MS;
    this.maxConcurrentFeedHedges = Math.max(1, Math.floor(config.rss.maxConcurrentUpstream / 4));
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

  async fetchFeedUpstream(
    kind: FeedKind,
    id: string,
    upstreamUrl: string,
    sharedSignal: AbortSignal,
  ): Promise<{ status: number; contentType: string; body: string; attemptElapsedMs: number }> {
    if (sharedSignal.aborted) {
      throw getAbortError(sharedSignal);
    }

    const startedAt = performance.now();
    const feedFetch: FeedFetch = { kind, id, upstreamUrl, sharedSignal };
    const ctrl0 = new AbortController();
    const ctrl1 = new AbortController();
    const attempt0Done = new AbortController();
    let attempt0Settled = false;

    const attempt0Promise = this.runAttempt(feedFetch, ctrl0, {
      freshConnection: false,
      alternateIpv4: false,
    }).then((outcome) => {
      attempt0Settled = true;
      attempt0Done.abort();
      return outcome;
    });

    const waitSignal = AbortSignal.any([sharedSignal, attempt0Done.signal]);

    try {
      if (this.feedHedgeDelayMs > 0) {
        await sleepWithAbort(this.feedHedgeDelayMs, waitSignal).catch(() => {});
      }

      if (sharedSignal.aborted) {
        throw getAbortError(sharedSignal);
      }
      if (attempt0Settled) {
        return await this.handleUnhedgedOutcome(feedFetch, ctrl1, await attempt0Promise);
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
        return await this.handleUnhedgedOutcome(feedFetch, ctrl1, await attempt0Promise);
      }

      const hedgeAfterMs = Math.round(performance.now() - startedAt);
      const hedgeRace = this.raceHedgedAttempts(feedFetch, attempt0Promise, ctrl1, releaseHedgePermit);
      try {
        const { attemptIndex, outcome } = await hedgeRace;
        this.abortLosingAttempt(attemptIndex, attempt0Settled, ctrl0, ctrl1);
        this.logger.debug("RSS feed hedge finished", {
          kind, id, winner: attemptIndex === 0 ? "primary" : "hedge", hedgeAfterMs,
          elapsedMs: Math.round(performance.now() - startedAt),
        });
        return finishOutcome(outcome, sharedSignal);
      } catch (aggErr) {
        const outcomes =
          aggErr instanceof AggregateError
            ? (aggErr.errors as FeedAttemptOutcome[])
            : [];
        return finishOutcome(pickBestOutcome(outcomes[0], outcomes[1]), sharedSignal);
      }
    } finally {
      attempt0Done.abort();
      ctrl0.abort();
      ctrl1.abort();
    }
  }

  private async runAttempt(
    feedFetch: FeedFetch,
    ctrl: AbortController,
    opts: { freshConnection: boolean; alternateIpv4: boolean },
  ): Promise<FeedAttemptOutcome> {
    const { upstreamUrl, sharedSignal } = feedFetch;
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
      const body = new TextDecoder("utf-8").decode(bodyBytes);
      if (status === 200 && isHtmlPage(body)) {
        return {
          kind: "invalid-response",
          error: new Error("Upstream returned HTML instead of a feed"),
          attemptElapsedMs: Date.now() - attemptStartedAt,
        };
      }
      return {
        kind: "response",
        status,
        contentType,
        body,
        attemptElapsedMs: Date.now() - attemptStartedAt,
      };
    } catch (err) {
      return {
        kind: "error",
        error: err,
        attemptElapsedMs: Date.now() - attemptStartedAt,
      };
    }
  }

  private async handleUnhedgedOutcome(
    feedFetch: FeedFetch,
    ctrl1: AbortController,
    r0: FeedAttemptOutcome,
  ) {
    const { sharedSignal } = feedFetch;
    if (sharedSignal.aborted) {
      throw getAbortError(sharedSignal);
    }
    if (r0.kind === "response" && r0.status < 500) {
      this.consecutiveHedgeWins = 0;
      return finishOutcome(r0, sharedSignal);
    }
    this.logOutcome(feedFetch, "RSS feed upstream attempt failed; retrying", r0, 0);
    await sleepWithAbort(this.feedRetryBackoffMs, sharedSignal);
    // A transport error/timeout in ipv4Fetch already rotated the sticky IPv4 A -> B, so
    // keep alternateIpv4 false to dial B rather than wrapping back to A on two-IP hosts.
    // Neither an HTTP 5xx nor an HTML error page rotated the sticky IP.
    const r1 = await this.runAttempt(feedFetch, ctrl1, {
      freshConnection: true,
      alternateIpv4: r0.kind !== "error",
    });
    return finishOutcome(pickBestOutcome(r0, r1), sharedSignal);
  }

  /**
   * Starts the hedged attempt and returns the race of both attempts: it resolves with the first 200
   * and rejects with an AggregateError of both outcomes when neither attempt gets one. Not async, so
   * awaiting it takes the same microtask ticks as awaiting Promise.any inline.
   */
  private raceHedgedAttempts(
    feedFetch: FeedFetch,
    attempt0Promise: Promise<FeedAttemptOutcome>,
    ctrl1: AbortController,
    releaseHedgePermit: () => void,
  ): Promise<{ attemptIndex: 0 | 1; outcome: FeedAttemptOutcome }> {
    const attempt1Promise = this.runAttempt(feedFetch, ctrl1, {
      freshConnection: true,
      alternateIpv4: true,
    }).finally(() => {
      releaseHedgePermit();
    });

    let won = false;
    const toWinning200 = (attemptIndex: 0 | 1, promise: Promise<FeedAttemptOutcome>) =>
      promise.then((outcome) => {
        if (outcome.kind === "response" && outcome.status === 200) {
          won = true;
          return { attemptIndex, outcome };
        }
        // The winner deliberately cancels its peer. That cancellation isn't a failed attempt.
        if (!won && !feedFetch.sharedSignal.aborted) {
          this.logOutcome(feedFetch, "RSS feed hedge attempt returned no 200", outcome, attemptIndex);
        }
        throw outcome;
      });

    return Promise.any([
      toWinning200(0, attempt0Promise),
      toWinning200(1, attempt1Promise),
    ]);
  }

  /** Aborts the attempt that lost the hedge race and updates the hedge-win streak shared by all fetches. */
  private abortLosingAttempt(
    attemptIndex: 0 | 1,
    attempt0Settled: boolean,
    ctrl0: AbortController,
    ctrl1: AbortController,
  ): void {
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
  }

  private logOutcome(
    feedFetch: FeedFetch,
    message: string,
    outcome: FeedAttemptOutcome,
    attempt?: 0 | 1,
  ): void {
    this.logger.debug(message, {
      kind: feedFetch.kind,
      id: feedFetch.id,
      ...(attempt !== undefined ? { attempt } : {}),
      ...(outcome.kind === "response"
        ? { status: outcome.status }
        : { error: outcome.error instanceof Error ? outcome.error.message : String(outcome.error) }),
      elapsedMs: outcome.attemptElapsedMs,
    });
  }
}
