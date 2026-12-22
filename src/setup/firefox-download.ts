import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Browser } from "./browsers.ts";

// Developer ID team of the Mozilla Corporation
const MOZILLA_TEAM_ID = "43AQ936H96";

export interface DownloadedFirefox {
  browser: Browser;
  remove: () => void;
}

function run(cmd: string[]): void {
  const result = Bun.spawnSync(cmd, { stdout: "ignore", stderr: "pipe" });
  if (!result.success) {
    throw new Error(`${cmd[0]} failed: ${result.stderr.toString().trim()}`);
  }
}

async function downloadInto(dir: string, signal: AbortSignal): Promise<Browser> {
  const isMac = process.platform === "darwin";
  const build = isMac ? "osx" : process.arch === "arm64" ? "linux64-aarch64" : "linux64";
  const response = await fetch(
    `https://download.mozilla.org/?product=firefox-latest-ssl&os=${build}&lang=en-US`,
    { signal },
  );
  if (!response.ok || !response.body) {
    throw new Error(`Couldn't download Firefox (HTTP ${response.status})`);
  }
  const archive = path.join(dir, isMac ? "firefox.dmg" : "firefox.tar.xz");
  // Not Bun.write(archive, response): with a body this large it hangs and writes nothing
  const writer = Bun.file(archive).writer();
  const reader = response.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    writer.write(value);
    await writer.flush();
  }
  await writer.end();

  if (!isMac) {
    run(["tar", "-xJf", archive, "-C", dir]);
    return { name: "Separate Firefox", command: path.join(dir, "firefox", "firefox") };
  }

  // Copied out of the disk image, because Firefox asks to be installed when it runs from one
  const mountPoint = path.join(dir, "image");
  const app = path.join(dir, "Firefox.app");
  run(["hdiutil", "attach", "-nobrowse", "-readonly", "-mountpoint", mountPoint, archive]);
  try {
    run(["ditto", path.join(mountPoint, "Firefox.app"), app]);
  } finally {
    run(["hdiutil", "detach", "-force", mountPoint]);
  }
  run([
    "codesign",
    "--verify",
    "--strict",
    `-R=anchor apple generic and certificate leaf[subject.OU] = "${MOZILLA_TEAM_ID}"`,
    app,
  ]);
  return { name: "Separate Firefox", command: path.join(app, "Contents", "MacOS", "firefox") };
}

/** Download Firefox into a temporary folder. The caller removes it once the user has signed in. */
export async function downloadFirefox(signal: AbortSignal): Promise<DownloadedFirefox> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-firefox-"));
  const remove = () => fs.rmSync(dir, { recursive: true, force: true });
  try {
    return { browser: await downloadInto(dir, signal), remove };
  } catch (err) {
    remove();
    throw err;
  }
}
