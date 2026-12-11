import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { Semaphore, SemaphoreBusyError } from "../src/cache/memory-cache.ts";
import { noopLogger } from "../src/logger.ts";
import type { FetchLike } from "../src/net/ipv4-fetch.ts";
import { ImageProxyRoutes } from "../src/routes/image-proxy.ts";
import { MediaProxyRoutes } from "../src/routes/media-proxy.ts";
import { MAX_SEMAPHORE_QUEUE_SIZE } from "../src/routes/proxy-limits.ts";
import { makeTestConfig } from "./helpers/app.ts";

const THUMB_PERMITS = 48;

function testConfig() {
  return makeTestConfig(path.join(os.tmpdir(), "steadytube-proxy-busy"));
}

// Never answers; rejects once the request is aborted, so a test can release every held permit.
const hangingFetch: FetchLike = (_input, init) =>
  new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  });

function feedRoutes(fetchFn: FetchLike, maxConcurrentUpstream: number) {
  const config = testConfig();
  config.rss.maxConcurrentUpstream = maxConcurrentUpstream;
  return new MediaProxyRoutes(config, fetchFn, hangingFetch, noopLogger, {
    feedHedgeDelayMs: 0,
    feedRetryBackoffMs: 0,
    persistFeedFamilies: false,
  });
}

const channelId = (n: number) => `UC${String(n).padStart(22, "0")}`;

describe("proxy busy answers", () => {
  test("the semaphore rejects a full queue and a timed-out wait as busy", async () => {
    const semaphore = new Semaphore(1, 1);
    const release = await semaphore.acquirePermit();
    try {
      const timedOut = semaphore.acquirePermit(10);
      await expect(semaphore.acquirePermit()).rejects.toBeInstanceOf(SemaphoreBusyError);
      await expect(timedOut).rejects.toBeInstanceOf(SemaphoreBusyError);
    } finally {
      release();
    }
  });

  test("the image proxy answers 503 busy when its wait queue is full", async () => {
    const routes = new ImageProxyRoutes(testConfig(), hangingFetch, noopLogger);
    const holders = new AbortController();
    // Every permit is taken and every queue slot is filled before the last request arrives
    const held = Array.from({ length: THUMB_PERMITS + MAX_SEMAPHORE_QUEUE_SIZE }, (_, i) =>
      routes.handleVideoThumbnail(`/vi/holder${i}/default.jpg`, "GET", holders.signal),
    );
    try {
      const res = await routes.handleVideoThumbnail("/vi/overflow/default.jpg", "GET");
      expect(res.status).toBe(503);
      expect(await res.text()).toBe("Upstream image proxy busy");
    } finally {
      holders.abort();
      await Promise.allSettled(held);
    }
  });

  test("the image proxy answers 502, not busy, when an upstream error has the semaphore's busy message", async () => {
    const failingFetch: FetchLike = async () => {
      throw new Error(`Semaphore queue full (${MAX_SEMAPHORE_QUEUE_SIZE})`);
    };
    const routes = new ImageProxyRoutes(testConfig(), failingFetch, noopLogger);
    const res = await routes.handleVideoThumbnail("/vi/upstream1/default.jpg", "GET");
    expect(res.status).toBe(502);
  });

  test("the feed proxy answers 503 busy when its wait queue is full", async () => {
    const routes = feedRoutes(hangingFetch, 1);
    const holders = new AbortController();
    const held = Array.from({ length: 1 + MAX_SEMAPHORE_QUEUE_SIZE }, (_, i) =>
      routes.handleFeed("channel", channelId(i), "GET", holders.signal),
    );
    try {
      const res = await routes.handleFeed("channel", channelId(999), "GET");
      expect(res.status).toBe(503);
      expect(await res.text()).toBe("Upstream feed proxy busy");
    } finally {
      holders.abort();
      await Promise.allSettled(held);
      routes.stop();
    }
  });

  test("the feed proxy answers 502, not busy, when an upstream error has the semaphore's busy message", async () => {
    const failingFetch: FetchLike = async () => {
      throw new Error(`Semaphore queue full (${MAX_SEMAPHORE_QUEUE_SIZE})`);
    };
    const routes = feedRoutes(failingFetch, 4);
    try {
      const res = await routes.handleFeed("channel", channelId(1), "GET");
      expect(res.status).toBe(502);
      expect(await res.text()).toBe("Upstream feed fetch failed");
    } finally {
      routes.stop();
    }
  });
});
