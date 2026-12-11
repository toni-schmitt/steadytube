import { describe, expect, test } from "bun:test";
import { Parser } from "youtubei.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { extractInnertubeMembersOnlyReason } from "../src/media/video-resolver.ts";
import { YtDlpError, type YtDlpRunner, type YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES } from "./helpers/app.ts";
import { makeGlobalSidxMp4Bytes, makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("members-only videos", () => {
  test("extractInnertubeMembersOnlyReason detects members-only / paywalled playability_status without false positives", () => {
    expect(extractInnertubeMembersOnlyReason({ status: "OK", reason: "" })).toBeNull();
    expect(
      extractInnertubeMembersOnlyReason({
        status: "UNPLAYABLE",
        reason: "Watch on the latest version of YouTube",
      }),
    ).toBeNull();
    expect(
      extractInnertubeMembersOnlyReason({
        status: "UNPLAYABLE",
        reason:
          "This video is available to this channel's members on level: Supporter (or any higher level). Join this channel to get access to members-only content and other exclusive perks.",
      }),
    ).toContain("members-only");
    expect(
      extractInnertubeMembersOnlyReason({
        status: "UNPLAYABLE",
        reason: "",
        error_screen: {
          type: "PlayerLegacyDesktopYpcOffer",
          title: "Example movie",
          offer_description: "Purchase required to watch this video.",
        },
      }),
    ).toBe("Purchase required to watch this video.");
    expect(
      extractInnertubeMembersOnlyReason({
        status: "PURCHASE_REQUIRED",
        reason: "This video requires payment to watch.",
      }),
    ).toBe("This video requires payment to watch.");

    const parsedInterstitial = Parser.parseResponse({
      playabilityStatus: {
        status: "UNPLAYABLE",
        errorScreen: {
          playerInterstitialRenderer: {
            content: {
              interstitialViewModel: {
                title: { content: "Members only" },
                description: { content: "Join this channel to get access to members-only content." },
              },
            },
          },
        },
      },
    } as any);
    expect(extractInnertubeMembersOnlyReason(parsedInterstitial.playability_status)).toBe(
      "Members only",
    );
  });

  test("members-only video detected in Tier 1a with Tier 2 enabled skips anonymous Tier 1b and succeeds via Tier 2", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-memb-t2ok-"));
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const basicInfoClients: string[] = [];
      const extractCalls: boolean[] = [];
      let downloadCalls = 0;

      const membersOnlyInnertube = {
        async getClient() {
          return {
            async getBasicInfo(_id: string, opts?: { client?: string }) {
              basicInfoClients.push(opts?.client ?? "default");
              return {
                playability_status: {
                  status: "UNPLAYABLE",
                  reason:
                    "This video is available to this channel's members on level: Supporter. Join this channel to get access to members-only content and other exclusive perks.",
                },
              };
            },
            async getInfo() {
              return {
                playability_status: {
                  status: "UNPLAYABLE",
                  reason: "Join this channel to get access to members-only content.",
                },
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                    {
                      itag: 140,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                    },
                  ],
                },
                basic_info: { category: "Education", is_family_safe: true },
                watch_next_feed: [],
                storyboards: null,
                captions: null,
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          extractCalls.push(useAuth);
          if (!useAuth) {
            throw new Error("Anonymous Tier 1b should have been skipped!");
          }
          return {
            id: videoId,
            title: "Members-Only Exclusive",
            duration: 180,
            channel: "Creator",
            channel_id: "UC1234567890123456789012",
            formats: [
              {
                format_id: "137",
                ext: "mp4",
                protocol: "https",
                container: "mp4_dash",
                vcodec: "avc1.640028",
                acodec: "none",
                width: 1920,
                height: 1080,
                fps: 30,
                tbr: 2500,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=180.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
              {
                format_id: "140",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                asr: 44100,
                audio_channels: 2,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=180.000&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() {
          downloadCalls++;
          throw new Error("Tier 3 should not be called");
        },
      };

      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: membersOnlyInnertube,
      });

      const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membOk12345"));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-steadytube-tier")).toBe("2");
      // Stopped after first InnerTube client (VISIONOS), skipped anonymous Tier 1b, went straight to Tier 2
      expect(basicInfoClients).toEqual(["VISIONOS"]);
      expect(extractCalls).toEqual([true]);
      expect(downloadCalls).toBe(0);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("eligible member with HLS-only Tier 2 formats escalates to Tier 3 instead of returning 403", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-memb-t3ok-"));
    try {
      const mp4Bytes = makeGlobalSidxMp4Bytes();
      const extractCalls: boolean[] = [];
      const downloadedSelectors: string[] = [];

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

      const mockYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
          extractCalls.push(useAuth);
          if (!useAuth) {
            throw new YtDlpError("Join this channel to get access to members-only content.", "members_only", "", 1);
          }
          // Signed-in member extraction succeeds, but only exposes HLS tracks (no direct DASH/MP4 URLs)
          return {
            id: videoId,
            title: "Members-Only HLS Video",
            duration: 120,
            availability: "subscriber_only",
            channel: "Creator",
            channel_id: "UC1234567890123456789012",
            formats: [
              {
                format_id: "232",
                ext: "mp4",
                protocol: "m3u8_native",
                vcodec: "avc1.64001f",
                acodec: "none",
                width: 1280,
                height: 720,
                fps: 30,
                tbr: 1500,
                filesize: mp4Bytes.byteLength,
                url: "https://manifest.googlevideo.com/api/manifest/hls_playlist/232.m3u8",
              },
              {
                format_id: "234",
                ext: "m4a",
                protocol: "m3u8_native",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                asr: 44100,
                audio_channels: 2,
                filesize: mp4Bytes.byteLength,
                url: "https://manifest.googlevideo.com/api/manifest/hls_playlist/234.m3u8",
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outputPath, { useAuth }) {
          expect(useAuth).toBe(true);
          downloadedSelectors.push(selector);
          fs.writeFileSync(outputPath, mp4Bytes);
          return outputPath;
        },
      };

      const app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: true }), {
        logger: noopLogger,
        ytDlp: mockYtDlp,
        innertube: membersOnlyInnertube,
      });

      const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/membHls1234"));
      expect(res.status).toBe(200);
      expect(res.headers.get("x-steadytube-tier")).toBe("3");
      expect(downloadedSelectors).toEqual(["232", "234"]);
      expect(extractCalls.every((u) => u === true)).toBe(true);

      app.stop();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
