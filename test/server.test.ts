import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import { noopLogger } from "../src/logger.ts";
import { startServer } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig, ROUTER_INNERTUBE_OPTIONS } from "./helpers/app.ts";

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
    async isBgutilAvailable() { return false; },
    async extractVideoInfo(): Promise<never> { throw new Error("unavailable in this test"); },
    async downloadFormat(): Promise<never> { throw new Error("unavailable in this test"); },
  },
};

describe("startServer", () => {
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

    expect(() => startServer(serverConfig(occupant.port!), overrides)).toThrow();
    expect(initialize).not.toHaveBeenCalled();

    const running = startServer(serverConfig(0), overrides);
    cleanup.push(() => running.stop());
    expect(initialize).toHaveBeenCalledTimes(1);
  });
});
