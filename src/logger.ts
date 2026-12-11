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

export function createLogger(options: { level: LogLevel; logDir?: string }): Logger {
  const minWeight = LEVEL_WEIGHT[options.level] ?? LEVEL_WEIGHT.info;
  let logFilePath: string | null = null;
  // Read once here and then counted per line, so a line costs one append and no stat.
  let logFileBytes = 0;

  if (options.logDir) {
    try {
      fs.mkdirSync(options.logDir, { recursive: true });
      const filePath = path.join(options.logDir, "daemon.log");
      // Creates the file, so an unwritable one is found now and the console takes over.
      fs.appendFileSync(filePath, "");
      logFileBytes = fs.statSync(filePath).size;
      logFilePath = filePath;
    } catch {
      logFilePath = null;
    }
  }

  // Under launchd or a Homebrew service, stdout and stderr go to files that nothing rotates, so
  // the console gets a copy only in a terminal, or every line when there is no log file.
  const writeToConsole = !logFilePath || Boolean(process.stdout.isTTY);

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
    const metaStr = meta && Object.keys(meta).length > 0 ? ` ${JSON.stringify(meta)}` : "";
    const line = `${ts} [${level.toUpperCase()}] ${msg}${metaStr}\n`;

    if (writeToConsole) {
      if (level === "error" || level === "warn") {
        process.stderr.write(line);
      } else {
        process.stdout.write(line);
      }
    }

    if (logFilePath) {
      try {
        appendToLogFile(logFilePath, line);
      } catch {
        // Ignore logging IO errors to avoid crashing daemon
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
