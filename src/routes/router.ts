import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import type { EphemeralStore } from "../cache/ephemeral-store.ts";
import type { VideoResolver } from "../media/video-resolver.ts";
import { VALID_VIDEO_ID_RE } from "../media/ytdlp.ts";
import type { BrowseRoutes } from "./browse.ts";
import type { MediaProxyRoutes } from "./media-proxy.ts";
import { handleStats } from "./stats.ts";
import type { VideoRoutes } from "./video.ts";
import type { VideoPlaybackRoute } from "./videoplayback.ts";

export interface RouterDeps {
  resolver: VideoResolver;
  ephemeralStore: EphemeralStore;
  mediaProxy: MediaProxyRoutes;
  videoRoutes: VideoRoutes;
  playbackRoute: VideoPlaybackRoute;
  browseRoutes: BrowseRoutes;
  startedAtSec: number;
  allowRemoteBind?: boolean;
  logger?: Logger;
}

const LOOPBACK_HOST_RE = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;

function isAllowedOrigin(origin: string): boolean {
  if (origin.startsWith("file://") || origin.startsWith("app://")) return true;
  try {
    const parsed = new URL(origin);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")
    );
  } catch {
    return false;
  }
}

function addCorsHeaders(res: Response, allowedOrigin: string | null): Response {
  const apply = (headers: Headers) => {
    // Also without an Origin: a cacheable response stored for a request without one carries no
    // Access-Control-Allow-Origin, and a browser must not reuse it for a cross-origin request.
    headers.append("Vary", "Origin");
    if (allowedOrigin) {
      headers.set("Access-Control-Allow-Origin", allowedOrigin);
    }
    headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
    headers.set("Access-Control-Allow-Headers", "Range, Content-Type, Authorization");
    headers.set(
      "Access-Control-Expose-Headers",
      "Content-Length, Content-Range, Accept-Ranges, X-SteadyTube-Tier",
    );
  };

  try {
    apply(res.headers);
    return res;
  } catch {
    const headers = new Headers(res.headers);
    apply(headers);
    return new Response(res.body, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }
}

function normalizePathname(pathname: string): string {
  if (pathname.length > 1) {
    return pathname.replace(/\/+$/, "") || "/";
  }
  return pathname;
}

export function createRequestHandler(deps: RouterDeps) {
  const logger = deps.logger ?? noopLogger;
  const enforceLoopbackHost = deps.allowRemoteBind !== true;

  return async function handleRequest(req: Request): Promise<Response> {
    const startMs = performance.now();
    const url = new URL(req.url);
    const origin = url.origin;
    const method = req.method.toUpperCase();
    const pathname = normalizePathname(url.pathname);

    // Block DNS rebinding when bound to loopback
    const hostHeader = req.headers.get("host");
    if (
      enforceLoopbackHost &&
      (!LOOPBACK_HOST_RE.test(url.host) || (hostHeader !== null && !LOOPBACK_HOST_RE.test(hostHeader.trim())))
    ) {
      return Response.json({ error: "Forbidden Host header" }, { status: 403 });
    }

    // Block arbitrary cross-site browser webpages from calling localhost SteadyTube
    const reqOrigin = req.headers.get("origin");
    let corsOrigin: string | null = null;
    if (reqOrigin !== null) {
      if (!isAllowedOrigin(reqOrigin)) {
        return Response.json({ error: "Forbidden Origin" }, { status: 403 });
      }
      corsOrigin = reqOrigin;
    }

    if (method === "OPTIONS") {
      return addCorsHeaders(new Response(null, { status: 204 }), corsOrigin);
    }

    let response: Response;

    try {
      response = await dispatch(req, url, pathname, method, origin, deps);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      logger.error("Unhandled route error", { method, pathname, error: msg });
      response = Response.json({ error: msg }, { status: 500 });
    }

    // Playback logs its final body outcome. A second 206 here would only mean
    // headers are ready, even if the body fails or the player cancels it later.
    const elapsedMs = Math.round(performance.now() - startMs);
    if (pathname !== "/videoplayback" && !pathname.startsWith("/vi/") && !pathname.startsWith("/ggpht/")) {
      const slow = elapsedMs >= 5_000;
      logger[slow ? "info" : "debug"]("HTTP request", {
        method,
        path: pathname.slice(0, 256),
        status: response.status,
        elapsedMs,
      });
    }

    return addCorsHeaders(response, corsOrigin);
  };
}

function safeDecodeParam(raw: string): string | null {
  try {
    const decoded = decodeURIComponent(raw);
    // Reject decoded path separators and ASCII control characters
    if (/[/\\\x00-\x1f\x7f]/.test(decoded)) {
      return null;
    }
    return decoded;
  } catch {
    return null;
  }
}

async function dispatch(
  req: Request,
  url: URL,
  pathname: string,
  method: string,
  origin: string,
  deps: RouterDeps,
): Promise<Response> {
  if (method !== "GET" && method !== "HEAD") {
    return Response.json({ error: "Method Not Allowed" }, { status: 405 });
  }

  // Health & stats
  if (pathname === "/api/v1/stats" || pathname === "/health") {
    return handleStats(deps.resolver, deps.ephemeralStore, deps.startedAtSec);
  }

  // Stream proxy (/videoplayback)
  if (pathname === "/videoplayback") {
    return await deps.playbackRoute.handle(req, url, origin);
  }

  // Anonymous IPv4 browsing routes
  if (pathname === "/api/v1/search/suggestions") {
    return await deps.browseRoutes.handleSearchSuggestions(url);
  }

  if (pathname === "/api/v1/search") {
    return await deps.browseRoutes.handleSearch(url, origin);
  }

  if (pathname === "/api/v1/resolveurl") {
    return await deps.browseRoutes.handleResolveUrl(url);
  }

  // The route functions are synchronous. They return a malformed-parameter answer as a plain
  // Response, a handler's promise unawaited, or null when no route matches, so neither a handler
  // start nor a plain answer waits an extra microtask; only a handler's promise is awaited here.
  const routeResponse =
    dispatchMediaRoute(req, url, pathname, method, deps) ??
    dispatchVideoRoute(req, url, pathname, origin, deps) ??
    dispatchBrowseRoute(url, pathname, origin, deps);
  if (routeResponse === null) {
    return Response.json({ error: `Not Found: ${pathname}` }, { status: 404 });
  }
  if (routeResponse instanceof Response) return routeResponse;
  return await routeResponse;
}

/** Thumbnails, avatars and RSS feeds. Returns null when the path is not a media route. */
function dispatchMediaRoute(
  req: Request,
  url: URL,
  pathname: string,
  method: string,
  deps: RouterDeps,
): Response | Promise<Response> | null {
  // Thumbnails (/vi/<videoId>/<file>.jpg)
  if (pathname.startsWith("/vi/")) {
    return deps.mediaProxy.handleVideoThumbnail(pathname, method, req.signal);
  }

  // Avatars / banners / storyboards (/ggpht/*)
  if (pathname.startsWith("/ggpht/")) {
    return deps.mediaProxy.handleGgphtProxy(pathname, url.search, method, req.signal);
  }

  // RSS subscription feeds
  const feedPlaylistMatch = /^\/feed\/playlist\/([^/]+)$/.exec(pathname);
  if (feedPlaylistMatch) {
    const id = safeDecodeParam(feedPlaylistMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    return deps.mediaProxy.handleFeed("playlist", id, method, req.signal);
  }

  const feedChannelMatch = /^\/feed\/channel\/([^/]+)$/.exec(pathname);
  if (feedChannelMatch) {
    const id = safeDecodeParam(feedChannelMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    return deps.mediaProxy.handleFeed("channel", id, method, req.signal);
  }

  return null;
}

/** Video playback & manifests. Returns null when the path is not a video route. */
function dispatchVideoRoute(
  req: Request,
  url: URL,
  pathname: string,
  origin: string,
  deps: RouterDeps,
): Response | Promise<Response> | null {
  const videoMatch = /^\/api\/v1\/videos\/([^/]+)$/.exec(pathname);
  if (videoMatch) {
    const id = safeDecodeParam(videoMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    return deps.videoRoutes.handleVideo(id, origin);
  }

  const dashMatch = /^\/api\/manifest\/dash\/id\/([^/]+)$/.exec(pathname);
  if (dashMatch) {
    const id = safeDecodeParam(dashMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    return deps.videoRoutes.handleDashManifest(id, origin);
  }

  const captionsMatch = /^\/api\/v1\/captions\/([^/]+)$/.exec(pathname);
  if (captionsMatch) {
    const id = safeDecodeParam(captionsMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    return deps.videoRoutes.handleCaptions(id, url, req.signal);
  }

  const storyboardsMatch = /^\/api\/v1\/storyboards\/([^/]+)$/.exec(pathname);
  if (storyboardsMatch) {
    const id = safeDecodeParam(storyboardsMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    return deps.videoRoutes.handleStoryboards(id, url, origin);
  }

  return null;
}

/** Channel, comment and playlist pages. Returns null when the path is not a browse route. */
function dispatchBrowseRoute(
  url: URL,
  pathname: string,
  origin: string,
  deps: RouterDeps,
): Response | Promise<Response> | null {
  const channelTabMatch = /^\/api\/v1\/channels\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (channelTabMatch) {
    const channelId = safeDecodeParam(channelTabMatch[1]!);
    const tab = safeDecodeParam(channelTabMatch[2]!);
    if (channelId === null || tab === null) {
      return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    }
    return deps.browseRoutes.handleChannelTab(
      channelId,
      tab.toLowerCase(),
      url,
      origin,
    );
  }

  const channelMatch = /^\/api\/v1\/channels\/([^/]+)$/.exec(pathname);
  if (channelMatch) {
    const id = safeDecodeParam(channelMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    return deps.browseRoutes.handleChannel(id, origin);
  }

  const commentsMatch = /^\/api\/v1\/comments\/([^/]+)$/.exec(pathname);
  if (commentsMatch) {
    const id = safeDecodeParam(commentsMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    if (!VALID_VIDEO_ID_RE.test(id)) {
      return Response.json({ error: "Invalid video id" }, { status: 400 });
    }
    return deps.browseRoutes.handleComments(id, url, origin);
  }

  const playlistMatch = /^\/api\/v1\/playlists\/([^/]+)$/.exec(pathname);
  if (playlistMatch) {
    const id = safeDecodeParam(playlistMatch[1]!);
    if (id === null) return Response.json({ error: "Malformed path parameter" }, { status: 400 });
    return deps.browseRoutes.handlePlaylist(id, url, origin);
  }

  return null;
}
