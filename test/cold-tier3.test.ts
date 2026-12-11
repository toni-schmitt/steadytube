import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { selectColdTier3Formats } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeGlobalSidxMp4Bytes } from "./helpers/media-bytes.ts";

describe("cold Tier 3 downloads", () => {
  test("selectColdTier3Formats picks 1080p avc1 video and non-DRC AAC audio", () => {
    const selected = selectColdTier3Formats(
      [
        { format_id: "134", ext: "mp4", vcodec: "avc1.4d401e", acodec: "none", height: 360, fps: 30, tbr: 400 },
        { format_id: "399", ext: "mp4", vcodec: "av01.0.08M.08", acodec: "none", height: 1080, fps: 60, tbr: 2800 },
        { format_id: "137", ext: "mp4", vcodec: "avc1.640028", acodec: "none", height: 1080, fps: 30, tbr: 2200 },
        { format_id: "138", ext: "mp4", vcodec: "avc1.640032", acodec: "none", height: 2160, fps: 30, tbr: 9000 },
        { format_id: "140-drc", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 130, format_note: "medium, DRC" },
        { format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 128 },
      ],
      1080,
    );
    expect(selected.video?.format_id).toBe("137");
    expect(selected.audio?.format_id).toBe("140");
  });

  test("cold Tier 3 downloads use the same auth mode as the yt-dlp lookup, and the video URL carries an h: revision", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-cold-auth-"));
    let appM8: ReturnType<typeof createApp> | undefined;
    try {
      const coldAuthOrder: boolean[] = [];
      const coldVidBytes = makeGlobalSidxMp4Bytes(200);
      const coldAudBytes = makeGlobalSidxMp4Bytes(120);
      appM8 = createApp(makeTestConfig(path.join(tmpDir, "m8"), { authEnabled: true }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
            if (!useAuth) throw new Error("bot check");
            return {
              id: videoId,
              title: "Auth-Aligned Cold Tier 3",
              duration: 60,
              formats: [
                { format_id: "137", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1.640028", acodec: "none", width: 1920, height: 1080, fps: 30, tbr: 2000 },
                { format_id: "140", ext: "m4a", protocol: "m3u8_native", vcodec: "none", acodec: "mp4a.40.2", abr: 128 },
              ],
            };
          },
          async downloadFormat(_id, sel, outPath, opts) {
            coldAuthOrder.push(opts.useAuth);
            fs.writeFileSync(outPath, sel === "137" ? coldVidBytes : coldAudBytes);
            return outPath;
          },
        },
      });
      const coldRec = await appM8.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787");
      expect(coldRec.tier).toBe(3);
      // Both video & audio downloads used auth=true FIRST, matching ytInfoUsedAuth!
      expect(coldAuthOrder).toEqual([true, true]);
      // Cold Tier 3 URLs MUST carry rev=h:<digest>
      expect(coldRec.adaptiveFormats[0]!.url).toContain("rev=h%3A");
    } finally {
      appM8?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
