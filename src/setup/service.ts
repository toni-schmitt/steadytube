import { type AppConfig, resolveBinary } from "../config.ts";

const LAUNCH_AGENT_LABEL = "dev.steadytube"; // scripts/install-launchagent.sh
const SERVICE_START_TIMEOUT_MS = 10_000;

/** Restart SteadyTube if Homebrew or scripts/install-launchagent.sh runs it. */
export async function restartService(config: AppConfig): Promise<boolean> {
  const quiet = { stdout: "pipe", stderr: "ignore" } as const;
  const brew = resolveBinary("brew");
  const info = brew ? Bun.spawnSync([brew, "services", "info", "steadytube", "--json"], quiet) : null;
  let restarted = false;
  if (brew && info?.success && JSON.parse(info.stdout.toString())[0]?.running === true) {
    restarted = Bun.spawnSync([brew, "services", "restart", "steadytube"], quiet).success;
  } else if (process.platform === "darwin") {
    const agent = `gui/${process.getuid!()}/${LAUNCH_AGENT_LABEL}`;
    restarted = Bun.spawnSync(["launchctl", "kickstart", "-k", agent], quiet).success;
  }
  if (!restarted) return false;

  const deadline = Date.now() + SERVICE_START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const response = await fetch(`http://${config.host}:${config.port}/health`).catch(() => null);
    if (response?.ok) return true;
    await Bun.sleep(250);
  }
  return false;
}
