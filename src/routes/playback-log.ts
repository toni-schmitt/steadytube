import { parseByteRangeSpec } from "../cache/http-range.ts";
import { logError, type Logger } from "../logger.ts";
import { VALID_VIDEO_ID_RE } from "../media/ytdlp.ts";
import { parseContentRangeHeader } from "./playback-range.ts";
import { tapBodyOutcome } from "./stream-guards.ts";

let nextRequestId = 0;
// Surface long waits even if the player eventually gets the entire segment.
const SLOW_MS = 5_000;

function safeRange(range: string | null): string | null {
  if (range === null) return null;
  return range.length <= 64 && parseByteRangeSpec(range) ? range.trim() : "invalid";
}

export function responseRange(res: Response): string | null {
  const value = res.headers.get("content-range");
  if (value === null) return null;
  return value.length <= 80 && parseContentRangeHeader(value) ? value : "invalid";
}

/** One per player request. Upstream attempts, including split ranges, share its id. */
export class PlaybackLog {
  readonly startedAt: number;
  readonly request;
  readonly details: Record<string, unknown> = {};
  phase = "lookup";
  expectedBytes: number | null = null;
  recoveryMs?: number;
  pace?: { waitMs: number; waitingSince?: number };
  private bytesSent = 0;

  constructor(
    private readonly logger: Logger,
    private readonly now: () => number,
    req: Request,
    query: { videoId: string | null; formatId: string | null; itag: number },
  ) {
    this.startedAt = now();
    const { videoId, formatId, itag } = query;
    this.request = {
      requestId: ++nextRequestId,
      method: req.method,
      videoId: videoId && VALID_VIDEO_ID_RE.test(videoId) ? videoId : undefined,
      formatId: videoId && formatId && /^[\w.-]{1,100}$/.test(formatId) ? formatId : undefined,
      itag: Number.isSafeInteger(itag) && itag > 0 ? itag : undefined,
      requestedRange: safeRange(req.headers.get("range")),
      ...(req.headers.has("if-range") ? { ifRange: true } : {}),
    };
  }

  // Record a replacement attempt separately from the response it eventually produces.
  recovering(cause: Record<string, unknown>): void {
    this.logger.info("Recovering playback request", {
      ...this.request,
      ...this.details,
      ...cause,
      elapsedMs: Math.round(this.now() - this.startedAt),
    });
  }

  // An unfinished request must be distinguishable from a player that stopped
  // requesting altogether. One delayed line avoids two writes per healthy segment.
  async observe(req: Request, response: Promise<Response>): Promise<Response> {
    const timer = setTimeout(() => {
      this.logger[this.pace ? "debug" : "info"]("Playback request pending", {
        ...this.request,
        ...this.details,
        phase: this.phase,
        bytesSent: this.bytesSent,
        elapsedMs: Math.round(this.now() - this.startedAt),
      });
    }, SLOW_MS);
    timer.unref?.();
    try {
      return this.finish(req, await response, timer);
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  }

  private finish(req: Request, res: Response, timer: ReturnType<typeof setTimeout>): Response {
    const headersAt = this.now();
    const headersMs = Math.round(headersAt - this.startedAt);
    const range = responseRange(res);
    const tier = res.headers.get("x-steadytube-tier");
    const common = {
      ...this.request,
      status: res.status,
      ...(range ? { range } : {}),
      ...(tier ? { tier: tier === "1" || tier === "2" ? Number(tier) : tier } : {}),
      ...(this.recoveryMs !== undefined ? { recoveryMs: Math.round(this.recoveryMs) } : {}),
      headersMs,
    };
    if (!res.body || req.method === "HEAD" || (res.status !== 200 && res.status !== 206)) {
      clearTimeout(timer);
      const level = this.details.reason === "resolution_failed" ? "debug" // already logged by handleResolutionError
        : res.status >= 500 || this.details.reason === "upstream_status" ? "warn"
        : res.status >= 404 || this.recoveryMs !== undefined || headersMs >= SLOW_MS ? "info" : "debug";
      this.logger[level]("Playback response", { ...common, ...this.details, phase: this.phase });
      return res;
    }

    // Measure what Bun pulls after pacing. Neither a 206 nor selecting a new target
    // implies the player got a whole segment. A gap can also be downstream backpressure.
    this.phase = "body";
    const length = res.headers.get("content-length");
    const expectedBytes = length === null ? this.expectedBytes : Number(length);
    let lastChunkAt = headersAt;
    let firstByteMs: number | null = null;
    let maxGapMs = 0;
    const body = tapBodyOutcome(res.body, req.signal, (outcome, bytesSent, error) => {
      clearTimeout(timer);
      const end = this.now();
      maxGapMs = Math.round(Math.max(maxGapMs, end - lastChunkAt));
      const pace = this.pace;
      const elapsedMs = Math.round(end - this.startedAt);
      const noteworthy = outcome === "aborted" || this.recoveryMs !== undefined || pace ||
        this.details.partRetries || elapsedMs >= SLOW_MS;
      const level = outcome === "error" || this.details.upstreamFailure ? "warn" : noteworthy ? "info" : "debug";
      this.logger[level]("Playback body ended", {
        ...common,
        ...this.details,
        outcome,
        bytesSent,
        expectedBytes,
        firstByteMs,
        maxGapMs,
        bodyMs: Math.round(end - headersAt),
        elapsedMs,
        ...(pace ? { paceWaitMs: Math.round(pace.waitMs + end - (pace.waitingSince ?? end)) } : {}),
        ...(error === undefined ? {} : { error: logError(error) }),
      });
    }, (bytes) => {
      this.bytesSent = bytes;
      const now = this.now();
      firstByteMs ??= Math.round(now - this.startedAt);
      maxGapMs = Math.max(maxGapMs, now - lastChunkAt);
      lastChunkAt = now;
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }
}
