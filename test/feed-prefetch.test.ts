import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import { MediaProxyRoutes } from "../src/routes/media-proxy.ts";
import { makeTestConfig } from "./helpers/app.ts";

afterEach(() => setSystemTime());

describe("feed prefetch", () => {
  test("stop() drops queued prefetches and lets the running one finish", async () => {
    const config = makeTestConfig(path.join(os.tmpdir(), "steadytube-feed-prefetch"));
    // One worker, so the second sibling waits in the queue while the first one runs.
    config.rss.maxConcurrentUpstream = 1;
    const fetched: string[] = [];
    let releaseRunning = () => {};
    let heldId = "";
    const routes = new MediaProxyRoutes(
      config,
      async (input) => {
        const id = new URL(String(input)).searchParams.get("playlist_id")!;
        fetched.push(id);
        if (id === heldId) {
          heldId = "";
          await new Promise<void>((resolve) => {
            releaseRunning = resolve;
          });
        }
        return new Response("<feed/>", { status: 200 });
      },
      undefined,
      noopLogger,
      // No hedge or retry within the test, and no history file.
      { feedHedgeDelayMs: 60_000, feedAttemptTimeoutMs: 60_000, persistFeedFamilies: false },
    );
    const [first, second, third] = ["UULFfirst00001", "UULFsecond0001", "UULFthird00001"];

    // A first refresh teaches the history the family; its feeds are cached for 300 s.
    setSystemTime(new Date("2026-01-01T00:00:00Z"));
    for (const id of [first, second, third]) await routes.handleFeed("playlist", id, "GET");
    fetched.length = 0;

    // The next refresh, after the cache has expired, prefetches the two siblings on one worker.
    setSystemTime(new Date("2026-01-01T00:10:00Z"));
    heldId = second;
    const triggering = routes.handleFeed("playlist", first, "GET");
    expect((await triggering).status).toBe(200);
    expect(fetched).toEqual([first, second]);

    routes.stop();
    releaseRunning();
    // Joins the running prefetch, so the wait below starts once it has finished; a worker that
    // kept going would then fetch the third feed within a few microtasks.
    expect((await routes.handleFeed("playlist", second, "GET")).status).toBe(200);
    await Bun.sleep(50);

    expect(fetched).toEqual([first, second]);
  });
});
