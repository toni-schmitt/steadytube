#!/usr/bin/env bun
import {
  getDefaultCacheDir,
  getDefaultConfigPath,
  getDefaultLogDir,
  loadConfig,
} from "./config.ts";
import { APP_VERSION } from "./routes/stats.ts";
import { startServer } from "./server.ts";
import { restartService } from "./setup/service.ts";
import { runTerminalSetup } from "./setup/terminal.ts";

const LOGIN_CHECK_VIDEO_ID = "jNQXAC9IVRw"; // "Me at the zoo", the first video on YouTube

const args = process.argv.slice(2);

if (args.includes("--version") || args.includes("-v")) {
  console.log(`steadytube ${APP_VERSION}`);
  process.exit(0);
}

if (args.includes("--help") || args.includes("-h")) {
  console.log(`SteadyTube v${APP_VERSION} — local IPv4 Invidious bridge for stock FreeTube

Usage:
  steadytube [options]
  steadytube setup    Sign in to YouTube to play members-only and age-restricted videos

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

if (args[0] === "setup") {
  if (!process.stdin.isTTY) {
    console.error("steadytube setup asks questions, so run it in a terminal.");
    process.exit(1);
  }
  try {
    await runTerminalSetup({ ask: prompt, say: console.log, restartService });
    process.exit(0);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}

let running: ReturnType<typeof startServer>;
try {
  const config = loadConfig();
  running = startServer(config);
  if (config.playback.authFallback.enabled) {
    // Finds a login that stopped working, for example after an update, before a video needs it. The
    // result reaches the user through createSignInAlert, and any public video will do.
    running.app.ytDlp.extractVideoInfo(LOGIN_CHECK_VIDEO_ID, { useAuth: true }).catch(() => {});
  }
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
