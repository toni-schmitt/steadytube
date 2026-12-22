import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { noopLogger } from "../src/logger.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig, ROUTER_CONFIG_OVERRIDES, ROUTER_INNERTUBE_OPTIONS, unusedYtDlp } from "./helpers/app.ts";

const base = "http://127.0.0.1:8787";
let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup) fn();
  cleanup = [];
});

function startApp(innertube: AnonymousInnertubeProvider = makeMockInnertube(ROUTER_INNERTUBE_OPTIONS)) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-router-basics-"));
  const upstreamRequests: string[] = [];
  // Every upstream request answers with a small image; thumbnails and avatars go through fetchRawFn.
  const upstream = async (input: string | URL | Request) => {
    upstreamRequests.push(String(input));
    return new Response(new Uint8Array([0xff, 0xd8, 0xff]), { headers: { "Content-Type": "image/jpeg" } });
  };
  const app = createApp(makeTestConfig(tmpDir, ROUTER_CONFIG_OVERRIDES), {
    logger: noopLogger,
    innertube,
    fetchFn: upstream,
    fetchRawFn: upstream,
    ytDlp: unusedYtDlp,
  });
  cleanup.push(() => {
    app.stop();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return { app, upstreamRequests };
}

describe("router", () => {
  test("sends Vary: Origin on a cacheable response with and without an Origin header", async () => {
    const { app } = startApp();
    const thumbnail = `${base}/vi/dQw4w9WgXcQ/default.jpg`;

    const withoutOrigin = await app.fetch(new Request(thumbnail));
    const withOrigin = await app.fetch(new Request(thumbnail, { headers: { Origin: "http://localhost:3000" } }));
    const preflight = await app.fetch(new Request(thumbnail, { method: "OPTIONS" }));

    expect(withoutOrigin.headers.get("cache-control")).toStartWith("public, max-age=");
    for (const res of [withoutOrigin, withOrigin, preflight]) {
      expect(res.headers.get("vary")).toBe("Origin");
    }
    expect(withoutOrigin.headers.get("access-control-allow-origin")).toBeNull();
    expect(withOrigin.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
  });

  test("answers a preflight with 204 and the allowed methods and headers", async () => {
    const { app } = startApp();

    const res = await app.fetch(
      new Request(`${base}/api/v1/videos/dQw4w9WgXcQ`, {
        method: "OPTIONS",
        headers: { Origin: "app://freetube", "Access-Control-Request-Method": "GET" },
      }),
    );

    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("app://freetube");
    expect(res.headers.get("access-control-allow-methods")).toBe("GET, HEAD, OPTIONS");
    expect(res.headers.get("access-control-allow-headers")).toBe("Range, Content-Type, Authorization");
  });

  test("answers 405 for a method other than GET, HEAD and OPTIONS", async () => {
    const { app } = startApp();

    const res = await app.fetch(new Request(`${base}/health`, { method: "POST" }));

    expect(res.status).toBe(405);
  });

  test("/health answers like /api/v1/stats", async () => {
    const { app } = startApp();

    const res = await app.fetch(new Request(`${base}/health`));

    expect(res.status).toBe(200);
    expect(((await res.json()) as any).software.name).toBe("steadytube");
  });

  test("rejects an encoded traversal in a thumbnail path before any upstream request", async () => {
    const { app, upstreamRequests } = startApp();

    // %2F survives URL parsing, so the thumbnail path check sees it (a literal ../ would be resolved away).
    const res = await app.fetch(new Request(`${base}/vi/..%2F..%2Fetc%2Fpasswd/default.jpg`));

    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "Invalid thumbnail path" });
    expect(upstreamRequests).toEqual([]);
  });

  test.each([
    ["WEB_PAGE_TYPE_PLAYLIST", "VLPLabc_-123", { pageType: "WEB_PAGE_TYPE_PLAYLIST", playlistId: "PLabc_-123" }],
    ["WEB_PAGE_TYPE_BROWSE", "VLPLabc_-123", { pageType: "WEB_PAGE_TYPE_BROWSE", browseId: "VLPLabc_-123" }],
    ["WEB_PAGE_TYPE_PLAYLIST", "VL", { pageType: "WEB_PAGE_TYPE_BROWSE", browseId: "VL" }],
  ])("/api/v1/resolveurl strips VL only for a nonempty playlist ID (%s, %s)", async (pageType, browseId, expected) => {
    const resolveURL = async () => ({ metadata: { page_type: pageType }, payload: { browseId } });
    const innertube = { getClient: async () => ({ resolveURL }) } as unknown as AnonymousInnertubeProvider;
    const { app } = startApp(innertube);
    const target = "https://www.youtube.com/playlist?list=PLabc_-123";

    const res = await app.fetch(new Request(`${base}/api/v1/resolveurl?url=${encodeURIComponent(target)}`));

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expected);
  });

  test("/api/v1/resolveurl maps videos, playlists and other browse pages", async () => {
    const payloads: Record<string, Record<string, string>> = {
      "https://youtu.be/dQw4w9WgXcQ": { videoId: "dQw4w9WgXcQ", params: "8AEB" },
      "https://youtube.com/watch?v=dQw4w9WgXcQ&list=PLx": { videoId: "dQw4w9WgXcQ", playlistId: "PLx" },
      "https://youtube.com/playlist?list=PLx": { playlistId: "PLx" },
      "https://youtube.com/feed/trending": { browseId: "FEtrending" },
      "https://example.com/": {},
    };
    const innertube = {
      getClient: async () => ({ resolveURL: async (target: string) => ({ payload: payloads[target] }) }),
    } as unknown as AnonymousInnertubeProvider;
    const { app } = startApp(innertube);
    const resolve = async (target?: string) => {
      const query = target === undefined ? "" : `?url=${encodeURIComponent(target)}`;
      const res = await app.fetch(new Request(`${base}/api/v1/resolveurl${query}`));
      return [res.status, await res.json()];
    };

    expect(await resolve("https://youtu.be/dQw4w9WgXcQ")).toEqual([
      200,
      { pageType: "WEB_PAGE_TYPE_WATCH", videoId: "dQw4w9WgXcQ", params: "8AEB" },
    ]);
    expect(await resolve("https://youtube.com/watch?v=dQw4w9WgXcQ&list=PLx")).toEqual([
      200,
      { pageType: "WEB_PAGE_TYPE_WATCH", videoId: "dQw4w9WgXcQ" },
    ]);
    expect(await resolve("https://youtube.com/playlist?list=PLx")).toEqual([
      200,
      { pageType: "WEB_PAGE_TYPE_PLAYLIST", playlistId: "PLx" },
    ]);
    expect(await resolve("https://youtube.com/feed/trending")).toEqual([
      200,
      { pageType: "WEB_PAGE_TYPE_BROWSE", browseId: "FEtrending" },
    ]);
    expect(await resolve("https://example.com/")).toEqual([404, { error: "Could not resolve URL" }]);
    expect(await resolve()).toEqual([400, { error: "Missing url parameter" }]);
  });
});
