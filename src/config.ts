import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface AuthFallbackConfig {
  enabled: boolean;
  cookiesFromBrowser: string;
  firefoxProfile: string;
}

export interface EphemeralBufferConfig {
  enabled: boolean;
  maxCacheBytes: number;
  ttlSeconds: number;
  maxFormatHeight: number;
}

export interface AppConfig {
  host: string;
  port: number;
  allowRemoteBind: boolean;
  logLevel: LogLevel;
  configPath: string;
  cacheDir: string;
  cacheDirIsDefault?: boolean;
  logDir: string;
  binaries: {
    ytDlp: string;
    deno: string | null;
    ffmpeg: string | null;
  };
  playback: {
    videoCacheTtlSec: number;
    ytDlpTimeoutMs: number;
    streamStallTimeoutMs: number;
    bgutilPotUrl: string;
    enableBgutilPot: boolean;
    authFallback: AuthFallbackConfig;
    ephemeralBuffer: EphemeralBufferConfig;
  };
  rss: {
    cacheTtlSec: number;
    negativeCacheTtlSec: number;
    maxConcurrentUpstream: number;
  };
  thumbnails: {
    cacheTtlSec: number;
    maxEntries: number;
    maxEntryBytes: number;
  };
}

export interface PartialAppConfig {
  host?: string;
  port?: number;
  allowRemoteBind?: boolean;
  logLevel?: LogLevel;
  cacheDir?: string;
  logDir?: string;
  binaries?: {
    ytDlp?: string;
    deno?: string | null;
    ffmpeg?: string | null;
  };
  playback?: {
    videoCacheTtlSec?: number;
    ytDlpTimeoutMs?: number;
    streamStallTimeoutMs?: number;
    bgutilPotUrl?: string;
    enableBgutilPot?: boolean;
    authFallback?: Partial<AuthFallbackConfig>;
    ephemeralBuffer?: Partial<EphemeralBufferConfig>;
  };
  rss?: {
    cacheTtlSec?: number;
    negativeCacheTtlSec?: number;
    maxConcurrentUpstream?: number;
  };
  thumbnails?: {
    cacheTtlSec?: number;
    maxEntries?: number;
    maxEntryBytes?: number;
  };
}

const APP_NAME = "steadytube";
const VALID_LOG_LEVELS = new Set<string>(["debug", "info", "warn", "error"]);
const MAX_TIMEOUT_MS = 2_147_483_647;

type JsonObject = Record<string, unknown>;

function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidFileValue(setting: string, configPath: string, reason: string): Error {
  return new Error(`Invalid config value for "${setting}" in ${configPath}: ${reason}`);
}

function invalidEnvValue(setting: string, envVar: string, reason: string): Error {
  return new Error(`Invalid value for "${setting}" from environment variable ${envVar}: ${reason}`);
}

function readOptionalObject(
  obj: JsonObject | undefined,
  key: string,
  setting: string,
  configPath: string,
): JsonObject | undefined {
  const value = obj?.[key];
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) {
    throw invalidFileValue(setting, configPath, "expected a JSON object");
  }
  return value;
}

function readOptionalBoolean(
  obj: JsonObject | undefined,
  key: string,
  setting: string,
  configPath: string,
): boolean | undefined {
  const value = obj?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "boolean") {
    throw invalidFileValue(setting, configPath, "expected a boolean");
  }
  return value;
}

function readOptionalString(
  obj: JsonObject | undefined,
  key: string,
  setting: string,
  configPath: string,
  allowEmpty = false,
): string | undefined {
  const value = obj?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    throw invalidFileValue(setting, configPath, "expected a string");
  }
  if (!allowEmpty && value.trim() === "") {
    throw invalidFileValue(setting, configPath, "expected a non-empty string");
  }
  return value;
}

function readOptionalNullableString(
  obj: JsonObject | undefined,
  key: string,
  setting: string,
  configPath: string,
): string | null | undefined {
  const value = obj?.[key];
  if (value === undefined || value === null) return value;
  if (typeof value !== "string" || value.trim() === "") {
    throw invalidFileValue(setting, configPath, "expected a non-empty string or null");
  }
  return value;
}

function readOptionalInt(
  obj: JsonObject | undefined,
  key: string,
  setting: string,
  configPath: string,
  min: number,
  max = Number.MAX_SAFE_INTEGER,
): number | undefined {
  const value = obj?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    const expected =
      max === Number.MAX_SAFE_INTEGER
        ? `an integer >= ${min}`
        : `an integer between ${min} and ${max}`;
    throw invalidFileValue(setting, configPath, `expected ${expected}`);
  }
  return value === 0 ? 0 : value;
}

