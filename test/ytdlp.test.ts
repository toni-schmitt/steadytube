import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, setSystemTime, test } from "bun:test";
import { noopLogger } from "../src/logger.ts";
import {
  assertSafeFormatSelector,
  assertValidVideoId,
  buildWatchUrl,
  buildYtDlpBaseArgs,
  classifyYtDlpError,
  isBgutilAvailable,
  resolveFirefoxProfileFromIni,
  type YtDlpErrorKind,
} from "../src/media/ytdlp.ts";
import { makeTestConfig, YTDLP_CONFIG_OVERRIDES } from "./helpers/app.ts";

describe("ytdlp arg builder & error classifier", () => {
  test("Tier 1 enforces --ignore-config, -4, --no-mark-watched, Deno runtime, visionos client, and explicitly disables browser cookies", () => {
    const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
    const args = buildYtDlpBaseArgs(config, { useAuth: false, bgutilAvailable: false });

    expect(args).toContain("--ignore-config");
    expect(args).toContain("-4");
    expect(args).toContain("--no-mark-watched");
    expect(args).not.toContain("--mark-watched");
    expect(args).toContain("--no-cookies-from-browser");
    expect(args).not.toContain("--cookies-from-browser");
    expect(args).toContain("--js-runtimes");
    expect(args).toContain("deno:/opt/homebrew/bin/deno");
    expect(args).toContain("youtube:player_client=visionos,default,-tv_samsung");
  });

  test("Tier 1 includes bgutil POT extractor arg only when server is reachable", () => {
    const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
    const withBgutil = buildYtDlpBaseArgs(config, { useAuth: false, bgutilAvailable: true });
    expect(withBgutil).toContain("youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416");

    const withoutBgutil = buildYtDlpBaseArgs(config, { useAuth: false, bgutilAvailable: false });
    expect(withoutBgutil).not.toContain("youtubepot-bgutilhttp:base_url=http://127.0.0.1:4416");
  });

  test("Tier 2 passes Firefox profile cookies while still enforcing -4 and --no-mark-watched", () => {
    // A path is passed through as is; a bare name would be looked up in the profiles.ini of the
    // home directory, where a profile of that name would change the argument
    const config = makeTestConfig("/tmp/cache", { ...YTDLP_CONFIG_OVERRIDES, authEnabled: true, firefoxProfile: "/tmp/steadytube-test-profile" });
    const args = buildYtDlpBaseArgs(config, { useAuth: true, bgutilAvailable: false });

    expect(args).toContain("-4");
    expect(args).toContain("--no-mark-watched");
    expect(args).not.toContain("--mark-watched");
    expect(args).toContain("--cookies-from-browser");
    expect(args).toContain("firefox:/tmp/steadytube-test-profile");
    expect(args).not.toContain("--no-cookies-from-browser");
  });

  test("Tier 2 throws if auth fallback is not configured", () => {
    const config = makeTestConfig("/tmp/cache", { ...YTDLP_CONFIG_OVERRIDES, authEnabled: false, firefoxProfile: "" });
    expect(() =>
      buildYtDlpBaseArgs(config, { useAuth: true, bgutilAvailable: false }),
    ).toThrow();
  });

  test("classifies YouTube bot checks, age gates, members-only/paywalled, auth, rate limits, and hard errors accurately", () => {
    expect(
      classifyYtDlpError("ERROR: [youtube] abc: Sign in to confirm you’re not a bot."),
    ).toBe("bot_check");
    expect(
      classifyYtDlpError("ERROR: [youtube] abc: Sign in to confirm your age. This video may be inappropriate for some users."),
    ).toBe("age_restricted");
    expect(
      classifyYtDlpError(
        "ERROR: [youtube] abc: This video is available to this channel's members on level: Supporter (or any higher level). Join this channel to get access to members-only content and other exclusive perks.",
      ),
    ).toBe("members_only");
    expect(
      classifyYtDlpError(
        "ERROR: [youtube] abc: Join this channel to get access to members-only content. Use --cookies-from-browser for authentication.",
      ),
    ).toBe("members_only");
    expect(
      classifyYtDlpError("ERROR: [youtube] abc: This video requires payment to watch."),
    ).toBe("members_only");
    expect(
      classifyYtDlpError("ERROR: [youtube] abc: Sign in to view this video. Use --cookies"),
    ).toBe("auth_required");
    expect(
      classifyYtDlpError("ERROR: unable to download video data: HTTP Error 403: Forbidden"),
    ).toBe("rate_limited");
    expect(
      classifyYtDlpError("ERROR: [youtube] abc: Video unavailable. This video has been removed."),
    ).toBe("unavailable");
  });

  test('only treats "This video is unavailable" as permanent when it is the entire final error', () => {
    expect(classifyYtDlpError("This video is unavailable")).toBe("unavailable");
    expect(classifyYtDlpError("WARNING: retrying\nERROR: This video is unavailable.\r\n")).toBe("unavailable");
    expect(classifyYtDlpError("This video is unavailable due to a temporary error")).toBe("unknown");
    expect(classifyYtDlpError("This video is unavailable in your country")).toBe("unknown");
    expect(classifyYtDlpError("In your region this video is unavailable")).toBe("unknown");
    expect(
      classifyYtDlpError("ERROR: [youtube] abc: Unavailable in your country\nThis video is unavailable"),
    ).toBe("unknown");
    expect(classifyYtDlpError("[youtube] abc: This video is unavailable")).toBe("unknown");
    expect(classifyYtDlpError("WARNING: This video is unavailable")).toBe("unknown");
    expect(classifyYtDlpError("ERROR: This video is unavailable\nERROR: Connection reset")).toBe("unknown");
  });

  test.each<[string, YtDlpErrorKind]>([
    ["Sign in to confirm you're not a bot", "bot_check"],
    ["Sign in to confirm your age", "age_restricted"],
    ["Join this channel", "members_only"],
    ["Sign in to watch", "auth_required"],
    ["HTTP Error 429", "rate_limited"],
  ])('keeps "%s" ahead of a final unavailable message', (reason, kind) => {
    expect(classifyYtDlpError(`${reason}\nERROR: [youtube] 00000000000: This video is unavailable`)).toBe(kind);
  });

  test("validates video IDs, format selectors, and builds watch URLs safely", () => {
    expect(assertValidVideoId("dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(buildWatchUrl("dQw4w9WgXcQ")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(() => assertValidVideoId("../../etc/passwd")).toThrow();
    expect(() => buildWatchUrl("abc&list=evil")).toThrow();

    expect(assertSafeFormatSelector("313")).toBe("313");
    expect(assertSafeFormatSelector("251-en-US")).toBe("251-en-US");
    expect(assertSafeFormatSelector("bestvideo[height<=1080][ext=mp4]/bestvideo")).toBe(
      "bestvideo[height<=1080][ext=mp4]/bestvideo",
    );
    // Cold Tier 3 fallback selectors with prefix match (^=) MUST pass validation
    expect(
      assertSafeFormatSelector(
        "bestvideo[height<=1080][ext=mp4][vcodec^=avc1]/bestvideo[height<=1080][ext=mp4]/bestvideo[height<=1080]/bestvideo",
      ),
    ).toContain("[vcodec^=avc1]");
    expect(
      assertSafeFormatSelector(
        "bestaudio[ext=m4a][acodec^=mp4a]/bestaudio[ext=m4a]/bestaudio[ext=mp4]/bestaudio",
      ),
    ).toContain("[acodec^=mp4a]");
    expect(() => assertSafeFormatSelector("--exec")).toThrow();
    expect(() => assertSafeFormatSelector("-o /tmp/pwn")).toThrow();
    expect(() => assertSafeFormatSelector("313\n--exec")).toThrow();
  });

  test("resolves logical Firefox profile names from profiles.ini to salted directories", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-ff-"));
    try {
      fs.writeFileSync(
        path.join(tmpRoot, "profiles.ini"),
        [
          "[Profile0]",
          "Name=default-release",
          "IsRelative=1",
          "Path=Profiles/1111aaaa.default-release",
          "",
          "[Profile1]",
          "Name=yt-fallback",
          "IsRelative=1",
          "Path=Profiles/abcd1234.yt-fallback",
          "",
          "[Profile2]",
          "Name=custom-abs",
          "IsRelative=0",
          "Path=/opt/ff-profiles/custom",
        ].join("\n"),
      );
      expect(resolveFirefoxProfileFromIni("yt-fallback", [tmpRoot])).toBe(
        path.join(tmpRoot, "Profiles/abcd1234.yt-fallback"),
      );
      expect(resolveFirefoxProfileFromIni("custom-abs", [tmpRoot])).toBe("/opt/ff-profiles/custom");
      expect(resolveFirefoxProfileFromIni("/explicit/path", [tmpRoot])).toBe("/explicit/path");
      expect(resolveFirefoxProfileFromIni("unknown-profile", [tmpRoot])).toBe("unknown-profile");
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  test("resolves a bare profile name through profiles.ini when a file of that name is in the working directory", () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-ff-cwd-"));
    const previousCwd = process.cwd();
    try {
      fs.writeFileSync(
        path.join(tmpRoot, "profiles.ini"),
        ["[Profile0]", "Name=yt-fallback", "IsRelative=1", "Path=Profiles/abcd1234.yt-fallback"].join(
          "\n",
        ),
      );
      fs.writeFileSync(path.join(tmpRoot, "yt-fallback"), "");
      process.chdir(tmpRoot);
      expect(resolveFirefoxProfileFromIni("yt-fallback", [tmpRoot])).toBe(
        path.join(tmpRoot, "Profiles/abcd1234.yt-fallback"),
      );
    } finally {
      process.chdir(previousCwd);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});

describe("bgutil PO-token provider probe", () => {
  // Answers /ping with 200 while `healthy` is set, and counts the pings it receives
  function startPingServer() {
    const state = { pings: 0, healthy: true };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        if (new URL(req.url).pathname !== "/ping") return new Response("not found", { status: 404 });
        state.pings++;
        return new Response("pong", { status: state.healthy ? 200 : 503 });
      },
    });
    return { server, state };
  }

  test("isBgutilAvailable pings a loopback provider and caches each answer for 60 seconds", async () => {
    const { server, state } = startPingServer();
    const t0 = Date.now();
    setSystemTime(new Date(t0));
    try {
      const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      config.playback.bgutilPotUrl = `http://127.0.0.1:${server.port}`;
      const ctx = { config, logger: noopLogger, bgutilCheckCache: null };

      expect(await isBgutilAvailable(ctx)).toBe(true);
      expect(state.pings).toBe(1);
      state.healthy = false;
      setSystemTime(new Date(t0 + 59_999));
      expect(await isBgutilAvailable(ctx)).toBe(true);
      expect(state.pings).toBe(1);

      setSystemTime(new Date(t0 + 60_000));
      expect(await isBgutilAvailable(ctx)).toBe(false);
      expect(state.pings).toBe(2);
      state.healthy = true;
      setSystemTime(new Date(t0 + 119_999));
      expect(await isBgutilAvailable(ctx)).toBe(false);
      expect(state.pings).toBe(2);
      setSystemTime(new Date(t0 + 120_000));
      expect(await isBgutilAvailable(ctx)).toBe(true);
      expect(state.pings).toBe(3);
    } finally {
      setSystemTime();
      server.stop(true);
    }
  });

  test("isBgutilAvailable reaches a provider configured as localhost", async () => {
    const { server, state } = startPingServer();
    try {
      const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      config.playback.bgutilPotUrl = `http://localhost:${server.port}`;
      expect(await isBgutilAvailable({ config, logger: noopLogger, bgutilCheckCache: null })).toBe(true);
      expect(state.pings).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("isBgutilAvailable reports a provider that is not listening as unavailable", async () => {
    const { server } = startPingServer();
    const port = server.port;
    server.stop(true);
    const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
    config.playback.bgutilPotUrl = `http://127.0.0.1:${port}`;
    expect(await isBgutilAvailable({ config, logger: noopLogger, bgutilCheckCache: null })).toBe(false);
  });

  test("isBgutilAvailable does not contact a provider URL outside 127.0.0.1 and localhost", async () => {
    const { server, state } = startPingServer();
    try {
      const config = makeTestConfig("/tmp/cache", YTDLP_CONFIG_OVERRIDES);
      // 0.0.0.0 reaches this host's listeners, so a ping that went out would land on this server
      config.playback.bgutilPotUrl = `http://0.0.0.0:${server.port}`;
      expect(await isBgutilAvailable({ config, logger: noopLogger, bgutilCheckCache: null })).toBe(false);
      expect(state.pings).toBe(0);
    } finally {
      server.stop(true);
    }
  });
});
