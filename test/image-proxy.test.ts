import { describe, expect, test } from "bun:test";
import os from "node:os";
import path from "node:path";
import { rewriteImageToOrigin } from "../src/innertube/mapper-helpers.ts";
import { noopLogger } from "../src/logger.ts";
import type { FetchLike } from "../src/net/ipv4-fetch.ts";
import { ImageProxyRoutes } from "../src/routes/image-proxy.ts";
import { makeTestConfig } from "./helpers/app.ts";

const origin = "http://127.0.0.1:8787";

/** Routes whose upstream serves an image from `servingHost` only; other hosts answer `missStatus`. */
function routesServedBy(servingHost: string, missStatus = 404) {
  const requested: string[] = [];
  const fetchRawFn: FetchLike = async (input) => {
    const url = String(input);
    requested.push(url);
    return new URL(url).hostname === servingHost
      ? new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { "Content-Type": "image/jpeg" } })
      : new Response(null, { status: missStatus });
  };
  const config = makeTestConfig(path.join(os.tmpdir(), "steadytube-image-proxy"));
  return { routes: new ImageProxyRoutes(config, fetchRawFn, noopLogger), requested };
}

describe("/ggpht/ image proxy", () => {
  // The yt3 hosts answer 400 for an i.ytimg.com path; a missing image answers 404.
  describe.each([400, 404])("after yt3 misses with %i", (missStatus) => {
    test.each([
      "/vi_webp/dQw4w9WgXcQ/hqdefault.webp",
      "/an_webp/dQw4w9WgXcQ/mqdefault_6s.webp?du=3000",
      "/pl_c/PLabcdefghij/studio_square_thumbnail.jpg",
    ])("serves the rewritten i.ytimg.com URL %s from i.ytimg.com", async (upstreamPath) => {
      const { routes, requested } = routesServedBy("i.ytimg.com", missStatus);
      const rewritten = new URL(rewriteImageToOrigin(`https://i.ytimg.com${upstreamPath}`, origin));

      const res = await routes.handleGgphtProxy(rewritten.pathname, rewritten.search, "GET");

      expect(res.status).toBe(200);
      expect(requested).toEqual([
        `https://yt3.ggpht.com${upstreamPath}`,
        `https://yt3.googleusercontent.com${upstreamPath}`,
        `https://i.ytimg.com${upstreamPath}`,
      ]);
    });
  });

  test("fetches an avatar from yt3.ggpht.com without trying other hosts", async () => {
    const { routes, requested } = routesServedBy("yt3.ggpht.com");

    const res = await routes.handleGgphtProxy("/ggpht/ytc/AIdro_abc=s88-c-k-c0x00ffffff-no-rj", "", "GET");

    expect(res.status).toBe(200);
    expect(requested).toEqual(["https://yt3.ggpht.com/ytc/AIdro_abc=s88-c-k-c0x00ffffff-no-rj"]);
  });
});
