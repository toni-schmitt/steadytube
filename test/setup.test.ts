import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { resolveFirefoxTypeBinary } from "../src/setup/browsers.ts";
import { saveSignInProfile } from "../src/setup/sign-in-config.ts";
import { parseTypedPath, runTerminalSetup } from "../src/setup/terminal.ts";
import { makeTempDir, removeTempDirs, withEnv, writeConfigFile } from "./helpers/config-env.ts";

afterEach(removeTempDirs);

const FIREFOX_INI = "[App]\nName=Fake\nID={ec8030f7-c20a-464f-9b0e-13a3a9e97384}\n";
const THUNDERBIRD_INI = "[App]\nName=Thunderbird\nID={3550f703-e582-4d05-9a08-453d09bdfdc6}\n";

function writeExecutable(filePath: string, content: string): string {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, { mode: 0o755 });
  return filePath;
}

function writeApp(dir: string, name: string, ini: string | null): string {
  const app = path.join(dir, `${name}.app`);
  writeExecutable(path.join(app, "Contents", "MacOS", "fake"), "#!/bin/sh\n");
  fs.mkdirSync(path.join(app, "Contents", "Resources"));
  fs.writeFileSync(
    path.join(app, "Contents", "Info.plist"),
    "<plist><dict><key>CFBundleExecutable</key>\n\t<string>fake</string></dict></plist>",
  );
  if (ini) fs.writeFileSync(path.join(app, "Contents", "Resources", "application.ini"), ini);
  return app;
}

