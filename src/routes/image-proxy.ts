import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { Semaphore, SemaphoreBusyError, TtlLruCache } from "../cache/memory-cache.ts";
import { readBoundedResponseBytes, type FetchLike } from "../net/ipv4-fetch.ts";
import { getAbortError } from "../net/abort.ts";
import { runSharedCached, type SharedInflightEntry } from "./shared-inflight.ts";
import { MAX_SEMAPHORE_QUEUE_SIZE, SEMAPHORE_WAIT_TIMEOUT_MS } from "./proxy-limits.ts";

interface CachedBinary {
  status: number;
  contentType: string;
  body: Uint8Array<ArrayBuffer>;
}

const VALID_VI_PATH = /^\/vi\/[A-Za-z0-9_-]{6,20}\/[A-Za-z0-9_.-]+\.(jpg|jpeg|webp|png)$/i;
const ALLOWED_IMAGE_HOST = /^(?:i\d*\.ytimg\.com|yt\d+\.ggpht\.com|yt\d+\.googleusercontent\.com|lh\d+\.googleusercontent\.com)$/i;
const UPSTREAM_PROXY_TIMEOUT_MS = 20_000;
const MIN_MAX_IMAGE_PROXY_BYTES = 10 * 1024 * 1024; // 10 MiB hard cap for uncached image proxying
const MAX_THUMB_CACHE_BYTES = 64 * 1024 * 1024; // 64 MiB total RAM cap for thumbnail cache

export class ImageProxyRoutes {
  private readonly thumbCache: TtlLruCache<string, CachedBinary>;
  private readonly thumbInflight = new Map<string, SharedInflightEntry<CachedBinary>>();
  private readonly thumbSemaphore = new Semaphore(48, MAX_SEMAPHORE_QUEUE_SIZE);

  constructor(
    private readonly config: AppConfig,
    private readonly fetchRawFn: FetchLike,
    private readonly logger: Logger,
  ) {
    this.thumbCache = new TtlLruCache<string, CachedBinary>(
      config.thumbnails.maxEntries,
      config.thumbnails.cacheTtlSec * 1000,
      {
        maxTotalBytes: MAX_THUMB_CACHE_BYTES,
        sizeOf: (v) => v.body.byteLength,
      },
    );
  }

  /**
   * GET /vi/<videoId>/<file>.jpg -> https://i.ytimg.com/vi/<videoId>/<file>.jpg (IPv4 + LRU cache)
   */
  async handleVideoThumbnail(
    pathname: string,
    method: string,
    reqSignal?: AbortSignal,
  ): Promise<Response> {
    if (!VALID_VI_PATH.test(pathname)) {
      return Response.json({ error: "Invalid thumbnail path" }, { status: 400 });
    }

    const upstreamUrl = `https://i.ytimg.com${pathname}`;
    return await this.serveCachedImage(`vi:${pathname}`, [upstreamUrl], method, reqSignal);
  }

  /**
   * GET /ggpht/<rest> -> https://i.ytimg.com/<rest> for /vi/ and /sb/, else https://yt3.ggpht.com/<rest>
   *   (fallbacks yt3.googleusercontent.com, then i.ytimg.com)
   */
  async handleGgphtProxy(
    pathname: string,
    search: string,
    method: string,
    reqSignal?: AbortSignal,
  ): Promise<Response> {
    const rest = pathname.slice("/ggpht".length);
    if (
      !rest ||
      !rest.startsWith("/") ||
      rest.includes("..") ||
      rest.includes("@") ||
      /%2e|%2f|%5c|%00/i.test(rest)
    ) {
      return Response.json({ error: "Invalid image proxy path" }, { status: 400 });
    }

    const pathWithQuery = `${rest}${search}`;
    // The rewrite maps every i.ytimg.com path to /ggpht/, so a path that is neither /vi/ nor /sb/
    // (such as /vi_webp/, /an_webp/ or /pl_c/) falls back to i.ytimg.com after both yt3 hosts miss.
    const candidates = rest.startsWith("/vi/") || rest.startsWith("/sb/")
      ? [`https://i.ytimg.com${pathWithQuery}`]
      : [
          `https://yt3.ggpht.com${pathWithQuery}`,
          `https://yt3.googleusercontent.com${pathWithQuery}`,
          `https://i.ytimg.com${pathWithQuery}`,
        ];

    return await this.serveCachedImage(`ggpht:${pathWithQuery}`, candidates, method, reqSignal);
  }

