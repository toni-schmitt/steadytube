import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createApp, type RunningApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeTempDir, removeTempDirs } from "./helpers/config-env.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";

const videoId = "abc123XYZ99";
const origin = "http://127.0.0.1:8787";
const start = Date.UTC(2026, 0, 1);
let app: RunningApp | undefined;

function startResolver(videoCacheTtlSec: number) {
  setSystemTime(start);
  const config = makeTestConfig(makeTempDir(), { authEnabled: false });
  config.playback.videoCacheTtlSec = videoCacheTtlSec;
  app = createApp(config, makeFakeVideoSource().deps);
  return app.resolver;
}

afterEach(() => {
  setSystemTime();
  app?.stop();
  app = undefined;
  removeTempDirs();
});

test.each([1, 59, 1800])("remote video metadata expires at the configured %i-second TTL", async ttlSec => {
  const resolver = startResolver(ttlSec);
  const first = await resolver.resolveVideo(videoId, origin);
  const deadline = start + ttlSec * 1000;
  expect(first.expiresAt).toBeGreaterThan(deadline + 60_000);

  setSystemTime(deadline - 1);
  expect((await resolver.resolveVideo(videoId, origin)).recordGen).toBe(first.recordGen);
  setSystemTime(deadline);
  expect((await resolver.resolveVideo(videoId, origin)).recordGen).not.toBe(first.recordGen);
});

test("a longer metadata TTL still refreshes remote streams one minute before expiry", async () => {
  const resolver = startResolver(24 * 3600);
  const first = await resolver.resolveVideo(videoId, origin);
  setSystemTime(first.expiresAt - 60_001);
  expect(resolver.getCached(videoId)?.recordGen).toBe(first.recordGen);
  setSystemTime(first.expiresAt - 60_000);
  expect(resolver.getCached(videoId)).toBeUndefined();
});
