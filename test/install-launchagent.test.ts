import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "bun:test";

const scriptsDir = path.join(import.meta.dir, "..", "scripts");
// The installer checks its plist with plutil, which only macOS has.
const notMac = process.platform !== "darwin";

interface InstallerRun {
  exitCode: number;
  checkout: string;
  stderr: string;
  home: string;
  bunBin: string;
  plistDir: string;
  plistPath: string;
  launchctlCalls: string[];
}

// Runs the installer from a checkout and with a home directory whose paths need XML escaping.
// launchctl is a stub that only logs its arguments, so the LaunchAgents of the user running the
// tests stay untouched.
function runInstaller(
  root: string,
  options: { bunBin?: string; failingPlutil?: boolean; existingPlist?: string } = {},
): InstallerRun {
  const checkout = path.join(root, "w&x<y>z");
  fs.mkdirSync(path.join(checkout, "scripts"), { recursive: true });
  for (const script of ["install-launchagent.sh", "steadytube"]) {
    fs.copyFileSync(path.join(scriptsDir, script), path.join(checkout, "scripts", script));
  }
  const home = path.join(root, "a&b<c>d");
  const plistDir = path.join(home, "Library", "LaunchAgents");
  const plistPath = path.join(plistDir, "dev.steadytube.plist");
  const stubDir = path.join(root, "stubs");
  const launchctlLog = path.join(root, "launchctl.log");
  fs.mkdirSync(plistDir, { recursive: true });
  fs.mkdirSync(stubDir);
  fs.writeFileSync(path.join(stubDir, "launchctl"), `#!/bin/sh\necho "$*" >> '${launchctlLog}'\n`, { mode: 0o755 });
  if (options.failingPlutil) {
    fs.writeFileSync(path.join(stubDir, "plutil"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  }
  if (options.existingPlist !== undefined) fs.writeFileSync(plistPath, options.existingPlist);
  const fakeBun = path.join(home, "bun");
  fs.writeFileSync(fakeBun, "#!/bin/sh\n", { mode: 0o755 });
  const bunBin = options.bunBin ?? fakeBun;

  const proc = Bun.spawnSync(["/bin/bash", path.join(checkout, "scripts", "install-launchagent.sh")], {
    env: { HOME: home, BUN_BIN: bunBin, PATH: `${stubDir}:/usr/bin:/bin:/usr/sbin:/sbin` },
  });
  const launchctlCalls = fs.existsSync(launchctlLog)
    ? fs.readFileSync(launchctlLog, "utf8").trimEnd().split("\n")
    : [];
  return {
    exitCode: proc.exitCode,
    checkout,
    stderr: proc.stderr.toString(),
    home,
    bunBin,
    plistDir,
    plistPath,
    launchctlCalls,
  };
}

function withTmpRoot(fn: (root: string) => void): void {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-install-launchagent-"));
  try {
    fn(root);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe("install-launchagent.sh", () => {
  test.skipIf(notMac)("replaces the installed plist with one whose &, < and > are escaped, then reloads the agent", () => {
    withTmpRoot((root) => {
      const run = runInstaller(root, { existingPlist: "previous plist" });
      expect(run.stderr).toBe("");
      expect(run.exitCode).toBe(0);

      const converted = Bun.spawnSync(["plutil", "-convert", "json", "-o", "-", run.plistPath]);
      expect(converted.stderr.toString()).toBe("");
      const plist = JSON.parse(converted.stdout.toString());
      expect(plist.ProgramArguments).toEqual([path.join(run.checkout, "scripts", "steadytube")]);
      expect(plist.WorkingDirectory).toBe(run.checkout);
      expect(plist.EnvironmentVariables.HOME).toBe(run.home);
      expect(plist.EnvironmentVariables.BUN_BIN).toBe(run.bunBin);
      expect(plist.StandardErrorPath).toBe(path.join(run.home, "Library", "Logs", "steadytube", "launchd.stderr.log"));

      const domain = `gui/${process.getuid!()}`;
      expect(run.launchctlCalls).toEqual([
        `bootout ${domain}/dev.steadytube`,
        `bootstrap ${domain} ${run.plistPath}`,
        `kickstart -k ${domain}/dev.steadytube`,
      ]);
      expect(fs.readdirSync(run.plistDir)).toEqual(["dev.steadytube.plist"]);
    });
  });

  test.skipIf(notMac)("leaves the installed plist and agent alone when the new plist fails the lint", () => {
    withTmpRoot((root) => {
      const run = runInstaller(root, { failingPlutil: true, existingPlist: "previous plist" });
      expect(run.exitCode).not.toBe(0);
      expect(fs.readFileSync(run.plistPath, "utf8")).toBe("previous plist");
      expect(run.launchctlCalls).toEqual([]);
      expect(fs.readdirSync(run.plistDir)).toEqual(["dev.steadytube.plist"]);
    });
  });

  test.each([
    ["a missing file", (root: string) => path.join(root, "missing-bun")],
    ["a directory", (root: string) => fs.mkdtempSync(path.join(root, "bun-dir-"))],
  ])("names a BUN_BIN that is %s", (_kind, makeBunBin) => {
    withTmpRoot((root) => {
      const bunBin = makeBunBin(root);
      const run = runInstaller(root, { bunBin });
      expect(run.exitCode).toBe(1);
      expect(run.stderr).toContain(bunBin);
      expect(run.launchctlCalls).toEqual([]);
    });
  });
});
