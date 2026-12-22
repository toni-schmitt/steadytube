import path from "node:path";
import { type AppConfig, expandHome, getDefaultDataDir, loadConfig } from "../config.ts";
import { type Browser, findBrowsers, resolveFirefoxTypeBinary } from "./browsers.ts";
import { downloadFirefox, type DownloadedFirefox } from "./firefox-download.ts";
import { resetSignInAlert } from "./sign-in-alert.ts";
import { isBlockedByMacOS, saveSignInProfile } from "./sign-in-config.ts";
import { getProfileDir, openSignInWindow } from "./sign-in.ts";

const HISTORY_URL = "https://myactivity.google.com/product/youtube";

export interface TerminalSetupOptions {
  /** Returns the typed line, or null once the input has ended */
  ask: (question: string) => string | null;
  say: (line: string) => void;
  /** Resolves to whether the service answers with the new config */
  restartService: (config: AppConfig) => Promise<boolean>;
  configPath?: string;
  dataDir?: string;
}

/** Terminals paste a dragged file with quotes or with backslashes before spaces. */
export function parseTypedPath(typed: string): string {
  const trimmed = typed.trim();
  const quoted = /^(['"])(.*)\1$/.exec(trimmed)?.[2];
  return expandHome(quoted ?? trimmed.replace(/\\(.)/g, "$1"));
}

/**
 * Ctrl-C would otherwise end the process and leave the partial download behind. The handler is only
 * there during the download, because with one installed Ctrl-C does nothing while prompt() waits.
 * shortcut: Ctrl-C during the sign-in leaves the browser in the temp folder for the OS to delete.
 */
async function downloadUntilInterrupted(): Promise<DownloadedFirefox> {
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort(new Error("Setup cancelled"));
  process.once("SIGINT", cancel);
  try {
    return await downloadFirefox(cancellation.signal);
  } finally {
    process.off("SIGINT", cancel);
  }
}

/** Ask the setup questions in the terminal. Returns whether signed-in playback was set up. */
export async function runTerminalSetup(options: TerminalSetupOptions): Promise<boolean> {
  const { ask, say } = options;
  const config = loadConfig(options.configPath);
  const { enabled, firefoxProfile } = config.playback.authFallback;

  say(`SteadyTube setup

Most videos play without an account, but YouTube wants you to sign in for
members-only and age-restricted ones. Sign in here and SteadyTube can play those
too. It keeps the login in its own browser profile, apart from your normal one.
`);
  if (enabled && isBlockedByMacOS(firefoxProfile)) {
    say(`You've set this up before, but macOS won't let SteadyTube read the folder that
login is in. Signing in again here fixes that.
`);
  } else if (enabled) {
    say(`You've already set this up. The login is in ${firefoxProfile}\n`);
  }

  const dataDir = options.dataDir ?? getDefaultDataDir();
  const browsers = findBrowsers();
  let downloaded: DownloadedFirefox | null = null;
  try {
    while (true) {
      say("Which browser do you want to sign in with?\n");
      browsers.forEach((browser, index) => say(`  ${index + 1}  ${browser.name}`));
      say("  d  Download Firefox just for this and delete it afterwards");
      say("  c  Another browser based on Firefox");
      say("  q  Quit\n");
      const fallback = browsers.length > 0 ? "1" : "d";
      const answer = ask(`Your choice [${fallback}]:`);
      const choice = answer === null ? "q" : answer.trim().toLowerCase() || fallback;

      let browser: Browser | undefined;
      if (choice === "q") return false;
      if (choice === "d") {
        if (!downloaded) {
          say("\nDownloading Firefox from Mozilla. This can take a few minutes.");
          downloaded = await downloadUntilInterrupted();
        }
        browser = downloaded.browser;
      } else if (choice === "c") {
        const typed = parseTypedPath(ask("Drag the browser into this window or type its path:") ?? "");
        const command = resolveFirefoxTypeBinary(typed);
        if (!command) {
          say("\nThere's no Firefox-based browser at that path. LibreWolf and Zen work, Chrome");
          say("and Safari don't.\n");
          continue;
        }
        browser = { name: path.basename(typed, ".app"), command };
      } else {
        browser = browsers[Number(choice) - 1];
      }
      if (!browser) {
        say(`\n"${choice}" isn't one of the options.\n`);
        continue;
      }

      const profileDir = getProfileDir(dataDir, browser);
      const signInWindow = openSignInWindow(browser, profileDir);
      say(`
A browser window is opening. Sign in to YouTube there and wait for the home page
to load. If you don't want a watch history on that account, you can turn it off
in the same window: ${HISTORY_URL}
`);
      ask("Press Enter here when you're done, and SteadyTube will close that window.");
      if (!(await signInWindow.finish())) {
        say("\nSteadyTube couldn't find a YouTube login in that browser. Try again or pick");
        say("another one.\n");
        continue;
      }
      saveSignInProfile(config.configPath, profileDir);
      // An expired login leaves its cookie in the profile, so the one just found can still be the old
      // one. The restarted service checks it and has to be able to alert again.
      resetSignInAlert(config);
      break;
    }
  } finally {
    // The profile stays. The downloaded browser is only needed while signing in.
    downloaded?.remove();
  }

  say("\nLogin saved.");
  if (await options.restartService(config)) {
    say("SteadyTube has restarted and is using it.");
  } else {
    say("Restart SteadyTube to use it. With Homebrew: brew services restart steadytube");
  }
  say(`
If FreeTube isn't using SteadyTube yet, change these under Settings > General:

  Preferred API Backend                         Invidious API
  Current Invidious Instance                    http://${config.host}:${config.port}
  Revert to non-preferred backend on failure    ON

SteadyTube will tell you if you need to sign in again later.`);
  return true;
}
