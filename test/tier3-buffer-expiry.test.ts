import { afterEach, expect, mock, setSystemTime, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp, type RunningApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeGlobalSidxMp4Bytes } from "./helpers/media-bytes.ts";

const origin = "http://127.0.0.1:8787";
const id = "abc123XYZ99";
const start = Date.UTC(2026, 0, 1, 0, 0, 0, 750);
const bytes = makeGlobalSidxMp4Bytes();
let app: RunningApp;

function setup(ttlSeconds: number, audioDelayMs = 0) {
  setSystemTime(start);
  const config = makeTestConfig(fs.mkdtempSync(path.join(os.tmpdir(), "tier3-expiry-")));
  config.playback.ephemeralBuffer.ttlSeconds = ttlSeconds;
  const ytDlp = {
    extractVideoInfo: mock(async (): Promise<YtDlpVideoInfo> => ({
      id,
      subtitles: { en: [{ ext: "vtt", url: "https://www.youtube.com/api/timedtext?lang=en" }] },
      formats: [
        { format_id: "137", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1.640028", height: 1080 },
        { format_id: "140", ext: "m4a", protocol: "m3u8_native", acodec: "mp4a.40.2" },
      ],
    })),
    downloadFormat: mock(async (_id: string, format: string, output: string) => {
      if (format === "140") setSystemTime(Date.now() + audioDelayMs);
      fs.writeFileSync(output, bytes);
      return output;
    }),
  };
  app = createApp(config, {
    logger: noopLogger,
    innertube: makeMockInnertube(),
    ytDlp,
    fetchFn: async () => new Response("WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n"),
  });
  return ytDlp;
}

afterEach(() => {
  setSystemTime();
  app.stop();
  fs.rmSync(app.config.cacheDir, { recursive: true, force: true });
});

test.each([30, 3600])("advertised captions and DASH reuse a fresh %i-second Tier 3 buffer", async (ttl) => {
  const ytDlp = setup(ttl);
  const video = await app.fetch(new Request(`${origin}/api/v1/videos/${id}`));
  expect(video.headers.get("X-SteadyTube-Tier")).toBe("3");
  const { captions, dashUrl } = await video.json() as { captions: { url: string }[]; dashUrl: string };
  const captionUrl = origin + captions[0]!.url;
  const extractions = ytDlp.extractVideoInfo.mock.calls.length;
  const caption = await app.fetch(new Request(captionUrl));
  const dash = await app.fetch(new Request(dashUrl));
  expect({ caption: caption.status, dash: dash.status, resolutions: app.resolver.getMetrics().tier3Hits })
    .toEqual({ caption: 200, dash: 200, resolutions: 1 });
  expect(await caption.text()).toContain("Hello");

  setSystemTime(start + ttl * 1000);
  expect((await app.fetch(new Request(captionUrl))).status).toBe(404);
  expect(ytDlp.extractVideoInfo).toHaveBeenCalledTimes(extractions);
  expect(ytDlp.downloadFormat).toHaveBeenCalledTimes(2);
});

test("the local lifetime starts when both tracks are ready, including on file reuse", async () => {
  const ytDlp = setup(30, 45_000);
  const first = await app.resolver.resolveVideo(id, origin, { minTier: 3 });
  expect(first.expiresAt).toBe(start + 45_000 + 30_000);
  for (const format of first.adaptiveFormats) {
    expect(new URL(format.url).searchParams.get("expire")).toBe(String(Math.floor(first.expiresAt / 1000)));
  }
  setSystemTime(first.expiresAt - 1);
  expect(app.ephemeralStore.cleanup().removedCount).toBe(0);
  expect(app.resolver.getCached(id)?.recordGen).toBe(first.recordGen);

  const reused = await app.resolver.resolveVideo(id, origin, { minTier: 3, forceRefresh: true });
  expect(ytDlp.downloadFormat).toHaveBeenCalledTimes(2);
  expect(reused.expiresAt).toBe(Date.now() + 30_000);
  setSystemTime(reused.expiresAt - 1);
  expect(app.ephemeralStore.cleanup().removedCount).toBe(0);
  setSystemTime(reused.expiresAt);
  expect(app.resolver.getCached(id)).toBeUndefined();
  expect(app.ephemeralStore.cleanup().removedCount).toBe(2);
});

const expireSec = Math.floor(start / 1000) + 120;
const muxed: YtDlpVideoInfo = {
  id,
  formats: [{
    format_id: "18", protocol: "https", width: 640, height: 360, vcodec: "avc1.42001E", acodec: "mp4a.40.2",
    url: `https://rr1.googlevideo.com/videoplayback?itag=18&expire=${expireSec}`,
  }],
};

test("a muxed refresh replaces a complete local pair only once the buffer expires", async () => {
  const ytDlp = setup(30);
  const local = await app.resolver.resolveVideo(id, origin, { minTier: 3 });
  ytDlp.extractVideoInfo.mockResolvedValue(muxed);
  const refresh = () => app.resolver.resolveVideo(id, origin, { forceRefresh: true, maxTier: 1 });
  expect((await refresh()).recordGen).toBe(local.recordGen);
  setSystemTime(local.expiresAt);
  expect((await refresh()).tier).toBe(1);
});

test.each([1, 2] as const)("Tier %i still refreshes a remote stream URL one minute early", async (tier) => {
  const ytDlp = setup(30);
  ytDlp.extractVideoInfo.mockResolvedValue(muxed);
  const remote = await app.resolver.resolveVideo(id, origin, { minTier: tier, maxTier: tier });
  expect(remote.tier).toBe(tier);
  setSystemTime(expireSec * 1000 - 60_001);
  expect(app.resolver.getCached(id)?.recordGen).toBe(remote.recordGen);
  setSystemTime(expireSec * 1000 - 60_000);
  expect(app.resolver.getCached(id)).toBeUndefined();
});
