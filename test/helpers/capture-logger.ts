import type { Logger } from "../../src/logger.ts";

export function captureLogger() {
  const lines: { level: keyof Logger; msg: string; meta: Record<string, unknown> }[] = [];
  const capture = (level: keyof Logger) => (msg: string, meta: Record<string, unknown> = {}) => {
    lines.push({ level, msg, meta });
  };
  const logger: Logger = {
    debug: capture("debug"),
    info: capture("info"),
    warn: capture("warn"),
    error: capture("error"),
  };
  return { logger, lines };
}
