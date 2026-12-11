import type { LogLevel } from "./config.ts";

const VALID_LOG_LEVELS = new Set<string>(["debug", "info", "warn", "error"]);
export const MAX_TIMEOUT_MS = 2_147_483_647;

export type JsonObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function invalidFileValue(setting: string, configPath: string, reason: string): Error {
  return new Error(`Invalid config value for "${setting}" in ${configPath}: ${reason}`);
}

function invalidEnvValue(setting: string, envVar: string, reason: string): Error {
  return new Error(`Invalid value for "${setting}" from environment variable ${envVar}: ${reason}`);
}

export function readOptionalObject(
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

export function readOptionalBoolean(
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

export function readOptionalString(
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

export function readOptionalNullableString(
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

export function readOptionalInt(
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

export function readOptionalLogLevel(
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

export function readOptionalHttpUrl(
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

export function readEnvNonEmptyString(envVar: string, setting: string): string | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw === "") return undefined;
  if (raw.trim() === "") {
    throw invalidEnvValue(setting, envVar, "expected a non-empty string");
  }
  return raw;
}

export function readEnvBoolean(envVar: string, setting: string): boolean | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw === "") return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "1" || normalized === "true") return true;
  if (normalized === "0" || normalized === "false") return false;
  throw invalidEnvValue(setting, envVar, 'expected "true", "false", "1", or "0"');
}

export function readEnvPort(envVar: string, setting: string): number | undefined {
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

export function readEnvLogLevel(envVar: string, setting: string): LogLevel | undefined {
  const raw = process.env[envVar];
  if (raw === undefined || raw === "") return undefined;
  const trimmed = raw.trim();
  if (!VALID_LOG_LEVELS.has(trimmed)) {
    throw invalidEnvValue(setting, envVar, 'expected one of "debug", "info", "warn", "error"');
  }
  return trimmed as LogLevel;
}
