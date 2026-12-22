import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.ts";
import { logError, type Logger } from "../logger.ts";
import { showAlert } from "./alert-window.ts";

// Exists from the moment the user has seen the alert until the login works again or is set up anew
const ALERT_SEEN_FILENAME = "sign-in-alert-seen";

const MESSAGES = {
  expired:
    "YouTube has signed SteadyTube out. Members-only and age-restricted videos won't play until you sign in again. Other videos still work.",
  unreadable:
    "SteadyTube can't open its YouTube login, so members-only and age-restricted videos won't play. Other videos still work.",
};

export type SignInProblem = keyof typeof MESSAGES;

/** Called with yt-dlp's error output after each request that used the YouTube login */
export type SignInObserver = (stderr: string, succeeded: boolean) => void;

export function findSignInProblem(stderr: string): SignInProblem | null {
  if (/account cookies are no longer valid/i.test(stderr)) return "expired";
  // The file name matters: a blocked network connection is also "Operation not permitted"
  const unreadable =
    /could not find \w+ cookies database|(?:Permission denied|Operation not permitted)[^\n]*cookies\.sqlite/i;
  return unreadable.test(stderr) ? "unreadable" : null;
}

function getSeenFile(config: AppConfig): string {
  return path.join(config.cacheDir, ALERT_SEEN_FILENAME);
}

/** Lets the next sign-in problem alert the user again. */
export function resetSignInAlert(config: AppConfig): void {
  fs.rmSync(getSeenFile(config), { force: true });
}

/** Alerts the user once when the YouTube login stops working, then not until it has worked or was set up anew. */
export function createSignInAlert(config: AppConfig, logger: Logger, show = showAlert): SignInObserver {
  const seenFile = getSeenFile(config);
  let alerted = false;

  return (stderr, succeeded) => {
    const problem = findSignInProblem(stderr);
    if (!problem) {
      // A failure without a sign-in problem says nothing about the login, for example a network error
      if (succeeded) {
        alerted = false;
        resetSignInAlert(config);
      }
      return;
    }
    if (alerted || fs.existsSync(seenFile)) return;

    alerted = true;
    logger.warn("The YouTube login does not work", { problem });
    show(MESSAGES[problem], config)
      .then(() => fs.writeFileSync(seenFile, ""))
      .catch((err) => logger.warn("Could not alert the user", { error: logError(err) }));
  };
}
