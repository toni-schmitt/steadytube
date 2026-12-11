import { describe, expect, jest, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { FeedFamilyHistory } from "../src/routes/feed-families.ts";
import { createApp } from "../src/server.ts";
import {
  makeMockInnertube,
  makeTestConfig,
  ROUTER_CONFIG_OVERRIDES,
  ROUTER_INNERTUBE_OPTIONS,
} from "./helpers/app.ts";

describe("RSS feed proxy", () => {
  test("RSS feed proxy deduplicates concurrent burst requests and preserves 404s", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-"));
    try {
      let upstreamCalls = 0;
      const mockFetch = async (input: string | URL | Request) => {
        const u = input.toString();
        upstreamCalls++;
        await new Promise((r) => setTimeout(r, 15));
        if (u.includes("UULF_MISSING")) {
          return new Response("Not Found", { status: 404 });
        }
        return new Response("<feed><title>Test</title></feed>", {
          status: 200,
          headers: { "Content-Type": "application/atom+xml; charset=utf-8" },
        });
      };

      const app = createApp(makeTestConfig(tmpDir, ROUTER_CONFIG_OVERRIDES), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      // Fire 20 simultaneous requests for the same playlist feed -> single-flight = 1 upstream call!
      const burst = await Promise.all(
        Array.from({ length: 20 }, () =>
          app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF1234567890")),
        ),
      );
      expect(burst.every((r) => r.status === 200)).toBe(true);
      expect(upstreamCalls).toBe(1);

      // 404 preserved for FreeTube channel validation
      const missing = await app.fetch(
        new Request("http://127.0.0.1:8787/feed/playlist/UULF_MISSING"),
      );
      expect(missing.status).toBe(404);

      // Invalid thumbnail paths / traversal rejected
      const badThumb = await app.fetch(
        new Request("http://127.0.0.1:8787/vi/bad_id/evil.exe"),
      );
      expect(badThumb.status).toBe(400);
      const traversalThumb = await app.fetch(
        new Request("http://127.0.0.1:8787/vi/../../etc/passwd"),
      );
      expect(traversalThumb.status).toBe(404);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("RSS refresh prefetches the feeds the previous refresh of the same family asked for", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-prefetch-"));
    const t0 = Date.now();
    try {
      const upstream: string[] = [];
      const mockFetch = async (input: string | URL | Request) => {
        upstream.push(new URL(input.toString()).searchParams.get("playlist_id")!);
        await new Promise((r) => setTimeout(r, 15));
        return new Response("<feed/>", { status: 200 });
      };
      const app = createApp(makeTestConfig(tmpDir, ROUTER_CONFIG_OVERRIDES), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const get = (id: string) => app.fetch(new Request(`http://127.0.0.1:8787/feed/playlist/${id}`));
      const ids = ["UULFaaaaaaaaaa", "UULFbbbbbbbbbb", "UULFcccccccccc"];

      setSystemTime(new Date(t0));
      for (const id of ids) await get(id);
      expect(upstream).toEqual(ids);

      // Next refresh after the 5 min cache expired: the first request fetches the rest too.
      setSystemTime(new Date(t0 + 10 * 60_000));
      expect((await get(ids[0]!)).status).toBe(200);
      expect(upstream.slice(3).sort()).toEqual(ids);
      for (const id of ids.slice(1)) expect((await get(id)).status).toBe(200);
      expect(upstream.length).toBe(6);

      // Shorts feeds are their own family: they don't drag in the videos feeds.
      await get("UUSHaaaaaaaaaa");
      expect(upstream.slice(6)).toEqual(["UUSHaaaaaaaaaa"]);

      app.stop();
    } finally {
      setSystemTime();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("RSS refresh prefetch of more feeds than the semaphore queue holds leaves room for FreeTube's requests", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-prefetch-bound-"));
    const t0 = Date.now();
    try {
      let upstreamCalls = 0;
      const mockFetch = async () => {
        upstreamCalls++;
        await new Promise((r) => setTimeout(r, 1));
        return new Response("<feed/>", { status: 200 });
      };
      const app = createApp(makeTestConfig(tmpDir, ROUTER_CONFIG_OVERRIDES), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const get = (id: string) => app.fetch(new Request(`http://127.0.0.1:8787/feed/playlist/${id}`));
      // More than the feed semaphore's 256-entry queue.
      const ids = Array.from({ length: 300 }, (_, i) => `UULF${String(i).padStart(10, "0")}`);

      setSystemTime(new Date(t0));
      for (const id of ids) await get(id);

      setSystemTime(new Date(t0 + 10 * 60_000));
      const first = get(ids[0]!);
      expect((await get("UULFnotprefetched")).status).toBe(200);
      expect((await first).status).toBe(200);
      for (const id of ids) expect((await get(id)).status).toBe(200);
      // Each remembered feed fetched once per refresh, plus the new one.
      expect(upstreamCalls).toBe(2 * ids.length + 1);

      app.stop();
    } finally {
      setSystemTime();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("RSS playlist 404 starts the channel feed FreeTube falls back to", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-fallback-"));
    try {
      const upstream: string[] = [];
      const mockFetch = async (input: string | URL | Request) => {
        const params = new URL(input.toString()).searchParams;
        upstream.push(params.get("playlist_id") ?? `channel:${params.get("channel_id")}`);
        await new Promise((r) => setTimeout(r, 15));
        return params.has("playlist_id")
          ? new Response("Not Found", { status: 404 })
          : new Response("<feed/>", { status: 200 });
      };
      const app = createApp(makeTestConfig(tmpDir, ROUTER_CONFIG_OVERRIDES), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const suffix = "3gFi4JOZbdF0xvwTZKs9hA";

      const playlist = await app.fetch(new Request(`http://127.0.0.1:8787/feed/playlist/UULF${suffix}`));
      expect(playlist.status).toBe(404);
      expect(upstream).toEqual([`UULF${suffix}`, `channel:UC${suffix}`]);

      const channel = await app.fetch(new Request(`http://127.0.0.1:8787/feed/channel/UC${suffix}`));
      expect(channel.status).toBe(200);
      expect(upstream.length).toBe(2);

      // Not a channel playlist: no fallback guess.
      await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/PLabcdefghijklmnop"));
      expect(upstream.slice(2)).toEqual(["PLabcdefghijklmnop"]);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("RSS feed families persistence coordinates with cache lock, merges on write, and writes mode 0600", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-lock-"));
    try {
      const makeApp = () =>
        createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
          logger: noopLogger,
          fetchFn: async () => new Response("<feed/>", { status: 200 }),
          fetchRawFn: async () => new Response("", { status: 404 }),
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo() { throw new Error("unused"); },
            async downloadFormat() { throw new Error("unused"); },
          },
        });

      const primary = makeApp();
      const standby = makeApp();
      expect(primary.ephemeralStore.hasExclusiveLock()).toBe(true);
      expect(standby.ephemeralStore.hasExclusiveLock()).toBe(false);

      expect((await primary.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULFprimary001"))).status).toBe(200);
      expect((await standby.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULFstandby001"))).status).toBe(200);

      // Primary stops and writes rss-families.json with 0600 permissions.
      primary.stop();
      const familiesPath = path.join(tmpDir, "rss-families.json");
      expect(fs.existsSync(familiesPath)).toBe(true);
      expect(fs.statSync(familiesPath).mode & 0o777).toBe(0o600);

      // Standby without lock must NOT overwrite primary's saved feed history on shutdown.
      standby.stop();
      const afterStandby = JSON.parse(fs.readFileSync(familiesPath, "utf8")) as {
        families: Record<string, Array<{ id: string }>>;
      };
      expect((afterStandby.families["UULF"] ?? []).map((e) => e.id)).toEqual(["UULFprimary001"]);

      // A new owner merges with existing disk entries rather than dropping prior history.
      const nextOwner = makeApp();
      expect(nextOwner.ephemeralStore.hasExclusiveLock()).toBe(true);
      // Simulate an entry added to disk before nextOwner flushes (e.g. takeover reconciliation).
      const onDisk = JSON.parse(fs.readFileSync(familiesPath, "utf8")) as {
        version: 1;
        families: Record<string, Array<{ id: string; requestedAt: number; slowMs?: number }>>;
      };
      onDisk.families["UULF"]!.push({ id: "UULFdiskmerge1", requestedAt: Date.now(), slowMs: 2100 });
      fs.writeFileSync(familiesPath, JSON.stringify(onDisk), { mode: 0o600 });

      expect((await nextOwner.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULFnextown001"))).status).toBe(200);
      nextOwner.stop();

      const merged = JSON.parse(fs.readFileSync(familiesPath, "utf8")) as {
        families: Record<string, Array<{ id: string; slowMs?: number }>>;
      };
      const mergedIds = (merged.families["UULF"] ?? []).map((e) => e.id);
      expect(mergedIds).toContain("UULFprimary001");
      expect(mergedIds).toContain("UULFdiskmerge1");
      expect(mergedIds).toContain("UULFnextown001");
      expect(merged.families["UULF"]?.find((e) => e.id === "UULFdiskmerge1")?.slowMs).toBe(2100);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("RSS feed families keep a failed write pending so the next flush retries it", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-retry-"));
    jest.useFakeTimers();
    try {
      const debugMessages: string[] = [];
      const logger = { ...noopLogger, debug: (msg: string) => { debugMessages.push(msg); } };
      const history = new FeedFamilyHistory(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), logger, true, () => true);
      history.prefetchFeedFamily("playlist", "UULFretry0001");

      // A directory at the target path makes the rename fail, so the debounced flush cannot write.
      const familiesPath = path.join(tmpDir, "rss-families.json");
      fs.mkdirSync(familiesPath);
      jest.runOnlyPendingTimers();
      expect(debugMessages).toContain("Failed to persist RSS feed families");

      // The flush at shutdown writes the feed that the failed flush could not.
      fs.rmdirSync(familiesPath);
      history.stop();
      const saved = JSON.parse(fs.readFileSync(familiesPath, "utf8")) as {
        families: Record<string, Array<{ id: string }>>;
      };
      expect((saved.families["UULF"] ?? []).map((e) => e.id)).toEqual(["UULFretry0001"]);
    } finally {
      jest.useRealTimers();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("RSS prefetch prioritizes known-slow feeds first and persists feed families across restarts", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-persist-"));
    let now = Date.now();
    try {
      const ids = [
        "UULFaaaaaaaaaa",
        "UULFbbbbbbbbbb",
        "UULFcccccccccc",
        "UULFdddddddddd",
        "UULFslowfeed99",
      ];
      const upstream: string[] = [];
      let simulateSlow = true;

      const makeMockFetch = () => async (input: string | URL | Request) => {
        const id = new URL(input.toString()).searchParams.get("playlist_id")!;
        upstream.push(id);
        if (simulateSlow && id === "UULFslowfeed99") {
          // Advance fake clock inside fetch so the feed records a 3.2 s upstream duration immediately.
          now += 3200;
          setSystemTime(new Date(now));
        } else {
          now += 20;
          setSystemTime(new Date(now));
        }
        return new Response("<feed/>", { status: 200 });
      };

      const makeApp = () => {
        const cfg = makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false });
        cfg.rss.maxConcurrentUpstream = 4; // maxPromotedSlow = 1
        return createApp(cfg, {
          logger: noopLogger,
          fetchFn: makeMockFetch(),
          fetchRawFn: makeMockFetch(),
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo() { throw new Error("unused"); },
            async downloadFormat() { throw new Error("unused"); },
          },
        });
      };

      // First run: learn all 5 feeds (with UULFslowfeed99 last and slow), then stop to persist to cacheDir.
      setSystemTime(new Date(now));
      const app1 = makeApp();
      for (const id of ids) {
        expect((await app1.fetch(new Request(`http://127.0.0.1:8787/feed/playlist/${id}`))).status).toBe(200);
      }
      expect(upstream).toEqual(ids);
      app1.stop();
      expect(fs.existsSync(path.join(tmpDir, "rss-families.json"))).toBe(true);

      // Second run (simulated daemon restart): EphemeralStore ignores rss-families.json,
      // and the VERY FIRST refresh immediately prefetches UULFslowfeed99 FIRST, followed by b, c, d in order!
      simulateSlow = false;
      upstream.length = 0;
      now += 10 * 60_000;
      setSystemTime(new Date(now));
      const app2 = makeApp();
      expect(app2.ephemeralStore.getStats().fileCount).toBe(0);

      expect((await app2.fetch(new Request(`http://127.0.0.1:8787/feed/playlist/${ids[0]}`))).status).toBe(200);
      // Wait briefly for prefetch workers to dispatch all remembered feeds
      for (let i = 0; i < 20 && upstream.length < ids.length; i++) {
        await new Promise((r) => setTimeout(r, 5));
      }
      expect(upstream).toEqual([
        "UULFaaaaaaaaaa", // Triggering request started first
        "UULFslowfeed99", // Known-slow feed promoted to front of prefetch queue
        "UULFbbbbbbbbbb",
        "UULFcccccccccc",
        "UULFdddddddddd",
      ]);

      app2.stop();
    } finally {
      setSystemTime();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a channel feed's GET and HEAD answers carry the upstream feed's UTF-8 byte length as Content-Length", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-feed-content-length-"));
    let appR5Browse: ReturnType<typeof createApp> | undefined;
    try {
      const makeVid = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Author", id: "UC1111111111111111111111" },
        duration: { seconds: 60 },
        view_count: { text: "100 views" },
        published: { text: "1 day ago" },
      });

      let sGen = 0;
      let errGen1ContStarted!: () => void;
      const errGen1ContStartedP = new Promise<void>((r) => { errGen1ContStarted = r; });
      let rejectGen1Cont!: (err: Error) => void;

      appR5Browse = createApp(makeTestConfig(path.join(tmpDir, "r5-browse"), { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        fetchFn: async () => new Response("<feed>héllo</feed>", { status: 200, headers: { "Content-Type": "application/atom+xml" } }),
        innertube: {
          async getClient() {
            return {
              async getComments(vid: string) {
                return {
                  header: { count: "2" },
                  contents: [
                    {
                      comment: {
                        comment_id: `c_${vid}_1`,
                        author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                        content: { text: `Comment on ${vid}` },
                        published_time: "1 day ago",
                        like_count: "1",
                      },
                      has_replies: false,
                    },
                  ],
                  has_continuation: true,
                  async getContinuation() {
                    return {
                      header: { count: "2" },
                      contents: [
                        {
                          comment: {
                            comment_id: `c_${vid}_2`,
                            author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                            content: { text: `Page 2 on ${vid}` },
                            published_time: "1 day ago",
                            like_count: "2",
                          },
                          has_replies: false,
                        },
                      ],
                      has_continuation: false,
                    };
                  },
                };
              },
              async search() {
                const g = ++sGen;
                return {
                  results: [makeVid(`gen${g}_page1`, `G${g} P1`)],
                  has_continuation: true,
                  async getContinuation() {
                    if (g === 1) {
                      errGen1ContStarted();
                      await new Promise<void>((_, reject) => { rejectGen1Cont = reject; });
                    }
                    return {
                      results: [makeVid(`gen${g}_page2`, `G${g} P2`)],
                      has_continuation: false,
                    };
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });

      const feedGet = await appR5Browse.fetch(
        new Request("http://127.0.0.1:8787/feed/channel/UC1234567890123456789012"),
      );
      expect(feedGet.status).toBe(200);
      expect(feedGet.headers.get("content-length")).toBe(String(Buffer.byteLength("<feed>héllo</feed>", "utf8")));
      const feedHead = await appR5Browse.fetch(
        new Request("http://127.0.0.1:8787/feed/channel/UC1234567890123456789012", { method: "HEAD" }),
      );
      expect(feedHead.status).toBe(200);
      expect(feedHead.headers.get("content-length")).toBe(String(Buffer.byteLength("<feed>héllo</feed>", "utf8")));
    } finally {
      appR5Browse?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
