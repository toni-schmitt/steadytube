import { describe, expect, test } from "bun:test";
import os from "node:os";
import type { FetchLike } from "../src/net/ipv4-fetch.ts";
import { MediaProxyRoutes } from "../src/routes/media-proxy.ts";
import { makeTestConfig } from "./helpers/app.ts";

const atom = '<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>Uploads</title></feed>';
const html = "<!doctype html><html><body>Temporarily unavailable</body></html>";

function makeFeedRequest(fetchFn: FetchLike, feedHedgeDelayMs?: number) {
  const routes = new MediaProxyRoutes(makeTestConfig(os.tmpdir()), fetchFn, undefined, undefined, {
    feedHedgeDelayMs,
    feedRetryBackoffMs: 0,
    persistFeedFamilies: false,
  });
  return () => routes.handleFeed("playlist", "UULFtestfeed", "GET");
}

describe("RSS feed HTML error pages", () => {
  test("concurrent requests share one retry after a 200 HTML page and cache the recovered feed", async () => {
    const calls: Array<{ freshConnection?: boolean; alternateIpv4?: boolean }> = [];
    const get = makeFeedRequest(async (_, init) => {
      calls.push({ freshConnection: init?.freshConnection, alternateIpv4: init?.alternateIpv4 });
      return calls.length === 1
        ? new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8" } })
        : new Response(atom, { headers: { "Content-Type": "application/atom+xml" } });
    });

    const [first, shared] = await Promise.all([get(), get()]);
    expect(first.status).toBe(200);
    expect(await first.text()).toBe(atom);
    expect(await shared.text()).toBe(atom);
    expect(await (await get()).text()).toBe(atom);
    expect(calls).toEqual([
      { freshConnection: false, alternateIpv4: false },
      { freshConnection: true, alternateIpv4: true },
    ]);
  });

  test("two HTML pages return 502 and leave the next refresh free to recover", async () => {
    let calls = 0;
    const get = makeFeedRequest(async () => {
      if (++calls > 2) return new Response(atom);
      return new Response('\uFEFF \n<!-- maintenance -->\n<HTML lang="en"><title>Unavailable</title></HTML>', {
        headers: { "Content-Type": "application/atom+xml" },
      });
    });

    const failed = await get();
    expect(failed.status).toBe(502);
    expect(await failed.text()).toBe("Upstream feed fetch failed");
    expect(calls).toBe(2);
    expect(await (await get()).text()).toBe(atom);
    expect(calls).toBe(3);
  });

  test("an HTML fragment on retry cannot replace the original 503", async () => {
    let calls = 0;
    const get = makeFeedRequest(async () => ++calls === 1
      ? new Response("Maintenance", { status: 503 })
      : new Response("<h1>Try again later</h1>", { headers: { "Content-Type": "text/html" } }),
    );

    const response = await get();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("Maintenance");
    expect(calls).toBe(2);
  });

  test.each(["primary", "hedge"])("a faster HTML %s cannot beat a valid feed", async (badAttempt) => {
    const hedgeStarted = Promise.withResolvers<void>();
    let calls = 0;
    const get = makeFeedRequest(async (_, init) => {
      calls++;
      const attempt = init?.freshConnection ? "hedge" : "primary";
      if (attempt === "hedge") hedgeStarted.resolve();
      else await hedgeStarted.promise;
      if (attempt === badAttempt) return new Response(html);
      await Bun.sleep(0);
      init?.signal?.throwIfAborted();
      return new Response(atom);
    }, 0);

    expect(await (await get()).text()).toBe(atom);
    expect(await (await get()).text()).toBe(atom);
    expect(calls).toBe(2);
  });

  test.each(["text/html", "missing"])("a feed containing HTML is accepted when Content-Type is %s", async (type) => {
    const feed = "<feed><entry><content><![CDATA[<html><body>Video</body></html>]]></content></entry></feed>";
    let calls = 0;
    const get = makeFeedRequest(async () => {
      calls++;
      const response = new Response(feed);
      if (type === "missing") response.headers.delete("Content-Type");
      else response.headers.set("Content-Type", type);
      return response;
    });

    expect(await (await get()).text()).toBe(feed);
    expect(calls).toBe(1);
  });
});
