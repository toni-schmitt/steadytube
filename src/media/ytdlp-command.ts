import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../config.ts";

export const VALID_VIDEO_ID_RE = /^[A-Za-z0-9_-]{6,20}$/;
// Allows yt-dlp format filter operators including ^= (prefix match, e.g. [vcodec^=avc1]);
// always passed as a single argv element to `-f` (never via shell) and must start alphanumeric.
const SAFE_FORMAT_SELECTOR_RE = /^[A-Za-z0-9][A-Za-z0-9._+/[\]<=>^,-]{0,199}$/;

export function assertValidVideoId(videoId: string): string {
  if (!VALID_VIDEO_ID_RE.test(videoId)) {
    throw new Error(`Invalid video ID: ${videoId}`);
  }
  return videoId;
}

export function assertSafeFormatSelector(selector: string): string {
  const trimmed = selector.trim();
  if (!SAFE_FORMAT_SELECTOR_RE.test(trimmed)) {
    throw new Error(`Invalid yt-dlp format selector: ${selector}`);
  }
  return trimmed;
}

export function buildWatchUrl(videoId: string): string {
  assertValidVideoId(videoId);
  const url = new URL("https://www.youtube.com/watch");
  url.searchParams.set("v", videoId);
  return url.toString();
}

export interface YtDlpFormat {
  format_id: string;
  ext?: string;
  protocol?: string;
  container?: string;
  vcodec?: string | null;
  acodec?: string | null;
  width?: number | null;
  height?: number | null;
  fps?: number | null;
  tbr?: number | null;
  abr?: number | null;
  vbr?: number | null;
  asr?: number | null;
  audio_channels?: number | null;
  filesize?: number | null;
  filesize_approx?: number | null;
  format_note?: string | null;
  dynamic_range?: string | null;
  language?: string | null;
  language_preference?: number | null;
  url?: string;
  http_headers?: Record<string, string>;
}

export interface YtDlpSubtitleTrack {
  ext?: string;
  url?: string;
  name?: string;
}

export interface YtDlpChapter {
  start_time: number;
  end_time: number;
  title: string;
}

export interface YtDlpVideoInfo {
  id: string;
  title?: string;
  description?: string;
  duration?: number;
  width?: number;
  height?: number;
  fps?: number;
  uploader?: string;
  channel?: string;
  channel_id?: string;
  channel_is_verified?: boolean;
  channel_follower_count?: number;
  view_count?: number;
  like_count?: number;
  timestamp?: number;
  upload_date?: string;
  categories?: string[];
  age_limit?: number;
  is_live?: boolean;
  was_live?: boolean;
  live_status?: string;
  availability?: string;
  thumbnail?: string;
  thumbnails?: Array<{ url: string; width?: number; height?: number; id?: string }>;
  formats?: YtDlpFormat[];
  subtitles?: Record<string, YtDlpSubtitleTrack[]>;
  automatic_captions?: Record<string, YtDlpSubtitleTrack[]>;
  chapters?: YtDlpChapter[];
}

export type YtDlpErrorKind =
  | "bot_check"
  | "members_only"
  | "auth_required"
  | "age_restricted"
  | "rate_limited"
  | "unavailable"
  | "timeout"
  | "unknown";

export class YtDlpError extends Error {
  constructor(
    message: string,
    public readonly kind: YtDlpErrorKind,
    public readonly stderr: string,
    public readonly exitCode: number | null,
  ) {
    super(message);
    this.name = "YtDlpError";
  }
}

/**
 * Thrown when a download or remux outgrows its byte limit or the shared disk budget. Callers do
 * not retry on it: another attempt writes the same bytes.
 */
export class BudgetExceededError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BudgetExceededError";
  }
}

/**
 * Thrown when a progressive download's size differs from the length the cached record expects.
 * When the download already serves that record, the resolver drops the record instead of
 * restoring its remote target: the record's length is most likely wrong.
 */
export class SizeMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SizeMismatchError";
  }
}

/**
 * Thrown when a progressive download is cancelled because it had no active reader and no touch
 * for the idle timeout. The resolver restores the remote target without a Tier 3 cooldown:
 * nothing failed.
 */
