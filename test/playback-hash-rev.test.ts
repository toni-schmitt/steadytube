import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { computeRepresentationRev, type StreamTarget } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeGlobalSidxMp4Bytes, makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("hash-derived revisions", () => {
  test("a URL whose rev hashes the init and index bytes recovers to a Tier 2 target that reports an lmt, when those bytes match", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-hash-rev-recovery-"));
    let appR1: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let failTier1R1 = false;
      appR1 = createApp(makeTestConfig(path.join(tmpDir, "r1"), { authEnabled: true }), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return { async getInfo() { return { streaming_data: {}, basic_info: {}, watch_next_feed: [] }; } };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Hash Rev Recovery",
              duration: 60,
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
                  tbr: 2000,
                  filesize: mp4Bytes.byteLength,
                  // Tier 1 has NO lmt (so rev=h:<digest> from initial remote probe), Tier 2 reports lmt=1700000555
                  url: useAuth
                    ? `https://rr1---t2.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}&lmt=1700000555`
                    : `https://rr1---t1.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
        fetchRawFn: async (input, init) => {
          const u = input.toString();
          if (u.includes("rr1---t1") && failTier1R1) {
            return new Response("Forbidden", { status: 403 });
          }
          const range = new Headers(init?.headers).get("range") || "";
          const m = /^bytes=(\d+)-(\d+)$/.exec(range);
          if (!m) {
            return new Response(mp4Bytes, { status: 200, headers: { "Content-Length": String(mp4Bytes.byteLength) } });
          }
          const s = Number(m[1]);
          const e = Math.min(Number(m[2]), mp4Bytes.byteLength - 1);
          const slice = mp4Bytes.slice(s, e + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              "Content-Range": `bytes ${s}-${e}/${mp4Bytes.byteLength}`,
              "Content-Length": String(slice.byteLength),
            },
          });
        },
      });
      appR1.config.playback.ephemeralBuffer.enabled = false;
      const vR1 = (await (await appR1.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any;
      const r1Url = vR1.adaptiveFormats[0].url as string;
      expect(r1Url).toContain("rev=h%3A");
      failTier1R1 = true;
      const r1RecRes = await appR1.fetch(new Request(r1Url, { headers: { Range: "bytes=304-353" } }));
      expect(r1RecRes.status).toBe(206);
      expect(r1RecRes.headers.get("x-steadytube-tier")).toBe("2");
    } finally {
      appR1?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a URL whose rev hashes only the init segment still recovers to Tier 2 once the index hash is known", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-init-only-rev-"));
    let appRev6: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeGlobalSidxMp4Bytes(400);

      let failR6Tier1 = false;
      appRev6 = createApp(makeTestConfig(path.join(tmpDir, "r6-init-rev"), { authEnabled: true }), {
        logger: noopLogger,
        innertube: {
          async getClient() {
            return {
              async getInfo() {
                return { streaming_data: null, basic_info: {}, watch_next_feed: [] };
              },
            };
          },
          reset() {},
        } as unknown as AnonymousInnertubeProvider,
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Init-only Rev Upgrade",
              duration: 60,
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
                  filesize: mp4Bytes.byteLength,
                  url: `https://rr1---${useAuth ? "t2-rev6" : "t1-rev6"}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
        fetchRawFn: async (input, init) => {
          const u = input.toString();
          if (failR6Tier1 && u.includes("t1-rev6")) {
            return new Response("Forbidden", { status: 403 });
          }
          const range = new Headers(init?.headers).get("range") || `bytes=0-${mp4Bytes.byteLength - 1}`;
          const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
          const s = Number(m[1]);
          const e = Math.min(Number(m[2]), mp4Bytes.byteLength - 1);
          const slice = mp4Bytes.slice(s, e + 1);
          return new Response(slice, {
            status: 206,
            headers: {
              "Content-Range": `bytes ${s}-${e}/${mp4Bytes.byteLength}`,
              "Content-Length": String(slice.byteLength),
            },
          });
        },
      });
      appRev6.config.playback.ephemeralBuffer.enabled = false;
      await appRev6.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/vidRev61111"));
      const revTarget = appRev6.resolver.getStreamTarget("vidRev61111", "137", 137) as Extract<StreamTarget, { kind: "remote" }>;
      // Simulate issued init-only rev (as when index range lay outside initial 16 KiB probe) + later learned indexHash
      const initOnlyRev = computeRepresentationRev({
        dashRanges: {
          init: revTarget.dashRanges!.init,
          index: revTarget.dashRanges!.index,
          initHash: revTarget.dashRanges!.initHash,
        },
      })!;
      revTarget.rev = initOnlyRev;
      failR6Tier1 = true;
      const revRecUrl = `http://127.0.0.1:8787/videoplayback?v=vidRev61111&fid=137&itag=137&clen=${mp4Bytes.byteLength}&layout=${encodeURIComponent(`${revTarget.dashRanges!.init}_${revTarget.dashRanges!.index}`)}&rev=${encodeURIComponent(initOnlyRev)}`;
      const revRecRes = await appRev6.fetch(new Request(revRecUrl, { headers: { Range: "bytes=0-31" } }));
      expect(revRecRes.status).toBe(206);
      expect(revRecRes.headers.get("x-steadytube-tier")).toBe("2");
    } finally {
      appRev6?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
