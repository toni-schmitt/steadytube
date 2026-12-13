import fs from "node:fs";
import path from "node:path";
import type { LogLevel } from "./config.ts";

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

export interface Logger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024; // 10 MiB
const guardedStreams = new WeakSet<NodeJS.WriteStream>();

// Fetch errors and subprocess diagnostics can echo a complete signed media URL.
// Keep the surrounding diagnostic and never serialize the transport error object.
export function logError(error: unknown): string {
  let message: string;
  try {
    message = String(error instanceof Error ? error.message : error);
  } catch {
    return "[unreadable error]";
  }
  return message
    .replace(/https?:\/\/[^\s"<>]+/gi, "[url]")
    .replace(/\b(authorization|cookie|set-cookie)\s*[:=][^\r\n]*/gi, "$1: [redacted]")
    .slice(0, 1000);
}

function formatMetadata(meta?: Record<string, unknown>): string {
  if (!meta) return "";
  try {
    if (!Object.keys(meta).length) return "";
    return " " + JSON.stringify(meta, (key, value) => {
      if (value instanceof Error) return logError(value);
      if (typeof value === "bigint") return value.toString();
      if (typeof value === "string" && (key === "error" || key === "stderr" || key === "reason")) {
        return logError(value);
      }
      return value;
    });
  } catch {
    // A circular object or a throwing getter must not take down the daemon.
    return ' {"metadataError":"unserializable"}';
  }
}

export function createLogger(options: { level: LogLevel; logDir?: string; consoleStream?: NodeJS.WriteStream }): Logger {
  const minWeight = LEVEL_WEIGHT[options.level] ?? LEVEL_WEIGHT.info;
  let logFilePath: string | null = null;
  // Read once here and then counted per line, so a line costs one append and no stat.
  let logFileBytes = 0;

  if (options.logDir) {
    try {
      fs.mkdirSync(options.logDir, { recursive: true });
      logFilePath = path.join(options.logDir, "daemon.log");
      logFileBytes = fs.statSync(logFilePath, { throwIfNoEntry: false })?.size ?? 0;
    } catch {
      logFilePath = null;
    }
  }

  // Under launchd or a Homebrew service, stdout and stderr go to files that nothing rotates, so
  // outside a terminal the console gets only the lines that the log file could not take.
  const copyToConsole = Boolean(process.stdout.isTTY);

  function appendToLogFile(filePath: string, line: string): void {
    if (logFileBytes >= MAX_LOG_FILE_BYTES) {
      // Reset before the rename, so a file that cannot be renamed is retried after the next
      // 10 MiB instead of on every line.
      logFileBytes = 0;
      try {
        fs.renameSync(filePath, `${filePath}.1`);
      } catch {
        // Best-effort log rotation
      }
    }
    fs.appendFileSync(filePath, line);
    logFileBytes += Buffer.byteLength(line);
  }

  function emit(level: LogLevel, msg: string, meta?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[level] < minWeight) return;
    const ts = new Date().toISOString();
    const metaStr = formatMetadata(meta);
    const line = `${ts} [${level.toUpperCase()}] ${msg}${metaStr}\n`;

    let writtenToFile = false;
    if (logFilePath) {
      try {
        appendToLogFile(logFilePath, line);
        writtenToFile = true;
      } catch {
        // The line goes to the console below; a logging IO error must not crash the daemon.
      }
    }

    if (copyToConsole || !writtenToFile) {
      const stream = options.consoleStream ?? (level === "error" || level === "warn" ? process.stderr : process.stdout);
      // A broken pipe can emit an error after write returns. All loggers share these streams.
      if (!guardedStreams.has(stream)) {
        stream.on("error", () => {});
        guardedStreams.add(stream);
      }
      try {
        stream.write(line);
      } catch {
        // Drop the line if the console write fails synchronously.
      }
    }
  }

  return {
    debug: (msg, meta) => emit("debug", msg, meta),
    info: (msg, meta) => emit("info", msg, meta),
    warn: (msg, meta) => emit("warn", msg, meta),
    error: (msg, meta) => emit("error", msg, meta),
  };
}

export const noopLogger: Logger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};
