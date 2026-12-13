import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import { noopLogger } from "../src/logger.ts";
import { APP_VERSION } from "../src/routes/stats.ts";
import { createApp, startServer } from "../src/server.ts";
import {
  makeMockInnertube,
  makeTestConfig,
  ROUTER_CONFIG_OVERRIDES,
  ROUTER_INNERTUBE_OPTIONS,
} from "./helpers/app.ts";
import { spawnLockHolder } from "./helpers/lock-holder.ts";
import { captureLogger } from "./helpers/capture-logger.ts";

let cleanup: Array<() => void> = [];

afterEach(() => {
  for (const fn of cleanup.reverse()) fn();
  cleanup = [];
  mock.restore();
});

function serverConfig(port: number) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-server-"));
  cleanup.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const config = makeTestConfig(tmpDir);
  config.port = port;
  return config;
}

const overrides = {
  logger: noopLogger,
  innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
  fetchFn: async () => new Response("unexpected upstream request", { status: 500 }),
  fetchRawFn: async () => new Response("unexpected upstream request", { status: 500 }),
  ytDlp: {
    async extractVideoInfo(): Promise<never> { throw new Error("unavailable in this test"); },
    async downloadFormat(): Promise<never> { throw new Error("unavailable in this test"); },
  },
};

describe("startServer", () => {
  test("a streamed segment through Bun has one final log entry and no premature access line", async () => {
    const { logger, lines } = captureLogger();
    const config = serverConfig(0);
    const running = startServer(config, {
      ...overrides, logger,
      fetchRawFn: async () => new Response("abc", {
        status: 206, headers: { "Content-Range": "bytes 0-2/10" },
      }),
    });
    cleanup.push(() => running.stop());
    const base = `http://127.0.0.1:${running.server.port}`;
    const res = await fetch(`${base}/videoplayback?host=rr1.googlevideo.com&sig=SECRET`, {
      headers: { Range: "bytes=0-2" },
    });
    expect(await res.text()).toBe("abc");
    expect(lines.find(line => line.msg === "steadytube listening")?.meta).toMatchObject({
      version: APP_VERSION, bun: Bun.version, logLevel: config.logLevel,
      streamStallTimeoutMs: config.playback.streamStallTimeoutMs,
    });
    expect(lines.some(line => line.msg === "HTTP request")).toBe(false);
    const segments = lines.filter(line => line.msg === "Playback body ended");
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({
      level: "debug",
      meta: { status: 206, outcome: "complete", source: "direct", bytesSent: 3, expectedBytes: 3 },
    });
    expect(JSON.stringify(lines)).not.toContain("SECRET");
  });

  test("lifts the idle timeout for the video, manifest and playback routes only", async () => {
    const running = startServer(serverConfig(0), overrides);
    cleanup.push(() => running.stop());
    const timeout = spyOn(running.server, "timeout");
    const base = `http://127.0.0.1:${running.server.port}`;

    const lifted = ["/api/v1/videos/dQw4w9WgXcQ", "/api/manifest/dash/id/dQw4w9WgXcQ/", "/videoplayback"];
    const kept = ["/health", "/api/v1/search?q=bun", "/api/v1/captions/dQw4w9WgXcQ", "/api/v1/videos"];
    for (const route of [...lifted, ...kept]) {
      await (await fetch(`${base}${route}`)).arrayBuffer();
    }

    expect(timeout.mock.calls.map(([req, seconds]) => [new URL(req.url).pathname, seconds])).toEqual([
      ["/api/v1/videos/dQw4w9WgXcQ", 0],
      ["/api/manifest/dash/id/dQw4w9WgXcQ/", 0],
      ["/videoplayback", 0],
    ]);
  });

  test("lifts the idle timeout before the video route starts its upstream work", async () => {
    const events: string[] = [];
    const innertube = makeMockInnertube(ROUTER_INNERTUBE_OPTIONS);
    const running = startServer(serverConfig(0), {
      ...overrides,
      innertube: {
        ...innertube,
        getClient: () => {
          events.push("innertube");
          return innertube.getClient();
        },
      } as typeof innertube,
      ytDlp: {
        ...overrides.ytDlp,
        async extractVideoInfo(): Promise<never> {
          events.push("yt-dlp");
          throw new Error("unavailable in this test");
        },
      },
    });
    cleanup.push(() => running.stop());
    spyOn(running.server, "timeout").mockImplementation(() => {
      events.push("timeout");
    });

    await (await fetch(`http://127.0.0.1:${running.server.port}/api/v1/videos/dQw4w9WgXcQ`)).arrayBuffer();

    // Lifted after the handler, the timeout would come too late for a silent cold download.
    expect(events[0]).toBe("timeout");
    expect(events.length).toBeGreaterThan(1);
  });

  test("initialises the cache only after the port is bound", () => {
    const occupant = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("busy") });
    cleanup.push(() => occupant.stop(true));
    const initialize = spyOn(EphemeralStore.prototype, "initialize");

    // A start that succeeds by mistake is stopped too, so its listener cannot outlive the test.
    expect(() => {
      const started = startServer(serverConfig(occupant.port!), overrides);
      cleanup.push(() => started.stop());
    }).toThrow();
    expect(initialize).not.toHaveBeenCalled();

    const running = startServer(serverConfig(0), overrides);
    cleanup.push(() => running.stop());
    expect(initialize).toHaveBeenCalledTimes(1);
  });

  test("waits for an exiting instance to release the cache lock, as on a restart", async () => {
    const config = serverConfig(0);
    const holder = await spawnLockHolder(config.cacheDir, 300);
    cleanup.push(() => holder.kill());

    const running = startServer(config, overrides);
    cleanup.push(() => running.stop());

    expect(running.app.ephemeralStore.hasExclusiveLock()).toBe(true);
    expect((await fetch(`http://127.0.0.1:${running.server.port}/health`)).status).toBe(200);
  });

  test("refuses a cache directory locked by another instance before binding the port", () => {
    const config = serverConfig(0);
    const owner = new EphemeralStore(config.cacheDir, 10_000, 60_000);
    cleanup.push(() => owner.close());
    const waits: Array<number | undefined> = [];
    const acquireLock = EphemeralStore.prototype.acquireLock;
    // The real wait is a few seconds; the refusal is checked without it.
    spyOn(EphemeralStore.prototype, "acquireLock").mockImplementation(function (this: EphemeralStore, waitMs?: number) {
      waits.push(waitMs);
      acquireLock.call(this, 0);
    });
    const serve = spyOn(Bun, "serve");
    const initialize = spyOn(EphemeralStore.prototype, "initialize");

    // A start that succeeds by mistake is stopped too, so its listener cannot outlive the test.
    expect(() => {
      const started = startServer(config, overrides);
      cleanup.push(() => started.stop());
    }).toThrow(`Could not lock cache directory "${config.cacheDir}"`);
    expect(waits).toHaveLength(1);
    expect(waits[0]).toBeGreaterThanOrEqual(2_000);
    expect(serve).not.toHaveBeenCalled();
    expect(initialize).not.toHaveBeenCalled();
  });
});

