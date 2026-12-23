import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import { logError, noopLogger } from "../logger.ts";
import { KNOWN_WEBM_AUDIO_ITAGS } from "../cache/disk-scan.ts";
import type { EphemeralStore } from "../cache/ephemeral-store.ts";
import {
  MAX_DASH_HEADER_PROBE_BYTES,
  probeLocalFileDashRanges,
} from "../media/container-probe.ts";
import {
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
import { requestIdentityMismatch } from "../media/stream-target.ts";
import { VALID_VIDEO_ID_RE } from "../media/ytdlp.ts";
import { raceWithAbort } from "../net/abort.ts";
import { ipv4FetchRaw, type FetchLike } from "../net/ipv4-fetch.ts";
import {
  classifyRequestedRange,
  getEffectiveOutboundRange,
  parseContentRangeHeader,
} from "./playback-range.ts";
import {
  paceResponseStream,
  type PaceStreamDeps,
  VideoBurstPacer,
} from "./playback-pacer.ts";
import { MAX_PACING_INDEX_BYTES } from "./playback-index.ts";
import {
  ALLOWED_GOOGLEVIDEO_HOST,
  buildStreamResponse,
  fetchUpstreamSegment,
  type PlaybackUpstreamDeps,
  proxyDirectUpstream,
} from "./playback-upstream.ts";
import { PlaybackLog, responseRange } from "./playback-log.ts";
import { handleResolutionError } from "./video.ts";

export { withStallWatchdog } from "./stream-guards.ts";

const MAX_RECOVERY_ATTEMPTS = 4;

function isRecoverableStatus(status: number): boolean {
  return status === 403 || status === 404 || status === 410 || status === 429 || status >= 500;
}

/**
 * Refuses a playback URL whose format no longer exists. FreeTube stops with an error only on 403 and
 * 429. On other failures it switches between its DASH, legacy and audio modes without end, which
 * looks like a video that keeps reloading.
 */
function representationGone(): Response {
  return new Response("Stream representation changed; reload required", {
    status: 403,
    headers: { "Cache-Control": "no-store" },
  });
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

    const query = parsePlaybackQuery(url);
    const log = new PlaybackLog(this.logger, this.now, req, query);
    return log.observe(req, this.serve(req, url, origin, query, log));
  }

  private async serve(
    req: Request,
    url: URL,
    origin: string,
    query: PlaybackQuery,
    log: PlaybackLog,
  ): Promise<Response> {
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

      let record = this.resolver.getCached(videoId);
      if (!record) {
        const diskResponse = this.serveCompatibleDiskEntry(req, videoId, query, log);
        if (diskResponse) return diskResponse;

        try {
          log.phase = "resolve";
          record = await this.resolveAfterMiss(req, videoId, origin, query);
          log.details.resolveMs = Math.round(this.now() - log.startedAt);
        } catch (err) {
          if (req.signal.aborted) {
            return new Response(null, { status: 499 });
          }
          log.details.reason = "resolution_failed";
          return handleResolutionError(this.logger, videoId, err, "videoplayback");
        }
      }

      let target = findStreamTargetInRecord(record, formatId, itag, expectedIdentity);
      if (!target && expectedIdentity) {
        const diskResponse = this.serveCompatibleDiskEntry(req, videoId, query, log);
        if (diskResponse) return diskResponse;

        if (!formatId.startsWith("tier3-")) {
          log.phase = "other_sources";
          try {
            target = await raceWithAbort(
              this.resolver.findTargetInOtherSources(videoId, formatId, itag, expectedIdentity),
              req.signal,
            );
          } catch (err) {
            if (req.signal.aborted) return new Response(null, { status: 499 });
            throw err;
          }
          log.details.resolveMs = Math.round(this.now() - log.startedAt);
        }
      }
      if (!target) {
        const exact = record.targetsByFid.get(formatId);
        log.details.reason = exact ? "identity_mismatch" : "missing_format";
        if (exact) log.details.field = requestIdentityMismatch(exact, expectedIdentity);
        log.details.recordGen = record.recordGen;
        if (expectedIdentity || formatId.startsWith("tier3-")) {
          return representationGone();
        }
        return Response.json({ error: "Stream format not found" }, { status: 404 });
      }

      // Use the advertised video representation. The same title can switch
      // between codecs and resolutions without a new metadata request.
      let pacingIndex: string | undefined;
      if (target.mimeType.startsWith("video/")) {
        const format = record.adaptiveFormats?.find(f => f.itag === String(target.itag));
        if (format?.size && /^\d+x\d+$/.test(format.size)) {
          log.details.size = format.size;
          log.details.fps = format.fps;
          log.details.codec = format.encoding?.match(/^[a-zA-Z0-9_-]+/)?.[0];
          if (target.mimeType.startsWith("video/mp4") && Math.max(...format.size.split("x").map(Number)) > 3840) {
            pacingIndex = target.dashRanges?.index ?? format.index;
          }
        }
      }
      const res = await this.serveTarget(req, target, origin, log, expectedIdentity);
      return this.maybePaceVideoResponse(req, res, query, target.mimeType, log, pacingIndex);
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
      return await proxyDirectUpstream(this.upstreamDeps(log), req, upstream.toString());
    }

    return Response.json({ error: "Missing video stream parameters" }, { status: 400 });
  }

  /**
   * Serves an already-downloaded compatible file from disk without another lookup.
   * Persisted metadata (`formatId`, `clen`, `layout`, `rev`, `xtags`) is trusted so segments are
   * not re-probed; a probed layout and a recovered MIME type are written onto the store's entry.
   */
  private serveCompatibleDiskEntry(
    req: Request,
    videoId: string,
    query: PlaybackQuery,
    log: PlaybackLog,
  ): Response | null {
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
      log.phase = "disk";
      return this.maybePaceVideoResponse(req, this.ephemeralStore.serveFile(diskEntry, req), query, null, log);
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
    log: PlaybackLog,
    expectedIdentity?: ExpectedTargetIdentity,
  ): Promise<Response> {
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }

    log.phase = target.kind;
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

    log.phase = "remote";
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
        log.details.reason = "unsatisfiable_range";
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
      log.recovering({ reason: "stale_target", tier: current.tier, source: current.resolvedBy });
      const recovered = await this.recoverTarget(req, current, origin, expectedIdentity, log);
      if (recovered instanceof Response) return recovered;
      // Nothing recovered: a stale target only stalled before, so it is still worth trying.
      if (recovered) current = recovered;
    }

    // Try current remote target over IPv4; transparently recover on 403/410/429/5xx/network/protocol error
    const outboundRange = getEffectiveOutboundRange(req);
    for (let attempt = 0; attempt < MAX_RECOVERY_ATTEMPTS; attempt++) {
      log.phase = "upstream_headers";
      log.details.tier = current.tier;
      log.details.source = current.resolvedBy;
      log.details.recordGen = current.recordGen;
      const failure = {
        tier: current.tier,
        attempt: attempt + 1,
        targetAgeMs: Date.now() - current.resolvedAt,
      };
      try {
        const { res, validation } = await fetchUpstreamSegment(
          this.upstreamDeps(log),
          req,
          current,
          outboundRange,
          expectedIdentity?.clen || current.clen,
        );
        if (res.status === 200 || res.status === 206 || res.status === 416) {
          if (!validation.ok) {
            await res.body?.cancel().catch(() => {});
            const invalid = {
              ...failure,
              reason: validation.reason,
              upstreamStatus: res.status,
              upstreamRange: responseRange(res),
              expectedTotal: expectedIdentity?.clen || current.clen,
              upstreamLength: res.headers.has("content-length") ? Number(res.headers.get("content-length")) : null,
            };
            if (validation.reason === "layout_mismatch") {
              Object.assign(log.details, invalid);
              this.resolver.markNeedsMetadataRefresh(current.videoId, current.formatId, current);
              return representationGone();
            }
            if (attempt === MAX_RECOVERY_ATTEMPTS - 1) {
              Object.assign(log.details, invalid);
              return new Response("Invalid upstream segment response", { status: 502 });
            }
            log.recovering(invalid);
          } else if (res.status === 416) {
            log.details.reason = "upstream_range_unsatisfiable";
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
              this.upstreamDeps(log),
              req,
              res,
              current,
              validation.expectedBodyBytes,
              (stale) => this.resolver.markTargetStale(stale.videoId, stale.formatId, stale),
            );
          }
        } else {
          await res.body?.cancel().catch(() => {});

          const refused = { ...failure, reason: "upstream_status", upstreamStatus: res.status };
          if (!isRecoverableStatus(res.status) || attempt === MAX_RECOVERY_ATTEMPTS - 1) {
            Object.assign(log.details, refused);
            return new Response(null, { status: res.status });
          }
          log.recovering(refused);
        }
      } catch (err) {
        if (req.signal.aborted) {
          return new Response(null, { status: 499 });
        }
        const failed = { ...failure, reason: "network_error", error: logError(err) };
        if (attempt === MAX_RECOVERY_ATTEMPTS - 1) {
          Object.assign(log.details, failed);
          return new Response("Upstream stream error", { status: 502 });
        }
        log.recovering(failed);
      }

      const recovered = await this.recoverTarget(req, current, origin, expectedIdentity, log);
      if (recovered instanceof Response) return recovered;
      if (!recovered) {
        log.details.reason = "recovery_exhausted";
        if (current.gone) return representationGone();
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
    log: PlaybackLog,
  ): Promise<Response | StreamTargetRemote | null> {
    log.phase = "recovery";
    const start = this.now();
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
      log.details.recoveryError = logError(err);
    } finally {
      log.recoveryMs = (log.recoveryMs ?? 0) + this.now() - start;
    }

    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    if (!recovered) {
      return null;
    }
    const mismatch = requestIdentityMismatch(recovered, expectedIdentity);
    if (mismatch) {
      log.details.reason = "recovered_identity_mismatch";
      log.details.field = mismatch;
      return representationGone();
    }
    delete log.details.parts;
    delete log.details.partRange;
    delete log.details.tier;
    delete log.details.source;
    delete log.details.recordGen;
    log.phase = recovered.kind;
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
    log: PlaybackLog,
    pacingIndex?: string,
  ): Response {
    const reqStartMs = log.startedAt;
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
    const expectedBytes = parsedCr.end - parsedCr.start + 1;
    const total = parsedCr.total;
    // Observe the exact index FreeTube requested. Never fetch a second
    // copy, change the index, or guess the timing of an arbitrary range.
    if (total !== null && pacingIndex === `${parsedCr.start}-${parsedCr.end}` && expectedBytes <= MAX_PACING_INDEX_BYTES) {
      const data = new Uint8Array(expectedBytes);
      let seen = 0;
      const body = res.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform: (chunk, controller) => {
          if (seen + chunk.length <= data.length) data.set(chunk, seen);
          seen += chunk.length;
          // The next range can arrive as soon as FreeTube sees Content-Length bytes.
          if (chunk.length && seen === data.length) this.burstPacer.rememberIndex(trackKey, data, parsedCr.start, total);
          controller.enqueue(chunk);
        },
      }));
      return new Response(body, res);
    }
    const plan = this.burstPacer.planSegment(trackKey, parsedCr.start, parsedCr.end, reqStartMs);
    log.details.windowBytes = plan.windowBytes;
    if (plan.targetDurationMs <= 0 && !plan.onDelivered) return res;
    if (plan.targetDurationMs > 0) {
      log.details.targetDurationMs = plan.targetDurationMs;
      log.pace = { waitMs: 0 };
    }
    const pacedBody = paceResponseStream(
      res.body,
      expectedBytes,
      reqStartMs,
      plan.targetDurationMs,
      req.signal,
      this.paceStreamDeps,
      log.pace,
      plan.onDelivered,
    );
    const headers = new Headers(res.headers);
    // A cached replay would bypass pacing on a retry or seek.
    if (plan.targetDurationMs > 0) headers.set("Cache-Control", "no-store");
    return new Response(pacedBody, {
      status: res.status,
      statusText: res.statusText,
      headers,
    });
  }

  private upstreamDeps(log: PlaybackLog): PlaybackUpstreamDeps {
    return {
      fetchRaw: this.fetchRaw,
      streamStallTimeoutMs: this.config.playback.streamStallTimeoutMs,
      log,
    };
  }
}
