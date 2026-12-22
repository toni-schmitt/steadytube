import { afterEach, expect, setSystemTime, test } from "bun:test";
import { createApp, type RunningApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeTempDir, removeTempDirs } from "./helpers/config-env.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";

const videoId = "abc123XYZ99";
const origin = "http://127.0.0.1:8787";
const start = Date.UTC(2026, 0, 1);
let app: RunningApp | undefined;

function startResolver(videoCacheTtlSec: number, { deps } = makeFakeVideoSource()) {
  setSystemTime(start);
  const config = makeTestConfig(makeTempDir(), { authEnabled: false });
  config.playback.videoCacheTtlSec = videoCacheTtlSec;
  app = createApp(config, deps);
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

test("an already expired refresh evicts the superseded metadata", async () => {
  const source = makeFakeVideoSource();
  const resolver = startResolver(1800, source);
  const first = await resolver.resolveVideo(videoId, origin);
  resolver.markNeedsMetadataRefresh(videoId, "137", first.targetsByFid.get("137")!);

  source.state.videoExpireSec = start / 1000;
  const replacement = await resolver.resolveVideo(videoId, origin);
  expect(replacement.expiresAt).toBe(start);
  expect(resolver.getCached(videoId)).toBeUndefined();
});

test("the cache drops a remote target at its URL expiry even with a longer metadata TTL", async () => {
  const source = makeFakeVideoSource();
  source.state.videoExpireSec = start / 1000 + 30;
  const resolver = startResolver(1800, source);
  const record = await resolver.resolveVideo(videoId, origin);
  const target = record.targetsByFid.get("137");
  if (target?.kind !== "remote") throw new Error("Expected a remote video target");

  // markTargetStale checks cache ownership without applying the early refresh margin.
  setSystemTime(start + 29_999);
  resolver.markTargetStale(videoId, "137", target);
  expect(target.stale).toBe(true);
  target.stale = false;
  setSystemTime(start + 30_000);
  resolver.markTargetStale(videoId, "137", target);
  expect(target.stale).toBe(false);
});
