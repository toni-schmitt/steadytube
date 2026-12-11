import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import { MediaProxyRoutes } from "../src/routes/media-proxy.ts";
import { makeTestConfig } from "./helpers/app.ts";

afterEach(() => setSystemTime());

/**
 * Feed routes on one prefetch worker whose upstream records each requested feed id. The request
 * for `held.id` waits until `release` is called and then answers `held.status`.
 */
function makeRoutes() {
  const config = makeTestConfig(path.join(os.tmpdir(), "steadytube-feed-prefetch"));
  config.rss.maxConcurrentUpstream = 1;
  const fetched: string[] = [];
  const held = { id: "", status: 200, release: () => {} };
  const routes = new MediaProxyRoutes(
    config,
    async (input) => {
      const params = new URL(String(input)).searchParams;
      const id = params.get("playlist_id") ?? params.get("channel_id")!;
      fetched.push(id);
      if (id === held.id) {
        held.id = "";
        await new Promise<void>((resolve) => {
          held.release = resolve;
        });
        return new Response("<feed/>", { status: held.status });
      }
      return new Response("<feed/>", { status: 200 });
    },
    undefined,
    noopLogger,
    // No hedge or retry within the test, and no history file.
    { feedHedgeDelayMs: 60_000, feedAttemptTimeoutMs: 60_000, persistFeedFamilies: false },
  );
  return { routes, fetched, held };
}

describe("feed prefetch", () => {
  test("stop() drops queued prefetches and lets the running one finish", async () => {
    const { routes, fetched, held } = makeRoutes();
    const [first, second, third] = ["UULFfirst00001", "UULFsecond0001", "UULFthird00001"];

    // A first refresh teaches the history the family; its feeds are cached for 300 s.
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    for (const id of [first, second, third]) await routes.handleFeed("playlist", id, "GET");
    fetched.length = 0;

    // The next refresh, after the cache has expired, prefetches the two siblings on one worker.
    setSystemTime(new Date("2026-01-01T00:10:00Z"));
    held.id = second;
    expect((await routes.handleFeed("playlist", first, "GET")).status).toBe(200);
    expect(fetched).toEqual([first, second]);

    routes.stop();
    held.release();
    // Joins the running prefetch, so the wait below starts once it has finished; a worker that
    // kept going would then fetch the third feed within a few microtasks.
    expect((await routes.handleFeed("playlist", second, "GET")).status).toBe(200);
    await Bun.sleep(50);

    expect(fetched).toEqual([first, second]);
  });

  test("a playlist that answers 404 after stop() does not prefetch its channel feed", async () => {
    const { routes, fetched, held } = makeRoutes();
    // A channel's uploads playlist; on a 404 the proxy would prefetch the channel feed next.
    const channelSuffix = "abcdefghijklmnopqrstuv";
    Object.assign(held, { id: `UU${channelSuffix}`, status: 404 });

    const playlist = routes.handleFeed("playlist", `UU${channelSuffix}`, "GET");
    await Bun.sleep(0);
    routes.stop();
    held.release();

    expect((await playlist).status).toBe(404);
    await Bun.sleep(50);
    expect(fetched).toEqual([`UU${channelSuffix}`]);
  });
});