function readOptionalLogLevel(
  obj: JsonObject | undefined,
  key: string,
  setting: string,
  configPath: string,
): LogLevel | undefined {
  const value = obj?.[key];
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !VALID_LOG_LEVELS.has(value)) {
    throw invalidFileValue(setting, configPath, 'expected one of "debug", "info", "warn", "error"');
  }
  return value as LogLevel;
}

function readOptionalHttpUrl(
  obj: JsonObject | undefined,
  key: string,
  setting: string,
  configPath: string,
): string | undefined {
  const value = readOptionalString(obj, key, setting, configPath, true);
  if (value === undefined || value === "") return value;
  const trimmed = value.trim();
  if (trimmed === "") {
    throw invalidFileValue(setting, configPath, "expected a valid http(s) URL or empty string");
  }
  if (!/^https?:\/\/[^/\\]/i.test(trimmed)) {
    throw invalidFileValue(setting, configPath, "expected a valid http(s) URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw invalidFileValue(setting, configPath, "expected a valid http(s) URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw invalidFileValue(setting, configPath, "expected a valid http(s) URL");
  }
  return trimmed;
}

function readEnvNonEmptyString(envVar: string, setting: string): string | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw === "") return undefined;
  if (raw.trim() === "") {
    throw invalidEnvValue(setting, envVar, "expected a non-empty string");
  }
  return raw;
}

function readEnvBoolean(envVar: string, setting: string): boolean | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw invalidEnvValue(setting, envVar, 'expected "true", "false", "1", or "0"');
}

function readEnvPort(envVar: string, setting: string): number | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw invalidEnvValue(setting, envVar, "expected an integer between 1 and 65535");
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw invalidEnvValue(setting, envVar, "expected an integer between 1 and 65535");
  }
  return parsed;
}

function readEnvLogLevel(envVar: string, setting: string): LogLevel | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!VALID_LOG_LEVELS.has(trimmed)) {
    throw invalidEnvValue(setting, envVar, 'expected one of "debug", "info", "warn", "error"');
  }
  return trimmed as LogLevel;
}

export function getDefaultConfigPath(): string {
  const xdgConfig = process.env.XDG_CONFIG_HOME;
  const baseDir = xdgConfig && xdgConfig.trim() !== ""
    ? xdgConfig
    : path.join(os.homedir(), ".config");
  return path.join(baseDir, APP_NAME, "config.json");
}

export function getDefaultCacheDir(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Caches", APP_NAME);
  }
  const xdgCache = process.env.XDG_CACHE_HOME;
  const baseDir = xdgCache && xdgCache.trim() !== ""
    ? xdgCache
    : path.join(os.homedir(), ".cache");
  return path.join(baseDir, APP_NAME);
}

export function getDefaultLogDir(): string {
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Logs", APP_NAME);
  }
  const xdgState = process.env.XDG_STATE_HOME;
  const baseDir = xdgState && xdgState.trim() !== ""
    ? xdgState
    : path.join(os.homedir(), ".local", "state");
  return path.join(baseDir, APP_NAME, "logs");
}

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return os.homedir();
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

function isExecutable(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    const stat = fs.statSync(filePath);
    return stat.isFile();
  } catch {
    return false;
  }
}

export function resolveBinary(name: string, configured?: string | null): string | null {
  if (configured === null) return null;
  if (configured !== undefined) {
    const trimmed = configured.trim();
    if (trimmed === "") return null;
    const expanded = expandHome(trimmed);
    if (expanded.includes("/")) {
      return isExecutable(expanded) ? expanded : null;
    }
    name = expanded;
  }

  const fromBunWhich = Bun.which(name);
  if (fromBunWhich) return fromBunWhich;

  const extraDirs = [
    "/opt/homebrew/bin",
    "/usr/local/bin",
    path.join(os.homedir(), ".local", "bin"),
    path.join(os.homedir(), ".bun", "bin"),
    path.join(os.homedir(), ".deno", "bin"),
    "/usr/bin",
    "/bin",
  ];

  for (const dir of extraDirs) {
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) {
      return candidate;
    }
  }

  return null;
}