export class IdleCancelledError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IdleCancelledError";
  }
}

/**
 * Thrown when the start of a progressive download fails verification against the DASH ranges and
 * hashes the cached record expects. The resolver marks the record for a metadata refresh instead
 * of retrying or cooling down Tier 3: a mismatch most likely means the record is out of date.
 */
export class LayoutMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LayoutMismatchError";
  }
}

export function createRunnerStoppedError(): YtDlpError {
  return new YtDlpError("yt-dlp runner stopped", "unknown", "", null);
}

/** Maps a failed yt-dlp run to an error named after the last stderr line and classified by stderr. */
export function createYtDlpExitError(stderr: string, exitCode: number, fallbackMessage: string): YtDlpError {
  // Warnings can name problems other than the one that made yt-dlp fail
  const errors = stderr.split("\n").filter((line) => !line.startsWith("WARNING:")).join("\n").trim();
  return new YtDlpError(
    errors.split("\n").pop() || fallbackMessage,
    classifyYtDlpError(errors),
    stderr,
    exitCode,
  );
}

export function isMembersOnlyOrPaywalledMessage(text: string): boolean {
  const lower = text.toLowerCase().replace(/’/g, "'");
  return (
    lower.includes("members-only") ||
    lower.includes("members only") ||
    lower.includes("join this channel") ||
    lower.includes("channel's members") ||
    lower.includes("members on level") ||
    lower.includes("channel membership") ||
    lower.includes("requires payment to watch") ||
    lower.includes("purchase required") ||
    lower.includes("requires purchase") ||
    lower.includes("music premium members") ||
    lower.includes("youtube premium members")
  );
}

export function classifyYtDlpError(stderr: string): YtDlpErrorKind {
  const lower = stderr.toLowerCase();
  if (
    lower.includes("not a bot") ||
    lower.includes("confirm you're not a bot") ||
    lower.includes("confirm you’re not a bot") ||
    lower.includes("bot detection")
  ) {
    return "bot_check";
  }
  if (
    lower.includes("confirm your age") ||
    lower.includes("inappropriate for some users") ||
    lower.includes("age-restricted")
  ) {
    return "age_restricted";
  }
  if (isMembersOnlyOrPaywalledMessage(lower)) {
    return "members_only";
  }
  if (
    lower.includes("sign in") ||
    lower.includes("login_required") ||
    lower.includes("use --cookies")
  ) {
    return "auth_required";
  }
  if (
    lower.includes("http error 429") ||
    lower.includes("http error 403") ||
    lower.includes("too many requests") ||
    lower.includes("ip has been blocked")
  ) {
    return "rate_limited";
  }
  if (
    lower.includes("video unavailable") ||
    /(?:^|(?:^|\n)error: (?:\[youtube\] [\w-]+: )?)this video is unavailable[.!]?\s*$/.test(lower) ||
    lower.includes("private video") ||
    lower.includes("this video has been removed") ||
    lower.includes("account associated with this video has been terminated")
  ) {
    return "unavailable";
  }
  return "unknown";
}

/** Whether YouTube no longer offers the video at all, so another attempt cannot succeed. */
export function isVideoGone(err: unknown): boolean {
  // yt-dlp also prefixes its temporary session limit with "Video unavailable".
  return err instanceof YtDlpError && err.kind === "unavailable" &&
    !err.message.includes("This content isn't available, try again later");
}

/**
 * Resolve a logical Firefox profile name (e.g. "yt-fallback") via Firefox's
 * profiles.ini into its actual salted profile directory path, since yt-dlp
 * expects a directory name/path rather than the logical Name= field.
 */
