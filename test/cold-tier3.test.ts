import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { noopLogger } from "../src/logger.ts";
import {
  buildResolvedFromEphemeralBuffer,
  createColdTier3State,
  downloadWithAuthFallback,
} from "../src/media/cold-tier3.ts";
import { DiskWorkTracker } from "../src/media/disk-work.ts";
import { createEmptyInnertubeHints } from "../src/media/innertube-hints.ts";
import { createYtDlpExitError } from "../src/media/ytdlp-command.ts";
import {
  BudgetExceededError,
  YtDlpError,
  type YtDlpErrorKind,
  type YtDlpFormat,
  type YtDlpRunner,
  type YtDlpVideoInfo,
} from "../src/media/ytdlp.ts";
import { selectColdTier3Formats, type StreamTarget } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeMembersOnlyInnertube, makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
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

  test("the buffer keeps the original audio when a dub has a 0.001 kbps higher bitrate", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cold-audio-"));
    const bytes = makeGlobalSidxMp4Bytes(200);
    const audio = coldAudioFormat(bytes.length);
    const downloads: string[] = [];
    const app = createApp(makeTestConfig(dir, { authEnabled: false }), {
      logger: noopLogger,
      innertube: makeMockInnertube(),
      ytDlp: {
        async extractVideoInfo(id) {
          return {
            id,
            formats: [
              coldVideoFormat(bytes.length),
              {
                ...audio, format_id: "140-0", abr: 129.479, language: "ia", language_preference: -1,
                url: audio.url + "&xtags=acont%3Ddubbed%3Alang%3Dia",
              },
              {
                ...audio, format_id: "140-1", abr: 129.478, language: "en", language_preference: 10,
                url: audio.url + "&xtags=acont%3Doriginal%3Alang%3Den",
              },
            ],
          };
        },
        async downloadFormat(_id, selector, outPath) {
          downloads.push(selector);
          fs.writeFileSync(outPath, bytes);
          return outPath;
        },
      },
    });
    try {
      const rec = await app.resolver.resolveVideo("multiLang01", "http://127.0.0.1:8787", { minTier: 3 });
      const mpd = await (await app.fetch(new Request(String(rec.payload.dashUrl)))).text();
      expect(downloads).toEqual(["137", "140-1"]);
      const tracks = rec.adaptiveFormats.filter((f) => f.type.startsWith("audio/"));
      expect(tracks.map((f) => f.language)).toEqual(["en"]);
      const params = new URL(tracks[0]!.url).searchParams;
      expect(params.get("fid")).toBe("tier3-a-140-1");
      expect(params.get("xtags")).toBe("acont=original:lang=en");
      expect(mpd).toContain('lang="en"');
      expect(mpd).toContain('value="main"');
      expect(mpd).not.toContain('value="dub"');
    } finally {
      app.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("cold audio prefers the original to a default dub, then the default to unmarked audio", () => {
    const plain = { ...coldAudioFormat(200), abr: 160 };
    const dub = { ...plain, format_id: "140-en", abr: 128, format_note: "English dubbed (default)" };
    const original = { ...plain, format_id: "140-fr", language: "fr", language_preference: 10, abr: 96 };
    expect(selectColdTier3Formats([plain, dub, original], 1080).audio).toBe(original);
    expect(selectColdTier3Formats([original, dub, plain], 1080).audio).toBe(original);
    expect(selectColdTier3Formats([plain, dub], 1080).audio).toBe(dub);
  });

  test("Stable Volume and Voice Boost keep the source track's original or default priority", () => {
    const audio = coldAudioFormat(200);
    const dub = { ...audio, format_id: "140-en", format_note: "English dubbed (default)" };
    const drcDub = { ...audio, format_id: "140-drc-en", format_note: "English dubbed" };
    const drcDefault = { ...drcDub, format_id: "139-drc-fr", abr: 48, format_note: "French dubbed (default)" };
    const original = { ...audio, format_id: "139-ja", abr: 48, language: "ja", language_preference: 10 };
    for (const id of ["140-drc-ja", "140-vb-ja"]) {
      const enhanced = { ...original, format_id: id, abr: 96 };
      expect(selectColdTier3Formats([dub, enhanced], 1080).audio).toBe(enhanced);
      expect(selectColdTier3Formats([drcDub, enhanced], 1080).audio).toBe(enhanced);
      expect(selectColdTier3Formats([enhanced, original], 1080).audio).toBe(original);
    }
    expect(selectColdTier3Formats([drcDub, drcDefault], 1080).audio).toBe(drcDefault);
    expect(selectColdTier3Formats([audio, drcDefault], 1080).audio).toBe(drcDefault);
  });

  test("cold audio breaks bitrate ties by URL tags and keeps the best standard original", () => {
    const audio = coldAudioFormat(200);
    const dub = { ...audio, format_id: "140-0", url: audio.url + "&xtags=acont%3Ddubbed-auto%3Alang%3Den" };
    const original = { ...audio, format_id: "140-1", url: audio.url + "&xtags=acont%3Doriginal%3Alang%3Dja" };
    expect(selectColdTier3Formats([dub, original], 1080).audio).toBe(original);
    const variants = [
      { ...original, format_id: "139", abr: 48 },
      { ...original, format_id: "140-drc", abr: 140 },
      { ...original, format_id: "140-vb", abr: 150 },
      { ...original, format_id: "140-desc", language: "ja-desc", abr: 160 },
    ];
    expect(selectColdTier3Formats([...variants, original], 1080).audio).toBe(original);
  });

  test("without original or default labels the buffer prefers unmarked audio to alternate tracks", () => {
    const plain = { ...coldAudioFormat(200), language: "ja" };
    const dub = { ...plain, format_id: "140-1", language: "en", url: plain.url + "&xtags=acont%3Ddubbed" };
    const secondary = { ...plain, format_id: "140-2", abr: 144, url: plain.url + "&xtags=acont%3Dsecondary" };
    const description = { ...plain, format_id: "140-3", abr: 160, language: "ja-desc" };
    for (const alternate of [dub, secondary, description]) {
      expect(selectColdTier3Formats([alternate, plain], 1080).audio).toBe(plain);
    }
    expect(selectColdTier3Formats([description, dub], 1080).audio).toBe(dub);
    expect(selectColdTier3Formats([description], 1080).audio).toBe(description);
  });

  test("without a preferred track cold audio keeps the codec, bitrate and input order tie-breaks", () => {
    const audio = coldAudioFormat(200);
    const other = { ...audio, format_id: "141", acodec: "ac-3", abr: 192 };
    const low = { ...audio, format_id: "139", abr: 48 };
    const tied = { ...audio, format_id: "140-1", abr: null, tbr: 128 };
    expect(selectColdTier3Formats([other, low, tied, audio], 1080).audio).toBe(tied);
    expect(selectColdTier3Formats([], 1080).audio).toBeNull();
  });

  test("without a preferred track standard audio beats Stable Volume and Voice Boost", () => {
    const audio = coldAudioFormat(200);
    const drc = { ...audio, format_id: "140-0", url: audio.url + "&xtags=drc%3D1", abr: 160 };
    const boost = { ...audio, format_id: "140-vb", abr: 140 };
    const taggedBoost = { ...audio, format_id: "140-1", url: audio.url + "&xtags=vb%3D1" };
    const standard = { ...audio, format_id: "141", acodec: "ac-3" };
    for (const variant of [drc, boost, taggedBoost]) {
      expect(selectColdTier3Formats([variant, standard], 1080).audio).toBe(standard);
      expect(selectColdTier3Formats([variant], 1080).audio).toBe(variant);
    }
    expect(selectColdTier3Formats([drc, boost], 1080).audio).toBe(boost);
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
    let releaseDl: (() => void) | undefined;
    try {
      const vidA = makeGlobalSidxMp4Bytes(400);
      const audA = makeGlobalSidxMp4Bytes(300);
      const vidB = makeGlobalSidxMp4Bytes(420);
      let coldLmt = "111";
      let coldDownloads = 0;
      let holdNextDownload = false;
      let dlStarted!: () => void;
      const dlStartedP = new Promise<void>((r) => { dlStarted = r; });

      // Tight maxCacheBytes: vidA (~592B) + audA (~492B) = ~1084B; cap = 1400B so re-charging cached vidA would fail!
      const coldDir = path.join(tmpDir, "cold-r5");
      const coldCfg = makeTestConfig(coldDir, { authEnabled: false });
      coldCfg.playback.ephemeralBuffer.maxCacheBytes = vidA.byteLength + audA.byteLength + 200;
      appCold = createApp(coldCfg, {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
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

      // Concurrent cold Tier 3 calls coalesce into a single video+audio download pair (2 downloads total, not 4).
      // requireDashPair gives the second call its own resolve in-flight key, so only the cold Tier 3
      // in-flight map can join the two.
      const [c1, c2] = await Promise.all([
        appCold.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 }),
        appCold.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3, requireDashPair: true }),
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
      const inflightCold = appCold.resolver
        .resolveVideo("vidDrain123", "http://127.0.0.1:8787", { minTier: 3 })
        .catch(() => null);
      await dlStartedP;
      appCold.stop();
      expect(appCold.ephemeralStore.isClosed()).toBe(true);
      expect(fs.existsSync(path.join(coldDir, ".steadytube.lock"))).toBe(true);
      releaseDl!();
      await inflightCold;
      await appCold.awaitShutdown(1000);
      expect(fs.existsSync(path.join(coldDir, ".steadytube.lock"))).toBe(false);
    } finally {
      releaseDl?.();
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

  test("cold Tier 3 downloads pick a fresh path beside surviving files, keep the reused video's sourceRev when the audio download fails, and leave sourceRev unset when lmt is missing or the declared filesize does not match", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-cold-meta-"));
    let appCold: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeGlobalSidxMp4Bytes(400);
      const audBytes = makeGlobalSidxMp4Bytes(280);

      const dirCold = path.join(tmpDir, "r6-cold-meta");
      new EphemeralStore(dirCold, 50_000, 60_000).close();
      const survivorDir = path.join(dirCold, "vidColdR611");
      fs.mkdirSync(survivorDir, { recursive: true });
      const existingBase = path.join(survivorDir, "tier3-v-137.mp4");
      const existingGen1 = path.join(survivorDir, "tier3-v-137-g1.mp4");
      fs.writeFileSync(existingBase, new Uint8Array([1, 2, 3, 4])); // invalid/unindexed survivor
      fs.writeFileSync(existingGen1, new Uint8Array([5, 6, 7, 8])); // surviving -g1 file from previous run!
      let coldPhase = 1;
      let failAudio = false;
      appCold = createApp(makeTestConfig(dirCold, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            // Phase 1: exact filesize + lmt=111, Phase 2: audio fails, Phase 3: no lmt (must NOT reuse lmt=111!),
            // Phase 4: declared filesize mismatch (must NOT stamp sourceRev/xtags!)
            const lmtPart = coldPhase <= 2 ? "&lmt=111" : coldPhase === 4 ? "&lmt=444&xtags=acont=original" : "";
            const declSize = coldPhase === 4 ? mp4Bytes.byteLength + 999 : mp4Bytes.byteLength;
            return {
              id: videoId,
              title: `Cold Phase ${coldPhase}`,
              duration: 60,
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
                  filesize: declSize,
                  url: `https://rr1---sn.googlevideo.com/videoplayback?itag=137${lmtPart}`,
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "m3u8_native",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  abr: 128,
                  filesize: audBytes.byteLength,
                  url: `https://rr1---sn.googlevideo.com/videoplayback?itag=140${lmtPart}`,
                },
              ],
            };
          },
          async downloadFormat(_id, sel, outPath) {
            if (sel === "140" && failAudio) {
              throw new Error("audio download failed");
            }
            fs.writeFileSync(outPath, sel === "137" ? mp4Bytes : audBytes);
            return outPath;
          },
        },
      });

      const rCold1 = await appCold.resolver.resolveVideo("vidColdR611", "http://127.0.0.1:8787", { minTier: 3 });
      const vTarget1 = rCold1.targetsByFid.get("tier3-v-137");
      expect(vTarget1?.kind).toBe("local");
      const vLocal1 = vTarget1 as Extract<StreamTarget, { kind: "local" }>;
      // #4: Existing base & -g1 survivors were NOT clobbered (fresh unique path allocated)
      expect(vLocal1.filePath).not.toBe(existingBase);
      expect(vLocal1.filePath).not.toBe(existingGen1);
      expect(fs.readFileSync(existingGen1)).toEqual(Buffer.from([5, 6, 7, 8]));
      const vEntry1 = appCold.ephemeralStore.getByKey(vLocal1.storeKey!)!;
      expect(vEntry1.meta?.sourceRev).toBe("111");
      expect(vEntry1.meta?.initHash).toBeTruthy();
      // Plain copies: getByKey returns the live entry, so comparing against vEntry1.meta later would
      // compare the entry with itself and miss a change made to it in place.
      const { layout: layout1, initHash: initHash1, indexHash: indexHash1 } = vEntry1.meta ?? {};

      // #9: Phase 2 reuses cached video while audio must re-download and fails -> video sidecar MUST stay completely intact!
      const aLocal1 = rCold1.targetsByFid.get("tier3-a-140") as Extract<StreamTarget, { kind: "local" }>;
      appCold.ephemeralStore.deleteByKey(aLocal1.storeKey!);
      coldPhase = 2;
      failAudio = true;
      appCold.resolver.invalidateVideo("vidColdR611");
      await expect(
        appCold.resolver.resolveVideo("vidColdR611", "http://127.0.0.1:8787", { minTier: 3 }),
      ).rejects.toThrow();
      const vEntryAfterFail = appCold.ephemeralStore.getByKey(vLocal1.storeKey!)!;
      expect(vEntryAfterFail.meta?.sourceRev).toBe("111");
      expect(vEntryAfterFail.meta?.layout).toBe(layout1);
      expect(vEntryAfterFail.meta?.initHash).toBe(initHash1);
      expect(vEntryAfterFail.meta?.indexHash).toBe(indexHash1);

      // #5a: Phase 3 omits lmt -> MUST NOT reuse entry tagged with sourceRev="111"!
      coldPhase = 3;
      failAudio = false;
      appCold.resolver.invalidateVideo("vidColdR611");
      const rCold3 = await appCold.resolver.resolveVideo("vidColdR611", "http://127.0.0.1:8787", { minTier: 3 });
      const vLocal3 = rCold3.targetsByFid.get("tier3-v-137") as Extract<StreamTarget, { kind: "local" }>;
      expect(vLocal3.filePath).not.toBe(vLocal1.filePath);
      const vEntry3 = appCold.ephemeralStore.getByKey(vLocal3.storeKey!)!;
      expect(vEntry3.meta?.sourceRev ?? null).toBeNull();

      // #5b: Phase 4 declared filesize mismatches downloaded raw bytes -> MUST NOT stamp sourceRev/xtags!
      coldPhase = 4;
      appCold.resolver.invalidateVideo("vidColdR611");
      const rCold4 = await appCold.resolver.resolveVideo("vidColdR611", "http://127.0.0.1:8787", { minTier: 3 });
      const vLocal4 = rCold4.targetsByFid.get("tier3-v-137") as Extract<StreamTarget, { kind: "local" }>;
      const vEntry4 = appCold.ephemeralStore.getByKey(vLocal4.storeKey!)!;
      expect(vEntry4.meta?.sourceRev ?? null).toBeNull();
      expect(vEntry4.meta?.xtags ?? null).toBeNull();
    } finally {
      appCold?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
  test("a cold Tier 3 download keeps its full up-front reservation while it reports staging progress", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-cold-reserve-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const vid = makeGlobalSidxMp4Bytes(400);
      const aud = makeGlobalSidxMp4Bytes(300);
      const reservedAfterProgress: number[] = [];
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return { id: videoId, title: "Cold Reservation", duration: 60, formats: [coldVideoFormat(vid.byteLength), coldAudioFormat(aud.byteLength)] };
          },
          async downloadFormat(_id, sel, outPath, opts) {
            // The first progress report comes when only a few bytes are on disk
            opts.onStagingBytes?.(16);
            reservedAfterProgress.push(app!.ephemeralStore.getReservedBytes());
            fs.writeFileSync(outPath, sel === "137" ? vid : aud);
            return outPath;
          },
        },
      });

      const rec = await app.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 });

      expect(rec.tier).toBe(3);
      // Shrinking to the 16 bytes written so far would hand the rest of the budget to other writers
      expect(reservedAfterProgress).toEqual([vid.byteLength, aud.byteLength]);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a cold Tier 3 build that fails to claim the audio destination releases the video destination it already claimed", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-cold-claims-"));
    const ephemeralStore = new EphemeralStore(tmpDir, 50 * 1024 * 1024, 3_600_000);
    const ytDlp = {
      async extractVideoInfo(videoId: string): Promise<YtDlpVideoInfo> {
        return { id: videoId, title: "Cold Claims", duration: 60, formats: [coldVideoFormat(600), coldAudioFormat(500)] };
      },
      async downloadFormat() {
        throw new Error("no download may start once a slot cannot be claimed");
      },
    } as unknown as YtDlpRunner;
    const diskWork = new DiskWorkTracker(ephemeralStore, ytDlp);
    try {
      const claimedPaths: string[] = [];
      const claimUniqueDestination = diskWork.claimUniqueDestination.bind(diskWork);
      diskWork.claimUniqueDestination = (videoId, fid, ext) => {
        if (fid.startsWith("tier3-a-")) throw new Error("EIO: i/o error");
        const claim = claimUniqueDestination(videoId, fid, ext);
        claimedPaths.push(claim.outPath);
        return claim;
      };

      await expect(
        buildResolvedFromEphemeralBuffer("abc123XYZ99", "http://127.0.0.1:8787", createEmptyInnertubeHints(), {
          config: makeTestConfig(tmpDir, { authEnabled: false }),
          ytDlp,
          diskWork,
          ephemeralStore,
          ...createColdTier3State(),
          ensureDashIndexedFile: async (filePath) => filePath,
          attachVerifiedLocalHashes: (_filePath, ranges) => ranges,
          nextRecordGen: () => 1,
        }),
      ).rejects.toThrow("EIO");

      expect(claimedPaths).toHaveLength(1);
      // A claim left behind makes every later cold build skip this path as if a writer still held it
      expect(diskWork.isDestinationClaimed(claimedPaths[0]!)).toBe(false);
    } finally {
      diskWork.stop();
      ephemeralStore.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a cold Tier 3 download over its byte budget is not retried with the other auth mode", async () => {
    const budgetErr = new BudgetExceededError("Tier 3 download exceeded maxCacheBytes (2000 > 1000)");
    const authModes: boolean[] = [];
    const ytDlp = {
      async downloadFormat(_id: string, _sel: string, _out: string, opts: { useAuth: boolean }) {
        authModes.push(opts.useAuth);
        throw budgetErr;
      },
    } as unknown as YtDlpRunner;

    await expect(
      downloadWithAuthFallback(
        {
          config: makeTestConfig(os.tmpdir(), { authEnabled: true }),
          ytDlp,
          diskWork: { isStopped: () => false } as unknown as DiskWorkTracker,
        },
        "abc123XYZ99",
        "137",
        path.join(os.tmpdir(), "unused.mp4"),
        { maxBytes: 1000 },
      ),
    ).rejects.toBe(budgetErr);
    // The other auth mode downloads the same bytes, so it cannot fit either
    expect(authModes).toEqual([false]);
  });

  test.each<[string, boolean, number]>([
    ["This video is unavailable", false, 404],
    ["This video is unavailable", true, 404],
    ["Join this channel to watch", false, 403],
    ["Join this channel to watch", true, 403],
    ["Sign in to confirm your identity", true, 403],
  ])('Tier 3 lookup refusal "%s" (auth %p) returns %i without a download', async (message, authEnabled, status) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cold-lookup-"));
    const calls: string[] = [];
    const app = createApp(makeTestConfig(dir, { authEnabled }), {
      logger: noopLogger,
      innertube: authEnabled ? makeMembersOnlyInnertube() : makeMockInnertube(),
      ytDlp: {
        async extractVideoInfo(id, { useAuth }) {
          calls.push(useAuth ? "signed-in" : "anonymous");
          // HLS-only formats send the normal video route to the cold buffer.
          if (calls.length === 1) {
            return { id, formats: [coldVideoFormat(600), coldAudioFormat(500)] };
          }
          throw createYtDlpExitError(`ERROR: [youtube] ${id}: ${message}`, 1, "failed");
        },
        async downloadFormat() {
          calls.push("download");
          throw createYtDlpExitError("ERROR: unable to download video data: HTTP Error 403: Forbidden", 1, "failed");
        },
      },
    });
    try {
      const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(calls).toEqual(authEnabled ? ["signed-in", "signed-in"] : ["anonymous", "anonymous"]);
      expect(res.status).toBe(status);
      expect(await res.json()).toEqual({ error: message });
    } finally {
      app.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each<[YtDlpErrorKind, number]>([
    ["unavailable", 404],
    ["timeout", 200],
    ["rate_limited", 200],
    ["members_only", 200],
  ])("after a missing signed-in listing, an anonymous %s lookup error yields %i", async (kind, status) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cold-lookup-"));
    const calls: string[] = [];
    const app = createApp(makeTestConfig(dir, { authEnabled: true }), {
      logger: noopLogger,
      innertube: makeMockInnertube(),
      ytDlp: {
        async extractVideoInfo(id, { useAuth }) {
          calls.push(useAuth ? "signed-in" : "anonymous");
          if (calls.length <= 2) return { id, formats: [coldVideoFormat(600), coldAudioFormat(500)] };
          if (useAuth) throw new YtDlpError("Invalid JSON", "unknown", "", 0);
          throw new YtDlpError("Lookup failed", kind, "", 1);
        },
        async downloadFormat(_id, selector, outPath, { useAuth }) {
          if (kind === "members_only" && !useAuth) {
            throw new YtDlpError("Join this channel to watch", "members_only", "", 1);
          }
          calls.push(selector.split("[")[0]!);
          fs.writeFileSync(outPath, makeGlobalSidxMp4Bytes(200));
          return outPath;
        },
      },
    });
    try {
      const res = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      expect(res.status).toBe(status);
      const downloads = status === 200 ? ["bestvideo", "bestaudio"] : [];
      expect(calls).toEqual(["anonymous", "signed-in", "signed-in", "anonymous", ...downloads]);
    } finally {
      app.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test.each<[string, Error]>([
    ["a missing listing", new Error("Sign in to confirm you're not a bot")],
    ["an anonymous sign-in prompt", createYtDlpExitError("ERROR: Sign in to confirm your identity", 1, "failed")],
    [
      "a temporary session limit",
      createYtDlpExitError(
        "ERROR: [youtube] abc123XYZ99: Video unavailable. This content isn't available, try again later. " +
          "The current session has been rate-limited by YouTube for up to an hour.",
        1,
        "failed",
      ),
    ],
  ])("cold Tier 3 uses InnerTube metadata after %s", async (_reason, lookupError) => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-cold-hints-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const vid = makeGlobalSidxMp4Bytes(400);
      const aud = makeGlobalSidxMp4Bytes(300);
      const innertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: { adaptive_formats: [] },
                basic_info: {
                  title: "InnerTube Title",
                  short_description: "InnerTube description",
                  author: "InnerTube Channel",
                  channel_id: "UC1234567890123456789012",
                  view_count: 1234,
                  like_count: 56,
                  is_unlisted: true,
                },
                primary_info: { published: { text: "Jan 2, 2024" } },
                secondary_info: { owner: { author: { id: "UC1234567890123456789012", is_verified: true } } },
                watch_next_feed: [],
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        innertube,
        ytDlp: {
          async extractVideoInfo() {
            throw lookupError;
          },
          async downloadFormat(_id, sel, outPath) {
            fs.writeFileSync(outPath, sel.startsWith("bestvideo") ? vid : aud);
            return outPath;
          },
        },
      });

      const rec = await app.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 });

      expect(rec.tier).toBe(3);
      expect(rec.payload).toMatchObject({
        title: "InnerTube Title",
        description: "InnerTube description",
        author: "InnerTube Channel",
        authorId: "UC1234567890123456789012",
        authorVerified: true,
        viewCount: 1234,
        likeCount: 56,
        isListed: false,
        published: Math.floor(Date.parse("Jan 2, 2024") / 1000),
      });
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a reused cached video without a stored source identity is registered again without the listing's exact length", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-cold-unverified-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const vid = makeGlobalSidxMp4Bytes(400);
      const aud = makeGlobalSidxMp4Bytes(300);
      const untagged = (fmt: YtDlpFormat): YtDlpFormat => ({ ...fmt, url: `https://rr1---sn.googlevideo.com/videoplayback?itag=${fmt.format_id}` });
      let videoDownloads = 0;
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return { id: videoId, title: "Cold Unverified", duration: 60, formats: [untagged(coldVideoFormat(vid.byteLength)), untagged(coldAudioFormat(aud.byteLength))] };
          },
          async downloadFormat(_id, sel, outPath) {
            if (sel === "137") videoDownloads++;
            fs.writeFileSync(outPath, sel === "137" ? vid : aud);
            return outPath;
          },
        },
      });
      // A file whose sidecar stores neither the DASH hashes nor any source identity
      const seededPath = path.join(tmpDir, "abc123XYZ99", "tier3-v-137.mp4");
      fs.mkdirSync(path.dirname(seededPath), { recursive: true });
      fs.writeFileSync(seededPath, vid);
      app.ephemeralStore.register("abc123XYZ99", "tier3-v-137", seededPath, "video/mp4", { formatId: "tier3-v-137" });

      const rec = await app.resolver.resolveVideo("abc123XYZ99", "http://127.0.0.1:8787", { minTier: 3 });

      const target = rec.targetsByFid.get("tier3-v-137") as Extract<StreamTarget, { kind: "local" }>;
      expect(videoDownloads).toBe(0);
      expect(target.filePath).toBe(seededPath);
      const entry = app.ephemeralStore.getByKey(target.storeKey!)!;
      expect(entry.meta?.initHash).toBeTruthy();
      // Nothing ties the file to this listing, so its length must not be recorded as the source's
      expect(entry.meta?.sourceClen).toBeUndefined();
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// Formats with an exact size, so the cold build reserves that size before it downloads.
function coldVideoFormat(filesize: number): YtDlpFormat {
  return {
    format_id: "137",
    ext: "mp4",
    protocol: "m3u8_native",
    vcodec: "avc1.640028",
    acodec: "none",
    width: 1920,
    height: 1080,
    fps: 30,
    tbr: 2000,
    filesize,
    url: "https://rr1---sn.googlevideo.com/videoplayback?itag=137&lmt=1700000000",
  };
}

function coldAudioFormat(filesize: number): YtDlpFormat {
  return {
    format_id: "140",
    ext: "m4a",
    protocol: "m3u8_native",
    vcodec: "none",
    acodec: "mp4a.40.2",
    abr: 128,
    filesize,
    url: "https://rr1---sn.googlevideo.com/videoplayback?itag=140&lmt=1700000000",
  };
}
