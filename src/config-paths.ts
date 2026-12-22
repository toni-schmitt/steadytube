import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const APP_NAME = "steadytube";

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

/**
 * Holds the browser profile with the YouTube sign-in. Also on macOS this is not under
 * ~/Library/Application Support, where macOS denies the background service files another app made.
 */
export function getDefaultDataDir(): string {
  const xdgData = process.env.XDG_DATA_HOME;
  const baseDir = xdgData && xdgData.trim() !== ""
    ? xdgData
    : path.join(os.homedir(), ".local", "share");
  return path.join(baseDir, APP_NAME);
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
