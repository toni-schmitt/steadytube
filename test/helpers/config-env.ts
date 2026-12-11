import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const STEADYTUBE_ENV_KEYS = [
  "STEADYTUBE_CONFIG",
  "STEADYTUBE_HOST",
  "STEADYTUBE_PORT",
  "STEADYTUBE_ALLOW_REMOTE_BIND",
  "STEADYTUBE_CACHE_DIR",
  "STEADYTUBE_LOG_DIR",
  "STEADYTUBE_LOG_LEVEL",
  "STEADYTUBE_FIREFOX_PROFILE",
] as const;

const tempDirs: string[] = [];

export function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-config-test-"));
  tempDirs.push(dir);
  return dir;
}

export function writeConfigFile(dir: string, content: string): string {
  const filePath = path.join(dir, "config.json");
  fs.writeFileSync(filePath, content, "utf8");
  return filePath;
}

export function withEnv<T>(overrides: Partial<Record<(typeof STEADYTUBE_ENV_KEYS)[number], string | undefined>>, fn: () => T): T {
  const saved = new Map<string, string | undefined>();
  for (const key of STEADYTUBE_ENV_KEYS) {
    saved.set(key, process.env[key]);
    delete process.env[key];
  }
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

// Removes every directory makeTempDir created; test files that use makeTempDir run it in afterEach.
export function removeTempDirs(): void {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
