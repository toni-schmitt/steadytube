import { describe, expect, jest, setSystemTime, test } from "bun:test";
import { Parser, YT } from "youtubei.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../src/config.ts";
import { noopLogger } from "../src/logger.ts";
import {
  createGuardedInnertubeFetch,
  type AnonymousInnertubeProvider,
} from "../src/innertube/client.ts";
import { extractInnertubeMembersOnlyReason } from "../src/media/video-resolver.ts";
import { createYtDlpRunner, YtDlpError, type YtDlpRunner, type YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { FeedFamilyHistory } from "../src/routes/feed-families.ts";
import { createApp } from "../src/server.ts";

function makeMp4StreamBytes(): Uint8Array<ArrayBuffer> {
  const makeBox = (type: string, payloadLen: number, fillByte: number) => {
    const b = new Uint8Array(8 + payloadLen);
    new DataView(b.buffer).setUint32(0, b.byteLength, false);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.fill(fillByte, 8);
    return b;
  };
  const ftyp = makeBox("ftyp", 16, 1); // 24 bytes (0..23)
  const moov = makeBox("moov", 200, 2); // 208 bytes (24..231)
  const sidx = makeBox("sidx", 64, 3); // 72 bytes (232..303)
  const mdat = makeBox("mdat", 700, 4); // 708 bytes (304..1011)
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength + sidx.byteLength + mdat.byteLength);
  let off = 0;
  for (const part of [ftyp, moov, sidx, mdat]) {
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}

function makeTestConfig(cacheDir: string, authEnabled = true): AppConfig {
  return {
    host: "127.0.0.1",
    port: 8787,
    allowRemoteBind: false,
    logLevel: "error",
    configPath: "/tmp/test-config.json",
    cacheDir,
    logDir: "/tmp/test-logs",
    binaries: { ytDlp: "yt-dlp", deno: "deno", ffmpeg: null },
    playback: {
      videoCacheTtlSec: 1800,
      ytDlpTimeoutMs: 10_000,
      streamStallTimeoutMs: 5_000,
      bgutilPotUrl: "http://127.0.0.1:4416",
      enableBgutilPot: false,
      authFallback: {
        enabled: authEnabled,
        cookiesFromBrowser: "firefox",
        firefoxProfile: authEnabled ? "yt-fallback" : "",
      },
      ephemeralBuffer: {
        enabled: true,
        maxCacheBytes: 50 * 1024 * 1024,
        ttlSeconds: 3600,
        maxFormatHeight: 1080,
      },
    },
    rss: {
      cacheTtlSec: 300,
      negativeCacheTtlSec: 60,
      maxConcurrentUpstream: 4,
    },
    thumbnails: {
      cacheTtlSec: 1800,
      maxEntries: 100,
      maxEntryBytes: 1024 * 1024,
    },
  };
}

function makeMockInnertube(): AnonymousInnertubeProvider {
  const fakeClient = {
    async getInfo() {
      return {
        streaming_data: {
          adaptive_formats: [
            {
              itag: 137,
              init_range: { start: 0, end: 231 },
              index_range: { start: 232, end: 303 },
            },
            {
              itag: 140,
              init_range: { start: 0, end: 231 },
              index_range: { start: 232, end: 303 },
            },
          ],
        },
        secondary_info: {
          owner: {
            author: {
              thumbnails: [{ url: "https://yt3.ggpht.com/chan=s88", width: 88, height: 88 }],
            },
            subscriber_count: { text: "1.5M subscribers" },
          },
        },
        basic_info: { category: "Education", is_family_safe: true },
        watch_next_feed: [],
        storyboards: null,
        captions: null,
      };
    },
    async getSearchSuggestions(q: string) {
      return [`${q} tutorial`, `${q} live`];
    },
    async search(q: string) {
      return {
        results: [
          {
            type: "Video",
            id: "dQw4w9WgXcQ",
            title: { text: `Result for ${q}` },
            author: { name: "Test Channel", id: "UC1234567890123456789012" },
            duration: { seconds: 212 },
            view_count: { text: "10K views" },
            published: { text: "2 days ago" },
          },
        ],
        has_continuation: false,
      };
    },
    async resolveURL() {
      return { payload: { browseId: "UC1234567890123456789012" } };
    },
  };
  return {
    async getClient() {
      return fakeClient as any;
    },
    reset() {},
  } as unknown as AnonymousInnertubeProvider;
}

describe("Router, 3-Tier Escalation, and Media Proxies", () => {
  test("handles trailing slashes across stats, search, suggestions, and resolveurl", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-router-"));
    try {
      const dummyYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo() { throw new Error("unused"); },
        async downloadFormat() { throw new Error("unused"); },
      };
      const app = createApp(makeTestConfig(tmpDir), {
        logger: noopLogger,
        ytDlp: dummyYtDlp,
        innertube: makeMockInnertube(),
      });

      const statsRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/stats/"));
      expect(statsRes.status).toBe(200);
      const statsJson = (await statsRes.json()) as any;
      expect(statsJson.software.name).toBe("steadytube");

      const sugRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search/suggestions/?q=bun"),
      );
      expect(sugRes.status).toBe(200);
      expect((await sugRes.json()) as any).toEqual({
        query: "bun",
        suggestions: ["bun tutorial", "bun live"],
      });

      const searchRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search/?q=bun&page=1"),
      );
      expect(searchRes.status).toBe(200);
      const items = (await searchRes.json()) as any[];
      expect(items.length).toBe(1);
      expect(items[0].videoId).toBe("dQw4w9WgXcQ");

      const resolveRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/resolveurl/?url=https://youtube.com/@test"),
      );
      expect(resolveRes.status).toBe(200);
      expect((await resolveRes.json()) as any).toEqual({
        pageType: "WEB_PAGE_TYPE_CHANNEL",
        ucid: "UC1234567890123456789012",
      });

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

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

      const app = createApp(makeTestConfig(tmpDir), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(),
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
      const app = createApp(makeTestConfig(tmpDir), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(),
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
      const app = createApp(makeTestConfig(tmpDir), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(),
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
      const app = createApp(makeTestConfig(tmpDir), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(),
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

  test("RSS feed hedges slow/stalled attempts on a fresh connection + alternate IPv4 and aborts the loser", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-hedge-"));
    try {
      const calls: Array<{
        id: string;
        freshConnection?: boolean;
        alternateIpv4?: boolean;
        signal?: AbortSignal | null;
      }> = [];
      const callCountById = new Map<string, number>();
      let activeUpstream = 0;
      let peakActiveUpstream = 0;

      const waitAbort = (signal?: AbortSignal | null) =>
        new Promise<never>((_, reject) => {
          if (signal?.aborted) {
            reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
            return;
          }
          signal?.addEventListener(
            "abort",
            () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });

      const mockFetch = async (input: string | URL | Request, init?: any) => {
        const id = new URL(input.toString()).searchParams.get("playlist_id")!;
        const n = (callCountById.get(id) ?? 0) + 1;
        callCountById.set(id, n);
        calls.push({
          id,
          freshConnection: init?.freshConnection,
          alternateIpv4: init?.alternateIpv4,
          signal: init?.signal,
        });
        activeUpstream++;
        peakActiveUpstream = Math.max(peakActiveUpstream, activeUpstream);
        try {
          if (id === "UULF_STALLED01") {
            if (n === 1) await waitAbort(init?.signal);
            return new Response("<feed>hedged-ok</feed>", { status: 200 });
          }

          if (id === "UULF_SLOWOK001") {
            if (n === 1) {
              await new Promise((r) => setTimeout(r, 70));
              return new Response("<feed>primary-ok</feed>", { status: 200 });
            }
            await waitAbort(init?.signal);
          }

          if (id === "UULF_FAST50301") {
            if (n === 1) return new Response("Service Unavailable", { status: 503 });
            return new Response("<feed>retried-ok</feed>", { status: 200 });
          }

          if (id === "UULF_SOCKETERR") {
            if (n === 1) throw new Error("ECONNREFUSED");
            return new Response("<feed>socket-retried-ok</feed>", { status: 200 });
          }

          if (id === "UULF_BOTH50301") {
            await new Promise((r) => setTimeout(r, 60));
            return new Response("maintenance window", { status: 503 });
          }

          if (id === "UULF_RACE42901") {
            if (n === 1) {
              await new Promise((r) => setTimeout(r, 80));
              if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
              return new Response("<feed>primary-beat-429</feed>", { status: 200 });
            }
            return new Response("Too Many Requests", { status: 429 });
          }

          if (id === "UULF_RACE40401") {
            if (n === 1) {
              await new Promise((r) => setTimeout(r, 80));
              if (init?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
              return new Response("<feed>primary-beat-404</feed>", { status: 200 });
            }
            return new Response("Not Found", { status: 404 });
          }

          if (id === "UULF_ABORT0001") {
            await waitAbort(init?.signal);
          }

          return new Response("<feed>follow-up-ok</feed>", { status: 200 });
        } finally {
          activeUpstream--;
        }
      };

      const cfg = makeTestConfig(tmpDir, false);
      // Concurrency 2 gives 1 primary permit + 1 spare permit for hedging without exceeding the cap.
      cfg.rss.maxConcurrentUpstream = 2;
      const app = createApp(cfg, {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
        mediaProxyOptions: {
          feedHedgeDelayMs: 35,
          feedAttemptTimeoutMs: 5_000,
          feedRetryBackoffMs: 10,
          persistFeedFamilies: false,
        },
      });

      // 1) Stalled primary is rescued by hedge on freshConnection + alternateIpv4, and stalled primary is aborted
      const t0 = Date.now();
      const stalledRes = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_STALLED01"));
      expect(stalledRes.status).toBe(200);
      expect(await stalledRes.text()).toBe("<feed>hedged-ok</feed>");
      expect(Date.now() - t0).toBeLessThan(1500);
      const stalledCalls = calls.filter((c) => c.id === "UULF_STALLED01");
      expect(stalledCalls.length).toBe(2);
      expect(stalledCalls[0]!.freshConnection).toBe(false);
      expect(stalledCalls[0]!.alternateIpv4).toBe(false);
      expect(stalledCalls[0]!.signal?.aborted).toBe(true);
      expect(stalledCalls[1]!.freshConnection).toBe(true);
      expect(stalledCalls[1]!.alternateIpv4).toBe(true);

      // 2) Legitimately slow primary still wins after hedge fires, and hedge is aborted cleanly
      const slowRes = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_SLOWOK001"));
      expect(slowRes.status).toBe(200);
      expect(await slowRes.text()).toBe("<feed>primary-ok</feed>");
      const slowCalls = calls.filter((c) => c.id === "UULF_SLOWOK001");
      expect(slowCalls.length).toBe(2);
      expect(slowCalls[1]!.signal?.aborted).toBe(true);

      // 3) Fast 503 retries on freshConnection + alternateIpv4 (HTTP 5xx did not rotate sticky IPv4)
      const fast503Res = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_FAST50301"));
      expect(fast503Res.status).toBe(200);
      expect(await fast503Res.text()).toBe("<feed>retried-ok</feed>");
      const fast503Calls = calls.filter((c) => c.id === "UULF_FAST50301");
      expect(fast503Calls.length).toBe(2);
      expect(fast503Calls[1]!.freshConnection).toBe(true);
      expect(fast503Calls[1]!.alternateIpv4).toBe(true);

      // 4) Fast socket error retries on freshConnection with alternateIpv4: false (ipv4Fetch already rotated A -> B)
      const sockErrRes = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_SOCKETERR"));
      expect(sockErrRes.status).toBe(200);
      expect(await sockErrRes.text()).toBe("<feed>socket-retried-ok</feed>");
      const sockErrCalls = calls.filter((c) => c.id === "UULF_SOCKETERR");
      expect(sockErrCalls.length).toBe(2);
      expect(sockErrCalls[1]!.freshConnection).toBe(true);
      expect(sockErrCalls[1]!.alternateIpv4).toBe(false);

      // 5) Both hedged attempts failing with 503 preserves the error body and leaks zero semaphore slots
      const both503Res = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_BOTH50301"));
      expect(both503Res.status).toBe(503);
      expect(await both503Res.text()).toBe("maintenance window");
      expect(calls.filter((c) => c.id === "UULF_BOTH50301").length).toBe(2);
      const followUpRes = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_FOLLOWUP1"));
      expect(followUpRes.status).toBe(200);

      // 6) Competing 429 or 404 from a hedge must not cancel a primary returning 200 or poison negative cache
      const race429Res = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_RACE42901"));
      expect(race429Res.status).toBe(200);
      expect(await race429Res.text()).toBe("<feed>primary-beat-429</feed>");

      const race404Res = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_RACE40401"));
      expect(race404Res.status).toBe(200);
      expect(await race404Res.text()).toBe("<feed>primary-beat-404</feed>");
      const race404Cached = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_RACE40401"));
      expect(race404Cached.status).toBe(200);
      expect(calls.filter((c) => c.id === "UULF_RACE40401").length).toBe(2);

      // 7) Client abort before hedge delay cancels primary and never fires hedge
      const abortCtrl = new AbortController();
      const abortReq = app.fetch(
        new Request("http://127.0.0.1:8787/feed/playlist/UULF_ABORT0001", { signal: abortCtrl.signal }),
      );
      await new Promise((r) => setTimeout(r, 10));
      abortCtrl.abort();
      expect((await abortReq).status).toBe(499);
      await new Promise((r) => setTimeout(r, 50));
      const abortCalls = calls.filter((c) => c.id === "UULF_ABORT0001");
      expect(abortCalls.length).toBe(1);
      expect(abortCalls[0]!.signal?.aborted).toBe(true);

      expect(peakActiveUpstream).toBeLessThanOrEqual(2);
      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("RSS hedging respects maxConcurrentUpstream cap, rotates sticky IPv4 after 3 hedge wins, and records winning attempt latency", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-cap-"));
    try {
      // Part A: maxConcurrentUpstream = 1 never runs 2 simultaneous requests; retries sequentially after timeout
      {
        let active = 0;
        let peak = 0;
        let attempt = 0;
        const cap1Cfg = makeTestConfig(tmpDir, false);
        cap1Cfg.rss.maxConcurrentUpstream = 1;
        const app = createApp(cap1Cfg, {
          logger: noopLogger,
          fetchFn: async (_input, init) => {
            attempt++;
            active++;
            peak = Math.max(peak, active);
            try {
              if (attempt === 1) {
                await new Promise<void>((_, reject) => {
                  init?.signal?.addEventListener(
                    "abort",
                    () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
                    { once: true },
                  );
                });
              }
              return new Response("<feed>seq-retry-ok</feed>", { status: 200 });
            } finally {
              active--;
            }
          },
          fetchRawFn: async () => new Response("", { status: 404 }),
          innertube: makeMockInnertube(),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo() { throw new Error("unused"); },
            async downloadFormat() { throw new Error("unused"); },
          },
          mediaProxyOptions: {
            feedHedgeDelayMs: 20,
            feedAttemptTimeoutMs: 70,
            feedRetryBackoffMs: 10,
            persistFeedFamilies: false,
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_CAP1ONLY1"));
        expect(res.status).toBe(200);
        expect(await res.text()).toBe("<feed>seq-retry-ok</feed>");
        expect(peak).toBe(1);
        expect(attempt).toBe(2);
        app.stop();
      }

      // Part B: Saturated pool (8 slow feeds on 4 slots) never exceeds cap or launches hedges while all slots are busy
      {
        let active = 0;
        let peak = 0;
        let totalCalls = 0;
        const releaseBatch1: Array<() => void> = [];
        const releaseBatch2: Array<() => void> = [];
        const cap4Cfg = makeTestConfig(tmpDir, false);
        cap4Cfg.rss.maxConcurrentUpstream = 4;
        const app = createApp(cap4Cfg, {
          logger: noopLogger,
          fetchFn: async () => {
            const callNum = ++totalCalls;
            active++;
            peak = Math.max(peak, active);
            try {
              await new Promise<void>((resolve) => {
                if (callNum <= 4) releaseBatch1.push(resolve);
                else releaseBatch2.push(resolve);
              });
              return new Response("<feed>slow-batch</feed>", { status: 200 });
            } finally {
              active--;
            }
          },
          fetchRawFn: async () => new Response("", { status: 404 }),
          innertube: makeMockInnertube(),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo() { throw new Error("unused"); },
            async downloadFormat() { throw new Error("unused"); },
          },
          mediaProxyOptions: {
            feedHedgeDelayMs: 25,
            feedAttemptTimeoutMs: 5_000,
            feedRetryBackoffMs: 10,
            persistFeedFamilies: false,
          },
        });

        const pending = Array.from({ length: 8 }, (_, i) =>
          app.fetch(new Request(`http://127.0.0.1:8787/feed/playlist/UULF_SATURAT0${i}`)),
        );
        // Wait past feedHedgeDelayMs while batch 1 occupies all 4 slots and batch 2 is queued
        await new Promise((r) => setTimeout(r, 50));
        expect(totalCalls).toBe(4);
        expect(peak).toBe(4);
        for (const release of releaseBatch1) release();

        // Wait past feedHedgeDelayMs while batch 2 occupies all 4 slots (queue now empty, still no spare capacity)
        await new Promise((r) => setTimeout(r, 50));
        expect(totalCalls).toBe(8);
        expect(peak).toBe(4);
        for (const release of releaseBatch2) release();

        const responses = await Promise.all(pending);
        expect(responses.every((r) => r.status === 200)).toBe(true);
        expect(peak).toBeLessThanOrEqual(4);
        expect(totalCalls).toBe(8);
        app.stop();
      }

      // Part B2: When saturated at hedge delay, a stalled feed launches its hedge as soon as a slot frees up
      {
        let active = 0;
        let peak = 0;
        const counts = new Map<string, number>();
        const cap2Cfg = makeTestConfig(tmpDir, false);
        cap2Cfg.rss.maxConcurrentUpstream = 2;
        const app = createApp(cap2Cfg, {
          logger: noopLogger,
          fetchFn: async (input, init) => {
            const id = new URL(input.toString()).searchParams.get("playlist_id")!;
            const n = (counts.get(id) ?? 0) + 1;
            counts.set(id, n);
            active++;
            peak = Math.max(peak, active);
            try {
              if (id === "UULF_WAITSPARE") {
                if (n === 1) {
                  await new Promise<void>((_, reject) => {
                    init?.signal?.addEventListener(
                      "abort",
                      () => reject(init.signal?.reason ?? new DOMException("Aborted", "AbortError")),
                      { once: true },
                    );
                  });
                }
                return new Response("<feed>spare-hedge-ok</feed>", { status: 200 });
              }
              await new Promise((r) => setTimeout(r, 60));
              return new Response("<feed>blocker-ok</feed>", { status: 200 });
            } finally {
              active--;
            }
          },
          fetchRawFn: async () => new Response("", { status: 404 }),
          innertube: makeMockInnertube(),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo() { throw new Error("unused"); },
            async downloadFormat() { throw new Error("unused"); },
          },
          mediaProxyOptions: {
            feedHedgeDelayMs: 25,
            feedAttemptTimeoutMs: 5_000,
            feedRetryBackoffMs: 10,
            persistFeedFamilies: false,
          },
        });

        const t0 = Date.now();
        const [stalledRes, blockerRes] = await Promise.all([
          app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_WAITSPARE")),
          app.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_BLOCKER01")),
        ]);
        expect(stalledRes.status).toBe(200);
        expect(await stalledRes.text()).toBe("<feed>spare-hedge-ok</feed>");
        expect(blockerRes.status).toBe(200);
        expect(Date.now() - t0).toBeLessThan(1500);
        expect(peak).toBeLessThanOrEqual(2);
        expect(counts.get("UULF_WAITSPARE")).toBe(2);
        app.stop();
      }

      // Part C: 3 consecutive hedge wins abort the 3rd hung primary with TimeoutError (rotates sticky IPv4)
      // and record winning attempt latency (not the hedge wait) in rss-families.json
      {
        const primaryAbortNames: string[] = [];
        const counts = new Map<string, number>();
        const rotDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-rot-"));
        try {
          const cfg = makeTestConfig(rotDir, false);
          cfg.rss.maxConcurrentUpstream = 4;
          const app = createApp(cfg, {
            logger: noopLogger,
            fetchFn: async (input, init) => {
              const id = new URL(input.toString()).searchParams.get("playlist_id")!;
              const n = (counts.get(id) ?? 0) + 1;
              counts.set(id, n);
              if (n === 1) {
                await new Promise<void>((_, reject) => {
                  init?.signal?.addEventListener(
                    "abort",
                    () => {
                      const reason = init.signal?.reason;
                      primaryAbortNames.push(reason instanceof Error ? reason.name : "unknown");
                      reject(reason ?? new DOMException("Aborted", "AbortError"));
                    },
                    { once: true },
                  );
                });
              }
              return new Response("<feed>fast-hedge</feed>", { status: 200 });
            },
            fetchRawFn: async () => new Response("", { status: 404 }),
            innertube: makeMockInnertube(),
            ytDlp: {
              async isBgutilAvailable() { return false; },
              async extractVideoInfo() { throw new Error("unused"); },
              async downloadFormat() { throw new Error("unused"); },
            },
            mediaProxyOptions: {
              feedHedgeDelayMs: 30,
              feedAttemptTimeoutMs: 5_000,
              feedRetryBackoffMs: 10,
              persistFeedFamilies: true,
            },
          });

          for (const id of ["UULF_HEDGEWIN1", "UULF_HEDGEWIN2", "UULF_HEDGEWIN3"]) {
            const res = await app.fetch(new Request(`http://127.0.0.1:8787/feed/playlist/${id}`));
            expect(res.status).toBe(200);
          }
          expect(primaryAbortNames).toEqual(["AbortError", "AbortError", "TimeoutError"]);
          app.stop();

          const persisted = JSON.parse(
            fs.readFileSync(path.join(rotDir, "rss-families.json"), "utf8"),
          ) as { families: Record<string, Array<{ id: string; slowMs?: number }>> };
          for (const entry of persisted.families["UULF"] ?? []) {
            expect(entry.slowMs ?? 0).toBeLessThan(25);
          }
        } finally {
          fs.rmSync(rotDir, { recursive: true, force: true });
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("RSS feed families persistence coordinates with cache lock, merges on write, and writes mode 0600", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-rss-lock-"));
    try {
      const makeApp = () =>
        createApp(makeTestConfig(tmpDir, false), {
          logger: noopLogger,
          fetchFn: async () => new Response("<feed/>", { status: 200 }),
          fetchRawFn: async () => new Response("", { status: 404 }),
          innertube: makeMockInnertube(),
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
      const history = new FeedFamilyHistory(makeTestConfig(tmpDir, false), logger, true, () => true);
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
        const cfg = makeTestConfig(tmpDir, false);
        cfg.rss.maxConcurrentUpstream = 4; // maxPromotedSlow = 1
        return createApp(cfg, {
          logger: noopLogger,
          fetchFn: makeMockFetch(),
          fetchRawFn: makeMockFetch(),
          innertube: makeMockInnertube(),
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

  test("silently escalates Tier 1 -> Tier 2 on immediate bot-check and serves DASH + Range 206", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-tier2-"));
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const calls: boolean[] = [];

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          calls.push(useAuth);
          if (!useAuth) {
            throw new YtDlpError("Sign in to confirm you're not a bot", "bot_check", "bot", 1);
          }
          return {
            id: videoId,
            title: "Verified Tier 2 Video",
            description: "Hello world",
            duration: 120,
            channel: "Creator",
            channel_id: "UC1234567890123456789012",
            view_count: 5000,
            like_count: 100,
            timestamp: 1700000000,
            formats: [
              {
                format_id: "137",
                ext: "mp4",
                protocol: "https",
                container: "mp4_dash",
                vcodec: "avc1.640028",
                acodec: "none",
                width: 1920,
                height: 1080,
                fps: 30,
                tbr: 2500,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=120.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
              {
                format_id: "140",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                asr: 44100,
                audio_channels: 2,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=120.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      const mockFetchRaw = async (_input: string | URL | Request, init?: RequestInit) => {
        const range = new Headers(init?.headers).get("range");
        if (range === "bytes=0-231") {
          return new Response(mp4Bytes.slice(0, 232), {
            status: 206,
            headers: {
              "Content-Type": "video/mp4",
              "Content-Range": `bytes 0-231/${mp4Bytes.byteLength}`,
              "Content-Length": "232",
              "Accept-Ranges": "bytes",
            },
          });
        }
        return new Response(mp4Bytes, { status: 200 });
      };

      const app = createApp(makeTestConfig(tmpDir, true), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: makeMockInnertube(),
        fetchRawFn: mockFetchRaw,
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/dQw4w9WgXcQ?"));
      expect(vidRes.status).toBe(200);
      expect(vidRes.headers.get("x-steadytube-tier")).toBe("2");
      expect(calls).toEqual([false, true]); // Tier 1 tried first, silently escalated to Tier 2!

      const body = (await vidRes.json()) as any;
      expect(body.adaptiveFormats.length).toBe(2);
      expect(body.adaptiveFormats[0].init).toBe("0-231");
      expect(body.adaptiveFormats[0].index).toBe("232-303");
      expect(body.authorThumbnails.length).toBeGreaterThanOrEqual(4);

      // Stream init range through /videoplayback
      const playbackUrl = body.adaptiveFormats[0].url as string;
      expect(playbackUrl.startsWith("http://127.0.0.1:8787/videoplayback?")).toBe(true);
      const segRes = await app.fetch(
        new Request(playbackUrl, { headers: { Range: "bytes=0-231" } }),
      );
      expect(segRes.status).toBe(206);
      expect(segRes.headers.get("content-range")).toBe(`bytes 0-231/${mp4Bytes.byteLength}`);
      expect((await segRes.arrayBuffer()).byteLength).toBe(232);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("transparently recovers mid-playback 403 -> Tier 2 -> Tier 3 ephemeral disk buffer", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-midrec-"));
    try {
      const mp4Bytes = makeMp4StreamBytes();
      let downloadCalls = 0;

      const makeInfo = (tierTag: string): YtDlpVideoInfo => ({
        id: "abc123XYZ99",
        title: "Mid-Playback Recovery Test",
        duration: 60,
        channel: "Creator",
        channel_id: "UC1234567890123456789012",
        formats: [
          {
            format_id: "137",
            ext: "mp4",
            protocol: "https",
            container: "mp4_dash",
            vcodec: "avc1.640028",
            acodec: "none",
            width: 1920,
            height: 1080,
            fps: 30,
            tbr: 2000,
            filesize: mp4Bytes.byteLength,
            url: `https://rr1---${tierTag}.googlevideo.com/videoplayback?itag=137&dur=60.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
          },
        ],
      });

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(_id, { useAuth }) {
          return makeInfo(useAuth ? "tier2" : "tier1");
        },
        async downloadFormat(_id, _selector, outputPath) {
          downloadCalls++;
          fs.writeFileSync(outputPath, mp4Bytes);
          return outputPath;
        },
      };

      // Simulate upstream returning 403 on BOTH tier1 and tier2 direct URLs -> must escalate transparently to Tier 3 disk!
      const mockFetchRaw = async () => new Response("Forbidden", { status: 403 });

      const app = createApp(makeTestConfig(tmpDir, true), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: makeMockInnertube(),
        fetchRawFn: mockFetchRaw,
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(vidRes.status).toBe(200);
      const vidJson = (await vidRes.json()) as any;
      const playUrl = vidJson.adaptiveFormats[0].url as string;

      // Client requests byte range -> upstream 403 triggers Tier 2 -> upstream 403 triggers Tier 3 download -> 206 served!
      const rangeRes = await app.fetch(
        new Request(playUrl, { headers: { Range: "bytes=304-403" } }),
      );
      expect(rangeRes.status).toBe(206);
      expect(rangeRes.headers.get("x-steadytube-tier")).toBe("3-buffer");
      expect(rangeRes.headers.get("content-range")).toBe(`bytes 304-403/${mp4Bytes.byteLength}`);
      const bytes = new Uint8Array(await rangeRes.arrayBuffer());
      expect(bytes.byteLength).toBe(100);
      expect(bytes[8]).toBe(4); // mdat payload byte
      expect(downloadCalls).toBe(1);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("enforces loopback Host guard, Origin allowlist, videoId validation, and anonymous-only cold captions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-sec-"));
    try {
      let ytDlpExtractCalls = 0;
      const app = createApp(makeTestConfig(tmpDir, true), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() {
            ytDlpExtractCalls++;
            throw new Error("should not be called for cold captions");
          },
          async downloadFormat() {
            throw new Error("should not be called for cold captions");
          },
        },
      });

      // DNS rebinding Host header and non-loopback request URL host rejected
      const badHost = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/stats", {
          headers: { Host: "evil.example.com:8787" },
        }),
      );
      expect(badHost.status).toBe(403);
      const badUrlHost = await app.fetch(
        new Request("http://evil.example.com:8787/api/v1/stats"),
      );
      expect(badUrlHost.status).toBe(403);

      // Remote web origin rejected
      const badOrigin = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/stats", {
          headers: { Origin: "https://evil.example.com" },
        }),
      );
      expect(badOrigin.status).toBe(403);

      // Opaque Origin: null (sandboxed iframes / data: docs) rejected on GET and OPTIONS
      const nullOrigin = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/stats", {
          headers: { Origin: "null" },
        }),
      );
      expect(nullOrigin.status).toBe(403);
      expect(nullOrigin.headers.get("access-control-allow-origin")).toBeNull();
      const nullPreflight = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/stats", {
          method: "OPTIONS",
          headers: { Origin: "null" },
        }),
      );
      expect(nullPreflight.status).toBe(403);
      expect(nullPreflight.headers.get("access-control-allow-origin")).toBeNull();

      // FreeTube production (app://bundle), dev (localhost), and file:// origins allowed and echoed
      for (const allowed of ["app://bundle", "file://", "http://localhost:9080"]) {
        const res = await app.fetch(
          new Request("http://127.0.0.1:8787/api/v1/stats", {
            headers: { Origin: allowed },
          }),
        );
        expect(res.status).toBe(200);
        expect(res.headers.get("access-control-allow-origin")).toBe(allowed);
        expect(res.headers.get("vary")).toContain("Origin");
      }

      // Invalid video IDs rejected with 400
      const badVideo = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/bad!id"));
      expect(badVideo.status).toBe(400);
      const badPlayback = await app.fetch(
        new Request("http://127.0.0.1:8787/videoplayback?v=..%2F..%2Fetc&fid=137"),
      );
      expect(badPlayback.status).toBe(400);

      // Cold captions must stay anonymous and never invoke yt-dlp / Tier 2 cookies
      const capRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?lang=en"),
      );
      expect(capRes.status).toBe(404);
      expect(ytDlpExtractCalls).toBe(0);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serializes concurrent search and playlist pagination continuations without duplicate fetches", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-pag-"));
    try {
      const searchContCalls: number[] = [];
      const playlistContCalls: number[] = [];

      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const makeSearchPage = (pageNum: number): any => ({
        results: [makeVideoNode(`vid_page_${pageNum}`, `Page ${pageNum}`)],
        has_continuation: pageNum < 3,
        async getContinuation() {
          searchContCalls.push(pageNum + 1);
          await new Promise((r) => setTimeout(r, 25));
          return makeSearchPage(pageNum + 1);
        },
      });

      const makePlaylistFeed = (batchNum: number): any => {
        const items = Array.from({ length: 100 }, (_, i) =>
          makeVideoNode(`pl_${batchNum}_${i}`, `Item ${batchNum}-${i}`),
        );
        return {
          info: {
            title: { text: "Big Playlist" },
            author: { name: { text: "Author" }, id: "UC1234567890123456789012" },
            total_items: "200 videos",
          },
          items,
          has_continuation: batchNum < 2,
          async getContinuation() {
            playlistContCalls.push(batchNum + 1);
            await new Promise((r) => setTimeout(r, 25));
            return makePlaylistFeed(batchNum + 1);
          },
        };
      };

      const fakeInnertube = {
        async getClient() {
          return {
            async search() {
              return makeSearchPage(1);
            },
            async getPlaylist() {
              return makePlaylistFeed(1);
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      // Seed page 1, then request page 2 (twice concurrently) + page 3 concurrently
      const p1 = await (await app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=1"))).json() as any[];
      expect(p1[0].videoId).toBe("vid_page_1");

      const [r2a, r2b, r3] = await Promise.all([
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=2")),
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=2")),
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=3")),
      ]);
      expect(((await r2a.json()) as any[])[0].videoId).toBe("vid_page_2");
      expect(((await r2b.json()) as any[])[0].videoId).toBe("vid_page_2");
      expect(((await r3.json()) as any[])[0].videoId).toBe("vid_page_3");
      // Continuation for page 2 and page 3 must each have been called EXACTLY ONCE!
      expect(searchContCalls).toEqual([2, 3]);

      // Seed playlist page 1 (index=50 -> offset 0..99), then concurrently request index=150 (offset 100..199)
      const pl1 = await (await app.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLtest123?index=50"))).json() as any;
      expect(pl1.videos.length).toBe(100);

      const [pl2a, pl2b] = await Promise.all([
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLtest123?index=150")),
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLtest123?index=150")),
      ]);
      const pl2aJson = (await pl2a.json()) as any;
      const pl2bJson = (await pl2b.json()) as any;
      expect(pl2aJson.videos.length).toBe(100);
      expect(pl2aJson.videos[0].videoId).toBe("pl_2_0");
      expect(pl2bJson.videos[0].videoId).toBe("pl_2_0");
      expect(playlistContCalls).toEqual([2]);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("serializes concurrent channel search pagination and keeps its session generations consistent", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-chsearch-pag-"));
    // Every upstream fetch has an id `${q}_g${generation}_p${page}`. A test can hold a fetch by id
    // and later release or fail it; fetches nobody holds finish within a few microtasks.
    const holds = new Map<string, { id: string; started: Promise<void>; markStarted: () => void; done: Promise<void>; release: () => void; fail: (err: Error) => void }>();
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const fetches: string[] = [];
      const hold = (id: string) => {
        let markStarted!: () => void;
        let release!: () => void;
        let fail!: (err: Error) => void;
        const started = new Promise<void>((r) => { markStarted = r; });
        const done = new Promise<void>((res, rej) => { release = res; fail = rej; });
        const h = { id, started, markStarted, done, release, fail };
        holds.set(id, h);
        return h;
      };
      // Fails instead of hanging when the code under test never issues a fetch the test waits for, so the
      // finally block still releases every hold and stops the app.
      const waitStarted = async (h: { id: string; started: Promise<void> }) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const timeout = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`upstream fetch ${h.id} never started`)), 1000);
        });
        try {
          await Promise.race([h.started, timeout]);
        } finally {
          clearTimeout(timer);
        }
      };
      const upstreamFetch = async (id: string) => {
        fetches.push(id);
        const h = holds.get(id);
        if (!h) return;
        h.markStarted();
        await h.done;
      };
      const fetchesFor = (q: string) => fetches.filter((id) => id.startsWith(`${q}_`));
      // The mocks never use timers, so one macrotask turn lets every request run until it waits on a held fetch.
      const settle = () => new Promise((r) => setTimeout(r, 0));
      // Each request calls getClient() once on its way in and only awaits microtasks after that until it
      // reaches the session code, so an arrival counted after settle() is waiting on the held fetch.
      let clientCalls = 0;
      const countArrivals = () => {
        const before = clientCalls;
        return () => clientCalls - before;
      };

      const makeVideoNode = (id: string) => ({
        type: "Video",
        id,
        title: { text: id },
        author: { name: "Chan", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      // Three pages with one video each; "sparse" has four pages, of which pages 2 and 3 are empty.
      const lastPage = (q: string) => (q === "sparse" ? 4 : 3);
      const makeSearchFeed = (q: string, gen: number, pageNum: number): any => ({
        videos: q === "sparse" && (pageNum === 2 || pageNum === 3) ? [] : [makeVideoNode(`${q}_g${gen}_p${pageNum}`)],
        has_continuation: pageNum < lastPage(q),
        async getContinuation() {
          await upstreamFetch(`${q}_g${gen}_p${pageNum + 1}`);
          return makeSearchFeed(q, gen, pageNum + 1);
        },
      });

      const searchCalls = new Map<string, number>();
      const fakeInnertube = {
        async getClient() {
          clientCalls++;
          return {
            async getChannel() {
              return {
                metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                async search(q: string) {
                  const gen = (searchCalls.get(q) ?? 0) + 1;
                  searchCalls.set(q, gen);
                  await upstreamFetch(`${q}_g${gen}_p1`);
                  return makeSearchFeed(q, gen, 1);
                },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const chSearch = (q: string, page: number) =>
        app!.fetch(
          new Request(`http://127.0.0.1:8787/api/v1/channels/UC1234567890123456789012/search?q=${q}&page=${page}`),
        );
      const videoIds = async (res: Response | Promise<Response>) => {
        const settled = await res;
        expect(settled.status).toBe(200);
        return ((await settled.json()) as any[]).map((v) => v.videoId);
      };

      // 1) Two page=2 requests and a page=3 request share the page 2 continuation; page 2 answers
      //    without waiting for page 3, and every continuation is fetched once
      expect(await videoIds(chSearch("cats", 1))).toEqual(["cats_g1_p1"]);
      const catsP2 = hold("cats_g1_p2");
      const catsP3 = hold("cats_g1_p3");
      const catsArrivals = countArrivals();
      const [r2a, r2b, r3] = [chSearch("cats", 2), chSearch("cats", 2), chSearch("cats", 3)];
      await waitStarted(catsP2);
      await settle();
      expect(catsArrivals()).toBe(3);
      catsP2.release();
      await waitStarted(catsP3);
      await settle();
      expect(Bun.peek.status(r2a)).toBe("fulfilled");
      expect(Bun.peek.status(r2b)).toBe("fulfilled");
      expect(Bun.peek.status(r3)).toBe("pending");
      catsP3.release();
      expect(await videoIds(r2a)).toEqual(["cats_g1_p2"]);
      expect(await videoIds(r2b)).toEqual(["cats_g1_p2"]);
      expect(await videoIds(r3)).toEqual(["cats_g1_p3"]);
      expect(fetchesFor("cats")).toEqual(["cats_g1_p1", "cats_g1_p2", "cats_g1_p3"]);

      // 2) Cold concurrent page=2 requests share one initial search and one continuation
      const coldInit = hold("cold_g1_p1");
      const coldArrivals = countArrivals();
      const [c2a, c2b] = [chSearch("cold", 2), chSearch("cold", 2)];
      await waitStarted(coldInit);
      await settle();
      expect(coldArrivals()).toBe(2);
      coldInit.release();
      expect(await videoIds(c2a)).toEqual(["cold_g1_p2"]);
      expect(await videoIds(c2b)).toEqual(["cold_g1_p2"]);
      expect(fetchesFor("cold")).toEqual(["cold_g1_p1", "cold_g1_p2"]);

      // 3) A page=2 request that arrives during a page=1 refresh joins the refreshed generation
      expect(await videoIds(chSearch("refresh", 1))).toEqual(["refresh_g1_p1"]);
      const refreshInit = hold("refresh_g2_p1");
      const refreshReq = chSearch("refresh", 1);
      await waitStarted(refreshInit);
      const joinArrivals = countArrivals();
      const joinReq = chSearch("refresh", 2);
      await settle();
      expect(joinArrivals()).toBe(1);
      expect(Bun.peek.status(joinReq)).toBe("pending");
      refreshInit.release();
      expect(await videoIds(refreshReq)).toEqual(["refresh_g2_p1"]);
      expect(await videoIds(joinReq)).toEqual(["refresh_g2_p2"]);
      expect(fetchesFor("refresh")).toEqual(["refresh_g1_p1", "refresh_g2_p1", "refresh_g2_p2"]);

      // 4) A page=2 request that arrives during a failing page=1 refresh keeps the warm generation
      expect(await videoIds(chSearch("flaky", 1))).toEqual(["flaky_g1_p1"]);
      const flakyInit = hold("flaky_g2_p1");
      const failingRefreshReq = chSearch("flaky", 1);
      await waitStarted(flakyInit);
      const warmArrivals = countArrivals();
      const warmReq = chSearch("flaky", 2);
      await settle();
      expect(warmArrivals()).toBe(1);
      expect(Bun.peek.status(warmReq)).toBe("pending");
      flakyInit.fail(new Error("transient upstream 503"));
      expect((await failingRefreshReq).status).toBe(500);
      expect(await videoIds(warmReq)).toEqual(["flaky_g1_p2"]);
      expect(fetchesFor("flaky")).toEqual(["flaky_g1_p1", "flaky_g2_p1", "flaky_g1_p2"]);

      // 5) A refresh that starts while page 2 of the old generation is being fetched and finishes after it:
      //    the page=2 request switches after its last step, the page=3 request inside the loop
      expect(await videoIds(chSearch("late", 1))).toEqual(["late_g1_p1"]);
      const lateP2 = hold("late_g1_p2");
      const lateArrivals = countArrivals();
      const [lateA2, lateA3] = [chSearch("late", 2), chSearch("late", 3)];
      await waitStarted(lateP2);
      await settle();
      expect(lateArrivals()).toBe(2);
      const lateInit = hold("late_g2_p1");
      const lateRefreshReq = chSearch("late", 1);
      await waitStarted(lateInit);
      lateP2.release();
      await settle();
      expect(Bun.peek.status(lateA2)).toBe("pending");
      expect(Bun.peek.status(lateA3)).toBe("pending");
      lateInit.release();
      expect(await videoIds(lateRefreshReq)).toEqual(["late_g2_p1"]);
      expect(await videoIds(lateA2)).toEqual(["late_g2_p2"]);
      expect(await videoIds(lateA3)).toEqual(["late_g2_p3"]);
      expect(fetchesFor("late")).toEqual(["late_g1_p1", "late_g1_p2", "late_g2_p1", "late_g2_p2", "late_g2_p3"]);

      // 6) The same, but the refresh has already finished when page 2 of the old generation arrives
      expect(await videoIds(chSearch("stale", 1))).toEqual(["stale_g1_p1"]);
      const staleP2 = hold("stale_g1_p2");
      const staleArrivals = countArrivals();
      const [staleA2, staleA3] = [chSearch("stale", 2), chSearch("stale", 3)];
      await waitStarted(staleP2);
      await settle();
      expect(staleArrivals()).toBe(2);
      expect(await videoIds(chSearch("stale", 1))).toEqual(["stale_g2_p1"]);
      staleP2.release();
      expect(await videoIds(staleA2)).toEqual(["stale_g2_p2"]);
      expect(await videoIds(staleA3)).toEqual(["stale_g2_p3"]);
      expect(fetchesFor("stale")).toEqual(["stale_g1_p1", "stale_g1_p2", "stale_g2_p1", "stale_g2_p2", "stale_g2_p3"]);

      // 7) Two page=2 requests share an old-generation continuation that fails after a newer generation
      //    is cached: both switch to it and share one replacement fetch
      expect(await videoIds(chSearch("errnew", 1))).toEqual(["errnew_g1_p1"]);
      const errNewP2 = hold("errnew_g1_p2");
      const errNewArrivals = countArrivals();
      const [errNewA, errNewB] = [chSearch("errnew", 2), chSearch("errnew", 2)];
      await waitStarted(errNewP2);
      await settle();
      expect(errNewArrivals()).toBe(2);
      expect(await videoIds(chSearch("errnew", 1))).toEqual(["errnew_g2_p1"]);
      errNewP2.fail(new Error("expired gen1 token"));
      expect(await videoIds(errNewA)).toEqual(["errnew_g2_p2"]);
      expect(await videoIds(errNewB)).toEqual(["errnew_g2_p2"]);
      expect(fetchesFor("errnew")).toEqual(["errnew_g1_p1", "errnew_g1_p2", "errnew_g2_p1", "errnew_g2_p2"]);

      // 8) The same, but the continuation fails while the refresh is still running
      expect(await videoIds(chSearch("errwait", 1))).toEqual(["errwait_g1_p1"]);
      const errWaitP2 = hold("errwait_g1_p2");
      const errWaitArrivals = countArrivals();
      const [errWaitA, errWaitB] = [chSearch("errwait", 2), chSearch("errwait", 2)];
      await waitStarted(errWaitP2);
      await settle();
      expect(errWaitArrivals()).toBe(2);
      const errWaitInit = hold("errwait_g2_p1");
      const errWaitRefreshReq = chSearch("errwait", 1);
      await waitStarted(errWaitInit);
      errWaitP2.fail(new Error("expired gen1 token"));
      await settle();
      expect(Bun.peek.status(errWaitA)).toBe("pending");
      expect(Bun.peek.status(errWaitB)).toBe("pending");
      errWaitInit.release();
      expect(await videoIds(errWaitRefreshReq)).toEqual(["errwait_g2_p1"]);
      expect(await videoIds(errWaitA)).toEqual(["errwait_g2_p2"]);
      expect(await videoIds(errWaitB)).toEqual(["errwait_g2_p2"]);
      expect(fetchesFor("errwait")).toEqual(["errwait_g1_p1", "errwait_g1_p2", "errwait_g2_p1", "errwait_g2_p2"]);

      // 9) A failing continuation with no newer generation fails both requests that share it
      expect(await videoIds(chSearch("errfail", 1))).toEqual(["errfail_g1_p1"]);
      const errFailP2 = hold("errfail_g1_p2");
      const errFailArrivals = countArrivals();
      const [errFailA, errFailB] = [chSearch("errfail", 2), chSearch("errfail", 2)];
      await waitStarted(errFailP2);
      await settle();
      expect(errFailArrivals()).toBe(2);
      errFailP2.fail(new Error("upstream 500"));
      expect((await errFailA).status).toBe(500);
      expect((await errFailB).status).toBe(500);
      expect(fetchesFor("errfail")).toEqual(["errfail_g1_p1", "errfail_g1_p2"]);

      // 10) Empty continuation pages keep their page numbers, and a page past the end answers []
      //     without another upstream fetch
      expect(await videoIds(chSearch("sparse", 4))).toEqual(["sparse_g1_p4"]);
      expect(await videoIds(chSearch("sparse", 2))).toEqual([]);
      expect(await videoIds(chSearch("sparse", 3))).toEqual([]);
      expect(await videoIds(chSearch("sparse", 5))).toEqual([]);
      expect(fetchesFor("sparse")).toEqual(["sparse_g1_p1", "sparse_g1_p2", "sparse_g1_p3", "sparse_g1_p4"]);
    } finally {
      // A failed assertion can leave fetches held; release them so no request outlives the app.
      for (const h of holds.values()) h.release();
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("stops calling upstream for search and channel search sessions after three consecutive empty pages", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-exhaust-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      // Every upstream page fetch is logged as `${q}_g${generation}_p${page}`. Page 1 always has a
      // video; later pages are empty unless listed in `videoPages`, and every page has a continuation.
      const fetches: string[] = [];
      const fetchesFor = (q: string) => fetches.filter((id) => id.startsWith(`${q}_`));
      const videoPages: Record<string, number[]> = {
        third: [4],
        fourth: [5],
        chsparse: [5],
        chgap: [3, 6],
      };
      const generations = new Map<string, number>();
      const makeVideoNode = (id: string) => ({
        type: "Video",
        id,
        title: { text: id },
        author: { name: "Chan", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });
      const makeFeed = (q: string, gen: number, pageNum: number): any => {
        const videos = pageNum === 1 || videoPages[q]?.includes(pageNum) ? [makeVideoNode(`${q}_g${gen}_p${pageNum}`)] : [];
        return {
          results: videos,
          videos,
          has_continuation: true,
          async getContinuation() {
            fetches.push(`${q}_g${gen}_p${pageNum + 1}`);
            return makeFeed(q, gen, pageNum + 1);
          },
        };
      };
      const startFeed = (q: string) => {
        const gen = (generations.get(q) ?? 0) + 1;
        generations.set(q, gen);
        fetches.push(`${q}_g${gen}_p1`);
        return makeFeed(q, gen, 1);
      };

      app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async search(q: string) {
                return startFeed(q);
              },
              async getChannel() {
                return {
                  metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                  async search(q: string) {
                    return startFeed(q);
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const videoIds = async (path: string) => {
        const res = await app!.fetch(new Request(`http://127.0.0.1:8787${path}`));
        expect(res.status).toBe(200);
        return ((await res.json()) as any[]).map((v) => v.videoId);
      };
      const search = (q: string, page: number) => videoIds(`/api/v1/search?q=${q}&page=${page}`);
      const chSearch = (q: string, page: number) =>
        videoIds(`/api/v1/channels/UC1234567890123456789012/search?q=${q}&page=${page}`);

      // 1) Search tries three continuation pages for one result page: a video on the third is found
      expect(await search("third", 2)).toEqual(["third_g1_p4"]);
      expect(fetchesFor("third")).toEqual(["third_g1_p1", "third_g1_p2", "third_g1_p3", "third_g1_p4"]);

      // 2) Three empty continuation pages end the session: no fourth fetch, and later pages answer []
      //    without calling upstream
      expect(await search("fourth", 2)).toEqual([]);
      expect(await search("fourth", 3)).toEqual([]);
      expect(await search("fourth", 25)).toEqual([]);
      expect(fetchesFor("fourth")).toEqual(["fourth_g1_p1", "fourth_g1_p2", "fourth_g1_p3", "fourth_g1_p4"]);

      // 3) A page=1 refresh starts a new generation that pages again
      expect(await search("fourth", 1)).toEqual(["fourth_g2_p1"]);
      expect(await search("fourth", 2)).toEqual([]);
      expect(fetchesFor("fourth").slice(4)).toEqual(["fourth_g2_p1", "fourth_g2_p2", "fourth_g2_p3", "fourth_g2_p4"]);

      // 4) Channel search pages one continuation per result page, so three consecutive empty result
      //    pages end its session, also when each comes from a separate request; the empty pages keep
      //    their page numbers
      expect(await chSearch("chsparse", 2)).toEqual([]);
      expect(await chSearch("chsparse", 3)).toEqual([]);
      expect(await chSearch("chsparse", 4)).toEqual([]);
      expect(await chSearch("chsparse", 2)).toEqual([]);
      expect(await chSearch("chsparse", 5)).toEqual([]);
      expect(await chSearch("chsparse", 6)).toEqual([]);
      expect(fetchesFor("chsparse")).toEqual(["chsparse_g1_p1", "chsparse_g1_p2", "chsparse_g1_p3", "chsparse_g1_p4"]);

      // 5) A page with videos resets the count: empty, videos, empty, empty does not end the session
      expect(await chSearch("chgap", 6)).toEqual(["chgap_g1_p6"]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("answers channel search pages from the session without looking the channel up again", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-chsearch-lookup-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      // Every upstream page fetch is logged as `${q}_g${generation}_p${page}`. Every page has one video
      // and a continuation, except for "dry", whose continuation pages are empty.
      const fetches: string[] = [];
      const fetchesFor = (q: string) => fetches.filter((id) => id.startsWith(`${q}_`));
      const generations = new Map<string, number>();
      let channelCalls = 0;
      let resolveCalls = 0;
      let channelFails = false;
      const makeVideoNode = (id: string) => ({
        type: "Video",
        id,
        title: { text: id },
        author: { name: "Chan", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });
      const makeFeed = (q: string, gen: number, pageNum: number): any => ({
        videos: q === "dry" && pageNum > 1 ? [] : [makeVideoNode(`${q}_g${gen}_p${pageNum}`)],
        has_continuation: true,
        async getContinuation() {
          fetches.push(`${q}_g${gen}_p${pageNum + 1}`);
          return makeFeed(q, gen, pageNum + 1);
        },
      });

      app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async resolveURL() {
                resolveCalls++;
                return { payload: { browseId: "UC1234567890123456789012" } };
              },
              async getChannel() {
                channelCalls++;
                if (channelFails) throw new Error("channel lookup failed");
                return {
                  metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                  async search(q: string) {
                    const gen = (generations.get(q) ?? 0) + 1;
                    generations.set(q, gen);
                    fetches.push(`${q}_g${gen}_p1`);
                    return makeFeed(q, gen, 1);
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const chSearch = (channel: string, q: string, page: number) =>
        app!.fetch(new Request(`http://127.0.0.1:8787/api/v1/channels/${channel}/search?q=${q}&page=${page}`));
      const videoIds = async (res: Response | Promise<Response>) => {
        const r = await res;
        expect(r.status).toBe(200);
        return ((await r.json()) as any[]).map((v) => v.videoId);
      };
      const byId = (q: string, page: number) => chSearch("UC1234567890123456789012", q, page);
      const byHandle = (q: string, page: number) => chSearch("@chan", q, page);

      // 1) While the channel lookup fails, a cached page, an uncached page of a live session and the
      //    pages of an exhausted session still answer, without calling the lookup
      expect(await videoIds(byId("cats", 1))).toEqual(["cats_g1_p1"]);
      expect(await videoIds(byId("cats", 2))).toEqual(["cats_g1_p2"]);
      expect(await videoIds(byId("dry", 4))).toEqual([]);
      channelFails = true;
      const callsWhileFailing = channelCalls;
      expect(await videoIds(byId("cats", 2))).toEqual(["cats_g1_p2"]);
      expect(await videoIds(byId("cats", 3))).toEqual(["cats_g1_p3"]);
      expect(await videoIds(byId("dry", 5))).toEqual([]);
      expect(channelCalls).toBe(callsWhileFailing);
      expect(fetchesFor("cats")).toEqual(["cats_g1_p1", "cats_g1_p2", "cats_g1_p3"]);
      expect(fetchesFor("dry")).toEqual(["dry_g1_p1", "dry_g1_p2", "dry_g1_p3", "dry_g1_p4"]);

      // 2) Creating or refreshing a session still looks the channel up, and fails while it fails
      expect((await byId("cats", 1)).status).toBe(500);
      expect((await byId("cold", 2)).status).toBe(500);
      channelFails = false;
      expect(await videoIds(byId("cats", 1))).toEqual(["cats_g2_p1"]);
      expect(await videoIds(byId("cold", 2))).toEqual(["cold_g1_p2"]);

      // 3) A handle and its channel id share one session, and a cached page asked for by handle needs
      //    neither the handle resolution nor the channel lookup
      expect(await videoIds(byHandle("dogs", 1))).toEqual(["dogs_g1_p1"]);
      expect(await videoIds(byHandle("dogs", 2))).toEqual(["dogs_g1_p2"]);
      expect(await videoIds(byId("dogs", 2))).toEqual(["dogs_g1_p2"]);
      expect(fetchesFor("dogs")).toEqual(["dogs_g1_p1", "dogs_g1_p2"]);
      channelFails = true;
      const [resolvesBefore, lookupsBefore] = [resolveCalls, channelCalls];
      expect(await videoIds(byHandle("dogs", 2))).toEqual(["dogs_g1_p2"]);
      expect([resolveCalls, channelCalls]).toEqual([resolvesBefore, lookupsBefore]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("never stores another channel's search results under a channel's search session", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-chsearch-moved-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const channelA = `UC${"a".repeat(22)}`;
      const channelB = `UC${"b".repeat(22)}`;
      let handleTarget = channelA;
      const generations = new Map<string, number>();
      const makeVideoNode = (id: string) => ({
        type: "Video",
        id,
        title: { text: id },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });
      // Video ids are `${a|b}_g${generation}_p${page}`, so every page shows which channel it came from.
      const makeFeed = (prefix: string, pageNum: number): any => ({
        videos: [makeVideoNode(`${prefix}_p${pageNum}`)],
        has_continuation: true,
        async getContinuation() {
          return makeFeed(prefix, pageNum + 1);
        },
      });

      app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async resolveURL() {
                return { payload: { browseId: handleTarget } };
              },
              async getChannel(id: string) {
                const letter = id === channelA ? "a" : "b";
                return {
                  metadata: { title: `Channel ${letter}`, external_id: id },
                  async search(q: string) {
                    const gen = (generations.get(`${id}:${q}`) ?? 0) + 1;
                    generations.set(`${id}:${q}`, gen);
                    return makeFeed(`${letter}_g${gen}`, 1);
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });
      const chSearch = (channel: string, page: number) =>
        app!.fetch(new Request(`http://127.0.0.1:8787/api/v1/channels/${channel}/search?q=cats&page=${page}`));
      const videoIds = async (res: Response | Promise<Response>) => {
        const r = await res;
        expect(r.status).toBe(200);
        return ((await r.json()) as any[]).map((v) => v.videoId);
      };

      // 1) The handle names channel A, so the handle and A's id share A's session
      expect(await videoIds(chSearch("@moving", 1))).toEqual(["a_g1_p1"]);
      expect(await videoIds(chSearch("@moving", 2))).toEqual(["a_g1_p2"]);
      expect(await videoIds(chSearch(channelA, 2))).toEqual(["a_g1_p2"]);

      // 2) Once the handle names channel B, a refresh by handle fails instead of storing B's results in
      //    A's session, and A's session keeps paging A's results
      handleTarget = channelB;
      expect((await chSearch("@moving", 1)).status).toBe(500);
      expect(await videoIds(chSearch(channelA, 2))).toEqual(["a_g1_p2"]);
      expect(await videoIds(chSearch(channelA, 3))).toEqual(["a_g1_p3"]);

      // 3) The next request by handle uses B's own session
      expect(await videoIds(chSearch("@moving", 1))).toEqual(["b_g1_p1"]);
      expect(await videoIds(chSearch("@moving", 2))).toEqual(["b_g1_p2"]);
      expect(await videoIds(chSearch(channelA, 2))).toEqual(["a_g1_p2"]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("media proxy enforces body timeout signals and rejects oversized RSS/image responses", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-media-bounds-"));
    try {
      const seenSignals: boolean[] = [];
      const mockFetch = async (input: string | URL | Request, init?: RequestInit) => {
        seenSignals.push(Boolean(init?.signal));
        const u = input.toString();
        if (u.includes("UULF_HUGE_FEED")) {
          // Exceeds 5 MiB feed cap via Content-Length
          return new Response("x", {
            status: 200,
            headers: {
              "Content-Type": "application/atom+xml",
              "Content-Length": String(6 * 1024 * 1024),
            },
          });
        }
        // Oversized image stream exceeding 10 MiB cap without Content-Length header
        const bigBody = new ReadableStream<Uint8Array>({
          start(controller) {
            const chunk = new Uint8Array(1024 * 1024);
            for (let i = 0; i < 11; i++) {
              controller.enqueue(chunk);
            }
            controller.close();
          },
        });
        return new Response(bigBody, {
          status: 200,
          headers: { "Content-Type": "image/jpeg" },
        });
      };

      const app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const hugeFeed = await app.fetch(
        new Request("http://127.0.0.1:8787/feed/playlist/UULF_HUGE_FEED"),
      );
      expect(hugeFeed.status).toBe(502);

      const hugeImg = await app.fetch(
        new Request("http://127.0.0.1:8787/vi/dQw4w9WgXcQ/maxresdefault.jpg"),
      );
      expect(hugeImg.status).toBe(502);

      // Every upstream call received an AbortSignal timeout
      expect(seenSignals.length).toBeGreaterThanOrEqual(2);
      expect(seenSignals.every(Boolean)).toBe(true);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("bounds caption fetches, deduplicates cold pagination init, skips unmappable playlist pages, and handles bad percent-encoding with 400", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-r2-misc-"));
    try {
      let searchInitCalls = 0;
      let searchContCalls = 0;
      let captionSignalSeen = false;
      let captionMaxBytesSeen = 0;

      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const fakeInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: null,
                basic_info: {},
                watch_next_feed: [],
                captions: {
                  caption_tracks: [
                    {
                      name: { text: "English" },
                      language_code: "en",
                      base_url: "https://www.youtube.com/api/timedtext?v=dQw4w9WgXcQ&lang=en",
                    },
                  ],
                },
              };
            },
            async search() {
              searchInitCalls++;
              await new Promise((r) => setTimeout(r, 25));
              return {
                results: [makeVideoNode("cold_p1", "Cold Page 1")],
                has_continuation: true,
                async getContinuation() {
                  searchContCalls++;
                  await new Promise((r) => setTimeout(r, 20));
                  return {
                    results: [makeVideoNode("cold_p2", "Cold Page 2")],
                    has_continuation: false,
                  };
                },
              };
            },
            async getPlaylist() {
              return {
                info: { title: { text: "Sparse Playlist" }, author: { name: { text: "A" }, id: "UC1234567890123456789012" }, total_items: "150" },
                items: Array.from({ length: 100 }, (_, i) =>
                  makeVideoNode(`pl1_${String(i).padStart(3, "0")}`, `P1-${i}`),
                ),
                has_continuation: true,
                async getContinuation() {
                  // Unmappable middle page (0 valid videos) that still has a continuation!
                  return {
                    items: [{ type: "UnsupportedPromoItem" }],
                    has_continuation: true,
                    async getContinuation() {
                      return {
                        items: [makeVideoNode("p3_valid", "Page 3 Valid Video")],
                        has_continuation: false,
                      };
                    },
                  };
                },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const mockFetch = async (_u: string | URL | Request, init?: any) => {
        captionSignalSeen = Boolean(init?.signal);
        captionMaxBytesSeen = Number(init?.maxBodyBytes || 0);
        // Oversized caption exceeding 2 MiB cap
        return new Response("x", {
          status: 200,
          headers: { "Content-Length": String(3 * 1024 * 1024) },
        });
      };

      const app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        fetchFn: mockFetch,
        fetchRawFn: mockFetch,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      // 1) Captions enforce timeout signal + 2 MiB body cap, and unmatched explicit lang/label returns 404 (not captions[0])
      const missingCap = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?lang=fr"),
      );
      expect(missingCap.status).toBe(404);
      const hugeCap = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?lang=en"),
      );
      expect(hugeCap.status).toBe(502);
      expect(captionSignalSeen).toBe(true);
      expect(captionMaxBytesSeen).toBe(2 * 1024 * 1024);

      // 2) Malformed percent-encoding returns 400 (not 500)
      const badPct = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/%E0%A4%A"));
      expect(badPct.status).toBe(400);

      // 3) Cold concurrent page=2 requests coalesce initial search AND continuation to 1 call each
      const [c2a, c2b] = await Promise.all([
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=coldtest&page=2")),
        app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=coldtest&page=2")),
      ]);
      expect(((await c2a.json()) as any[])[0].videoId).toBe("cold_p2");
      expect(((await c2b.json()) as any[])[0].videoId).toBe("cold_p2");
      expect(searchInitCalls).toBe(1);
      expect(searchContCalls).toBe(1);

      // 4) Extreme page clamp returns [] immediately without looping
      const clampedSearch = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=coldtest&page=999999"),
      );
      expect(clampedSearch.status).toBe(200);
      expect((await clampedSearch.json()) as any[]).toEqual([]);

      // 5) Unmappable middle playlist continuation page advances to page 3 instead of stopping early
      const plRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/playlists/PLsparse1?index=150"),
      );
      expect(plRes.status).toBe(200);
      const plJson = (await plRes.json()) as any;
      expect(plJson.videos.length).toBe(1);
      expect(plJson.videos[0].videoId).toBe("p3_valid");

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("keeps warm pagination generations consistent, rejects encoded separators/unknown tabs/huge queries, and strips cookies + preserves Request.signal in InnerTube wrapper", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-r3-misc-"));
    try {
      let gen = 0;
      let releaseRefresh!: () => void;
      let refreshStarted!: () => void;
      const refreshStartedPromise = new Promise<void>((r) => { refreshStarted = r; });
      let getVideosCalls = 0;

      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const fakeInnertube = {
        async getClient() {
          return {
            async search() {
              const myGen = ++gen;
              if (myGen === 2) {
                refreshStarted();
                await new Promise<void>((r) => { releaseRefresh = r; });
              }
              return {
                results: [makeVideoNode(`gen${myGen}_p1`, `G${myGen} P1`)],
                has_continuation: true,
                async getContinuation() {
                  return {
                    results: [makeVideoNode(`gen${myGen}_p2`, `G${myGen} P2`)],
                    has_continuation: false,
                  };
                },
              };
            },
            async getChannel() {
              return {
                metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                async getVideos() {
                  getVideosCalls++;
                  return { videos: [], has_continuation: false };
                },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      // 1) Warm session gen 1, then start gen 2 refresh (page=1) concurrently with page=2 -> BOTH must see gen 2!
      const p1Warm = (await (await app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=1"))).json()) as any[];
      expect(p1Warm[0].videoId).toBe("gen1_p1");

      const p1RefreshReq = app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=1"));
      await refreshStartedPromise;
      const p2OverlapReq = app.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=music&page=2"));
      releaseRefresh();

      const [p1NewRes, p2NewRes] = await Promise.all([p1RefreshReq, p2OverlapReq]);
      expect(((await p1NewRes.json()) as any[])[0].videoId).toBe("gen2_p1");
      expect(((await p2NewRes.json()) as any[])[0].videoId).toBe("gen2_p2");

      // 2) Encoded path separator -> 400; unknown channel tab -> 404 (never falls through to getVideos); oversized query -> 400
      const sepRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1234567890123456789012/videos%2Fextra"),
      );
      expect(sepRes.status).toBe(400);

      const badTabRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1234567890123456789012/unknown_tab"),
      );
      expect(badTabRes.status).toBe(404);
      expect(getVideosCalls).toBe(0);

      const hugeQRes = await app.fetch(
        new Request(`http://127.0.0.1:8787/api/v1/search?q=${"a".repeat(501)}`),
      );
      expect(hugeQRes.status).toBe(400);

      // 3) createGuardedInnertubeFetch preserves Request.signal AND strips Cookie headers
      let seenAborted = false;
      let seenCookie: string | null = "unset";
      const wrapped = createGuardedInnertubeFetch(async (_input, init) => {
        seenAborted = Boolean(init?.signal?.aborted);
        seenCookie = new Headers(init?.headers).get("cookie");
        return new Response("ok", { status: 200 });
      });
      const abortedCtrl = new AbortController();
      abortedCtrl.abort(new DOMException("Pre-aborted", "AbortError"));
      const reqWithSignalAndCookie = new Request("https://www.youtube.com/sw.js_data", {
        headers: { Cookie: "PREF=tz=Europe.Berlin;VISITOR_INFO1_LIVE=abc123" },
        signal: abortedCtrl.signal,
      });
      await wrapped(reqWithSignalAndCookie);
      expect(seenAborted).toBe(true);
      expect(seenCookie).toBeNull();

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("Round 4 M14/M15/m16/m17/m18/m20: scrubs UTC offset, cancels abandoned media-proxy work, binds channel tabs/tokens, handles page-2-before-page-1 refresh, and escapes playlist HTML", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-r4-misc-"));
    try {
      // 1) m18: createGuardedInnertubeFetch scrubs local utcOffsetMinutes & timeZone on JSON POST Request & init bodies
      let capturedBody = "";
      const guarded = createGuardedInnertubeFetch(async (_input, init) => {
        capturedBody = typeof init?.body === "string" ? init.body : "";
        return new Response("{}", { status: 200 });
      });
      const cfgReq = new Request("https://www.youtube.com/youtubei/v1/config", {
        method: "POST",
        headers: { "Content-Type": "application/json", Cookie: "PREF=tz=Europe.Berlin" },
        body: JSON.stringify({
          context: { client: { clientName: "WEB", timeZone: "Europe/Berlin", utcOffsetMinutes: 120 } },
        }),
      });
      await guarded(cfgReq);
      const parsedBody = JSON.parse(capturedBody);
      expect(parsedBody.context.client.timeZone).toBe("UTC");
      expect(parsedBody.context.client.utcOffsetMinutes).toBe(0);

      // 2) M15 + Q1: Abandoned queued/inflight feed requests abort immediately without starving live work; encoded ggpht traversal returns 400
      let liveFeedCalls = 0;
      let abortedUpstreamSignals = 0;
      let releaseHolder!: () => void;
      const cfgM15 = makeTestConfig(path.join(tmpDir, "m15"), false);
      cfgM15.rss.maxConcurrentUpstream = 1; // 1 slot so we deterministically test semaphore queuing
      const appM15 = createApp(cfgM15, {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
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

      // Encoded traversal / separator on /ggpht returns 400
      expect((await appM15.fetch(new Request("http://127.0.0.1:8787/ggpht/a%2fb/secret"))).status).toBe(400);
      expect((await appM15.fetch(new Request("http://127.0.0.1:8787/ggpht/a%2e%2eb/secret"))).status).toBe(400);

      // Hold the single semaphore slot, enqueue a request and abort it while queued -> MUST NOT invoke upstream once slot frees!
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

      // Shared waiters: aborting 1 of 2 callers keeps shared fetch alive for the 2nd caller!
      const c1 = new AbortController();
      const s1 = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_SHARED1", { signal: c1.signal }));
      const s2 = appM15.fetch(new Request("http://127.0.0.1:8787/feed/playlist/UULF_SHARED1"));
      c1.abort();
      expect((await s1).status).toBe(499);
      expect((await s2).status).toBe(200);
      expect(liveFeedCalls).toBe(1);
      appM15.stop();

      // 3) m16 + GLM m4 + m17 + m20: Channel tab allowlist before client init, "home" supported,
      // continuation bound to channel+tab, page-2-before-page-1 switches to gen 2, playlist descriptionHtml escaped!
      let getClientCalls = 0;
      let searchGen = 0;
      let releaseGen1Cont!: () => void;
      let gen1ContStarted!: () => void;
      const gen1ContStartedPromise = new Promise<void>((r) => { gen1ContStarted = r; });

      const makeVid = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Author", id: "UC1111111111111111111111" },
        duration: { seconds: 60 },
        view_count: { text: "100 views" },
        published: { text: "1 day ago" },
      });

      const appBrowse = createApp(makeTestConfig(path.join(tmpDir, "browse"), false), {
        logger: noopLogger,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo() { throw new Error("unused"); },
          async downloadFormat() { throw new Error("unused"); },
        },
        innertube: {
          async getClient() {
            getClientCalls++;
            return {
              async getChannel(id: string) {
                return {
                  metadata: { title: `Chan ${id}`, external_id: id },
                  async getVideos() {
                    return {
                      videos: [makeVid("vid_home_1", "Home Video 1")],
                      has_continuation: true,
                      async getContinuation() {
                        return { videos: [makeVid("vid_home_2", "Home Video 2")], has_continuation: false };
                      },
                    };
                  },
                };
              },
              async search() {
                const myGen = ++searchGen;
                return {
                  results: [makeVid(`gen${myGen}_page1`, `G${myGen} P1`)],
                  has_continuation: true,
                  async getContinuation() {
                    if (myGen === 1) {
                      gen1ContStarted();
                      await new Promise<void>((r) => { releaseGen1Cont = r; });
                    }
                    return {
                      results: [makeVid(`gen${myGen}_page2`, `G${myGen} P2`)],
                      has_continuation: false,
                    };
                  },
                };
              },
              async getPlaylist() {
                return {
                  info: {
                    title: { text: "XSS Test Playlist" },
                    description: { text: '<script>alert("x")</script> https://example.com' },
                    author: { name: { text: "Auth" }, id: "UC1111111111111111111111" },
                    total_items: "1",
                  },
                  items: [makeVid("pl_vid_001", "PL Video")],
                  has_continuation: false,
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });

      // Unknown tab returns 404 WITHOUT calling innertube.getClient()!
      const badTab = await appBrowse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/nonexistent_tab"),
      );
      expect(badTab.status).toBe(404);
      expect(getClientCalls).toBe(0);

      // "home" tab works and issues continuation token bound to channel+tab
      const homeRes = await appBrowse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/home"),
      );
      expect(homeRes.status).toBe(200);
      const homeJson = (await homeRes.json()) as any;
      expect(homeJson.videos[0].videoId).toBe("vid_home_1");
      const token = homeJson.continuation as string;
      expect(typeof token).toBe("string");

      // Replaying token against a DIFFERENT channel or DIFFERENT tab MUST return empty (not cross-channel leak)
      const wrongChanRes = (await (
        await appBrowse.fetch(
          new Request(`http://127.0.0.1:8787/api/v1/channels/UC2222222222222222222222/home?continuation=${encodeURIComponent(token)}`),
        )
      ).json()) as any;
      expect(wrongChanRes.videos).toEqual([]);

      const wrongTabRes = (await (
        await appBrowse.fetch(
          new Request(`http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/playlists?continuation=${encodeURIComponent(token)}`),
        )
      ).json()) as any;
      expect(wrongTabRes.playlists).toEqual([]);

      // Matching channel + tab succeeds!
      const rightContRes = (await (
        await appBrowse.fetch(
          new Request(`http://127.0.0.1:8787/api/v1/channels/UC1111111111111111111111/home?continuation=${encodeURIComponent(token)}`),
        )
      ).json()) as any;
      expect(rightContRes.videos[0].videoId).toBe("vid_home_2");

      // m17: Page-2 starts on warm gen-1 BEFORE page-1 installs gen-2 -> page-2 switches to gen-2!
      const s1Gen1 = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=1"))).json()) as any[];
      expect(s1Gen1[0].videoId).toBe("gen1_page1");

      const p2Req = appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=2"));
      await gen1ContStartedPromise;
      const p1Gen2 = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=race&page=1"))).json()) as any[];
      expect(p1Gen2[0].videoId).toBe("gen2_page1");

      releaseGen1Cont();
      const p2Result = (await (await p2Req).json()) as any[];
      expect(p2Result[0].videoId).toBe("gen2_page2");

      // m20: Playlist descriptionHtml escapes HTML and linkifies URLs
      const plJson = (await (await appBrowse.fetch(new Request("http://127.0.0.1:8787/api/v1/playlists/PLxss123"))).json()) as any;
      expect(plJson.descriptionHtml).toContain("&lt;script&gt;");
      expect(plJson.descriptionHtml).not.toContain("<script>");
      expect(plJson.descriptionHtml).toContain('<a href="https://example.com"');

      appBrowse.stop();

      // Round 5 #22: Caption selection requires BOTH label and lang to match when both are provided (no cross-track fallback)
      const appCap = createApp(makeTestConfig(path.join(tmpDir, "cap-match"), false), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async getInfo() {
                return {
                  captions: {
                    caption_tracks: [
                      { name: { text: "English" }, language_code: "en", base_url: "https://www.youtube.com/api/timedtext?lang=en" },
                      { name: { text: "French" }, language_code: "fr", base_url: "https://www.youtube.com/api/timedtext?lang=fr" },
                    ],
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
        fetchFn: async (input) => {
          const u = input.toString();
          return new Response(`WEBVTT\n\n00:00.000 --> 00:01.000\n${u.includes("lang=fr") ? "Bonjour" : "Hello"}`, {
            status: 200,
          });
        },
      });
      const capMismatch = await appCap.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?label=French&lang=en"),
      );
      expect(capMismatch.status).toBe(404);
      const capEmptyParams = await appCap.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?label=&lang="),
      );
      expect(capEmptyParams.status).toBe(404);
      const capExact = await appCap.fetch(
        new Request("http://127.0.0.1:8787/api/v1/captions/dQw4w9WgXcQ?label=French&lang=fr"),
      );
      expect(capExact.status).toBe(200);
      expect(await capExact.text()).toContain("Bonjour");
      appCap.stop();

      // Round 5 #21, #23, GLM Minor 3, Mistral Minor 1 & Nit 6b:
      // InnerTube host allowlist, search suggestion query cap, comment videoId token binding,
      // RSS Content-Length, and search generation hop error recovery + full fill on final hop!
      let capturedInnertubeAllowedHost: ((h: string) => boolean) | undefined;
      const guardedFetch = createGuardedInnertubeFetch(async (_input, init) => {
        capturedInnertubeAllowedHost = init?.allowedHost;
        return new Response("{}", { status: 200 });
      });
      await guardedFetch("https://www.youtube.com/youtubei/v1/browse");
      expect(typeof capturedInnertubeAllowedHost).toBe("function");
      expect(capturedInnertubeAllowedHost!("www.youtube.com")).toBe(true);
      expect(capturedInnertubeAllowedHost!("youtubei.googleapis.com")).toBe(true);
      expect(capturedInnertubeAllowedHost!("suggestqueries-clients6.google.com")).toBe(true);
      expect(capturedInnertubeAllowedHost!("evil.example.com")).toBe(false);

      let sGen = 0;
      let errGen1ContStarted!: () => void;
      const errGen1ContStartedP = new Promise<void>((r) => { errGen1ContStarted = r; });
      let rejectGen1Cont!: (err: Error) => void;
      const appR5Browse = createApp(makeTestConfig(path.join(tmpDir, "r5-browse"), false), {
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

      // GLM Minor 3: Oversized search suggestion query returns 400
      const hugeSugg = await appR5Browse.fetch(
        new Request(`http://127.0.0.1:8787/api/v1/search/suggestions?q=${"a".repeat(501)}`),
      );
      expect(hugeSugg.status).toBe(400);

      // Mistral Nit 6b: RSS feed returns exact UTF-8 byte Content-Length for both GET and HEAD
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

      // Mistral Minor 1: Comment continuation token is strictly bound to videoId
      const cPage1 = (await (
        await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/comments/dQw4w9WgXcQ"))
      ).json()) as any;
      expect(cPage1.videoId).toBe("dQw4w9WgXcQ");
      expect(typeof cPage1.continuation).toBe("string");
      const crossVidComments = (await (
        await appR5Browse.fetch(
          new Request(
            `http://127.0.0.1:8787/api/v1/comments/abc123XYZ99?continuation=${encodeURIComponent(cPage1.continuation)}`,
          ),
        )
      ).json()) as any;
      expect(crossVidComments.comments).toEqual([]);
      const sameVidComments = (await (
        await appR5Browse.fetch(
          new Request(
            `http://127.0.0.1:8787/api/v1/comments/dQw4w9WgXcQ?continuation=${encodeURIComponent(cPage1.continuation)}`,
          ),
        )
      ).json()) as any;
      expect(sameVidComments.comments[0].commentId).toBe("c_dQw4w9WgXcQ_2");

      // #23: When an old generation's continuation rejects AFTER a newer generation was installed,
      // page=2 switches to the new generation and returns gen2_page2 instead of failing with 500!
      await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=1"));
      const p2ErrHop = appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=2"));
      await errGen1ContStartedP;
      await appR5Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=errhop&page=1"));
      rejectGen1Cont(new Error("expired gen1 token"));
      const p2ErrHopRes = await p2ErrHop;
      expect(p2ErrHopRes.status).toBe(200);
      const p2ErrHopJson = (await p2ErrHopRes.json()) as any[];
      expect(p2ErrHopJson[0].videoId).toBe("gen2_page2");

      // Round 6 Mistral Nit 1: Invalid video ID on /api/v1/comments/:id returns 400
      const badCommentId = await appR5Browse.fetch(
        new Request("http://127.0.0.1:8787/api/v1/comments/bad!id"),
      );
      expect(badCommentId.status).toBe(400);

      appR5Browse.stop();

      // Round 6 #15: A failing concurrent page-1 refresh MUST NOT turn a healthy warm page-2 request into 500!
      let failRefreshStarted!: () => void;
      const failRefreshStartedP = new Promise<void>((r) => { failRefreshStarted = r; });
      let rejectRefreshNow!: (err: Error) => void;
      let searchCalls15 = 0;
      const appR6Browse = createApp(makeTestConfig(path.join(tmpDir, "r6-browse"), false), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async search() {
                searchCalls15++;
                if (searchCalls15 === 2) {
                  failRefreshStarted();
                  await new Promise<void>((_, reject) => { rejectRefreshNow = reject; });
                }
                return {
                  results: [makeVid("warm_gen1_p1", "Warm G1 P1")],
                  has_continuation: true,
                  async getContinuation() {
                    return {
                      results: [makeVid("warm_gen1_p2", "Warm G1 P2")],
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
      const warm1 = await appR6Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=steady&page=1"));
      expect(warm1.status).toBe(200);
      const failingRefreshReq = appR6Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=steady&page=1"));
      await failRefreshStartedP;
      const warmPage2Req = appR6Browse.fetch(new Request("http://127.0.0.1:8787/api/v1/search?q=steady&page=2"));
      await new Promise((r) => setTimeout(r, 15));
      rejectRefreshNow(new Error("transient upstream 503"));
      const [refreshRes, page2Res] = await Promise.all([failingRefreshReq, warmPage2Req]);
      expect(refreshRes.status).toBe(500);
      expect(page2Res.status).toBe(200);
      expect(((await page2Res.json()) as any[])[0].videoId).toBe("warm_gen1_p2");
      appR6Browse.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("flattens GridShelfView Shorts results on initial search and continuation pages", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-shorts-search-"));
    try {
      const makeShortsShelf = (ids: string[]) =>
        Parser.parseItem({
          gridShelfViewModel: {
            contents: ids.map((id) => ({
              shortsLockupViewModel: {
                entityId: `shorts-shelf-item-${id}`,
                overlayMetadata: {
                  primaryText: { content: `Short ${id}` },
                  secondaryText: { content: "12K views" },
                },
                onTap: {
                  innertubeCommand: {
                    reelWatchEndpoint: { videoId: id },
                  },
                },
              },
            })),
          },
        });

      const seenFilters: any[] = [];
      const app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async search(_q: string, filters?: any) {
                seenFilters.push(filters);
                return {
                  results: [makeShortsShelf(["short000001", "short000002"])],
                  has_continuation: true,
                  async getContinuation() {
                    return {
                      results: [makeShortsShelf(["short000002", "short000003"])],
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

      const page1Res = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&type=shorts&page=1"),
      );
      expect(page1Res.status).toBe(200);
      const page1 = (await page1Res.json()) as any[];
      expect(page1.map((v) => v.videoId)).toEqual(["short000001", "short000002"]);
      expect(page1[0].title).toBe("Short short000001");
      expect(page1[0].viewCount).toBe(12_000);
      expect(page1[0].published).toBe(0);
      expect(seenFilters[0]).toEqual({ type: "shorts" });

      const page2Res = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&type=shorts&page=2"),
      );
      expect(page2Res.status).toBe(200);
      const page2 = (await page2Res.json()) as any[];
      expect(page2.map((v) => v.videoId)).toEqual(["short000003"]);
      expect(page2[0].published).toBe(0);

      // Without type=shorts, GridShelfView Shorts carousels are NOT flattened into normal search results
      const allTypeRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&page=1"),
      );
      expect(allTypeRes.status).toBe(200);
      expect((await allTypeRes.json()) as any[]).toEqual([]);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("handles headerless AppendContinuationItemsAction in real youtubei.js Search and skips duplicate-only pages", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-search-cont-"));
    try {
      const makeRawShortsShelf = (ids: string[]) => ({
        gridShelfViewModel: {
          contents: ids.map((id) => ({
            shortsLockupViewModel: {
              entityId: `shorts-shelf-item-${id}`,
              overlayMetadata: {
                primaryText: { content: `Short ${id}` },
                secondaryText: { content: "5K views" },
              },
              onTap: { innertubeCommand: { reelWatchEndpoint: { videoId: id } } },
            },
          })),
        },
      });

      const makeHeaderlessContinuationResponse = (ids: string[], nextToken?: string) => ({
        onResponseReceivedCommands: [
          {
            appendContinuationItemsAction: {
              targetId: "section-list",
              continuationItems: [
                {
                  itemSectionRenderer: {
                    contents: [makeRawShortsShelf(ids)],
                  },
                },
                ...(nextToken
                  ? [
                      {
                        continuationItemRenderer: {
                          continuationEndpoint: {
                            continuationCommand: { token: nextToken },
                          },
                        },
                      },
                    ]
                  : []),
              ],
            },
          },
        ],
      });

      let contCalls = 0;
      const fakeActions = {
        async execute(_endpoint: string, payload: any) {
          contCalls++;
          // Page 2 upstream returns duplicate-only [shortA00001], page 3 returns fresh [shortB00001]
          const raw =
            contCalls === 1
              ? makeHeaderlessContinuationResponse(["shortA00001"], "tok_page_3")
              : makeHeaderlessContinuationResponse(["shortB00001"]);
          return payload?.parse ? Parser.parseResponse(raw as any) : { data: raw };
        },
      };

      const initialRaw = {
        contents: {
          twoColumnSearchResultsRenderer: {
            primaryContents: {
              sectionListRenderer: {
                contents: [
                  {
                    itemSectionRenderer: {
                      contents: [makeRawShortsShelf(["shortA00001"])],
                    },
                  },
                  {
                    continuationItemRenderer: {
                      continuationEndpoint: {
                        continuationCommand: { token: "tok_page_2" },
                      },
                    },
                  },
                ],
              },
            },
          },
        },
      };

      const app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async search() {
                return new YT.Search(fakeActions as any, { data: initialRaw } as any);
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
      });

      const p1Res = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&type=shorts&page=1"),
      );
      expect(p1Res.status).toBe(200);
      expect(((await p1Res.json()) as any[]).map((v) => v.videoId)).toEqual(["shortA00001"]);

      // Must NOT throw 500 on headerless AppendContinuationItemsAction, and must skip duplicate-only page 2 to return [shortB00001]
      const p2Res = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/search?q=cats&type=shorts&page=2"),
      );
      expect(p2Res.status).toBe(200);
      expect(((await p2Res.json()) as any[]).map((v) => v.videoId)).toEqual(["shortB00001"]);
      expect(contCalls).toBe(2);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("extractInnertubeMembersOnlyReason detects members-only / paywalled playability_status without false positives", () => {
    expect(extractInnertubeMembersOnlyReason({ status: "OK", reason: "" })).toBeNull();
    expect(
      extractInnertubeMembersOnlyReason({
        status: "UNPLAYABLE",
        reason: "Watch on the latest version of YouTube",
      }),
    ).toBeNull();
    expect(
      extractInnertubeMembersOnlyReason({
        status: "UNPLAYABLE",
        reason:
          "This video is available to this channel's members on level: Supporter (or any higher level). Join this channel to get access to members-only content and other exclusive perks.",
      }),
    ).toContain("members-only");
    expect(
      extractInnertubeMembersOnlyReason({
        status: "UNPLAYABLE",
        reason: "",
        error_screen: {
          type: "PlayerLegacyDesktopYpcOffer",
          title: "Example movie",
          offer_description: "Purchase required to watch this video.",
        },
      }),
    ).toBe("Purchase required to watch this video.");
    expect(
      extractInnertubeMembersOnlyReason({
        status: "PURCHASE_REQUIRED",
        reason: "This video requires payment to watch.",
      }),
    ).toBe("This video requires payment to watch.");

    const parsedInterstitial = Parser.parseResponse({
      playabilityStatus: {
        status: "UNPLAYABLE",
        errorScreen: {
          playerInterstitialRenderer: {
            content: {
              interstitialViewModel: {
                title: { content: "Members only" },
                description: { content: "Join this channel to get access to members-only content." },
              },
            },
          },
        },
      },
    } as any);
    expect(extractInnertubeMembersOnlyReason(parsedInterstitial.playability_status)).toBe(
      "Members only",
    );
  });

  test("members-only video detected in Tier 1a with Tier 2 enabled skips anonymous Tier 1b and succeeds via Tier 2", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-memb-t2ok-"));
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const basicInfoClients: string[] = [];
      const extractCalls: boolean[] = [];
      let downloadCalls = 0;

      const membersOnlyInnertube = {
        async getClient() {
          return {
            async getBasicInfo(_id: string, opts?: { client?: string }) {
              basicInfoClients.push(opts?.client ?? "default");
              return {
                playability_status: {
                  status: "UNPLAYABLE",
                  reason:
                    "This video is available to this channel's members on level: Supporter. Join this channel to get access to members-only content and other exclusive perks.",
                },
              };
            },
            async getInfo() {
              return {
                playability_status: {
                  status: "UNPLAYABLE",
                  reason: "Join this channel to get access to members-only content.",
                },
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                    {
                      itag: 140,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                  ],
                },
                basic_info: { category: "Education", is_family_safe: true },
                watch_next_feed: [],
                storyboards: null,
                captions: null,
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          extractCalls.push(useAuth);
          if (!useAuth) {
            throw new Error("Anonymous Tier 1b should have been skipped!");
          }
          return {
            id: videoId,
            title: "Members-Only Exclusive",
            duration: 180,
            channel: "Creator",
            channel_id: "UC1234567890123456789012",
            formats: [
              {
                format_id: "137",
                ext: "mp4",
                protocol: "https",
                container: "mp4_dash",
                vcodec: "avc1.640028",
                acodec: "none",
                width: 1920,
                height: 1080,
                fps: 30,
                tbr: 2500,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=180.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
              {
                format_id: "140",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                asr: 44100,
                audio_channels: 2,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=180.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() {
          downloadCalls++;
          throw new Error("Tier 3 should not be called");
        },
      };

      const app = createApp(makeTestConfig(tmpDir, true), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: membersOnlyInnertube,
      });

      const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membOk12345"));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-steadytube-tier")).toBe("2");
      // Stopped after first InnerTube client (VISIONOS), skipped anonymous Tier 1b, went straight to Tier 2
      expect(basicInfoClients).toEqual(["VISIONOS"]);
      expect(extractCalls).toEqual([true]);
      expect(downloadCalls).toBe(0);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("eligible member with HLS-only Tier 2 formats escalates to Tier 3 instead of returning 403", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-memb-t3ok-"));
    try {
      const makeBox = (type: string, len: number, fillByte: number) => {
        const b = new Uint8Array(8 + len);
        new DataView(b.buffer).setUint32(0, b.byteLength, false);
        for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
        b.fill(fillByte, 8);
        return b;
      };
      const ftyp = makeBox("ftyp", 16, 1);
      const moov = makeBox("moov", 120, 2);
      const moof = makeBox("moof", 40, 5);
      const mdat = makeBox("mdat", 200, 4);
      const fragSize = moof.byteLength + mdat.byteLength;
      const sidx = new Uint8Array(8 + 24 + 12);
      const sv = new DataView(sidx.buffer);
      sv.setUint32(0, sidx.byteLength, false);
      sidx.set([0x73, 0x69, 0x64, 0x78], 4);
      sv.setUint32(12, 1, false);
      sv.setUint32(16, 1000, false);
      sv.setUint16(30, 1, false);
      sv.setUint32(32, fragSize & 0x7fffffff, false);
      sv.setUint32(36, 1000, false);
      const mp4Bytes = new Uint8Array(ftyp.byteLength + moov.byteLength + sidx.byteLength + fragSize);
      let off = 0;
      for (const part of [ftyp, moov, sidx, moof, mdat]) {
        mp4Bytes.set(part, off);
        off += part.byteLength;
      }
      const extractCalls: boolean[] = [];
      const downloadedSelectors: string[] = [];

      const membersOnlyInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              return {
                playability_status: {
                  status: "UNPLAYABLE",
                  reason: "Join this channel to get access to members-only content.",
                },
              };
            },
            async getInfo() {
              return {
                playability_status: {
                  status: "UNPLAYABLE",
                  reason: "Join this channel to get access to members-only content.",
                },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          extractCalls.push(useAuth);
          if (!useAuth) {
            throw new YtDlpError("Join this channel to get access to members-only content.", "members_only", "", 1);
          }
          // Signed-in member extraction succeeds, but only exposes HLS tracks (no direct DASH/MP4 URLs)
          return {
            id: videoId,
            title: "Members-Only HLS Video",
            duration: 120,
            availability: "subscriber_only",
            channel: "Creator",
            channel_id: "UC1234567890123456789012",
            formats: [
              {
                format_id: "232",
                ext: "mp4",
                protocol: "m3u8_native",
                vcodec: "avc1.64001f",
                acodec: "none",
                width: 1280,
                height: 720,
                fps: 30,
                tbr: 1500,
                filesize: mp4Bytes.byteLength,
                url: "https://manifest.googlevideo.com/api/manifest/hls_playlist/232.m3u8",
              },
              {
                format_id: "234",
                ext: "m4a",
                protocol: "m3u8_native",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                asr: 44100,
                audio_channels: 2,
                filesize: mp4Bytes.byteLength,
                url: "https://manifest.googlevideo.com/api/manifest/hls_playlist/234.m3u8",
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outputPath, { useAuth }) {
          expect(useAuth).toBe(true);
          downloadedSelectors.push(selector);
          fs.writeFileSync(outputPath, mp4Bytes);
          return outputPath;
        },
      };

      const app = createApp(makeTestConfig(tmpDir, true), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: membersOnlyInnertube,
      });

      const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membHls1234"));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-steadytube-tier")).toBe("3");
      expect(downloadedSelectors).toEqual(["232", "234"]);
      expect(extractCalls.every((u) => u === true)).toBe(true);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("members-only video with Tier 2 disabled fails immediately with 403 without calling Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-memb-not2-"));
    try {
      // Subcase A: Detected in Tier 1a (InnerTube) -> zero yt-dlp extract or download calls
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const membersOnlyInnertube = {
          async getClient() {
            return {
              async getBasicInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
              async getInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider;

        const app = createApp(makeTestConfig(tmpDir, false), {
          logger: noopLogger,
          innertube: membersOnlyInnertube,
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new Error("Should not call yt-dlp");
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membNoT2001"));
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("members-only");
        expect(extractCalls).toEqual([]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase B: Detected in Tier 1b (anonymous yt-dlp) when Tier 1a is unavailable -> no Tier 3
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, false), {
          logger: noopLogger,
          innertube: makeMockInnertube(),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new YtDlpError(
                "ERROR: [youtube] membNoT2002: This video is available to this channel's members on level: VIP. Join this channel to get access to members-only content and other exclusive perks.",
                "members_only",
                "members-only",
                1,
              );
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membNoT2002"));
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("This video is available to this channel's members");
        expect(body.error.startsWith("ERROR:")).toBe(false);
        expect(extractCalls).toEqual([false]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("members-only video with Tier 2 enabled where Tier 2 also fails short-circuits with 403/404 without calling Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-memb-t2fail-"));
    try {
      // Subcase A: Tier 1a detects members-only -> Tier 2 fails with members_only -> skips Tier 3, returns 403
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const membersOnlyInnertube = {
          async getClient() {
            return {
              async getBasicInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason:
                      "This video is available to this channel's members on level: VIP. Join this channel to get access to members-only content.",
                  },
                };
              },
              async getInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider;

        const app = createApp(makeTestConfig(tmpDir, true), {
          logger: noopLogger,
          innertube: membersOnlyInnertube,
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new YtDlpError(
                "ERROR: [youtube] membFail001: This video is available to this channel's members on level: VIP. Join this channel to get access to members-only content and other exclusive perks.",
                "members_only",
                "members-only",
                1,
              );
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membFail001"));
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("channel's members on level: VIP");
        expect(extractCalls).toEqual([true]); // Tier 1b skipped, Tier 2 tried once
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase B: Tier 1b fails with members_only -> Tier 2 fails with auth_required -> skips Tier 3, returns 403
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, true), {
          logger: noopLogger,
          innertube: makeMockInnertube(),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              if (!useAuth) {
                throw new YtDlpError(
                  "ERROR: [youtube] membFail002: Join this channel to get access to members-only content.",
                  "members_only",
                  "members-only",
                  1,
                );
              }
              throw new YtDlpError(
                "ERROR: [youtube] membFail002: Sign in to view this video.",
                "auth_required",
                "sign in",
                1,
              );
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membFail002"));
        expect(res.status).toBe(403);
        expect(extractCalls).toEqual([false, true]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase C: Tier 1b fails with bot_check -> Tier 2 fails with unavailable -> skips Tier 3, returns 404 on video & dash routes
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, true), {
          logger: noopLogger,
          innertube: makeMockInnertube(),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              if (!useAuth) {
                throw new YtDlpError("Sign in to confirm you're not a bot", "bot_check", "bot", 1);
              }
              throw new YtDlpError(
                "ERROR: [youtube] unavail0001: Video unavailable. This video has been removed.",
                "unavailable",
                "unavailable",
                1,
              );
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/unavail0001"));
        expect(vidRes.status).toBe(404);
        const vidBody = (await vidRes.json()) as { error: string };
        expect(vidBody.error).toContain("Video unavailable");
        expect(extractCalls).toEqual([false, true]);
        expect(downloadCalls).toBe(0);

        const dashRes = await app.fetch(
          new Request("http://127.0.0.1:8787/api/manifest/dash/id/unavail0001"),
        );
        expect(dashRes.status).toBe(404);
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase D: Known members-only video where Tier 2 throws a timeout skips Tier 3 and preserves timeout (500)
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const membersOnlyInnertube = {
          async getClient() {
            return {
              async getBasicInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
              async getInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider;

        const app = createApp(makeTestConfig(tmpDir, true), {
          logger: noopLogger,
          innertube: membersOnlyInnertube,
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membTimeout1"));
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("timed out");
        expect(extractCalls).toEqual([true]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("createApp adopts unmarked default cacheDir while refusing explicit non-empty unmarked cacheDir", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-default-vs-explicit-"));
    try {
      // 1) Explicitly configured non-empty unmarked cacheDir is refused without deleting files
      const explicitDir = path.join(tmpDir, "explicit-cache");
      const oldTime = new Date(Date.now() - 2 * 3600_000);
      fs.mkdirSync(path.join(explicitDir, "docs"), { recursive: true });
      const userFile = path.join(explicitDir, "docs", "notes.txt");
      fs.writeFileSync(userFile, "keep me");
      fs.utimesSync(userFile, oldTime, oldTime);

      expect(() =>
        createApp({ ...makeTestConfig(explicitDir, false), cacheDirIsDefault: false }, {
          logger: noopLogger,
          innertube: makeMockInnertube(),
        }),
      ).toThrow(/STEADYTUBE_CACHE_DIR.*empty directory/);
      expect(fs.readFileSync(userFile, "utf8")).toBe("keep me");
      expect(fs.existsSync(path.join(explicitDir, ".steadytube.cache-v1"))).toBe(false);

      // 2) Default cacheDir (cacheDirIsDefault: true) adopts existing unmarked cache from an earlier version and marks it
      const legacyDefaultDir = path.join(tmpDir, "default-cache");
      const vidDir = path.join(legacyDefaultDir, "dQw4w9WgXcQ");
      fs.mkdirSync(vidDir, { recursive: true });
      const warmMedia = path.join(vidDir, "137.mp4");
      fs.writeFileSync(warmMedia, new Uint8Array(128).fill(7));
      const rssPath = path.join(legacyDefaultDir, "rss-families.json");
      fs.writeFileSync(
        rssPath,
        JSON.stringify({ version: 1, families: { UULF: [{ id: "UULFlegacy0001", requestedAt: Date.now() }] } }),
      );

      const app = createApp(
        { ...makeTestConfig(legacyDefaultDir, false), cacheDirIsDefault: true },
        {
          logger: noopLogger,
          fetchFn: async () => new Response("<feed/>", { status: 200 }),
          innertube: makeMockInnertube(),
        },
      );
      expect(app.config.cacheDir).toBe(legacyDefaultDir);
      expect(fs.existsSync(path.join(legacyDefaultDir, ".steadytube.cache-v1"))).toBe(true);
      expect(app.ephemeralStore.get("dQw4w9WgXcQ", "137")?.filePath).toBe(warmMedia);
      expect(fs.existsSync(rssPath)).toBe(true);
      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("yt-dlp extraction timeout skips Tier 2 cookies and Tier 3 ephemeral buffer", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-timeout-skip-"));
    try {
      // Subcase A: Anonymous Tier 1b timeout must skip BOTH Tier 2 (cookies) and Tier 3 (ephemeral download)
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, true), {
          logger: noopLogger,
          innertube: makeMockInnertube(),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3 after timeout");
            },
          },
        });

        const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/anonTimeout1"));
        expect(vidRes.status).toBe(500);
        const vidBody = (await vidRes.json()) as { error: string };
        expect(vidBody.error).toContain("timed out");
        expect(extractCalls).toEqual([false]);
        expect(downloadCalls).toBe(0);

        const dashRes = await app.fetch(
          new Request("http://127.0.0.1:8787/api/manifest/dash/id/anonTimeout1"),
        );
        expect(dashRes.status).toBe(500);
        expect(extractCalls).toEqual([false, false]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase B: Tier 2 timeout (after Tier 1 bot_check) must also skip Tier 3
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, true), {
          logger: noopLogger,
          innertube: makeMockInnertube(),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              if (!useAuth) {
                throw new YtDlpError("Sign in to confirm you're not a bot", "bot_check", "", 1);
              }
              throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3 after Tier 2 timeout");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/tier2Time01"));
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("timed out");
        expect(extractCalls).toEqual([false, true]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("saturated yt-dlp extraction queue is treated as a timeout and does not escalate to Tier 2 or Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-queue-sat-"));
    try {
      const startedDir = path.join(tmpDir, "started");
      fs.mkdirSync(startedDir, { recursive: true });
      const stubPath = path.join(tmpDir, "stub-sleep-ytdlp.sh");
      fs.writeFileSync(
        stubPath,
        `#!/bin/sh
touch "${startedDir}/active-$$"
exec sleep 10
`,
        { mode: 0o755 },
      );

      // Subcase A: Queue wait timeout on real createYtDlpRunner stays at Tier 1 (no Tier 2 / Tier 3 escalation)
      {
        const cfg = makeTestConfig(path.join(tmpDir, "wait-timeout"), true);
        cfg.binaries.ytDlp = stubPath;
        cfg.playback.ytDlpTimeoutMs = 10_000;
        const realRunner = createYtDlpRunner(cfg, noopLogger);
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const spyRunner: YtDlpRunner = {
          isBgutilAvailable: () => realRunner.isBgutilAvailable(),
          extractVideoInfo: (videoId, opts) => {
            extractCalls.push(opts.useAuth);
            return realRunner.extractVideoInfo(videoId, opts);
          },
          downloadFormat: async () => {
            downloadCalls++;
            throw new Error("Should not call Tier 3 when extraction queue is saturated");
          },
          stop: () => realRunner.stop?.(),
          awaitShutdown: (timeoutMs) => realRunner.awaitShutdown?.(timeoutMs) ?? Promise.resolve(),
        };

        const app = createApp(cfg, {
          logger: noopLogger,
          innertube: makeMockInnertube(),
          ytDlp: spyRunner,
        });

        // Occupy all 4 extraction permits with a long (10s) subprocess deadline first
        const blockers = Array.from({ length: 4 }, (_, i) =>
          realRunner.extractVideoInfo(`blkWait000${i}`, { useAuth: false }).catch(() => {}),
        );
        try {
          const waitDeadline = Date.now() + 3_000;
          while (fs.readdirSync(startedDir).length < 4 && Date.now() < waitDeadline) {
            await new Promise((r) => setTimeout(r, 15));
          }
          expect(fs.readdirSync(startedDir).length).toBe(4);

          // Lower the timeout only for the queued request so blockers never release early
          cfg.playback.ytDlpTimeoutMs = 120;
          const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/waitSat0001"));
          expect(res.status).toBe(500);
          const body = (await res.json()) as { error: string };
          expect(body.error).toContain("Semaphore acquire timed out");
          expect(extractCalls).toEqual([false]);
          expect(downloadCalls).toBe(0);
        } finally {
          app.stop();
          await app.awaitShutdown(1000);
          await Promise.allSettled(blockers);
        }
      }

      // Subcase B: Full extraction queue (4 active + 256 queued) fails fast as timeout without Tier 2 / Tier 3
      {
        const cfg = makeTestConfig(path.join(tmpDir, "queue-full"), true);
        cfg.binaries.ytDlp = stubPath;
        cfg.playback.ytDlpTimeoutMs = 10_000;
        const realRunner = createYtDlpRunner(cfg, noopLogger);
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const spyRunner: YtDlpRunner = {
          isBgutilAvailable: () => realRunner.isBgutilAvailable(),
          extractVideoInfo: (videoId, opts) => {
            extractCalls.push(opts.useAuth);
            return realRunner.extractVideoInfo(videoId, opts);
          },
          downloadFormat: async () => {
            downloadCalls++;
            throw new Error("Should not call Tier 3 when extraction queue is saturated");
          },
          stop: () => realRunner.stop?.(),
          awaitShutdown: (timeoutMs) => realRunner.awaitShutdown?.(timeoutMs) ?? Promise.resolve(),
        };

        const app = createApp(cfg, {
          logger: noopLogger,
          innertube: makeMockInnertube(),
          ytDlp: spyRunner,
        });

        // Fill all 4 active permits plus all 256 queue slots
        const fillers = Array.from({ length: 260 }, (_, i) =>
          realRunner
            .extractVideoInfo(`blkQ${String(i).padStart(7, "0")}`, { useAuth: false })
            .catch(() => {}),
        );
        try {
          const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/fullQueue01"));
          expect(res.status).toBe(500);
          const body = (await res.json()) as { error: string };
          expect(body.error).toContain("Semaphore queue full");
          expect(extractCalls).toEqual([false]);
          expect(downloadCalls).toBe(0);
        } finally {
          app.stop();
          await app.awaitShutdown(1000);
          await Promise.allSettled(fillers);
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("rebinds cached and in-flight resolved video URLs to each caller's request origin", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-origin-vid-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      let extractCalls = 0;
      let releaseExtract!: () => void;
      const extractGate = new Promise<void>((resolve) => {
        releaseExtract = resolve;
      });
      let extractStarted!: () => void;
      const extractStartedP = new Promise<void>((resolve) => {
        extractStarted = resolve;
      });

      const innertubeWithRecs = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                    {
                      itag: 140,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                  ],
                },
                secondary_info: {
                  owner: {
                    author: {
                      thumbnails: [{ url: "https://yt3.ggpht.com/chan=s88", width: 88, height: 88 }],
                    },
                    subscriber_count: { text: "10K subscribers" },
                  },
                },
                watch_next_feed: [
                  {
                    type: "Video",
                    id: "recVid12345",
                    title: { text: "Recommended Video" },
                    author: { name: "Rec Channel", id: "UC1234567890123456789012" },
                    duration: { seconds: 90 },
                    view_count: { text: "500 views" },
                    published: { text: "2 days ago" },
                  },
                ],
                storyboards: { boards: [] },
                captions: { caption_tracks: [] },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      app = createApp(makeTestConfig(tmpDir, false), {
        logger: noopLogger,
        innertube: innertubeWithRecs,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId) {
            extractCalls++;
            extractStarted();
            await extractGate;
            return {
              id: videoId,
              title: "Origin Rebind Test",
              duration: 120,
              channel: "Origin Channel",
              channel_id: "UC1234567890123456789012",
              formats: [
                {
                  format_id: "137",
                  ext: "mp4",
                  protocol: "https",
                  container: "mp4_dash",
                  vcodec: "avc1.640028",
                  acodec: "none",
                  width: 1920,
                  height: 1080,
                  fps: 30,
                  tbr: 2000,
                  filesize: 10000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=137&dur=120&expire=1999999999&clen=10000",
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "https",
                  container: "m4a_dash",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  tbr: 128,
                  filesize: 2000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=2000",
                },
                {
                  format_id: "18",
                  ext: "mp4",
                  protocol: "https",
                  vcodec: "avc1.42001E",
                  acodec: "mp4a.40.2",
                  width: 640,
                  height: 360,
                  fps: 30,
                  tbr: 500,
                  filesize: 5000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=18&dur=120&expire=1999999999&clen=5000",
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const assertAllUrlsMatchOrigin = (payload: any, expectedOrigin: string) => {
        expect(payload.dashUrl).toBe(`${expectedOrigin}/api/manifest/dash/id/origVid1234`);
        expect(payload.videoThumbnails.every((t: any) => t.url.startsWith(`${expectedOrigin}/vi/`))).toBe(true);
        expect(payload.authorThumbnails.every((t: any) => t.url.startsWith(`${expectedOrigin}/ggpht/`))).toBe(true);
        expect(payload.adaptiveFormats.length).toBe(2);
        expect(payload.adaptiveFormats.every((f: any) => f.url.startsWith(`${expectedOrigin}/videoplayback?`))).toBe(true);
        expect(payload.formatStreams.length).toBe(1);
        expect(payload.formatStreams.every((f: any) => f.url.startsWith(`${expectedOrigin}/videoplayback?`))).toBe(true);
        expect(payload.recommendedVideos.length).toBe(1);
        expect(
          payload.recommendedVideos[0].videoThumbnails.every((t: any) =>
            t.url.startsWith(`${expectedOrigin}/vi/`),
          ),
        ).toBe(true);
      };

      // Concurrent in-flight callers from two origins share ONE upstream extraction yet each gets its own origin
      const reqA = app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/origVid1234"));
      await extractStartedP;
      const reqB = app.fetch(new Request("http://localhost:9090/api/v1/videos/origVid1234"));
      releaseExtract();

      const [resA, resB] = await Promise.all([reqA, reqB]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(extractCalls).toBe(1);

      const jsonA = (await resA.json()) as any;
      const jsonB = (await resB.json()) as any;
      assertAllUrlsMatchOrigin(jsonA, "http://127.0.0.1:8787");
      assertAllUrlsMatchOrigin(jsonB, "http://localhost:9090");

      // Subsequent cache hits under a third host/port rebind both JSON and DASH MPD without re-extracting
      const resC = await app.fetch(new Request("http://[::1]:8787/api/v1/videos/origVid1234"));
      expect(resC.status).toBe(200);
      assertAllUrlsMatchOrigin(await resC.json(), "http://[::1]:8787");

      const dashC = await app.fetch(new Request("http://[::1]:8787/api/manifest/dash/id/origVid1234"));
      expect(dashC.status).toBe(200);
      const dashXml = await dashC.text();
      expect(dashXml).toContain("<BaseURL>http://[::1]:8787/videoplayback?");
      expect(dashXml).not.toContain("127.0.0.1");
      expect(dashXml).not.toContain("localhost");
      expect(extractCalls).toBe(1);

      // Re-reading from the original origin still returns the original origin cleanly
      const resA2 = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/origVid1234"));
      expect(resA2.status).toBe(200);
      assertAllUrlsMatchOrigin(await resA2.json(), "http://127.0.0.1:8787");
      expect(extractCalls).toBe(1);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("isolates cached video, search, channel search, and playlist origins across callers when allowRemoteBind is enabled", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-poison-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const makeChannelNode = (id: string) => ({
        type: "Channel",
        id,
        author: {
          name: "Found Channel",
          id,
          thumbnails: [{ url: "https://yt3.ggpht.com/ch_avatar=s88", width: 88, height: 88 }],
        },
        subscriber_count: { text: "10K subscribers" },
        video_count: { text: "50 videos" },
        description_snippet: { text: "Channel bio" },
      });

      const makePlaylistNode = (id: string) => ({
        type: "Playlist",
        id,
        title: { text: "Found Playlist" },
        author: { name: "List Owner", id: "UC1234567890123456789012" },
        thumbnails: [{ url: "https://i.ytimg.com/vi/plThumb0001/hqdefault.jpg" }],
        video_count: { text: "2 videos" },
        videos: [
          {
            id: "plPrev00001",
            title: { text: "Preview Video" },
            duration: { seconds: 45 },
          },
        ],
      });

      const makeSearchPage = (pageNum: number): any => ({
        results:
          pageNum === 1
            ? [
                makeVideoNode("srchVid0001", "Search Video 1"),
                makeChannelNode("UC9999999999999999999999"),
                makePlaylistNode("PLsearch0001"),
              ]
            : [makeVideoNode(`srchVid000${pageNum}`, `Search Video ${pageNum}`)],
        has_continuation: pageNum < 2,
        async getContinuation() {
          return makeSearchPage(pageNum + 1);
        },
      });

      const makeChannelSearchFeed = (pageNum: number): any => ({
        videos: [makeVideoNode(`chSrch000${pageNum}`, `Channel Search ${pageNum}`)],
        has_continuation: pageNum < 2,
        async getContinuation() {
          return makeChannelSearchFeed(pageNum + 1);
        },
      });

      const makePlaylistFeed = (batchNum: number): any => ({
        info: {
          title: { text: "LAN Playlist" },
          author: {
            name: { text: "Playlist Author" },
            id: "UC1234567890123456789012",
            thumbnails: [{ url: "https://yt3.ggpht.com/pl_author=s88", width: 88, height: 88 }],
          },
          total_items: "105 videos",
        },
        items: Array.from({ length: batchNum === 1 ? 100 : 5 }, (_, i) =>
          makeVideoNode(`plItem_${batchNum}_${i}`, `Item ${batchNum}-${i}`),
        ),
        has_continuation: batchNum < 2,
        async getContinuation() {
          return makePlaylistFeed(batchNum + 1);
        },
      });

      const fakeInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                    {
                      itag: 140,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                  ],
                },
                secondary_info: {
                  owner: {
                    author: {
                      thumbnails: [{ url: "https://yt3.ggpht.com/vid_author=s88", width: 88, height: 88 }],
                    },
                  },
                },
                watch_next_feed: [makeVideoNode("recLan00001", "LAN Rec")],
                storyboards: { boards: [] },
                captions: { caption_tracks: [] },
              };
            },
            async search() {
              return makeSearchPage(1);
            },
            async getChannel() {
              return {
                metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                async search() {
                  return makeChannelSearchFeed(1);
                },
              };
            },
            async getPlaylist() {
              return makePlaylistFeed(1);
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const remoteConfig: AppConfig = {
        ...makeTestConfig(tmpDir, false),
        host: "0.0.0.0",
        allowRemoteBind: true,
      };
      app = createApp(remoteConfig, {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId) {
            return {
              id: videoId,
              title: "LAN Video",
              duration: 90,
              channel: "LAN Creator",
              channel_id: "UC1234567890123456789012",
              formats: [
                {
                  format_id: "137",
                  ext: "mp4",
                  protocol: "https",
                  container: "mp4_dash",
                  vcodec: "avc1.640028",
                  acodec: "none",
                  width: 1920,
                  height: 1080,
                  fps: 30,
                  tbr: 2000,
                  filesize: 10000,
                  url: "https://rr1---lan.googlevideo.com/videoplayback?itag=137&dur=90&expire=1999999999&clen=10000",
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "https",
                  container: "m4a_dash",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  tbr: 128,
                  filesize: 2000,
                  url: "https://rr1---lan.googlevideo.com/videoplayback?itag=140&dur=90&expire=1999999999&clen=2000",
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const evilOrigin = "http://evil.example:9999";
      const lanOrigin = "http://192.168.1.10:8787";

      // 1) Video & DASH manifest: attacker primes cache with forged Host, victim must only see lanOrigin
      const evilVid = await app.fetch(new Request(`${evilOrigin}/api/v1/videos/lanVid12345`));
      expect(evilVid.status).toBe(200);

      const lanVid = await app.fetch(new Request(`${lanOrigin}/api/v1/videos/lanVid12345`));
      expect(lanVid.status).toBe(200);
      const lanVidText = await lanVid.text();
      expect(lanVidText).not.toContain("evil.example");
      expect(lanVidText).not.toContain("steadytube.invalid");
      const lanVidJson = JSON.parse(lanVidText) as any;
      expect(lanVidJson.dashUrl).toBe(`${lanOrigin}/api/manifest/dash/id/lanVid12345`);
      expect(lanVidJson.adaptiveFormats.every((f: any) => f.url.startsWith(`${lanOrigin}/videoplayback?`))).toBe(true);
      expect(lanVidJson.authorThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/ggpht/`))).toBe(true);
      expect(lanVidJson.recommendedVideos[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      const lanDash = await app.fetch(new Request(`${lanOrigin}/api/manifest/dash/id/lanVid12345`));
      expect(lanDash.status).toBe(200);
      const lanDashXml = await lanDash.text();
      expect(lanDashXml).not.toContain("evil.example");
      expect(lanDashXml).toContain(`<BaseURL>${lanOrigin}/videoplayback?`);

      // Edge case: forged origin matching an upstream YouTube image host must not skip /ggpht rewriting
      const spoofImageOriginVid = await app.fetch(
        new Request("https://yt3.ggpht.com/api/v1/videos/lanVid22222"),
      );
      expect(spoofImageOriginVid.status).toBe(200);
      const lanVid2 = await (await app.fetch(new Request(`${lanOrigin}/api/v1/videos/lanVid22222`))).json() as any;
      expect(lanVid2.authorThumbnails[0].url).toStartWith(`${lanOrigin}/ggpht/`);

      // 2) Search: attacker primes page 1 & page 2 with forged Host, victim reads page 2 (and concurrent page 1)
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/search?q=cats&page=1`))).status).toBe(200);
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/search?q=cats&page=2`))).status).toBe(200);

      const lanSearchP2Res = await app.fetch(new Request(`${lanOrigin}/api/v1/search?q=cats&page=2`));
      expect(lanSearchP2Res.status).toBe(200);
      const lanSearchP2Text = await lanSearchP2Res.text();
      expect(lanSearchP2Text).not.toContain("evil.example");
      expect(lanSearchP2Text).not.toContain("steadytube.invalid");
      const lanSearchP2 = JSON.parse(lanSearchP2Text) as any[];
      expect(lanSearchP2[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      const [evilConcurrentP1, lanConcurrentP1] = await Promise.all([
        app.fetch(new Request(`${evilOrigin}/api/v1/search?q=concurrent&page=1`)),
        app.fetch(new Request(`${lanOrigin}/api/v1/search?q=concurrent&page=1`)),
      ]);
      expect(evilConcurrentP1.status).toBe(200);
      expect(lanConcurrentP1.status).toBe(200);
      const lanConcText = await lanConcurrentP1.text();
      expect(lanConcText).not.toContain("evil.example");
      const lanConcItems = JSON.parse(lanConcText) as any[];
      expect(lanConcItems[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);
      expect(lanConcItems[1].authorThumbnails[0].url).toStartWith(`${lanOrigin}/ggpht/`);
      expect(lanConcItems[2].playlistThumbnail).toStartWith(`${lanOrigin}/ggpht/`);
      expect(lanConcItems[2].videos[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      // 3) Channel search: attacker primes page 1 & page 2, victim reads page 2
      expect(
        (await app.fetch(new Request(`${evilOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=1`))).status,
      ).toBe(200);
      expect(
        (await app.fetch(new Request(`${evilOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=2`))).status,
      ).toBe(200);
      const lanChSearchRes = await app.fetch(
        new Request(`${lanOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=2`),
      );
      expect(lanChSearchRes.status).toBe(200);
      const lanChSearchText = await lanChSearchRes.text();
      expect(lanChSearchText).not.toContain("evil.example");
      expect(JSON.parse(lanChSearchText)[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      // 4) Playlist: attacker primes index=50 & index=150, victim reads cached slice (index=51), page 2 (index=150), and past-end (index=6000)
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/playlists/PLpoison123?index=50`))).status).toBe(200);
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/playlists/PLpoison123?index=150`))).status).toBe(200);

      for (const [idx, expectedCount] of [
        [51, 100],
        [150, 5],
        [6000, 0],
      ] as const) {
        const res = await app.fetch(new Request(`${lanOrigin}/api/v1/playlists/PLpoison123?index=${idx}`));
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain("evil.example");
        expect(text).not.toContain("steadytube.invalid");
        const json = JSON.parse(text) as any;
        expect(json.videos.length).toBe(expectedCount);
        expect(json.authorThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/ggpht/`))).toBe(true);
        for (const v of json.videos) {
          expect(v.videoThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/vi/`))).toBe(true);
        }
      }
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
