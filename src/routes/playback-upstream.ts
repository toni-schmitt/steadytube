import type { Logger } from "../logger.ts";
import { MAX_DASH_HEADER_PROBE_BYTES } from "../media/container-probe.ts";
import { ALLOWED_GOOGLEVIDEO_HOST } from "../media/remote-dash-probe.ts";
import { parseRangeBounds, type StreamTargetRemote } from "../media/video-resolver.ts";
import type { FetchLike } from "../net/ipv4-fetch.ts";
import {
  getEffectiveOutboundRange,
  parseContentRangeHeader,
  validateUpstreamSegmentResponse,
} from "./playback-range.ts";
import { tapStreamHash, withStallWatchdog } from "./stream-guards.ts";

export { ALLOWED_GOOGLEVIDEO_HOST };

export interface PlaybackUpstreamDeps {
  fetchRaw: FetchLike;
  streamStallTimeoutMs: number;
  logger: Logger;
}

export async function fetchUpstreamSegment(
  deps: PlaybackUpstreamDeps,
  req: Request,
  target: StreamTargetRemote,
  outboundRange: string | null,
): Promise<Response> {
  const headers = new Headers(target.httpHeaders);
  // Strip any extractor-provided Range/If-Range (case-insensitive) so only our
  // validated single outboundRange (or none for HEAD/If-Range) is forwarded.
  headers.delete("range");
  headers.delete("if-range");
  headers.set("Accept-Encoding", "identity");
  if (outboundRange) {
    headers.set("Range", outboundRange);
  }
  return await deps.fetchRaw(target.url, {
    method: req.method,
    headers,
    signal: req.signal,
    httpsOnly: true,
    publicIpv4Only: true,
    allowedHost: (h) => ALLOWED_GOOGLEVIDEO_HOST.test(h),
  });
}

export function buildStreamResponse(
  deps: PlaybackUpstreamDeps,
  req: Request,
  upstream: Response,
  target: StreamTargetRemote,
  expectedBodyBytes: number | null,
  markStale: (target: StreamTargetRemote) => void,
): Response {
  const outHeaders = new Headers();
  outHeaders.set("Content-Type", upstream.headers.get("content-type") || target.mimeType);
  outHeaders.set("Accept-Ranges", upstream.headers.get("accept-ranges") || "bytes");

  const contentLength = upstream.headers.get("content-length");
  if (contentLength) {
    outHeaders.set("Content-Length", contentLength);
  } else if (upstream.status === 206 && expectedBodyBytes !== null) {
    outHeaders.set("Content-Length", String(expectedBodyBytes));
  }

  const contentRange = upstream.headers.get("content-range");
  if (contentRange) outHeaders.set("Content-Range", contentRange);

  outHeaders.set("Cache-Control", "private, max-age=300");
  outHeaders.set("X-SteadyTube-Tier", String(target.tier));

  if (req.method === "HEAD" || !upstream.body) {
    return new Response(null, { status: upstream.status, headers: outHeaders });
  }

  let guardedBody = withStallWatchdog(
    upstream.body,
    deps.streamStallTimeoutMs,
    req.signal,
    () => {
      if (req.signal.aborted) return;
      markStale(target);
      deps.logger.warn("Upstream stream stalled/errored mid-chunk; marked stale for recovery", {
        videoId: target.videoId,
        formatId: target.formatId,
        tier: target.tier,
      });
    },
    expectedBodyBytes,
  );

  // Opportunistically fingerprint exact init/index ranges as Shaka fetches them
  if (upstream.status === 206 && target.dashRanges && contentRange) {
    const parsedCr = parseContentRangeHeader(contentRange);
    if (parsedCr && "start" in parsedCr) {
      const rangeLen = parsedCr.end - parsedCr.start + 1;
      if (rangeLen > 0 && rangeLen <= MAX_DASH_HEADER_PROBE_BYTES) {
        const initB = parseRangeBounds(target.dashRanges.init);
        const indexB = parseRangeBounds(target.dashRanges.index);
        if (
          initB &&
          !target.dashRanges.initHash &&
          parsedCr.start === initB.start &&
          parsedCr.end === initB.end
        ) {
          const dr = target.dashRanges;
          guardedBody = tapStreamHash(guardedBody, rangeLen, (hex) => {
            if (!dr.initHash) dr.initHash = hex;
          });
        } else if (
          indexB &&
          !target.dashRanges.indexHash &&
          parsedCr.start === indexB.start &&
          parsedCr.end === indexB.end
        ) {
          const dr = target.dashRanges;
          guardedBody = tapStreamHash(guardedBody, rangeLen, (hex) => {
            if (!dr.indexHash) dr.indexHash = hex;
          });
        }
      }
    }
  }

  return new Response(guardedBody, {
    status: upstream.status,
    headers: outHeaders,
  });
}

export async function proxyDirectUpstream(
  deps: PlaybackUpstreamDeps,
  req: Request,
  upstreamUrl: string,
  extraHeaders: Record<string, string>,
  fallbackMime: string,
  tier: number,
): Promise<Response> {
  const outboundRange = getEffectiveOutboundRange(req);
  const headers = new Headers(extraHeaders);
  headers.delete("range");
  headers.delete("if-range");
  headers.set("Accept-Encoding", "identity");
  if (outboundRange) headers.set("Range", outboundRange);

  try {
    const upstream = await deps.fetchRaw(upstreamUrl, {
      method: req.method,
      headers,
      signal: req.signal,
      httpsOnly: true,
      publicIpv4Only: true,
      allowedHost: (h) => ALLOWED_GOOGLEVIDEO_HOST.test(h),
    });

    if (upstream.status !== 200 && upstream.status !== 206 && upstream.status !== 416) {
      await upstream.body?.cancel().catch(() => {});
      return new Response(null, { status: upstream.status });
    }

    const validation = validateUpstreamSegmentResponse(outboundRange, upstream, 0);
    if (!validation.ok) {
      await upstream.body?.cancel().catch(() => {});
      return new Response("Invalid upstream segment response", { status: 502 });
    }

    const outHeaders = new Headers();
    outHeaders.set("Content-Type", upstream.headers.get("content-type") || fallbackMime);
    outHeaders.set("Accept-Ranges", upstream.headers.get("accept-ranges") || "bytes");
    const cr = upstream.headers.get("content-range");
    if (cr) outHeaders.set("Content-Range", cr);
    outHeaders.set("X-SteadyTube-Tier", String(tier));

    if (upstream.status === 416) {
      await upstream.body?.cancel().catch(() => {});
      outHeaders.set("Content-Length", "0");
      return new Response(null, { status: 416, headers: outHeaders });
    }

    const cl = upstream.headers.get("content-length");
    if (cl) {
      outHeaders.set("Content-Length", cl);
    } else if (upstream.status === 206 && validation.expectedBodyBytes !== null) {
      outHeaders.set("Content-Length", String(validation.expectedBodyBytes));
    }

    if (req.method === "HEAD" || !upstream.body) {
      return new Response(null, { status: upstream.status, headers: outHeaders });
    }

    const guardedBody = withStallWatchdog(
      upstream.body,
      deps.streamStallTimeoutMs,
      req.signal,
      () => {
        if (req.signal.aborted) return;
        deps.logger.warn("Direct ?host= upstream stream stalled mid-chunk");
      },
      validation.expectedBodyBytes,
    );

    return new Response(guardedBody, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch {
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    return new Response("Upstream proxy error", { status: 502 });
  }
}
