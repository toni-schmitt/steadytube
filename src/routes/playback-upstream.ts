import { parseByteRangeSpec, parseHttpRangeHeader } from "../cache/http-range.ts";
import type { Logger } from "../logger.ts";
import { MAX_DASH_HEADER_PROBE_BYTES } from "../media/container-probe.ts";
import { ALLOWED_GOOGLEVIDEO_HOST } from "../media/remote-dash-probe.ts";
import { parseRangeBounds, type StreamTargetRemote } from "../media/video-resolver.ts";
import type { FetchLike } from "../net/ipv4-fetch.ts";
import {
  getEffectiveOutboundRange,
  parseContentRangeHeader,
  type UpstreamValidationResult,
  validateUpstreamSegmentResponse,
} from "./playback-range.ts";
import { tapBodyOutcome, tapStreamHash, withStallWatchdog } from "./stream-guards.ts";

export { ALLOWED_GOOGLEVIDEO_HOST };

export interface PlaybackUpstreamDeps {
  fetchRaw: FetchLike;
  streamStallTimeoutMs: number;
  logger: Logger;
}

// Large single ranges can trickle past the player's request deadline without ever stalling.
// Only split explicit start-end ranges when the exact stream size is known.
const PART_BYTES = 8 * 1024 * 1024;

function largeSegment(range: string | null, total: number) {
  if (!range || !Number.isSafeInteger(total) || total <= PART_BYTES) return null;
  const spec = parseByteRangeSpec(range);
  if (!spec?.rawStart || !spec.rawEnd) return null;
  const parsed = parseHttpRangeHeader(range, total);
  if (parsed === "unsatisfiable" || parsed.end - parsed.start + 1 <= PART_BYTES) return null;
  return parsed;
}

export async function fetchUpstreamSegment(
  deps: PlaybackUpstreamDeps,
  req: Request,
  target: StreamTargetRemote,
  outboundRange: string | null,
  expectedTotal: number,
): Promise<{ res: Response; validation: UpstreamValidationResult }> {
  const fetchRange = (range: string | null, signal: AbortSignal) => {
    const headers = new Headers(target.httpHeaders);
    // Discard extractor ranges and validators so only the range selected for this request is sent.
    headers.delete("range");
    headers.delete("if-range");
    headers.set("Accept-Encoding", "identity");
    if (range) headers.set("Range", range);
    return deps.fetchRaw(target.url, {
      method: req.method,
      headers,
      signal,
      httpsOnly: true,
      publicIpv4Only: true,
      allowedHost: (h) => ALLOWED_GOOGLEVIDEO_HOST.test(h),
    });
  };

  const segment = largeSegment(outboundRange, expectedTotal);
  const firstRange = segment ? `bytes=${segment.start}-${segment.start + PART_BYTES - 1}` : outboundRange;
  const res = await fetchRange(firstRange, req.signal);
  const validation = validateUpstreamSegmentResponse(firstRange, res, expectedTotal);
  if (!segment || !validation.ok) return { res, validation };
  if (res.status !== 206 || !res.body) {
    return { res, validation: { ok: false, reason: "recoverable_protocol" } };
  }

  const { start, end } = segment;
  const headers = new Headers(res.headers);
  headers.set("Content-Range", `bytes ${start}-${end}/${expectedTotal}`);
  headers.set("Content-Length", String(end - start + 1));
  const body = joinSegmentParts(res.body, start, end, expectedTotal, req.signal, fetchRange, deps.logger);
  return {
    res: new Response(body, { status: 206, headers }),
    validation: { ok: true, expectedBodyBytes: end - start + 1 },
  };
}