export function loadConfig(overridePath?: string): AppConfig {
  const configPath = expandHome(
    overridePath || readEnvNonEmptyString("STEADYTUBE_CONFIG", "configPath") || getDefaultConfigPath(),
  );

  let fileConfig: JsonObject = {};
  if (fs.existsSync(configPath)) {
    let parsed: unknown;
    try {
      const raw = fs.readFileSync(configPath, "utf8");
      parsed = JSON.parse(raw);
    } catch (err) {
      throw new Error(
        `Failed to parse config file at ${configPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!isPlainObject(parsed)) {
      throw new Error(`Invalid config file at ${configPath}: expected a JSON object`);
    }
    fileConfig = parsed;
  }

  const envHost = readEnvNonEmptyString("STEADYTUBE_HOST", "host");
  const host = (
    envHost ??
    readOptionalString(fileConfig, "host", "host", configPath) ??
    "127.0.0.1"
  ).trim();

  const envAllowRemoteBind = readEnvBoolean("STEADYTUBE_ALLOW_REMOTE_BIND", "allowRemoteBind");
  const allowRemoteBind =
    envAllowRemoteBind ??
    readOptionalBoolean(fileConfig, "allowRemoteBind", "allowRemoteBind", configPath) ??
    false;

  const isLoopbackHost =
    host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  if (!isLoopbackHost && !allowRemoteBind) {
    if (envAllowRemoteBind === false) {
      throw new Error(
        `Refusing non-loopback bind host "${host}" because STEADYTUBE_ALLOW_REMOTE_BIND disables remote binding. Set STEADYTUBE_ALLOW_REMOTE_BIND=1, or unset it and set allowRemoteBind: true in config.json.`,
      );
    }
    throw new Error(
      `Refusing non-loopback bind host "${host}". Set allowRemoteBind: true in config.json or STEADYTUBE_ALLOW_REMOTE_BIND=1 to override.`,
    );
  }

  const envPort = readEnvPort("STEADYTUBE_PORT", "port");
  const port = envPort ?? readOptionalInt(fileConfig, "port", "port", configPath, 1, 65535) ?? 8787;

  const envLogLevel = readEnvLogLevel("STEADYTUBE_LOG_LEVEL", "logLevel");
  const logLevel =
    envLogLevel ?? readOptionalLogLevel(fileConfig, "logLevel", "logLevel", configPath) ?? "info";

  const envCacheDir = readEnvNonEmptyString("STEADYTUBE_CACHE_DIR", "cacheDir");
  const configuredCacheDir =
    envCacheDir ?? readOptionalString(fileConfig, "cacheDir", "cacheDir", configPath);
  const cacheDir = expandHome(configuredCacheDir ?? getDefaultCacheDir());
  const cacheDirIsDefault = configuredCacheDir === undefined;

  const envLogDir = readEnvNonEmptyString("STEADYTUBE_LOG_DIR", "logDir");
  const logDir = expandHome(
    envLogDir ??
      readOptionalString(fileConfig, "logDir", "logDir", configPath) ??
      getDefaultLogDir(),
  );

  const binariesFile = readOptionalObject(fileConfig, "binaries", "binaries", configPath);
  const configuredYtDlp = readOptionalString(binariesFile, "ytDlp", "binaries.ytDlp", configPath);
  const configuredDeno = readOptionalNullableString(binariesFile, "deno", "binaries.deno", configPath);
  const configuredFfmpeg = readOptionalNullableString(binariesFile, "ffmpeg", "binaries.ffmpeg", configPath);

  const resolvedYtDlp = resolveBinary("yt-dlp", configuredYtDlp);
  if (configuredYtDlp !== undefined && resolvedYtDlp === null) {
    throw invalidFileValue("binaries.ytDlp", configPath, `executable not found for "${configuredYtDlp}"`);
  }
  const ytDlp = resolvedYtDlp || "yt-dlp";

  const deno = resolveBinary("deno", configuredDeno);
  if (typeof configuredDeno === "string" && configuredDeno.trim() !== "deno" && deno === null) {
    throw invalidFileValue("binaries.deno", configPath, `executable not found for "${configuredDeno}"`);
  }

  const ffmpeg = resolveBinary("ffmpeg", configuredFfmpeg);
  if (typeof configuredFfmpeg === "string" && configuredFfmpeg.trim() !== "ffmpeg" && ffmpeg === null) {
    throw invalidFileValue("binaries.ffmpeg", configPath, `executable not found for "${configuredFfmpeg}"`);
  }

  const playbackFile = readOptionalObject(fileConfig, "playback", "playback", configPath);
  const authFile = readOptionalObject(
    playbackFile,
    "authFallback",
    "playback.authFallback",
    configPath,
  );
  const fileCookiesFromBrowser = readOptionalString(
    authFile,
    "cookiesFromBrowser",
    "playback.authFallback.cookiesFromBrowser",
    configPath,
  );
  const fileAuthEnabled = readOptionalBoolean(
    authFile,
    "enabled",
    "playback.authFallback.enabled",
    configPath,
  );

  const envFirefoxProfile = process.env.STEADYTUBE_FIREFOX_PROFILE;
  const firefoxProfile = (
    envFirefoxProfile ??
    readOptionalString(
      authFile,
      "firefoxProfile",
      "playback.authFallback.firefoxProfile",
      configPath,
      true,
    ) ??
    ""
  ).trim();
  const cookiesFromBrowser = (fileCookiesFromBrowser ?? "firefox").trim();
  // Auto-enable auth fallback when firefoxProfile is explicitly provided unless enabled is explicitly false
  const authEnabled = fileAuthEnabled !== undefined
    ? fileAuthEnabled && firefoxProfile.length > 0
    : firefoxProfile.length > 0;

  const ephemFile = readOptionalObject(
    playbackFile,
    "ephemeralBuffer",
    "playback.ephemeralBuffer",
    configPath,
  );
  const rssFile = readOptionalObject(fileConfig, "rss", "rss", configPath);
  const thumbsFile = readOptionalObject(fileConfig, "thumbnails", "thumbnails", configPath);

  return {
    host,
    port,
    allowRemoteBind,
    logLevel,
    configPath,
    cacheDir,
    cacheDirIsDefault,
    logDir,
    binaries: {
      ytDlp,
      deno,
      ffmpeg,
    },
    playback: {
      videoCacheTtlSec: readOptionalInt(
        playbackFile,
        "videoCacheTtlSec",
        "playback.videoCacheTtlSec",
        configPath,
        1,
      ) ?? 1800,
      ytDlpTimeoutMs: readOptionalInt(
        playbackFile,
        "ytDlpTimeoutMs",
        "playback.ytDlpTimeoutMs",
        configPath,
        1,
        MAX_TIMEOUT_MS,
      ) ?? 25_000,
      streamStallTimeoutMs: readOptionalInt(
        playbackFile,
        "streamStallTimeoutMs",
        "playback.streamStallTimeoutMs",
        configPath,
        1,
        MAX_TIMEOUT_MS,
      ) ?? 15_000,
      bgutilPotUrl: readOptionalHttpUrl(
        playbackFile,
        "bgutilPotUrl",
        "playback.bgutilPotUrl",
        configPath,
      ) ?? "http://127.0.0.1:4416",
      enableBgutilPot: readOptionalBoolean(
        playbackFile,
        "enableBgutilPot",
        "playback.enableBgutilPot",
        configPath,
      ) ?? true,
      authFallback: {
        enabled: authEnabled,
        cookiesFromBrowser,
        firefoxProfile,
      },
      ephemeralBuffer: {
        enabled: readOptionalBoolean(
          ephemFile,
          "enabled",
          "playback.ephemeralBuffer.enabled",
          configPath,
        ) ?? true,
        maxCacheBytes: readOptionalInt(
          ephemFile,
          "maxCacheBytes",
          "playback.ephemeralBuffer.maxCacheBytes",
          configPath,
          1,
        ) ?? 2 * 1024 * 1024 * 1024, // 2 GiB
        ttlSeconds: readOptionalInt(
          ephemFile,
          "ttlSeconds",
          "playback.ephemeralBuffer.ttlSeconds",
          configPath,
          1,
        ) ?? 3600,
        maxFormatHeight: readOptionalInt(
          ephemFile,
          "maxFormatHeight",
          "playback.ephemeralBuffer.maxFormatHeight",
          configPath,
          1,
        ) ?? 1080,
      },
    },
    rss: {
      cacheTtlSec: readOptionalInt(rssFile, "cacheTtlSec", "rss.cacheTtlSec", configPath, 0) ?? 300,
      negativeCacheTtlSec: readOptionalInt(
        rssFile,
        "negativeCacheTtlSec",
        "rss.negativeCacheTtlSec",
        configPath,
        0,
      ) ?? 60,
      maxConcurrentUpstream: readOptionalInt(
        rssFile,
        "maxConcurrentUpstream",
        "rss.maxConcurrentUpstream",
        configPath,
        1,
      ) ?? 32,
    },
    thumbnails: {
      cacheTtlSec: readOptionalInt(
        thumbsFile,
        "cacheTtlSec",
        "thumbnails.cacheTtlSec",
        configPath,
        0,
      ) ?? 1800,
      maxEntries: readOptionalInt(
        thumbsFile,
        "maxEntries",
        "thumbnails.maxEntries",
        configPath,
        1,
      ) ?? 1000,
      maxEntryBytes: readOptionalInt(
        thumbsFile,
        "maxEntryBytes",
        "thumbnails.maxEntryBytes",
        configPath,
        0,
      ) ?? 2 * 1024 * 1024,
    },
  };
}