describe("createApp", () => {
  test("createApp adopts unmarked default cacheDir while refusing explicit non-empty unmarked cacheDir", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-default-vs-explicit-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      // 1) Explicitly configured non-empty unmarked cacheDir is refused without deleting files
      const explicitDir = path.join(tmpDir, "explicit-cache");
      const oldTime = new Date(Date.now() - 2 * 3600_000);
      fs.mkdirSync(path.join(explicitDir, "docs"), { recursive: true });
      const userFile = path.join(explicitDir, "docs", "notes.txt");
      fs.writeFileSync(userFile, "keep me");
      fs.utimesSync(userFile, oldTime, oldTime);

      // Assigned so that an app created by mistake is stopped in the finally and releases its lock.
      expect(() => {
        app = createApp({ ...makeTestConfig(explicitDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), cacheDirIsDefault: false }, {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        });
      }).toThrow(/STEADYTUBE_CACHE_DIR.*empty directory/);
      expect(fs.readFileSync(userFile, "utf8")).toBe("keep me");
      expect(fs.existsSync(path.join(explicitDir, ".steadytube.cache-v1"))).toBe(false);

      // 2) Default cacheDir (cacheDirIsDefault: true) adopts existing unmarked cache from an earlier version and marks it
      const legacyDefaultDir = path.join(tmpDir, "default-cache");
      const vidDir = path.join(legacyDefaultDir, "dQw4w9WgXcQ");
      fs.mkdirSync(vidDir, { recursive: true });
      const warmMedia = path.join(vidDir, "137.mp4");
      fs.writeFileSync(warmMedia, new Uint8Array(128).fill(7));
      const rssPath = path.join(legacyDefaultDir, "rss-families.json");
      fs.writeFileSync(
        rssPath,
        JSON.stringify({ version: 1, families: { UULF: [{ id: "UULFlegacy0001", requestedAt: Date.now() }] } }),
      );

      app = createApp(
        { ...makeTestConfig(legacyDefaultDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), cacheDirIsDefault: true },
        {
          logger: noopLogger,
          fetchFn: async () => new Response("<feed/>", { status: 200 }),
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
        },
      );
      expect(app.config.cacheDir).toBe(legacyDefaultDir);
      expect(fs.existsSync(path.join(legacyDefaultDir, ".steadytube.cache-v1"))).toBe(true);
      expect(app.ephemeralStore.get("dQw4w9WgXcQ", "137")?.filePath).toBe(warmMedia);
      expect(fs.existsSync(rssPath)).toBe(true);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
