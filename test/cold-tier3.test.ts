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

  test("concurrent cold Tier 3 resolves share one download pair, a re-resolve under a tight cache budget reuses the cached files, and the cache lock survives stop() while a download is blocked and is released once shutdown completes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-cold-tier3-"));
    let appCold: ReturnType<typeof createApp> | undefined;
    try {
      const vidA = makeGlobalSidxMp4Bytes(400);
      const audA = makeGlobalSidxMp4Bytes(300);
      const vidB = makeGlobalSidxMp4Bytes(420);
      let coldLmt = "111";
      let coldDownloads = 0;
      let holdNextDownload = false;
      let dlStarted!: () => void;
      let releaseDl!: () => void;
      const dlStartedP = new Promise<void>((r) => { dlStarted = r; });

      // Tight maxCacheBytes: vidA (~592B) + audA (~492B) = ~1084B; cap = 1400B so re-charging cached vidA would fail!
      const coldDir = path.join(tmpDir, "cold-r5");
      const coldCfg = makeTestConfig(coldDir, { authEnabled: false });
      coldCfg.playback.ephemeralBuffer.maxCacheBytes = vidA.byteLength + audA.byteLength + 200;
      appCold = createApp(coldCfg, {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Cold Tier 3 Checks",
              duration: 99,
              formats: [
                {
                  format_id: "137",
                  ext: "mp4",
                  protocol: "m3u8_native",
                  vcodec: "avc1.640028",
                  acodec: "none",
                  width: 1920,
                  height: 1080,
                  fps: 30,
                  tbr: 2000,
                  url: `https://rr1---sn.googlevideo.com/videoplayback?itag=137&lmt=${coldLmt}`,
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "m3u8_native",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  abr: 128,
                  url: `https://rr1---sn.googlevideo.com/videoplayback?itag=140&lmt=${coldLmt}`,
                },
              ],
            };
          },
          async downloadFormat(_id, sel, outPath) {
            coldDownloads++;
            if (holdNextDownload) {
              holdNextDownload = false;
              dlStarted();
              await new Promise<void>((r) => { releaseDl = r; });
            }
            const data = sel === "137" ? (coldLmt === "111" ? vidA : vidB) : audA;
            fs.writeFileSync(outPath, data);
            return outPath;
          },
        },
      });

      // Concurrent cold Tier 3 calls coalesce into a single video+audio download pair (2 downloads total, not 4)
      const [c1, c2] = await Promise.all([
        appCold.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 }),
        appCold.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3, forceRefresh: true }),
      ]);
      expect(c1.tier).toBe(3);
      expect(c2.tier).toBe(3);
      expect(coldDownloads).toBe(2);

      // Re-resolving under tight maxCacheBytes MUST reuse cached files without double-charging pinned size!
      appCold.resolver.invalidateVideo("abc123XYZ99");
      const cReuse = await appCold.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 });
      expect(cReuse.tier).toBe(3);
      expect(coldDownloads).toBe(2); // Reused!

      // The drain below runs under a newer source revision and a raised cold Tier 3 limit, which is
      // read from the live config; the cache store keeps the cap it was created with.
      coldLmt = "222";
      appCold.config.playback.ephemeralBuffer.maxCacheBytes = 50_000;

      // #9: Calling stop() while a cold Tier 3 download is active keeps .steadytube.lock held until awaitShutdown() drains!
      holdNextDownload = true;
      appCold.resolver.invalidateVideo("abc123XYZ99");
      const inflightCold = appCold.resolver
        .resolveVideo("vidDrain123", "http://127.0.0.1:8787", { minTier: 3 })
        .catch(() => null);
      await dlStartedP;
      appCold.stop();
      expect(appCold.ephemeralStore.isClosed()).toBe(true);
      expect(fs.existsSync(path.join(coldDir, ".steadytube.lock"))).toBe(true);
      releaseDl();
      await inflightCold;
      await appCold.awaitShutdown(1000);
      expect(fs.existsSync(path.join(coldDir, ".steadytube.lock"))).toBe(false);
    } finally {
      appCold?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("cold Tier 3 replaces a corrupt cached video with a fresh download, and resolves to the new video after the source revision changes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-cold-rev-"));
    let appColdRev: ReturnType<typeof createApp> | undefined;
    try {
      const vidA = makeGlobalSidxMp4Bytes(400);
      const audA = makeGlobalSidxMp4Bytes(300);
      const vidB = makeGlobalSidxMp4Bytes(420);
      let coldLmt = "111";
      const appCold2Dir = path.join(tmpDir, "cold-r5-rev");
      appColdRev = createApp(makeTestConfig(appCold2Dir, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Cold Rev Change",
              duration: 99,
              formats: [
                { format_id: "137", ext: "mp4", protocol: "m3u8_native", vcodec: "avc1.640028", acodec: "none", width: 1920, height: 1080, fps: 30, url: `https://rr1---sn.googlevideo.com/videoplayback?itag=137&lmt=${coldLmt}` },
                { format_id: "140", ext: "m4a", protocol: "m3u8_native", vcodec: "none", acodec: "mp4a.40.2", abr: 128, url: `https://rr1---sn.googlevideo.com/videoplayback?itag=140&lmt=${coldLmt}` },
              ],
            };
          },
          async downloadFormat(_id, sel, outPath) {
            fs.writeFileSync(outPath, sel === "137" ? (coldLmt === "111" ? vidA : vidB) : audA);
            return outPath;
          },
        },
      });
      const rev1Rec = await appColdRev.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 });
      const rev1Target = rev1Rec.targetsByFid.get("tier3-v-137");
      expect(rev1Target?.kind === "local" && rev1Target.size).toBe(vidA.byteLength);

      // Corrupt disk file -> next resolve deletes corrupt file and re-downloads cleanly (Mistral Nit 4)
      if (rev1Target?.kind === "local") {
        fs.writeFileSync(rev1Target.filePath, new Uint8Array(64).fill(0));
      }
      appColdRev.resolver.invalidateVideo("abc123XYZ99");
      const healedRec = await appColdRev.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 });
      const healedTarget = healedRec.targetsByFid.get("tier3-v-137");
      expect(healedTarget?.kind === "local" && healedTarget.size).toBe(vidA.byteLength);

      // Now lmt changes to 222 -> MUST download vidB into a new file rather than reusing vidA!
      coldLmt = "222";
      appColdRev.resolver.invalidateVideo("abc123XYZ99");
      const rev2Rec = await appColdRev.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 });
      const rev2Target = rev2Rec.targetsByFid.get("tier3-v-137");
      expect(rev2Target?.kind === "local" && rev2Target.size).toBe(vidB.byteLength);
    } finally {
      appColdRev?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
