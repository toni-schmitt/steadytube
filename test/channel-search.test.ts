import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES } from "./helpers/app.ts";

describe("channel search sessions", () => {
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

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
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

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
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

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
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
});
