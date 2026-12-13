export type PlaybackTimeline = {
  durationMs: number;
  stalls: { atMs: number; durationMs: number }[];
  reloads: { atMs: number; positionSec: number | null }[];
};

// Use the media clock. A "playing" event alone doesn't mean the video advanced.
// Each deliberate navigation or seek gets a new window so it cannot count as buffering.
export class PlaybackWindow {
  private lastPosition: number | null = null;
  private lastSampleMs = 0;
  private lastFrames = 0;
  private frames = 0;
  private lastAdvance = 0;
  private lastPlayedPosition: number | null = null;
  private completedStallMs = 0;
  readonly timeline: PlaybackTimeline = { durationMs: 0, stalls: [], reloads: [] };
  firstPosition: number | null = null;
  latencyMs: number | null = null;
  played = 0;
  private readonly interruptionLimitMs: number;

  constructor(interruptionLimitSec = 45) {
    this.interruptionLimitMs = interruptionLimitSec * 1000;
  }

  get stalls() {
    return this.timeline.stalls.length;
  }

  get fps() {
    return this.played >= 1 ? Math.round(this.frames / this.played) : null;
  }

  sample(ms: number, position: number | null, frames = 0, reloadTimes: number[] = []) {
    if (this.latencyMs === null && ms >= 60_000) return { stalledMs: 0, timedOut: true };
    const delta = position !== null && this.lastPosition !== null ? position - this.lastPosition : 0;
    const interval = ms - this.lastSampleMs;
    const advancing = delta > 0 && delta <= interval / 1000 + 0.25;
    // A delayed sample can show uninterrupted playback. Only count the
    // interval through the last observation without progress.
    const gap = (advancing ? this.lastSampleMs : ms) - this.lastAdvance;
    let stalledMs = this.completedStallMs;
    if (this.latencyMs !== null) {
      this.timeline.durationMs = ms - this.latencyMs;
      // Reload notifications and gaps in playback need not be one-to-one.
      for (const time of reloadTimes) {
        this.timeline.reloads.push({ atMs: time - this.latencyMs, positionSec: this.lastPlayedPosition });
      }
      if (gap >= 1000) {
        const atMs = this.lastAdvance - this.latencyMs;
        const last = this.timeline.stalls.at(-1);
        if (last?.atMs === atMs) last.durationMs = gap;
        else this.timeline.stalls.push({ atMs, durationMs: gap });
        stalledMs += gap;
      }
    }
    if (advancing) {
      this.firstPosition ??= this.lastPosition;
      this.latencyMs ??= ms;
      this.played += delta;
      this.frames += Math.max(0, frames - this.lastFrames);
      this.completedStallMs = stalledMs;
      this.lastPlayedPosition = position;
      this.lastAdvance = ms;
    }
    this.lastSampleMs = ms;
    this.lastPosition = position;
    this.lastFrames = frames;
    return {
      stalledMs,
      timedOut: this.latencyMs !== null && ms - this.latencyMs - 1000 * this.played >= this.interruptionLimitMs,
    };
  }
}

export function mediaBackend(url: URL, method: string, instance: string) {
  // FreeTube posts SABR requests to Googlevideo and fetches proxied DASH ranges with GET.
  if (url.pathname !== "/videoplayback" || !["POST", "GET"].includes(method)) return null;
  if (url.hostname.endsWith(".googlevideo.com")) return "local";
  return url.origin === instance ? "invidious" : "unknown";
}
