import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { noopLogger } from "../src/logger.ts";
import { createYtDlpRunner, YtDlpError } from "../src/media/ytdlp.ts";
import { buildSetupScript } from "../src/setup/alert-window.ts";
import { createSignInAlert, findSignInProblem } from "../src/setup/sign-in-alert.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeTempDir, removeTempDirs } from "./helpers/config-env.ts";

afterEach(removeTempDirs);

const EXPIRED =
  "WARNING: [youtube] The provided YouTube account cookies are no longer valid. They have likely been rotated in the browser as a security measure.";
const BLOCKED = "ERROR: could not find firefox cookies database in '/Users/me/Library/Application Support/Firefox/Profiles/yt'";
const MEMBERS_ONLY = "ERROR: [youtube] vidTest0001: Join this channel to get access to members-only content like this video";

describe("sign-in alert", () => {
  test("recognises a broken login and nothing else", () => {
    expect(findSignInProblem(`${EXPIRED}\nERROR: something else`)).toBe("expired");
    expect(findSignInProblem(BLOCKED)).toBe("unreadable");
    expect(findSignInProblem("ERROR: [Errno 13] Permission denied: '/p/cookies.sqlite'")).toBe("unreadable");
    expect(findSignInProblem("ERROR: [Errno 1] Operation not permitted: '/p/cookies.sqlite'")).toBe("unreadable");

    expect(findSignInProblem("ERROR: Unable to download webpage: [Errno 1] Operation not permitted")).toBeNull();
    expect(findSignInProblem("ERROR: [youtube] x: Sign in to confirm your age.")).toBeNull();
    expect(findSignInProblem(MEMBERS_ONLY)).toBeNull();
    expect(findSignInProblem("")).toBeNull();
  });

  test("alerts once, also across restarts, until the login has worked again", async () => {
    const config = makeTestConfig(makeTempDir());
    const shown: string[] = [];
    const show = async (message: string) => void shown.push(message);

    const observe = createSignInAlert(config, noopLogger, show);
    observe(EXPIRED, true);
    observe(EXPIRED, false);
    await Bun.sleep(0);
    expect(shown).toHaveLength(1);
    expect(shown[0]).toContain("signed SteadyTube out");

    const afterRestart = createSignInAlert(config, noopLogger, show);
    afterRestart(EXPIRED, true);
    afterRestart("ERROR: network down", false);
    afterRestart(EXPIRED, true);
    expect(shown).toHaveLength(1);

    afterRestart("", true);
    afterRestart(BLOCKED, false);
    await Bun.sleep(0);
    expect(shown).toHaveLength(2);
    expect(shown[1]).toContain("can't open its YouTube login");
  });

  test("tries again after a restart when the alert could not be shown", async () => {
    const config = makeTestConfig(makeTempDir());
    let attempts = 0;
    const fail = async () => {
      attempts++;
      throw new Error("no desktop");
    };
    createSignInAlert(config, noopLogger, fail)(EXPIRED, false);
    await Bun.sleep(0);
    createSignInAlert(config, noopLogger, fail)(EXPIRED, false);
    await Bun.sleep(0);
    expect(attempts).toBe(2);
  });

  test("quotes the config path in the setup script", () => {
    const dir = makeTempDir();
    const configPath = path.join(dir, "it's $HOME", "config.json");
    const script = buildSetupScript(configPath).replace(/exec 'env' ('.*?') '\/.*$/m, "printf %s $1");
    expect(Bun.spawnSync(["sh", "-c", script]).stdout.toString()).toBe(`STEADYTUBE_CONFIG=${configPath}`);
  });
});

describe.if(process.platform === "linux")("Linux sign-in notifications", () => {
  const message = 'SteadyTube can\'t read "Test\\folder".';
  const body = `${message} To fix this, run: steadytube setup`;

  function notify(notifySendExit: number | null, gdbusExit: number | null = 0) {
    const dir = makeTempDir();
    const calls = path.join(dir, "calls");
    fs.writeFileSync(calls, "");
    function stub(name: string, exitCode: number) {
      const script = `#!/bin/sh\nprintf '%s\\n' ${name} "$@" >> "$CALLS"\nexit ${exitCode}\n`;
      fs.writeFileSync(path.join(dir, name), script, { mode: 0o755 });
    }
    if (notifySendExit !== null) stub("notify-send", notifySendExit);
    if (gdbusExit !== null) stub("gdbus", gdbusExit);

    const child = Bun.spawnSync([process.execPath, "-e", `
      import { showAlert } from "./src/setup/alert-window.ts";
      await showAlert(${JSON.stringify(message)}, {});
    `], { cwd: path.join(import.meta.dir, ".."), env: { PATH: dir, CALLS: calls } });
    const output = fs.readFileSync(calls, "utf8").trimEnd();
    return { success: child.success, calls: output ? output.split("\n") : [] };
  }

  test("uses the session bus when notify-send is missing", () => {
    expect(notify(null)).toEqual({
      success: true,
      calls: [
        "gdbus", "call", "--session", "--dest", "org.freedesktop.Notifications",
        "--object-path", "/org/freedesktop/Notifications", "--method", "org.freedesktop.Notifications.Notify",
        "--", '"SteadyTube"', "uint32 0", '""', '"SteadyTube"', JSON.stringify(body), "@as []", "@a{sv} {}", "int32 -1",
      ],
    });
  });

  test("never sends a second notification after running notify-send", () => {
    const calls = ["notify-send", "SteadyTube", body];
    expect(notify(0)).toEqual({ success: true, calls });
    expect(notify(1)).toEqual({ success: false, calls });
  });

  test("reports a failed session bus call so a restart can retry", () => {
    const result = notify(null, 1);
    expect(result.calls[0]).toBe("gdbus");
    expect(result.success).toBe(false);
  });

  test("reports failure when neither notification command is installed", () => {
    expect(notify(null, null)).toEqual({ success: false, calls: [] });
  });
});

describe("yt-dlp runs that use the login", () => {
  function makeRunner(body: string, observed: Array<[string, boolean]>) {
    const dir = makeTempDir();
    const script = path.join(dir, "yt-dlp.sh");
    fs.writeFileSync(script, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const config = makeTestConfig(dir, { binaries: { ytDlp: script, deno: null, ffmpeg: null } });
    return createYtDlpRunner(config, noopLogger, (stderr, succeeded) => observed.push([stderr.trim(), succeeded]));
  }

  test("keep yt-dlp's warnings and report them, also when the video resolves", async () => {
    const observed: Array<[string, boolean]> = [];
    const runner = makeRunner(
      `case "$*" in *--no-warnings*) ;; *) echo "${EXPIRED}" >&2 ;; esac\necho '{"id":"x","formats":[]}'`,
      observed,
    );
    await runner.extractVideoInfo("vidTest0001", { useAuth: false });
    expect(observed).toEqual([]);
    await runner.extractVideoInfo("vidTest0001", { useAuth: true });
    expect(observed).toEqual([[EXPIRED, true]]);
  });

  test("classify the error, not the warnings around it", async () => {
    const runner = makeRunner(
      `echo "WARNING: [youtube] vidTest0001: This video is age-restricted" >&2\necho "${MEMBERS_ONLY}" >&2\necho "WARNING: trailing" >&2\nexit 1`,
      [],
    );
    const err = await runner.extractVideoInfo("vidTest0001", { useAuth: true }).catch((e) => e);
    expect(err).toBeInstanceOf(YtDlpError);
    expect(err.kind).toBe("members_only");
    expect(err.message).toBe(MEMBERS_ONLY);
  });
});
