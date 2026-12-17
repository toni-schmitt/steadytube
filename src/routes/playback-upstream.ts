import { parseByteRangeSpec, parseHttpRangeHeader } from "../cache/http-range.ts";
import { logError } from "../logger.ts";
import { type PlaybackLog, responseRange } from "./playback-log.ts";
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
import { tapStreamHash, withStallWatchdog } from "./stream-guards.ts";

export { ALLOWED_GOOGLEVIDEO_HOST };

export interface PlaybackUpstreamDeps {
  fetchRaw: FetchLike;
  streamStallTimeoutMs: number;
  log: PlaybackLog;
}

// Large single ranges can trickle past the player's request deadline without ever stalling.
// Only split explicit start-end ranges when the exact stream size is known.
const PART_BYTES = 8 * 1024 * 1024;
// FreeTube cancels an active transfer after five seconds without data.
// Leave room for one fresh request before it discards the entire segment.
const PART_IDLE_MS = 2_000;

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
  const fetchRange = (range: string | null, signal: AbortSignal, attempt?: "next" | "retry") => {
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
      timeoutMs: attempt === "next" ? PART_IDLE_MS : undefined,
      freshConnection: attempt === "retry",
      httpsOnly: true,
      publicIpv4Only: true,
      allowedHost: (h) => ALLOWED_GOOGLEVIDEO_HOST.test(h),
    });
  };

  const segment = largeSegment(outboundRange, expectedTotal);
  const firstRange = segment ? `bytes=${segment.start}-${segment.start + PART_BYTES - 1}` : outboundRange;
  if (segment) {
    deps.log.details.parts = Math.ceil((segment.end - segment.start + 1) / PART_BYTES);
    deps.log.details.partRange = firstRange;
  }
  const res = await fetchRange(firstRange, req.signal);
  const validation = validateUpstreamSegmentResponse(firstRange, res, expectedTotal);
  if (!segment || !validation.ok) return { res, validation };
  if (res.status !== 206 || !res.body) {
    return { res, validation: { ok: false, reason: "invalid_split_response" } };
  }

  const { start, end } = segment;
  const headers = new Headers(res.headers);
  headers.set("Content-Range", `bytes ${start}-${end}/${expectedTotal}`);
  headers.set("Content-Length", String(end - start + 1));
  const body = joinSegmentParts(res.body, start, end, expectedTotal, req.signal, fetchRange, deps.log);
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
  fetchRange: (range: string, signal: AbortSignal, attempt: "next" | "retry") => Promise<Response>,
  log: PlaybackLog,
): ReadableStream<Uint8Array> {
  const stop = new AbortController();
  const signal = AbortSignal.any([client, stop.signal]);
  let reader = first.getReader();
  let cursor = start;
  let partEnd = start + PART_BYTES - 1;
  let range = `bytes=${start}-${partEnd}`;
  let retried = false;

  function partFailure(reason: string, status: number | null): Error {
    // Transport errors can include the signed upstream URL. Log only the affected bytes and cause.
    if (!signal.aborted) {
      log.details.partStatus = status;
      log.details.partFailure = reason;
    }
    return new Error(status === null ? reason : `${reason} (${status})`);
  }

  // Both header failures and mid-body silence spend the same single retry
  // per part. The outer watchdog still covers the entire pending read.
  async function fetchNextPart(resuming: boolean): Promise<Response> {
    if (!resuming) {
      try {
        const res = await fetchRange(range, signal, "next");
        if (res.status < 500) return res;
        void res.body?.cancel().catch(() => {});
      } catch {
        // The connection failed before headers arrived.
      }
    }
    signal.throwIfAborted();
    retried = true;
    log.details.partRetries = Number(log.details.partRetries ?? 0) + 1;
    return fetchRange(range, signal, "retry").catch(() => {
      throw partFailure("Upstream request failed before headers", null);
    });
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        signal.throwIfAborted();
        // Only time an outstanding read. Pacing and downstream backpressure
        // between pulls must never cancel a healthy upstream body.
        let idle = false;
        const timer = !retried && cursor <= partEnd ? setTimeout(() => {
          idle = true;
          void reader.cancel().catch(() => {});
        }, PART_IDLE_MS) : undefined;
        const { done, value } = await reader.read().catch(() => {
          throw partFailure("Upstream range body read failed", 206);
        }).finally(() => clearTimeout(timer));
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
        if (!idle) {
          if (cursor !== partEnd + 1) throw partFailure("Upstream range truncated", 206);
          if (cursor > end) {
            controller.close();
            return;
          }
          partEnd = Math.min(end, cursor + PART_BYTES - 1);
          retried = false;
        }
        // On silence, keep the same end and validate only the missing suffix.
        range = `bytes=${cursor}-${partEnd}`;
        log.details.partRange = range;
        const next = await fetchNextPart(idle);
        if (
          signal.aborted ||
          next.status !== 206 ||
          !next.body ||
          !validateUpstreamSegmentResponse(range, next, total).ok
        ) {
          void next.body?.cancel().catch(() => {});
          if (!signal.aborted) log.details.partContentRange = responseRange(next);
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

  deps.log.expectedBytes = expectedBodyBytes;
  let guardedBody = withStallWatchdog(
    upstream.body,
    deps.streamStallTimeoutMs,
    req.signal,
    (cause, bytes) => {
      markStale(target);
      deps.log.details.upstreamFailure = cause;
      deps.log.details.upstreamBytes = bytes;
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
): Promise<Response> {
  const { log } = deps;
  log.phase = "direct";
  log.details.source = "direct";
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
      log.details.reason = "upstream_status";
      return new Response(null, { status: upstream.status });
    }

    const validation = validateUpstreamSegmentResponse(outboundRange, upstream, 0);
    if (!validation.ok) {
      await upstream.body?.cancel().catch(() => {});
      log.details.reason = validation.reason;
      log.details.upstreamStatus = upstream.status;
      log.details.upstreamRange = responseRange(upstream);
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

    log.expectedBytes = validation.expectedBodyBytes;
    const guardedBody = withStallWatchdog(
      upstream.body,
      deps.streamStallTimeoutMs,
      req.signal,
      (cause, bytes) => {
        log.details.upstreamFailure = cause;
        log.details.upstreamBytes = bytes;
      },
      validation.expectedBodyBytes,
    );

    return new Response(guardedBody, {
      status: upstream.status,
      headers: outHeaders,
    });
  } catch (err) {
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    log.details.error = logError(err);
    return new Response("Upstream proxy error", { status: 502 });
  }
}