// Keep one upstream request active. The outer stall watchdog covers both body reads and
// waits for the next part's headers. A late failure marks the target stale through that guard.
function joinSegmentParts(
  first: ReadableStream<Uint8Array>,
  start: number,
  end: number,
  total: number,
  client: AbortSignal,
  fetchRange: (range: string, signal: AbortSignal) => Promise<Response>,
  logger: Logger,
): ReadableStream<Uint8Array> {
  const stop = new AbortController();
  const signal = AbortSignal.any([client, stop.signal]);
  let reader = first.getReader();
  let cursor = start;
  let partEnd = start + PART_BYTES - 1;
  let range = `bytes=${start}-${partEnd}`;

  function partFailure(reason: string, status: number | null): Error {
    // Transport errors can include the signed upstream URL. Log only the affected bytes and cause.
    if (!signal.aborted) logger.warn("Upstream playback range failed", { range, status, reason });
    return new Error(status === null ? reason : `${reason} (${status})`);
  }

  // Retry only before this part has supplied bytes. Stay on the same representation
  // and share the watchdog's remaining time across both attempts.
  async function fetchNextPart(): Promise<Response> {
    try {
      const res = await fetchRange(range, signal);
      if (res.status < 500) return res;
      void res.body?.cancel().catch(() => {});
    } catch {
      // The connection failed before headers arrived.
    }
    signal.throwIfAborted();
    return fetchRange(range, signal).catch(() => {
      throw partFailure("Upstream request failed before headers", null);
    });
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        signal.throwIfAborted();
        const { done, value } = await reader.read().catch(() => {
          throw partFailure("Upstream range body read failed", 206);
        });
        signal.throwIfAborted();
        if (!done) {
          cursor += value.byteLength;
          if (cursor > partEnd + 1) {
            void reader.cancel().catch(() => {});
            throw partFailure("Upstream range exceeded its declared length", 206);
          }
          controller.enqueue(value);
          return;
        }
        if (cursor !== partEnd + 1) throw partFailure("Upstream range truncated", 206);
        if (cursor > end) {
          controller.close();
          return;
        }
        partEnd = Math.min(end, cursor + PART_BYTES - 1);
        range = `bytes=${cursor}-${partEnd}`;
        const next = await fetchNextPart();
        if (
          signal.aborted ||
          next.status !== 206 ||
          !next.body ||
          !validateUpstreamSegmentResponse(range, next, total).ok
        ) {
          void next.body?.cancel().catch(() => {});
          throw partFailure("Invalid upstream range response", next.status);
        }
        reader = next.body.getReader();
      }
    },
    cancel(reason) {
      stop.abort(reason);
      return reader.cancel(reason).catch(() => {});
    },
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

  const bodyStartedAt = performance.now();
  guardedBody = tapBodyOutcome(guardedBody, req.signal, (outcome, bytesSent, error) => {
    const meta = {
      videoId: target.videoId,
      formatId: target.formatId,
      tier: target.tier,
      // A full 200 answer to a range request carries no Content-Range.
      range: contentRange ?? req.headers.get("range"),
      outcome,
      bytesSent,
      expectedBytes: expectedBodyBytes,
      bodyMs: Math.round(performance.now() - bodyStartedAt),
      ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
    };
    // An unfinished body is what explains a player that stops requesting, so it has to
    // show at the default log level; a finished one is as routine as the access log.
    if (outcome === "complete") deps.logger.debug("Playback body ended", meta);
    else deps.logger.info("Playback body ended", meta);
  });

  return new Response(guardedBody, {
    status: upstream.status,
    headers: outHeaders,
  });
}

export async function proxyDirectUpstream(
  deps: PlaybackUpstreamDeps,
  req: Request,
  upstreamUrl: string,
): Promise<Response> {
  const outboundRange = getEffectiveOutboundRange(req);
  const headers = new Headers();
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
    outHeaders.set("Content-Type", upstream.headers.get("content-type") || "video/mp4");
    outHeaders.set("Accept-Ranges", upstream.headers.get("accept-ranges") || "bytes");
    const cr = upstream.headers.get("content-range");
    if (cr) outHeaders.set("Content-Range", cr);
    outHeaders.set("X-SteadyTube-Tier", "1");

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
