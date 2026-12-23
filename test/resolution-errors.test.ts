import { afterEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger, type Logger } from "../src/logger.ts";
import { createYtDlpExitError } from "../src/media/ytdlp-command.ts";
import { YtDlpError, type YtDlpErrorKind } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import {
  makeMockInnertube,
  makeTestConfig,
  ROUTER_CONFIG_OVERRIDES,
  ROUTER_INNERTUBE_OPTIONS,
} from "./helpers/app.ts";

type LogLine = { level: "warn" | "error"; msg: string; meta?: Record<string, unknown> };

function captureLogger(lines: LogLine[]): Logger {
  return {
    debug() {},
    info() {},
    warn(msg, meta) {
      lines.push({ level: "warn", msg, meta });
    },
    error(msg, meta) {
      lines.push({ level: "error", msg, meta });
    },
  };
}

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test.each([false, true])('"This video is unavailable" returns 404 without fallback (auth %p)', async (authEnabled) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-unavailable-"));
  tmpDirs.push(tmpDir);
  const calls: string[] = [];
  const failure = createYtDlpExitError("ERROR: [youtube] 00000000000: This video is unavailable\n", 1, "failed");
  const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled }), {
    logger: noopLogger,
    innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
    ytDlp: {
      async extractVideoInfo(_id, { useAuth }) {
        calls.push(useAuth ? "signed-in" : "anonymous");
        throw failure;
      },
      async downloadFormat() {
        calls.push("download");
        throw failure;
      },
    },
  });

  try {
    const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/00000000000"));
    expect({ status: res.status, calls }).toEqual({ status: 404, calls: ["anonymous"] });
    expect(await res.json()).toEqual({ error: "This video is unavailable" });
  } finally {
    app.stop();
  }
});

describe.each([
  ["video", "/api/v1/videos/resErr00001", 404],
  ["dash", "/api/manifest/dash/id/resErr00001", 404],
  ["videoplayback", "/videoplayback?v=resErr00001&fid=137&itag=137", 403],
])("%s route resolution errors", (route, requestPath, unavailableStatus) => {
  test.each<[YtDlpErrorKind | "plain Error", number, LogLine["level"], string]>([
    ["members_only", 403, "warn", "Video requires channel membership or purchase"],
    ["auth_required", 403, "warn", "Video requires authentication"],
    ["unavailable", unavailableStatus, "warn", "Video unavailable"],
    ["age_restricted", 500, "error", "Video resolution failed across all tiers"],
    ["plain Error", 500, "error", "Video resolution failed across all tiers"],
  ])("%s answers %i and logs one %s line", async (kind, status, level, msg) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-resolution-errors-"));
    tmpDirs.push(tmpDir);
    const lines: LogLine[] = [];
    // Every tier fails the same way, so the error that reaches the route does not depend on which
    // tiers the resolver escalates to for this kind.
    const fail = (): never => {
      if (kind === "plain Error") throw new Error("ERROR: resolution broke");
      throw new YtDlpError("ERROR: resolution broke", kind, "", 1);
    };
    const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
      logger: captureLogger(lines),
      innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
      ytDlp: {
        async extractVideoInfo() {
          return fail();
        },
        async downloadFormat() {
          return fail();
        },
      },
    });

    try {
      const res = await app.fetch(new Request(`http://127.0.0.1:8787${requestPath}`));

      expect(res.status).toBe(status);
      expect(res.headers.get("Cache-Control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "resolution broke" });
      const resolutionLines = lines.filter((line) => line.meta?.route === route);
      expect(resolutionLines).toEqual([
        {
          level,
          msg,
          meta: {
            videoId: "resErr00001",
            route,
            kind: kind === "plain Error" ? "unknown" : kind,
            error: "resolution broke",
          },
        },
      ]);
    } finally {
      app.stop();
    }
  });
});
