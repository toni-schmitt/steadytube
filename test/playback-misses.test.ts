import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import type { Logger } from "../src/logger.ts";
import type { ResolvedVideoRecord, StreamTargetRemote, VideoResolver } from "../src/media/video-resolver.ts";
import { VideoPlaybackRoute } from "../src/routes/videoplayback.ts";
import { makeTestConfig } from "./helpers/app.ts";

const VIDEO_ID = "abc123XYZ99";
const ORIGIN = "http://127.0.0.1:8787";

type LogLine = { level: "warn" | "error"; msg: string; meta?: Record<string, unknown> };

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function remoteTarget(): StreamTargetRemote {
  return {
    kind: "remote",
    videoId: VIDEO_ID,
    formatId: "137",
    itag: 137,
    url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
    mimeType: "video/mp4",
    clen: 1000,
    httpHeaders: {},
    tier: 1,
    resolvedBy: "innertube",
    resolvedAt: Date.now(),
  };
}

// A playback route over a resolver whose calls are recorded and whose cached record holds `target`.
function makeRoute(resolver: Partial<VideoResolver>, upstreamStatus = 200) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-playback-misses-"));
  const store = new EphemeralStore(tmpDir, 50 * 1024 * 1024, 3_600_000);
  cleanups.push(() => {
    store.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const lines: LogLine[] = [];
  const logger: Logger = {
    debug() {},
    info() {},
    warn: (msg, meta) => lines.push({ level: "warn", msg, meta }),
    error: (msg, meta) => lines.push({ level: "error", msg, meta }),
  };
  const route = new VideoPlaybackRoute(
    makeTestConfig(tmpDir, { authEnabled: false }),
    resolver as VideoResolver,
    store,
    async () => new Response(null, { status: upstreamStatus }),
    logger,
  );
  const get = (query: string) => {
    const url = new URL(`${ORIGIN}/videoplayback?${query}`);
    return route.handle(new Request(url), url, ORIGIN);
  };
  return { get, lines };
}

describe("/videoplayback misses", () => {
  test("a URL without fid gets 400 before any record lookup or resolution", async () => {
    const calls: string[] = [];
    const { get } = makeRoute({
      getCached: () => {
        calls.push("getCached");
        return undefined;
      },
      resolveVideo: async () => {
        calls.push("resolveVideo");
        throw new Error("must not resolve");
      },
    });

    for (const query of [`v=${VIDEO_ID}`, `v=${VIDEO_ID}&itag=137`, `v=${VIDEO_ID}&fid=&itag=137`]) {
      const res = await get(query);
      expect(res.status).toBe(400);
    }
    expect(calls).toEqual([]);
  });

  test("a mid-playback recovery that throws is logged, and the request gets 503", async () => {
    const target = remoteTarget();
    const record = { videoId: VIDEO_ID, targetsByFid: new Map([["137", target]]) } as unknown as ResolvedVideoRecord;
    const { get, lines } = makeRoute(
      {
        getCached: () => record,
        recoverFormatMidPlayback: async () => {
          throw new Error("every tier failed");
        },
      },
      403,
    );

    const res = await get(`v=${VIDEO_ID}&fid=137&itag=137`);

    expect(res.status).toBe(503);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: "warn",
      msg: "Playback response",
      meta: {
        videoId: VIDEO_ID, formatId: "137", recoveryError: "every tier failed",
        reason: "recovery_exhausted", status: 503,
      },
    });
  });
});
