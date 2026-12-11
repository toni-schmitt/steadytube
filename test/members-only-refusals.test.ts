import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { YtDlpError } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import {
  makeMockInnertube,
  makeTestConfig,
  ROUTER_CONFIG_OVERRIDES,
  ROUTER_INNERTUBE_OPTIONS,
} from "./helpers/app.ts";

describe("members-only refusals", () => {
  test("members-only video with Tier 2 disabled fails immediately with 403 without calling Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-memb-not2-"));
    try {
      // Subcase A: Detected in Tier 1a (InnerTube) -> zero yt-dlp extract or download calls
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const membersOnlyInnertube = {
          async getClient() {
            return {
              async getBasicInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
              async getInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider;

        const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
          logger: noopLogger,
          innertube: membersOnlyInnertube,
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new Error("Should not call yt-dlp");
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membNoT2001"));
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("members-only");
        expect(extractCalls).toEqual([]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase B: Detected in Tier 1b (anonymous yt-dlp) when Tier 1a is unavailable -> no Tier 3
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new YtDlpError(
                "ERROR: [youtube] membNoT2002: This video is available to this channel's members on level: VIP. Join this channel to get access to members-only content and other exclusive perks.",
                "members_only",
                "members-only",
                1,
              );
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membNoT2002"));
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("This video is available to this channel's members");
        expect(body.error.startsWith("ERROR:")).toBe(false);
        expect(extractCalls).toEqual([false]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("members-only video with Tier 2 enabled where Tier 2 also fails short-circuits with 403/404 without calling Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-memb-t2fail-"));
    try {
      // Subcase A: Tier 1a detects members-only -> Tier 2 fails with members_only -> skips Tier 3, returns 403
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const membersOnlyInnertube = {
          async getClient() {
            return {
              async getBasicInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason:
                      "This video is available to this channel's members on level: VIP. Join this channel to get access to members-only content.",
                  },
                };
              },
              async getInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider;

        const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
          logger: noopLogger,
          innertube: membersOnlyInnertube,
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new YtDlpError(
                "ERROR: [youtube] membFail001: This video is available to this channel's members on level: VIP. Join this channel to get access to members-only content and other exclusive perks.",
                "members_only",
                "members-only",
                1,
              );
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membFail001"));
        expect(res.status).toBe(403);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("channel's members on level: VIP");
        expect(extractCalls).toEqual([true]); // Tier 1b skipped, Tier 2 tried once
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase B: Tier 1b fails with members_only -> Tier 2 fails with auth_required -> skips Tier 3, returns 403
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              if (!useAuth) {
                throw new YtDlpError(
                  "ERROR: [youtube] membFail002: Join this channel to get access to members-only content.",
                  "members_only",
                  "members-only",
                  1,
                );
              }
              throw new YtDlpError(
                "ERROR: [youtube] membFail002: Sign in to view this video.",
                "auth_required",
                "sign in",
                1,
              );
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membFail002"));
        expect(res.status).toBe(403);
        expect(extractCalls).toEqual([false, true]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase C: Tier 1b fails with bot_check -> Tier 2 fails with unavailable -> skips Tier 3, returns 404 on video & dash routes
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
          logger: noopLogger,
          innertube: makeMockInnertube(ROUTER_INNERTUBE_OPTIONS),
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              if (!useAuth) {
                throw new YtDlpError("Sign in to confirm you're not a bot", "bot_check", "bot", 1);
              }
              throw new YtDlpError(
                "ERROR: [youtube] unavail0001: Video unavailable. This video has been removed.",
                "unavailable",
                "unavailable",
                1,
              );
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/unavail0001"));
        expect(vidRes.status).toBe(404);
        const vidBody = (await vidRes.json()) as { error: string };
        expect(vidBody.error).toContain("Video unavailable");
        expect(extractCalls).toEqual([false, true]);
        expect(downloadCalls).toBe(0);

        const dashRes = await app.fetch(
          new Request("http://127.0.0.1:8787/api/manifest/dash/id/unavail0001"),
        );
        expect(dashRes.status).toBe(404);
        expect(downloadCalls).toBe(0);

        app.stop();
      }

      // Subcase D: Known members-only video where Tier 2 throws a timeout skips Tier 3 and preserves timeout (500)
      {
        const extractCalls: boolean[] = [];
        let downloadCalls = 0;

        const membersOnlyInnertube = {
          async getClient() {
            return {
              async getBasicInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
              async getInfo() {
                return {
                  playability_status: {
                    status: "UNPLAYABLE",
                    reason: "Join this channel to get access to members-only content.",
                  },
                };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider;

        const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
          logger: noopLogger,
          innertube: membersOnlyInnertube,
          ytDlp: {
            async isBgutilAvailable() { return false; },
            async extractVideoInfo(_id, { useAuth }) {
              extractCalls.push(useAuth);
              throw new YtDlpError("yt-dlp timed out after 10000ms", "timeout", "", null);
            },
            async downloadFormat() {
              downloadCalls++;
              throw new Error("Should not call Tier 3");
            },
          },
        });

        const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membTimeout1"));
        expect(res.status).toBe(500);
        const body = (await res.json()) as { error: string };
        expect(body.error).toContain("timed out");
        expect(extractCalls).toEqual([true]);
        expect(downloadCalls).toBe(0);

        app.stop();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
