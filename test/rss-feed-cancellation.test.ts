import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import { createApp } from "../src/server.ts";
import {
  makeMockInnertube,
  makeTestConfig,
  ROUTER_CONFIG_OVERRIDES,
  ROUTER_INNERTUBE_OPTIONS,
} from "./helpers/app.ts";

describe("RSS feed cancellation", () => {
  test("a feed request aborted while another request holds the only upstream slot gets 499 and makes no upstream call after the slot frees", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-feed-queued-abort-"));
    let appM15: ReturnType<typeof createApp> | undefined;
    try {
      let liveFeedCalls = 0;
      let abortedUpstreamSignals = 0;
      let releaseHolder!: () => void;
      const cfgM15 = makeTestConfig(path.join(tmpDir, "m15"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false });
      cfgM15.rss.maxConcurrentUpstream = 1; // 1 slot so we deterministically test semaphore queuing
      appM15 = createApp(cfgM15, {
        logger: noopLogger,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
        fetchFn: async (input, init) => {
          const u = input.toString();
          if (u.includes("UULF_HOLDER")) {
            await new Promise<void>((resolve) => { releaseHolder = resolve; });
            return new Response("<feed>holder</feed>", { status: 200 });
          }
          if (u.includes("UULF_CANCELLED")) {
            abortedUpstreamSignals++;
            return new Response("<feed>should-not-run</feed>", { status: 200 });
          }
          if (u.includes("UULF_SHARED")) {
            await new Promise((r) => setTimeout(r, 25));
            if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            liveFeedCalls++;
            return new Response("<feed>shared</feed>", { status: 200 });
          }
          return new Response("<feed>live</feed>", { status: 200 });
        },
      });

      const holderReq = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_HOLDER1"));
      await new Promise((r) => setTimeout(r, 15));
      const cancelCtrl = new AbortController();
      const queuedCancelledReq = appM15.fetch(
        new Request("http://127.0.0.1:8787/feed/playlist/UULF_CANCELLED1", { signal: cancelCtrl.signal }),
      );
      await new Promise((r) => setTimeout(r, 10));
      cancelCtrl.abort();
      expect((await queuedCancelledReq).status).toBe(499);

      releaseHolder();
      expect((await holderReq).status).toBe(200);
      await new Promise((r) => setTimeout(r, 15));
      expect(abortedUpstreamSignals).toBe(0);
    } finally {
      appM15?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("after a feed request was aborted while another request held the only upstream slot, of two callers of the same feed the one that aborts gets 499 and the other gets 200 from one completed upstream fetch", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-feed-shared-abort-"));
    let appM15: ReturnType<typeof createApp> | undefined;
    try {
      let liveFeedCalls = 0;
      let sharedFeedCalls = 0;
      let sharedFetchStarted!: () => void;
      const sharedFetchStartedP = new Promise<void>((r) => { sharedFetchStarted = r; });
      let abortedUpstreamSignals = 0;
      let releaseHolder!: () => void;
      const cfgM15 = makeTestConfig(path.join(tmpDir, "m15"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false });
      cfgM15.rss.maxConcurrentUpstream = 1; // 1 slot so we deterministically test semaphore queuing
      appM15 = createApp(cfgM15, {
        logger: noopLogger,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
        fetchFn: async (input, init) => {
          const u = input.toString();
          if (u.includes("UULF_HOLDER")) {
            await new Promise<void>((resolve) => { releaseHolder = resolve; });
            return new Response("<feed>holder</feed>", { status: 200 });
          }
          if (u.includes("UULF_CANCELLED")) {
            abortedUpstreamSignals++;
            return new Response("<feed>should-not-run</feed>", { status: 200 });
          }
          if (u.includes("UULF_SHARED")) {
            sharedFeedCalls++;
            sharedFetchStarted();
            await new Promise((r) => setTimeout(r, 25));
            if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
            liveFeedCalls++;
            return new Response("<feed>shared</feed>", { status: 200 });
          }
          return new Response("<feed>live</feed>", { status: 200 });
        },
      });

      // A queued request aborted first, as in the test above: if its queue entry kept the only slot,
      // the shared request below would never start.
      const holderReq = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_HOLDER1"));
      await new Promise((r) => setTimeout(r, 15));
      const cancelCtrl = new AbortController();
      const queuedCancelledReq = appM15.fetch(
        new Request("http://127.0.0.1:8787/feed/playlist/UULF_CANCELLED1", { signal: cancelCtrl.signal }),
      );
      await new Promise((r) => setTimeout(r, 10));
      cancelCtrl.abort();
      await queuedCancelledReq;
      releaseHolder();
      await holderReq;
      await new Promise((r) => setTimeout(r, 15));

      const c1 = new AbortController();
      const s1 = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_SHARED1", { signal: c1.signal }));
      const s2 = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_SHARED1"));
      // Abort while the upstream fetch runs, so that a fetch not shared with s2 would be one s1 loses.
      await sharedFetchStartedP;
      c1.abort();
      expect((await s1).status).toBe(499);
      expect((await s2).status).toBe(200);
      expect(liveFeedCalls).toBe(1);
      // Started calls too, so an aborted first call and a second one that completes cannot pass as one.
      expect(sharedFeedCalls).toBe(1);
    } finally {
      appM15?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