/** A browser that stores a cookie and, like Firefox, leaves it in the WAL file when it is closed. */
function writeFakeBrowser(dir: string, cookieName: string): string {
  const script = path.join(dir, "browser.ts");
  fs.writeFileSync(
    script,
    `import { Database } from "bun:sqlite";
const profile = process.argv[process.argv.indexOf("--profile") + 1];
const db = new Database(profile + "/cookies.sqlite", { create: true });
db.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0; CREATE TABLE IF NOT EXISTS moz_cookies (name TEXT, host TEXT)");
db.query("INSERT INTO moz_cookies VALUES (?, '.youtube.com')").run(${JSON.stringify(cookieName)});
await Bun.write(profile + "/ready", "");
await Bun.sleep(60_000);
`,
  );
  fs.writeFileSync(path.join(dir, "application.ini"), FIREFOX_INI);
  return writeExecutable(path.join(dir, "fakefox"), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`);
}

/** Runs setup with a custom browser, then quits if it is asked to choose again. */
async function runWithBrowser(dir: string, configPath: string, browser: string) {
  const dataDir = path.join(dir, "data");
  const profileDir = path.join(dataDir, "profiles", "fakefox");
  const lines: string[] = [];
  let choices = 0;
  const ok = await runTerminalSetup({
    ask: (question) => {
      if (question.startsWith("Your choice")) return choices++ === 0 ? "c" : "q";
      if (question.startsWith("Drag")) return browser;
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(path.join(profileDir, "ready")) && Date.now() < deadline) Bun.sleepSync(20);
      return "";
    },
    say: (line) => lines.push(line),
    restartService: async () => true,
    configPath,
    dataDir,
  });
  return { ok, profileDir, output: lines.join("\n") };
}

describe("steadytube setup", () => {
  test("accepts Firefox-type browsers only", () => {
    const dir = makeTempDir();
    const app = writeApp(dir, "Fake Fox", FIREFOX_INI);
    const executable = path.join(app, "Contents", "MacOS", "fake");
    expect(resolveFirefoxTypeBinary(app)).toBe(executable);
    expect(resolveFirefoxTypeBinary(`${app}/`)).toBe(executable);
    expect(resolveFirefoxTypeBinary(executable)).toBe(executable);
    expect(resolveFirefoxTypeBinary(writeApp(dir, "Chromium", null))).toBeNull();
    expect(resolveFirefoxTypeBinary(writeApp(dir, "Thunderbird", THUNDERBIRD_INI))).toBeNull();

    const binary = writeExecutable(path.join(dir, "lib", "firefox"), "#!/bin/sh\n");
    fs.writeFileSync(path.join(dir, "lib", "application.ini"), FIREFOX_INI);
    const link = path.join(dir, "firefox-link");
    fs.symlinkSync(binary, link);
    expect(resolveFirefoxTypeBinary(link)).toBe(fs.realpathSync(binary));
    expect(resolveFirefoxTypeBinary(writeExecutable(path.join(dir, "bin", "firefox"), "#!/bin/sh\n"))).toBeNull();
    expect(resolveFirefoxTypeBinary(path.join(dir, "missing"))).toBeNull();
    expect(resolveFirefoxTypeBinary("")).toBeNull();
  });

  test("reads paths the way terminals paste dragged files", () => {
    expect(parseTypedPath("/Applications/Firefox\\ Developer\\ Edition.app ")).toBe(
      "/Applications/Firefox Developer Edition.app",
    );
    expect(parseTypedPath("'/opt/my fox/firefox'")).toBe("/opt/my fox/firefox");
  });

  test("saves the profile, keeps other settings and leaves the cookie where yt-dlp reads it", async () => {
    const dir = makeTempDir();
    const configPath = writeConfigFile(
      dir,
      JSON.stringify({
        port: 9999,
        cacheDir: path.join(dir, "cache"),
        playback: { ytDlpTimeoutMs: 5000, authFallback: { firefoxProfile: "old" } },
      }),
    );
    const alertSeenFile = path.join(dir, "cache", "sign-in-alert-seen");
    fs.mkdirSync(path.dirname(alertSeenFile));
    fs.writeFileSync(alertSeenFile, "");
    const { ok, profileDir, output } = await runWithBrowser(dir, configPath, writeFakeBrowser(dir, "LOGIN_INFO"));

    expect(output).toContain("Login saved");
    expect(ok).toBe(true);
    const config = withEnv({}, () => loadConfig(configPath));
    expect(config.port).toBe(9999);
    expect(config.playback.ytDlpTimeoutMs).toBe(5000);
    expect(config.playback.authFallback).toEqual({
      enabled: true,
      cookiesFromBrowser: "firefox",
      firefoxProfile: profileDir,
    });

    // The service has to be able to alert again if this login does not work either
    expect(fs.existsSync(alertSeenFile)).toBe(false);

    // yt-dlp copies cookies.sqlite without its WAL file
    const copy = path.join(dir, "copy.sqlite");
    fs.copyFileSync(path.join(profileDir, "cookies.sqlite"), copy);
    const db = new Database(copy);
    expect(db.query("SELECT name FROM moz_cookies").all()).toEqual([{ name: "LOGIN_INFO" }]);
    db.close();
  });

  test("changes nothing when the user did not sign in", async () => {
    const dir = makeTempDir();
    const before = JSON.stringify({ port: 9999 });
    const configPath = writeConfigFile(dir, before);
    const { ok, output } = await runWithBrowser(dir, configPath, writeFakeBrowser(dir, "VISITOR_INFO1_LIVE"));

    expect(ok).toBe(false);
    expect(output).toContain("couldn't find a YouTube login");
    expect(fs.readFileSync(configPath, "utf8")).toBe(before);
  });

  test("writes through a symlinked config and creates a missing one", () => {
    const dir = makeTempDir();
    const target = writeConfigFile(dir, "{}");
    const link = path.join(dir, "link.json");
    fs.symlinkSync(target, link);
    saveSignInProfile(link, "/profile");
    expect(fs.lstatSync(link).isSymbolicLink()).toBe(true);
    expect(JSON.parse(fs.readFileSync(target, "utf8")).playback.authFallback.firefoxProfile).toBe("/profile");

    const missing = path.join(dir, "new", "config.json");
    saveSignInProfile(missing, "/profile");
    expect(JSON.parse(fs.readFileSync(missing, "utf8")).playback.authFallback.enabled).toBe(true);
  });
});
