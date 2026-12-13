import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import { KNOWN_WEBM_AUDIO_ITAGS } from "../cache/disk-scan.ts";
import type { EphemeralStore } from "../cache/ephemeral-store.ts";
import {
  MAX_DASH_HEADER_PROBE_BYTES,
  probeLocalFileDashRanges,
} from "../media/container-probe.ts";
import {
  doesTargetMatchRequestIdentity,
  type ExpectedTargetIdentity,
  findStreamTargetInRecord,
  formatDashLayoutKey,
  MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetProgressive,
  type StreamTargetRemote,
  type VideoResolver,
} from "../media/video-resolver.ts";
import { VALID_VIDEO_ID_RE } from "../media/ytdlp.ts";
import { raceWithAbort } from "../net/abort.ts";
import { ipv4FetchRaw, type FetchLike } from "../net/ipv4-fetch.ts";
import {
  classifyRequestedRange,
  getEffectiveOutboundRange,
  normalizeOutboundRange,
  parseContentRangeHeader,
} from "./playback-range.ts";
import {
  paceResponseStream,
  type PaceStreamDeps,
  VideoBurstPacer,
} from "./playback-pacer.ts";
import {
  ALLOWED_GOOGLEVIDEO_HOST,
  buildStreamResponse,
  fetchUpstreamSegment,
  type PlaybackUpstreamDeps,
  proxyDirectUpstream,
} from "./playback-upstream.ts";
import { handleResolutionError } from "./video.ts";

export { withStallWatchdog } from "./stream-guards.ts";

const MAX_RECOVERY_ATTEMPTS = 4;

function isRecoverableStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 410 || status === 429 || status >= 500;
}

/** The `/videoplayback` query. `itag` and `urlClen` are 0 when absent or not a decimal integer. */
interface PlaybackQuery {
  videoId: string | null;
  formatId: string | null;
  itag: number;
  urlClen: number;
  urlLayout: string | null;
  urlRev: string | null;
  urlXtags: string | null;
  /** Undefined when the URL pins none of `clen`, `layout`, `rev` and `xtags`. */
  expectedIdentity: ExpectedTargetIdentity | undefined;
}

function parsePlaybackQuery(url: URL): PlaybackQuery {
  const itagParam = url.searchParams.get("itag");
  const clenParam = url.searchParams.get("clen");
  const urlClen = clenParam && /^\d+$/.test(clenParam) ? Number(clenParam) : 0;
  const urlLayout = url.searchParams.get("layout") || null;
  const urlRev = url.searchParams.get("rev") || null;
  const urlXtags = url.searchParams.get("xtags") || null;
  return {
    videoId: url.searchParams.get("v"),
    formatId: url.searchParams.get("fid"),
    itag: itagParam && /^\d+$/.test(itagParam) ? Number(itagParam) : 0,
    urlClen,
    urlLayout,
    urlRev,
    urlXtags,
    expectedIdentity:
      urlClen > 0 || urlLayout || urlRev || urlXtags
        ? {
            clen: urlClen > 0 ? urlClen : undefined,
            layout: urlLayout,
            rev: urlRev,
            xtags: urlXtags,
          }
        : undefined,
  };
}

export class VideoPlaybackRoute {
  private readonly burstPacer: VideoBurstPacer;
  private readonly now: () => number;

  constructor(
    private readonly config: AppConfig,
    private readonly resolver: VideoResolver,
    private readonly ephemeralStore: EphemeralStore,
    private readonly fetchRaw: FetchLike = ipv4FetchRaw,
    private readonly logger: Logger = noopLogger,
    private readonly paceStreamDeps: PaceStreamDeps = {},
  ) {
    this.now = paceStreamDeps.now ?? (() => performance.now());
    this.burstPacer = new VideoBurstPacer(this.now);
  }

