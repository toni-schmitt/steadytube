import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandHome } from "../config.ts";
import { isPlainObject } from "../config-readers.ts";

/** Turn on signed-in playback and keep every other setting in the config file. */
export function saveSignInProfile(configPath: string, profileDir: string): void {
  const exists = fs.existsSync(configPath);
  const config = exists ? JSON.parse(fs.readFileSync(configPath, "utf8")) : {};
  const playback = isPlainObject(config.playback) ? config.playback : {};
  const authFallback = isPlainObject(playback.authFallback) ? playback.authFallback : {};
  config.playback = {
    ...playback,
    authFallback: { ...authFallback, enabled: true, cookiesFromBrowser: "firefox", firefoxProfile: profileDir },
  };

  // Renaming over a symlink would replace the link, which people use to keep configs in a dotfiles repo
  const target = exists ? fs.realpathSync(configPath) : configPath;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.tmp`;
  fs.writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, {
    mode: exists ? fs.statSync(target).mode : 0o644,
  });
  fs.renameSync(temporary, target);
}

/** macOS denies a background service the files of other apps in ~/Library/Application Support. */
export function isBlockedByMacOS(firefoxProfile: string): boolean {
  if (process.platform !== "darwin") return false;
  const isProfileName = !firefoxProfile.includes("/"); // looked up in Firefox's own folder
  return (
    isProfileName ||
    expandHome(firefoxProfile).startsWith(path.join(os.homedir(), "Library", "Application Support"))
  );
}