export function resolveFirefoxProfileFromIni(
  profileSpec: string,
  firefoxRootDirs?: string[],
): string {
  const trimmed = profileSpec.trim();
  if (!trimmed) return trimmed;

  // Already an explicit path. A bare name is not checked against the working directory: yt-dlp
  // reads a name without a slash as a profile directory under its own Firefox root.
  const expanded = trimmed.startsWith("~/") ? path.join(os.homedir(), trimmed.slice(2)) : trimmed;
  if (expanded.includes("/")) {
    return expanded;
  }

  const roots = firefoxRootDirs ?? [
    path.join(os.homedir(), "Library", "Application Support", "Firefox"),
    path.join(os.homedir(), ".mozilla", "firefox"),
  ];

  for (const root of roots) {
    const iniPath = path.join(root, "profiles.ini");
    if (!fs.existsSync(iniPath)) continue;
    try {
      const content = fs.readFileSync(iniPath, "utf8");
      const sections = content.split(/\r?\n(?=\[)/);
      for (const section of sections) {
        if (!/^\[Profile/i.test(section.trim())) continue;
        let name = "";
        let relPath = "";
        let isRelative = true;
        for (const line of section.split(/\r?\n/)) {
          const idx = line.indexOf("=");
          if (idx === -1) continue;
          const k = line.slice(0, idx).trim();
          const v = line.slice(idx + 1).trim();
          if (k === "Name") name = v;
          else if (k === "Path") relPath = v;
          else if (k === "IsRelative") isRelative = v !== "0";
        }
        if (name === trimmed && relPath) {
          return isRelative ? path.join(root, relPath) : relPath;
        }
      }
    } catch {
      // Ignore unreadable profiles.ini
    }
  }

  return trimmed;
}

export interface YtDlpArgOptions {
  useAuth: boolean;
  bgutilAvailable: boolean;
  extraArgs?: string[];
}

export function buildYtDlpBaseArgs(config: AppConfig, opts: YtDlpArgOptions): string[] {
  const args: string[] = [
    "--ignore-config", // Isolate from personal ~/.config/yt-dlp/config postprocessors/options
    "-4", // Strictly IPv4
    "--no-mark-watched", // Privacy: NEVER mark watched
    "--no-playlist",
  ];
  // yt-dlp reports an expired YouTube login only as a warning
  if (!opts.useAuth) args.push("--no-warnings");

  if (config.binaries.deno) {
    args.push("--js-runtimes", `deno:${config.binaries.deno}`);
  }

  const extractorParts: string[] = [];
  if (!opts.useAuth) {
    // Prefer visionos (no 60s cap, no TVHTML5 403) while keeping default fallback excluding tv_samsung
    extractorParts.push("youtube:player_client=visionos,default,-tv_samsung");
  }
  if (opts.bgutilAvailable && config.playback.enableBgutilPot && config.playback.bgutilPotUrl) {
    extractorParts.push(`youtubepot-bgutilhttp:base_url=${config.playback.bgutilPotUrl}`);
  }
  for (const part of extractorParts) {
    args.push("--extractor-args", part);
  }

  if (opts.useAuth) {
    const auth = config.playback.authFallback;
    if (!auth.enabled || !auth.firefoxProfile) {
      throw new Error("Auth fallback requested but not configured");
    }
    const resolvedProfile =
      auth.cookiesFromBrowser.toLowerCase() === "firefox"
        ? resolveFirefoxProfileFromIni(auth.firefoxProfile)
        : auth.firefoxProfile;
    const browserSpec = `${auth.cookiesFromBrowser}:${resolvedProfile}`;
    args.push("--cookies-from-browser", browserSpec);
  } else {
    args.push("--no-cookies-from-browser");
  }

  if (opts.extraArgs) {
    args.push(...opts.extraArgs);
  }

  return args;
}

/** Arguments for downloading one format of a video to `outputFile`. */
export function buildYtDlpDownloadArgs(
  config: AppConfig,
  opts: { useAuth: boolean; bgutilAvailable: boolean; selector: string; outputFile: string; watchUrl: string },
): string[] {
  return buildYtDlpBaseArgs(config, {
    useAuth: opts.useAuth,
    bgutilAvailable: opts.bgutilAvailable,
    extraArgs: [
      "-f",
      opts.selector,
      "--fixup",
      "never", // Keep exact untouched DASH bytes so Shaka sidx/Cues byte offsets match 1:1
      "--no-part",
      "--no-continue",
      "--force-overwrites",
      "-o",
      opts.outputFile,
      "--",
      opts.watchUrl,
    ],
  });
}
