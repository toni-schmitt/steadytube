import { afterEach, expect, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import { YtDlpError, type YtDlpFormat } from "../src/media/ytdlp.ts";
import { createApp, type RunningApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeTempDir, removeTempDirs } from "./helpers/config-env.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

const videoId = "abc123XYZ99";
const origin = "http://127.0.0.1:8787";
const start = Date.UTC(2026, 0, 1);
const URL_LIFETIME_SEC = 6 * 3600;
let app: RunningApp | undefined;

afterEach(() => {
  setSystemTime();
  app?.stop();
  app = undefined;
  removeTempDirs();
});

/**
 * Starts playback of format 137 from the signed-in source while a bot check blocks the anonymous
 * one, then lifts the bot check. The anonymous source lists `insteadOf137`, by default format 136.
 */
async function startSignedInPlayback() {
  setSystemTime(start);
  const source = makeFakeVideoSource();
  source.state.videoExpireSec = start / 1000 + URL_LIFETIME_SEC;
  const extractVideoInfo = source.deps.ytDlp.extractVideoInfo;
  const youtube = {
    botCheck: true,
    unavailable: "",
    signedInLists137: true,
    insteadOf137: (f: YtDlpFormat): YtDlpFormat[] =>
      [{ ...f, format_id: "136", url: f.url!.replace("itag=137", "itag=136") }],
    lookups: [] as string[],
  };
  source.deps.ytDlp.extractVideoInfo = async (id, opts) => {
    youtube.lookups.push(opts.useAuth ? "signed-in" : "anonymous");
    if (youtube.unavailable) throw new YtDlpError(youtube.unavailable, "unavailable", "", 1);
    if (!opts.useAuth && youtube.botCheck) throw new YtDlpError("Sign in to confirm you're not a bot", "bot_check", "", 1);
    const info = await extractVideoInfo(id, opts);
    if (opts.useAuth && youtube.signedInLists137) return info;
    return {
      ...info,
      formats: info.formats!.flatMap(f => f.format_id === "137" ? youtube.insteadOf137(f) : f),
    };
  };
  const config = makeTestConfig(makeTempDir());
  const restart = () => {
    app?.stop();
    app = createApp(config, source.deps);
  };
  restart();
  const first = await app!.resolver.resolveVideo(videoId, origin);
  expect(first.tier).toBe(2);
  youtube.botCheck = false;
  youtube.lookups = [];
  return {
    source, youtube, restart,
    url: first.adaptiveFormats.find(f => f.itag === "137")!.url,
    status: async (url: string) => (await app!.fetch(new Request(url))).status,
  };
}

type Playback = Awaited<ReturnType<typeof startSignedInPlayback>>;

test.each<[string, (playback: Playback) => unknown]>([
  ["SteadyTube restarts", ({ restart }) => restart()],
  ["the stream URLs expire", ({ source }) => {
    setSystemTime(start + URL_LIFETIME_SEC * 1000);
    source.state.videoExpireSec += URL_LIFETIME_SEC;
  }],
  ["the video is opened again after the metadata TTL", () => {
    setSystemTime(start + 1800 * 1000);
    return app!.resolver.resolveVideo(videoId, origin);
  }],
])("playback continues after %s and the new record comes from another source", async (_, replaceRecord) => {
  const playback = await startSignedInPlayback();
  await replaceRecord(playback);
  const { url, status, youtube } = playback;

  expect(await Promise.all([status(url), status(url)])).toEqual([200, 200]);
  expect(await status(url)).toBe(200);
  expect(youtube.lookups).toEqual(["anonymous", "signed-in"]);

  // The new record still belongs to the anonymous source, and its own format plays too.
  const current = await app!.resolver.resolveVideo(videoId, origin);
  expect(current.tier).toBe(1);
  expect(await status(current.adaptiveFormats.find(f => f.itag === "136")!.url)).toBe(200);
  expect(youtube.lookups).toHaveLength(2);
});

const otherTrack = (f: YtDlpFormat): YtDlpFormat => ({ ...f, url: f.url!.replace(/clen=\d+/, "clen=999") });

test.each<[string, (f: YtDlpFormat) => YtDlpFormat[], string[]]>([
  ["lists the format under another id", f => [otherTrack(f), { ...f, format_id: "137-1" }], ["anonymous"]],
  ["lacks the format", f => [otherTrack(f)], ["anonymous", "signed-in"]],
])("playback continues when the new record uses its id for another track and %s", async (_, insteadOf137, lookups) => {
  const { url, status, restart, youtube } = await startSignedInPlayback();
  youtube.insteadOf137 = insteadOf137;
  restart();

  expect(await status(url)).toBe(200);
  expect(await status(url)).toBe(200);
  expect(youtube.lookups).toEqual(lookups);
});

test("a format that no source lists anymore gets 403, and retries do not ask YouTube again", async () => {
  const { url, status, restart, youtube } = await startSignedInPlayback();
  youtube.signedInLists137 = false;
  restart();

  const res = await app!.fetch(new Request(url));
  expect(res.status).toBe(403);
  expect(res.headers.get("cache-control")).toBe("no-store");
  expect(await status(url)).toBe(403);
  expect(youtube.lookups).toEqual(["anonymous", "signed-in"]);
});

test.each([
  [403, "a removed video", "Video unavailable. This video has been removed by the uploader"],
  [404, "YouTube's temporary session limit", "Video unavailable. This content isn't available, try again later"],
])("playback after a restart gets %i for %s", async (expected, _, unavailable) => {
  const { url, status, restart, youtube } = await startSignedInPlayback();
  youtube.unavailable = unavailable;
  restart();

  expect(await status(url)).toBe(expected);
});

test("a buffered file keeps playing after a record from another source replaces its own", async () => {
  const { youtube } = await startSignedInPlayback();
  const bytes = makeMp4StreamBytes(600);
  const file = app!.ephemeralStore.getPathFor(videoId, "tier3-v-137", "mp4");
  fs.writeFileSync(file, bytes);
  app!.ephemeralStore.register(videoId, "tier3-v-137", file, "video/mp4");

  const res = await app!.fetch(new Request(
    `${origin}/videoplayback?v=${videoId}&fid=tier3-v-137&itag=137&clen=${bytes.byteLength}`,
    { headers: { Range: "bytes=0-99" } },
  ));
  expect(res.status).toBe(206);
  expect(res.headers.get("x-steadytube-tier")).toBe("3-buffer");
  expect(youtube.lookups).toEqual([]);
});
