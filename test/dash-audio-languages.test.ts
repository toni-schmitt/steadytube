import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeGlobalSidxMp4Bytes, makeMp4StreamBytes, makeWebmStreamBytes } from "./helpers/media-bytes.ts";

describe("DASH audio languages", () => {
  test("an InnerTube manifest gets one lang-tagged audio AdaptationSet per language, and a track without a language field takes it from its audio track", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-1-"));
    let appIt: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const webmFixture = makeWebmStreamBytes(200);

      const multiLangInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              return {
                playability_status: { status: "OK" },
                basic_info: {
                  title: "Multi-Language Video",
                  duration: 120,
                  author: "Creator",
                  channel_id: "UC1234567890123456789012",
                },
                streaming_data: {
                  adaptive_formats: [
                    {
                      itag: 137,
                      mime_type: 'video/mp4; codecs="avc1.640028"',
                      width: 1920,
                      height: 1080,
                      fps: 30,
                      bitrate: 2000000,
                      content_length: mp4Bytes.byteLength,
                      init_range: { start: 0, end: 231 },
                      index_range: { start: 232, end: 303 },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=137&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                    },
                    {
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      language: "en-US",
                      audio_track: { id: "en-US.4", display_name: "English (US) original", audio_is_default: true },
                      content_length: webmFixture.bytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
                    },
                    {
                      itag: 249,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 50000,
                      language: "en-US",
                      audio_track: { id: "en-US.4", display_name: "English (US) original", audio_is_default: true },
                      content_length: webmFixture.bytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=249&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
                    },
                    {
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      audio_track: { id: "es.3", display_name: "Spanish", audio_is_default: false },
                      content_length: webmFixture.bytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
                    },
                  ],
                },
              };
            },
            async getInfo() {
              return { streaming_data: { adaptive_formats: [] }, basic_info: {}, watch_next_feed: [] };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const unusedYtDlp: YtDlpRunner = {
        async extractVideoInfo() { throw new Error("should not call yt-dlp"); },
        async downloadFormat() { throw new Error("unused"); },
      };

      appIt = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: unusedYtDlp,
        innertube: multiLangInnertube,
      });
      const itRes = await appIt.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang01"));
      expect(itRes.status).toBe(200);
      const itMpd = await itRes.text();
      const itAudioSets = [...itMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(itAudioSets.length).toBe(2);
      expect(itAudioSets[0]![1]).toContain('lang="en-US"');
      expect(itAudioSets[0]![2]).toContain("itag=251");
      expect(itAudioSets[0]![2]).toContain("itag=249");
      expect(itAudioSets[0]![2]).not.toContain("es.3");
      expect(itAudioSets[1]![1]).toContain('lang="es"');
      expect(itAudioSets[1]![2]).toContain("es.3");
      expect(itAudioSets[1]![2]).not.toContain("en-US");
      const itRepIds = [...itMpd.matchAll(/<Representation\s+id="([^"]+)"/g)].map((m) => m[1]!);
      // One video and three audio Representations, two of them itag 251.
      expect(itRepIds).toHaveLength(4);
      expect(new Set(itRepIds).size).toBe(itRepIds.length);
    } finally {
      appIt?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a yt-dlp manifest takes a missing audio language from xtags and byte ranges from the same-language InnerTube hint, and probes only the format without a hint", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-2-"));
    let appYt: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();

      const probedUrls: string[] = [];
      const deMp4Bytes = makeGlobalSidxMp4Bytes(200);
      const emptyInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    { itag: 137, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    { itag: 140, language: "en", init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    { itag: 140, audio_track: { id: "fr.3" }, init_range: { start: 0, end: 199 }, index_range: { start: 200, end: 271 } },
                  ],
                },
                basic_info: {},
                watch_next_feed: [],
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const multiLangYtDlp: YtDlpRunner = {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Multi-Language yt-dlp Video",
            duration: 120,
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
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
              {
                format_id: "140-0",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "en",
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
              {
                format_id: "140-1",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}&xtags=acont%3Ddubbed%3Alang%3Dfr`,
              },
              {
                format_id: "140-2",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-de.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}&xtags=acont%3Ddubbed%3Alang%3Dde`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      appYt = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: multiLangYtDlp,
        innertube: emptyInnertube,
        fetchRawFn: async (url) => {
          probedUrls.push(String(url));
          return new Response(deMp4Bytes, {
            status: 206,
            headers: { "Content-Range": `bytes 0-${deMp4Bytes.byteLength - 1}/${deMp4Bytes.byteLength}` },
          });
        },
      });
      const ytRes = await appYt.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang02"));
      expect(ytRes.status).toBe(200);
      const ytMpd = await ytRes.text();
      const ytAudioSets = [...ytMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(ytAudioSets.length).toBe(3);
      expect(ytAudioSets[0]![1]).toContain('lang="en"');
      expect(ytAudioSets[0]![2]).toContain("fid=140-0");
      expect(ytAudioSets[0]![2]).toContain('indexRange="232-303"');
      expect(ytAudioSets[0]![2]).not.toContain("fid=140-1");
      expect(ytAudioSets[1]![1]).toContain('lang="fr"');
      expect(ytAudioSets[1]![2]).toContain("fid=140-1");
      expect(ytAudioSets[1]![2]).toContain('indexRange="200-271"');
      expect(ytAudioSets[1]![2]).toContain('<Initialization range="0-199"/>');
      expect(ytAudioSets[1]![2]).not.toContain("fid=140-0");
      expect(ytAudioSets[2]![1]).toContain('lang="de"');
      expect(ytAudioSets[2]![2]).toContain("fid=140-2");
      expect(ytAudioSets[2]![2]).toContain('indexRange="152-195"');
      expect(ytAudioSets[2]![2]).toContain('<Initialization range="0-151"/>');
      expect(probedUrls.length).toBe(1);
      expect(probedUrls[0]).toContain("rr1---sn-de.googlevideo.com");
    } finally {
      appYt?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a yt-dlp manifest skips the range probe for same-language original and secondary tracks and for a DRC track whose InnerTube hint flags DRC only in xtags, and probes formats whose hints conflict or whose clen or lmt does not match", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-6-"));
    let appHintSafety: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();

      const hintProbedUrls: string[] = [];
      const probedMp4A = makeMp4StreamBytes(500); // init 0-231, index 232-303
      const probedMp4B = makeGlobalSidxMp4Bytes(200); // init 0-151, index 152-195
      const hintSafetyInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    { itag: 137, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    // Distinct same-language kinds (original vs secondary) get separate exact hint keys
                    { itag: 140, language: "en", audio_track: { id: "en.4" }, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    { itag: 140, language: "en", audio_track: { id: "en.6" }, init_range: { start: 0, end: 180 }, index_range: { start: 181, end: 250 } },
                    // Truly conflicting same-key hints (two Italian tracks with different offsets) -> discarded & probed
                    { itag: 140, language: "it", init_range: { start: 0, end: 220 }, index_range: { start: 221, end: 290 } },
                    { itag: 140, language: "it", init_range: { start: 0, end: 170 }, index_range: { start: 171, end: 240 } },
                    // Hint whose clen is only in URL query string (1000 bytes, mismatches 900-byte yt-dlp stream)
                    {
                      itag: 140,
                      audio_track: { id: "fr.3" },
                      init_range: { start: 0, end: 199 },
                      index_range: { start: 200, end: 271 },
                      url: "https://rr1---it.googlevideo.com/videoplayback?itag=140&clen=1000",
                    },
                    // Hint whose DRC flag is only in URL xtags (drc=1)
                    {
                      itag: 140,
                      language: "es",
                      init_range: { start: 0, end: 210 },
                      index_range: { start: 211, end: 280 },
                      url: "https://rr1---it.googlevideo.com/videoplayback?itag=140&xtags=acont%3Ddubbed%3Adrc%3D1%3Alang%3Des",
                    },
                    // Hint with last_modified_ms="0" + URL lmt=1, preceded by a revisionless duplicate,
                    // must preserve lmt=1 and reject an equal-length yt-dlp stream with lmt=2
                    {
                      itag: 140,
                      audio_track: { id: "pt.3" },
                      init_range: { start: 0, end: 199 },
                      index_range: { start: 200, end: 271 },
                      content_length: probedMp4B.byteLength,
                    },
                    {
                      itag: 140,
                      audio_track: { id: "pt.3" },
                      last_modified_ms: "0",
                      init_range: { start: 0, end: 199 },
                      index_range: { start: 200, end: 271 },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=140&clen=${probedMp4B.byteLength}&lmt=1`,
                    },
                  ],
                },
                basic_info: {},
                watch_next_feed: [],
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const hintSafetyYtDlp: YtDlpRunner = {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Hint Safety Video",
            duration: 120,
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
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
              {
                format_id: "140-en-orig",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "en",
                filesize: probedMp4A.byteLength,
                url: `https://rr1---sn-en-orig.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${probedMp4A.byteLength}&xtags=acont%3Doriginal%3Alang%3Den`,
              },
              {
                format_id: "140-en-sec",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "en",
                filesize: probedMp4A.byteLength,
                url: `https://rr1---sn-en-sec.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${probedMp4A.byteLength}&xtags=acont%3Dsecondary%3Alang%3Den`,
              },
              {
                format_id: "140-it",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "it",
                filesize: probedMp4B.byteLength,
                url: `https://rr1---sn-it.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${probedMp4B.byteLength}`,
              },
              {
                format_id: "140-fr-900",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "fr",
                filesize: 900,
                url: "https://rr1---sn-fr-900.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=900&xtags=acont%3Ddubbed%3Alang%3Dfr",
              },
              {
                format_id: "140-drc-es",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "es",
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-es-drc.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}&xtags=acont%3Ddubbed%3Adrc%3D1%3Alang%3Des`,
              },
              {
                format_id: "140-pt-lmt2",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "pt",
                filesize: probedMp4B.byteLength,
                url: `https://rr1---sn-pt-lmt2.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${probedMp4B.byteLength}&lmt=2&xtags=acont%3Ddubbed%3Alang%3Dpt`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      appHintSafety = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: hintSafetyYtDlp,
        innertube: hintSafetyInnertube,
        fetchRawFn: async (url) => {
          const u = String(url);
          hintProbedUrls.push(u);
          return new Response(probedMp4B, {
            status: 206,
            headers: { "Content-Range": `bytes 0-${probedMp4B.byteLength - 1}/${probedMp4B.byteLength}` },
          });
        },
      });
      const hsMpd = await (await appHintSafety.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang07"))).text();
      expect(hintProbedUrls.some((u) => u.includes("sn-en-orig"))).toBe(false);
      expect(hintProbedUrls.some((u) => u.includes("sn-en-sec"))).toBe(false);
      expect(hintProbedUrls.some((u) => u.includes("sn-it"))).toBe(true);
      expect(hintProbedUrls.some((u) => u.includes("sn-fr-900"))).toBe(true);
      expect(hintProbedUrls.some((u) => u.includes("sn-es-drc"))).toBe(false);
      expect(hintProbedUrls.some((u) => u.includes("sn-pt-lmt2"))).toBe(true);
      // The video Representation also carries 232-303, so each range is read per format.
      const fidRanges = [...hsMpd.matchAll(/fid=([^&<]+)[^<]*<\/BaseURL><SegmentBase indexRange="([^"]+)"/g)].map(
        (m) => [m[1]!, m[2]!] as const,
      );
      const indexRangeByFid = new Map(fidRanges);
      // One Representation per format, so a second one cannot hide behind the Map.
      expect(indexRangeByFid.size).toBe(fidRanges.length);
      expect(indexRangeByFid.get("140-en-orig")).toBe("232-303");
      expect(indexRangeByFid.get("140-en-sec")).toBe("181-250");
      expect(indexRangeByFid.get("140-drc-es")).toBe("211-280");
      // Every probe answers with the same file, whose index is at 152-195.
      expect(indexRangeByFid.get("140-it")).toBe("152-195");
      expect(indexRangeByFid.get("140-fr-900")).toBe("152-195");
      expect(indexRangeByFid.get("140-pt-lmt2")).toBe("152-195");
    } finally {
      appHintSafety?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
