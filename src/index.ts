#!/usr/bin/env bun
import {
  getDefaultCacheDir,
  getDefaultConfigPath,
  getDefaultLogDir,
  loadConfig,
} from "./config.ts";
import { APP_VERSION } from "./routes/stats.ts";
import { startServer } from "./server.ts";

const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
  console.log(`steadytube ${APP_VERSION}`);
  process.exit(0);
}

if (args.includes("--help") || args.includes("-h")) {
  console.log(`SteadyTube v${APP_VERSION} — local IPv4 Invidious bridge for stock FreeTube

Usage:
  steadytube [options]

Options:
  -v, --version   Print version and exit
  -h, --help      Show this help message

Paths:
  Config: ${getDefaultConfigPath()}
  Cache:  ${getDefaultCacheDir()}
  Logs:   ${getDefaultLogDir()}

Environment overrides:
  STEADYTUBE_HOST, STEADYTUBE_PORT, STEADYTUBE_ALLOW_REMOTE_BIND,
  STEADYTUBE_CONFIG, STEADYTUBE_CACHE_DIR, STEADYTUBE_LOG_DIR,
  STEADYTUBE_LOG_LEVEL, STEADYTUBE_FIREFOX_PROFILE`);
  process.exit(0);
}

let running: ReturnType<typeof startServer>;
try {
  const config = loadConfig();
  running = startServer(config);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  running.app.logger.info("Shutting down", { signal });
  running.stop();
  await running.awaitShutdown(1500).catch(() => {});
  process.exit(0);
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
