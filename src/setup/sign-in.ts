import { Database } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";
import type { Browser } from "./browsers.ts";

// The address behind YouTube's own "Sign in" button. Its redirect sets the youtube.com cookies.
const SIGN_IN_URL =
  "https://accounts.google.com/ServiceLogin?service=youtube&continue=https%3A%2F%2Fwww.youtube.com%2Fsignin%3Faction_handle_signin%3Dtrue%26next%3D%252F";
const BROWSER_EXIT_TIMEOUT_MS = 10_000;

// LibreWolf deletes cookies when it quits, which would delete the sign-in.
const PROFILE_PREFS = `user_pref("privacy.sanitize.sanitizeOnShutdown", false);
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.shell.checkDefaultBrowser", false);
`;

export interface SignInWindow {
  /** Closes the browser. Resolves to whether the profile now has a YouTube login. */
  finish: () => Promise<boolean>;
}

function hasYouTubeSignIn(profileDir: string): boolean {
  const cookieFile = path.join(profileDir, "cookies.sqlite");
  if (!fs.existsSync(cookieFile)) return false;
  const db = new Database(cookieFile, { readwrite: true, create: false });
  try {
    // A closed browser can leave its newest cookies in cookies.sqlite-wal. yt-dlp copies only
    // cookies.sqlite, so without this it would not see the sign-in.
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    return (
      db.query("SELECT 1 FROM moz_cookies WHERE name = 'LOGIN_INFO' AND host LIKE '%youtube.com'").get() !== null
    );
  } finally {
    db.close();
  }
}

/** One profile per browser: Firefox refuses a profile that a newer version has used. */
export function getProfileDir(dataDir: string, browser: Browser): string {
  const slug = browser.name.toLowerCase().replace(/[^a-z0-9]+/g, "-");
  return path.join(dataDir, "profiles", slug);
}

/** Open YouTube's sign-in page in the given profile, which is created if it does not exist. */
export function openSignInWindow(browser: Browser, profileDir: string): SignInWindow {
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(profileDir, "user.js"), PROFILE_PREFS);
  const child = Bun.spawn([browser.command, "--no-remote", "--profile", profileDir, SIGN_IN_URL], {
    stdio: ["ignore", "ignore", "ignore"],
  });

  return {
    async finish() {
      child.kill();
      const forceKill = setTimeout(() => child.kill("SIGKILL"), BROWSER_EXIT_TIMEOUT_MS);
      await child.exited;
      clearTimeout(forceKill);
      return hasYouTubeSignIn(profileDir);
    },
  };
}