  private async serveCachedImage(
    cacheKey: string,
    candidateUrls: string[],
    method: string,
    reqSignal?: AbortSignal,
  ): Promise<Response> {
    if (reqSignal?.aborted) {
      return new Response(null, { status: 499 });
    }
    try {
      const entry = await runSharedCached(
        this.thumbCache,
        this.thumbInflight,
        cacheKey,
        reqSignal,
        async (sharedSignal) => {
          return await this.thumbSemaphore.run(
            () => this.fetchImageCandidates(candidateUrls, sharedSignal),
            SEMAPHORE_WAIT_TIMEOUT_MS,
            sharedSignal,
          );
        },
      );

      if (entry.status !== 200) {
        return new Response(null, { status: entry.status });
      }

      return new Response(method === "HEAD" ? null : entry.body, {
        status: 200,
        headers: {
          "Content-Type": entry.contentType,
          "Content-Length": String(entry.body.byteLength),
          "Cache-Control": `public, max-age=${this.config.thumbnails.cacheTtlSec}`,
        },
      });
    } catch (err) {
      if (reqSignal?.aborted) {
        return new Response(null, { status: 499 });
      }
      if (err instanceof SemaphoreBusyError) {
        this.logger.warn("Image proxy queue busy", { error: err.message });
        return new Response("Upstream image proxy busy", { status: 503 });
      }
      const errMsg = err instanceof Error ? err.message : String(err);
      this.logger.warn("Image IPv4 proxy error", {
        imageKind: cacheKey.startsWith("vi:") ? "thumbnail" : "ggpht",
        error: errMsg,
      });
      return new Response(null, { status: 502 });
    }
  }

  /**
   * Fetches the candidate URLs in order until one succeeds, moving to the next one only after a
   * 404 or a 400. Runs while holding a thumbnail semaphore permit.
   */
  private async fetchImageCandidates(
    candidateUrls: string[],
    sharedSignal: AbortSignal,
  ): Promise<{ value: CachedBinary; ttlMs: number; cache: boolean }> {
    let lastStatus = 404;
    let lastType = "image/jpeg";

    const maxProxyImageBytes = Math.max(
      this.config.thumbnails.maxEntryBytes,
      MIN_MAX_IMAGE_PROXY_BYTES,
    );

    for (const url of candidateUrls) {
      if (sharedSignal.aborted) {
        throw getAbortError(sharedSignal);
      }
      const attemptSignal = AbortSignal.any([
        sharedSignal,
        AbortSignal.timeout(UPSTREAM_PROXY_TIMEOUT_MS),
      ]);
      const res = await this.fetchRawFn(url, {
        method: "GET",
        timeoutMs: UPSTREAM_PROXY_TIMEOUT_MS,
        signal: attemptSignal,
        httpsOnly: true,
        publicIpv4Only: true,
        allowedHost: (h) => ALLOWED_IMAGE_HOST.test(h),
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36",
          Accept: "image/webp,image/apng,image/*,*/*;q=0.8",
        },
      });
      lastStatus = res.status;
      lastType = res.headers.get("content-type") || "image/jpeg";
      if (res.ok) {
        const bytes = await readBoundedResponseBytes(res, maxProxyImageBytes);
        const shouldCache = bytes.byteLength <= this.config.thumbnails.maxEntryBytes;
        return {
          value: { status: 200, contentType: lastType, body: bytes },
          ttlMs: this.config.thumbnails.cacheTtlSec * 1000,
          cache: shouldCache,
        };
      }
      await res.body?.cancel().catch(() => {});
      // The yt3 hosts answer 400, not 404, for an i.ytimg.com path such as /vi_webp/.
      if (res.status !== 404 && res.status !== 400) break;
    }

    return {
      value: { status: lastStatus, contentType: lastType, body: new Uint8Array(0) },
      ttlMs: 60_000,
      cache: lastStatus === 404,
    };
  }
}
