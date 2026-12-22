import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.ts";

const FIX_BUTTON = "Fix now";

function shellQuote(text: string): string {
  return `'${text.replaceAll("'", "'\\''")}'`;
}

/** A shell script that starts the setup for the config file this process uses. */
export function buildSetupScript(configPath: string): string {
  // A compiled binary contains its entry point. From source, bun needs the path of the script.
  const entryPoint = Bun.main.startsWith("/$bunfs/") ? [] : [Bun.main];
  const command = ["env", `STEADYTUBE_CONFIG=${configPath}`, process.execPath, ...entryPoint, "setup"];
  return `#!/bin/sh\nexec ${command.map(shellQuote).join(" ")}\n`;
}

async function run(command: string[]): Promise<string> {
  const child = Bun.spawn(command, { stdio: ["ignore", "pipe", "ignore"] });
  const output = await new Response(child.stdout).text();
  if ((await child.exited) !== 0) {
    throw new Error(`${command[0]} exited with code ${child.exitCode}`);
  }
  return output;
}

function notificationCommand(body: string): string[] {
  if (process.platform !== "linux" || Bun.which("notify-send")) return ["notify-send", "SteadyTube", body];

  // Some desktops ship gdbus without notify-send. Ask the same notification service directly.
  return [
    "gdbus", "call", "--session",
    "--dest", "org.freedesktop.Notifications",
    "--object-path", "/org/freedesktop/Notifications",
    "--method", "org.freedesktop.Notifications.Notify",
    // Give gdbus the Notify argument types even when the service doesn't support introspection.
    "--", '"SteadyTube"', "uint32 0", '""', '"SteadyTube"', JSON.stringify(body), "@as []", "@a{sv} {}", "int32 -1",
  ];
}

/** Tell the user about a problem that the setup fixes. Resolves once they have seen it. */
export async function showAlert(message: string, config: AppConfig): Promise<void> {
  if (process.platform !== "darwin") {
    await run(notificationCommand(`${message} To fix this, run: steadytube setup`));
    return;
  }

  // A window, because a notification sent with osascript has no button and opens Script Editor
  // when it is clicked
  const answer = await run([
    "osascript",
    "-e",
    `display dialog ${JSON.stringify(message)} with title "SteadyTube" buttons {"Later", "${FIX_BUTTON}"}`,
  ]);
  if (!answer.includes(FIX_BUTTON)) return;

  // Terminal runs a .command file that is opened. Controlling Terminal with AppleScript would first
  // need the user to grant a macOS permission.
  const setupFile = path.join(config.cacheDir, "setup.command");
  fs.writeFileSync(setupFile, buildSetupScript(config.configPath), { mode: 0o755 });
  await run(["open", setupFile]);
}