  async handle(req: Request, url: URL, origin: string): Promise<Response> {
    if (req.method !== "GET" && req.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const reqStartMs = this.now();
    const query = parsePlaybackQuery(url);
    const { videoId, formatId, itag, expectedIdentity } = query;

    // Case 1: Standard daemon-issued proxy URL (?v=<id>&fid=<fid>&itag=<itag>...)
    if (videoId !== null) {
      if (!VALID_VIDEO_ID_RE.test(videoId)) {
        return Response.json({ error: "Invalid video id" }, { status: 400 });
      }
      // Every playback URL this server issues carries `fid`. A request without one is refused
      // before any lookup: resolving a video for a URL the server never issued costs extractions.
      if (!formatId) {
        return Response.json({ error: "Missing fid" }, { status: 400 });
      }

      const cachedRecord = this.resolver.getCached(videoId);
      let target = cachedRecord
        ? findStreamTargetInRecord(cachedRecord, formatId, itag, expectedIdentity)
        : null;

      if (!target && !cachedRecord) {
        const diskResponse = this.serveCompatibleDiskEntry(req, videoId, query);
        if (diskResponse) {
          return this.maybePaceVideoResponse(req, diskResponse, query, null, reqStartMs);
        }

        try {
          const rec = await this.resolveAfterMiss(req, videoId, origin, query);
          target = findStreamTargetInRecord(rec, formatId, itag, expectedIdentity);
        } catch (err) {
          if (req.signal.aborted) {
            return new Response(null, { status: 499 });
          }
          return handleResolutionError(this.logger, videoId, err, "videoplayback");
        }
      }

      if (!target) {
        // A record exists but lacks this representation: distinguish a stale/mismatched
        // representation from a missing format so Shaka reloads cleanly
        if (expectedIdentity || formatId.startsWith("tier3-")) {
          return new Response("Stream representation changed; reload required", { status: 410 });
        }
        return Response.json({ error: "Stream format not found" }, { status: 404 });
      }

      const res = await this.serveTarget(req, target, origin, expectedIdentity);
      return this.maybePaceVideoResponse(req, res, query, target.mimeType, reqStartMs);
    }

    // Case 2: Invidious-style ?host=rrX.googlevideo.com fallback proxy (strictly validated host)
    const rawHost = url.searchParams.get("host");
    if (rawHost && ALLOWED_GOOGLEVIDEO_HOST.test(rawHost)) {
      const upstream = new URL(`https://${rawHost}/videoplayback`);
      url.searchParams.forEach((value, key) => {
        if (key !== "host" && key !== "local") {
          upstream.searchParams.append(key, value);
        }
      });
      return await proxyDirectUpstream(this.upstreamDeps(), req, upstream.toString());
    }

    return Response.json({ error: "Missing video stream parameters" }, { status: 400 });
  }

  /**
   * Serves an already-downloaded compatible file from disk without resolving the video.
   * Persisted metadata (`formatId`, `clen`, `layout`, `rev`, `xtags`) is trusted so segments are
   * not re-probed; a probed layout and a recovered MIME type are written onto the store's entry.
   */
  private serveCompatibleDiskEntry(req: Request, videoId: string, query: PlaybackQuery): Response | null {
    const { formatId, itag, urlClen, urlLayout, urlRev, urlXtags } = query;
    if (!formatId) return null;

    const legacyKey = this.ephemeralStore.makeKey(videoId, formatId);
    for (const diskEntry of this.ephemeralStore.findEntriesForVideo(videoId)) {
      const fidMatches =
        diskEntry.meta?.formatId === formatId ||
        (!diskEntry.meta?.formatId && diskEntry.key === legacyKey);
      if (!fidMatches) continue;
      if (urlClen > 0 && diskEntry.size !== urlClen) continue;
      if (urlRev && diskEntry.meta?.rev !== urlRev) continue;
      if (urlXtags && diskEntry.meta?.xtags !== urlXtags) continue;
      if (urlLayout) {
        if (diskEntry.meta?.layout != null) {
          if (diskEntry.meta.layout !== urlLayout) continue;
        } else {
          const probed = probeLocalFileDashRanges(
            diskEntry.filePath,
            diskEntry.mimeType,
            MAX_DASH_HEADER_PROBE_BYTES,
          );
          const probedLayout = formatDashLayoutKey(probed);
          diskEntry.meta = { ...(diskEntry.meta ?? {}), formatId, layout: probedLayout };
          if (probedLayout !== urlLayout) continue;
        }
      }
      // Recover accurate audio/webm MIME for legacy pre-sidecar WebM audio files
      if (
        !diskEntry.meta?.mimeType &&
        diskEntry.filePath.endsWith(".webm") &&
        KNOWN_WEBM_AUDIO_ITAGS.has(itag)
      ) {
        diskEntry.mimeType = "audio/webm";
      }
      return this.ephemeralStore.serveFile(diskEntry, req);
    }
    return null;
  }

  /**
   * Resolves a video whose record is not cached, capped at the tier the request allows.
   * Deliberately not `async`: concurrent requests share the resolver's in-flight resolution, and
   * an async wrapper would add microtasks between it settling and the caller resuming.
   */
  private resolveAfterMiss(
    req: Request,
    videoId: string,
    origin: string,
    query: PlaybackQuery,
  ): Promise<ResolvedVideoRecord> {
    const { formatId, urlClen, expectedIdentity } = query;
    // Apply far-seek / suffix / unsatisfiable range guardrails on cache miss so they NEVER
    // trigger cold Tier 3 download from byte 0; also cap remote-issued fids to maxTier: 2.
    const missRange = classifyRequestedRange(req, urlClen);
    const isTier3DisallowedRange =
      missRange.kind === "unsatisfiable" ||
      missRange.kind === "indeterminate_suffix" ||
      (missRange.kind === "offset" && missRange.start > MAX_MID_PLAYBACK_TIER3_OFFSET_BYTES);
    const isNonTier3IssuedUrl = Boolean(formatId && !formatId.startsWith("tier3-") && expectedIdentity);
    const missMaxTier = isTier3DisallowedRange || isNonTier3IssuedUrl ? 2 : 3;

    return raceWithAbort(
      this.resolver.resolveVideo(videoId, origin, { maxTier: missMaxTier }),
      req.signal,
    );
  }

  private async serveTarget(
    req: Request,
    target: StreamTarget,
    origin: string,
    expectedIdentity?: ExpectedTargetIdentity,
  ): Promise<Response> {
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }

    // Tier 3 local ephemeral buffer file
    if (target.kind === "local") {
      return this.serveLocalTargetOr503(target, req);
    }

    // Tier 3 actively downloading progressive stream
    let current: StreamTargetRemote;
    if (target.kind === "progressive") {
      if (target.source.getStatus() !== "failed") {
        const served = await this.serveProgressiveOrFallback(target, req);
        if (served instanceof Response) return served;
        current = served;
      } else if (target.fallbackRemote) {
        current = target.fallbackRemote;
      } else {
        this.resolver.invalidateVideoIfTargetMatches(target.videoId, target.formatId, target);
        return new Response("Tier 3 progressive stream failed", { status: 503 });
      }
    } else {
      current = target;
    }

    // Fast path for HEAD (including ranged HEAD per RFC 9110 §14.2) when exact length is known
    if (req.method === "HEAD" && current.clen > 0 && !current.stale) {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Type": current.mimeType,
          "Content-Length": String(current.clen),
          "Accept-Ranges": "bytes",
          "Cache-Control": "private, max-age=300",
          "X-SteadyTube-Tier": String(current.tier),
        },
      });
    }

    // Immediately reject unsatisfiable byte ranges locally when exact total size is known
    const knownTotal = expectedIdentity?.clen || current.clen || 0;
    if (req.method === "GET" && knownTotal > 0) {
      const classified = classifyRequestedRange(req, knownTotal);
      if (classified.kind === "unsatisfiable") {
        return new Response(null, {
          status: 416,
          headers: {
            "Content-Type": current.mimeType,
            "Accept-Ranges": "bytes",
            "Content-Length": "0",
            "Content-Range": `bytes */${knownTotal}`,
            "Cache-Control": "private, max-age=300",
            "X-SteadyTube-Tier": String(current.tier),
          },
        });
      }
    }

    // If a previous body stalled on this target, immediately escalate before trying it again
    if (current.stale) {
      const recovered = await this.recoverTarget(req, current, origin, expectedIdentity);
      if (recovered instanceof Response) return recovered;
      // Nothing recovered: a stale target only stalled before, so it is still worth trying.
      if (recovered) current = recovered;
    }

    // Try current remote target over IPv4; transparently recover on 403/410/429/5xx/network/protocol error
    for (let attempt = 0; attempt < MAX_RECOVERY_ATTEMPTS; attempt++) {
      // Resolve suffix ranges against the same total the segment validation
      // checks, so a recovered target with a different length is never served
      // an interval computed from the pre-recovery one.
      const outboundRange = normalizeOutboundRange(
        getEffectiveOutboundRange(req),
        expectedIdentity?.clen || current.clen,
      );
      try {
        const { res, validation } = await fetchUpstreamSegment(
          this.upstreamDeps(),
          req,
          current,
          outboundRange,
          expectedIdentity?.clen || current.clen,
        );
        if (res.status === 200 || res.status === 206 || res.status === 416) {
          if (!validation.ok) {
            await res.body?.cancel().catch(() => {});
            if (validation.reason === "layout_mismatch") {
              this.resolver.markNeedsMetadataRefresh(current.videoId, current.formatId, current);
              return new Response("Stream representation changed; reload required", { status: 410 });
            }
            if (attempt === MAX_RECOVERY_ATTEMPTS - 1) {
              return new Response("Invalid upstream segment response", { status: 502 });
            }
            this.logger.warn("Upstream /videoplayback returned malformed/mismatched 206/200 headers; recovering", {
              videoId: current.videoId,
              formatId: current.formatId,
              status: res.status,
              attempt,
            });
          } else if (res.status === 416) {
            await res.body?.cancel().catch(() => {});
            const outHeaders = new Headers({
              "Content-Type": res.headers.get("content-type") || current.mimeType,
              "Accept-Ranges": res.headers.get("accept-ranges") || "bytes",
              "Content-Length": "0",
              "Cache-Control": "private, max-age=300",
              "X-SteadyTube-Tier": String(current.tier),
            });
            const contentRange = res.headers.get("content-range");
            if (contentRange) outHeaders.set("Content-Range", contentRange);
            return new Response(null, { status: 416, headers: outHeaders });
          } else {
            return buildStreamResponse(
              this.upstreamDeps(),
              req,
              res,
              current,
              validation.expectedBodyBytes,
              (stale) => this.resolver.markTargetStale(stale.videoId, stale.formatId, stale),
            );
          }
        } else {
          await res.body?.cancel().catch(() => {});

          if (!isRecoverableStatus(res.status) || attempt === MAX_RECOVERY_ATTEMPTS - 1) {
            return new Response(null, { status: res.status });
          }

          this.logger.warn("Upstream /videoplayback returned recoverable error", {
            videoId: current.videoId,
            formatId: current.formatId,
            status: res.status,
            tier: current.tier,
            attempt,
          });
        }
      } catch (err) {
        if (req.signal.aborted) {
          return new Response(null, { status: 499 });
        }
        if (attempt === MAX_RECOVERY_ATTEMPTS - 1) {
          this.logger.error("Upstream /videoplayback failed after recovery attempts", {
            videoId: current.videoId,
            formatId: current.formatId,
            error: err instanceof Error ? err.message : String(err),
          });
          return new Response("Upstream stream error", { status: 502 });
        }
        this.logger.warn("Upstream /videoplayback network error; recovering", {
          videoId: current.videoId,
          formatId: current.formatId,
          error: err instanceof Error ? err.message : String(err),
        });
      }

      const recovered = await this.recoverTarget(req, current, origin, expectedIdentity);
      if (recovered instanceof Response) return recovered;
      if (!recovered) {
        return new Response("Upstream stream unavailable", { status: 503 });
      }
      current = recovered;
    }

    return new Response("Upstream stream exhausted", { status: 502 });
  }

  /**
   * Asks the resolver to replace `current` and serves the replacement when it is local or
   * progressive. Returns the remote target to continue with, the response to send, or null
   * when nothing was recovered.
   */
  private async recoverTarget(
    req: Request,
    current: StreamTargetRemote,
    origin: string,
    expectedIdentity: ExpectedTargetIdentity | undefined,
  ): Promise<Response | StreamTargetRemote | null> {
    let recovered: StreamTarget | null = null;
    try {
      recovered = await raceWithAbort(
        this.resolver.recoverFormatMidPlayback(
          current.videoId,
          current.formatId,
          current.itag,
          origin,
          current,
          { requestedRange: classifyRequestedRange(req, expectedIdentity?.clen || current.clen) },
        ),
        req.signal,
      );
    } catch (err) {
      if (req.signal.aborted) {
        return new Response(null, { status: 499 });
      }
      this.logger.warn("Mid-playback recovery failed", {
        videoId: current.videoId,
        formatId: current.formatId,
        error: err instanceof Error ? err.message : String(err),
      });
    }

    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    if (!recovered) {
      return null;
    }
    if (!doesTargetMatchRequestIdentity(recovered, expectedIdentity)) {
      return new Response("Stream representation changed; reload required", { status: 410 });
    }
    if (recovered.kind === "local") {
      return this.serveLocalTargetOr503(recovered, req);
    }
    if (recovered.kind === "progressive") {
      return this.serveProgressiveOrFallback(recovered, req);
    }
    return recovered;
  }

  /**
   * Serves a progressive target. When its download failed before the first byte and it has a
   * remote fallback, returns that fallback instead, for the caller to continue with.
   */
  private async serveProgressiveOrFallback(
    target: StreamTargetProgressive,
    req: Request,
  ): Promise<Response | StreamTargetRemote> {
    const progRes = await this.ephemeralStore.serveProgressive(
      target.source,
      req,
      this.config.playback.streamStallTimeoutMs,
    );
    if (
      progRes.status !== 503 ||
      req.signal.aborted ||
      target.source.getStatus() !== "failed" ||
      !target.fallbackRemote
    ) {
      return progRes;
    }
    return target.fallbackRemote;
  }

  private serveLocalTargetOr503(
    target: Extract<StreamTarget, { kind: "local" }>,
    req: Request,
  ): Response {
    const storeKey = target.storeKey ?? this.ephemeralStore.makeKey(target.videoId, target.formatId);
    const entry = this.ephemeralStore.getByKey(storeKey);
    if (entry && entry.filePath === target.filePath && entry.size === target.size) {
      return this.ephemeralStore.serveFile(entry, req);
    }
    this.resolver.invalidateVideoIfTargetMatches(target.videoId, target.formatId, target);
    return new Response("Cached stream expired; reload required", { status: 503 });
  }

  private maybePaceVideoResponse(
    req: Request,
    res: Response,
    query: PlaybackQuery,
    mimeTypeHint: string | null,
    reqStartMs: number,
  ): Response {
    if (req.method !== "GET" || res.status !== 206 || !res.body) {
      return res;
    }
    const contentType = (mimeTypeHint ?? res.headers.get("content-type") ?? "").toLowerCase();
    if (!contentType.startsWith("video/")) {
      return res;
    }
    const parsedCr = parseContentRangeHeader(res.headers.get("content-range"));
    if (!parsedCr || !("start" in parsedCr)) {
      return res;
    }

    // Keep the issued identity across tier changes, even when recovery
    // learns a revision that was absent from the original playback URL.
    const { videoId, formatId, urlLayout, urlRev, urlXtags } = query;
    const trackKey = JSON.stringify([videoId, formatId, parsedCr.total, urlLayout, urlRev, urlXtags]);
    const plan = this.burstPacer.planSegment(trackKey, parsedCr.start, parsedCr.end, reqStartMs);
    if (plan.targetDurationMs <= 0) {
      return res;
    }

    const expectedBytes = parsedCr.end - parsedCr.start + 1;
    this.logger.debug("Pacing large video segments", {
      videoId,
      formatId,
      range: `bytes=${parsedCr.start}-${parsedCr.end}`,
      windowBytes: plan.windowBytes,
      targetDurationMs: plan.targetDurationMs,
    });

    const pacedBody = paceResponseStream(
      res.body,
      expectedBytes,
      reqStartMs,
      plan.targetDurationMs,
      req.signal,
      this.paceStreamDeps,
    );
    const headers = new Headers(res.headers);
    // A cached replay would bypass pacing on a retry or seek.
    headers.set("Cache-Control", "no-store");
    return new Response(pacedBody, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  private upstreamDeps(): PlaybackUpstreamDeps {
    return {
      fetchRaw: this.fetchRaw,
      streamStallTimeoutMs: this.config.playback.streamStallTimeoutMs,
      logger: this.logger,
    };
  }
}
