import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { YtDlpRunner, YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes, makeWebmStreamBytes } from "./helpers/media-bytes.ts";

describe("DASH audio track order", () => {
  test("when yt-dlp lists a dub before the original, the original audio comes first with Role main and the dub follows with Role dub", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-4-"));
    let appDubFirst: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();

      const dubFirstYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Dub First Video",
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
                format_id: "140-fr",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "fr",
                language_preference: -1,
                format_note: "medium, French",
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}&xtags=acont%3Ddubbed%3Alang%3Dfr`,
              },
              {
                format_id: "140-en",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "en",
                language_preference: 10,
                format_note: "medium, English original (default)",
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}&xtags=acont%3Doriginal%3Alang%3Den`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      const dubFirstInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    { itag: 137, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    { itag: 140, language: "en", audio_track: { id: "en.4" }, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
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

      appDubFirst = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: dubFirstYtDlp,
        innertube: dubFirstInnertube,
      });
      const dubFirstMpd = await (await appDubFirst.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang05"))).text();
      const dubFirstAudioSets = [...dubFirstMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(dubFirstAudioSets.length).toBe(2);
      expect(dubFirstAudioSets[0]![1]).toContain('lang="en"');
      expect(dubFirstAudioSets[0]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>');
      expect(dubFirstAudioSets[0]![2]).toContain("fid=140-en");
      expect(dubFirstAudioSets[1]![1]).toContain('lang="fr"');
      expect(dubFirstAudioSets[1]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="dub"/>');
      expect(dubFirstAudioSets[1]![2]).toContain("fid=140-fr");
    } finally {
      appDubFirst?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when a dub is listed before an original marked only by is_original, the first audio AdaptationSet is English with Role main and the second French", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-8a-"));
    let appOrigOnly: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const webmFixture = makeWebmStreamBytes(200);

      const unusedYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo() { throw new Error("should not call yt-dlp"); },
        async downloadFormat() { throw new Error("unused"); },
      };

      const origOnlyInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              return {
                playability_status: { status: "OK" },
                basic_info: { title: "Parsed Original First", duration: 120, author: "Creator", channel_id: "UC1234567890123456789012" },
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
                      language: "fr",
                      is_dubbed: true,
                      content_length: webmFixture.bytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
                    },
                    {
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      language: "en",
                      is_original: true,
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

      appOrigOnly = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: unusedYtDlp,
        innertube: origOnlyInnertube,
      });
      const origOnlyMpd = await (await appOrigOnly.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang09"))).text();
      const origOnlySets = [...origOnlyMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(origOnlySets.length).toBe(2);
      expect(origOnlySets[0]![1]).toContain('lang="en"');
      expect(origOnlySets[0]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>');
      expect(origOnlySets[1]![1]).toContain('lang="fr"');
    } finally {
      appOrigOnly?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("without an original track, the first audio AdaptationSet is French, the language of the default-marked dub, with Role main, and the second Spanish", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-8b-"));
    let appDefaultDub: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const webmFixture = makeWebmStreamBytes(200);

      const unusedYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo() { throw new Error("should not call yt-dlp"); },
        async downloadFormat() { throw new Error("unused"); },
      };

      const defaultDubInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              return {
                playability_status: { status: "OK" },
                basic_info: { title: "Default Dub Fallback", duration: 120, author: "Creator", channel_id: "UC1234567890123456789012" },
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
                      language: "es",
                      is_dubbed: true,
                      audio_track: { id: "es.3", audio_is_default: false },
                      content_length: webmFixture.bytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
                    },
                    {
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      language: "fr",
                      is_dubbed: true,
                      audio_track: { id: "fr.3", audio_is_default: true },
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

      appDefaultDub = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: unusedYtDlp,
        innertube: defaultDubInnertube,
      });
      const defaultDubMpd = await (await appDefaultDub.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang10"))).text();
      const defaultDubSets = [...defaultDubMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(defaultDubSets.length).toBe(2);
      expect(defaultDubSets[0]![1]).toContain('lang="fr"');
      expect(defaultDubSets[0]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>');
      expect(defaultDubSets[1]![1]).toContain('lang="es"');
    } finally {
      appDefaultDub?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when an untagged inferred original is listed before an explicitly tagged English original, the first audio AdaptationSet is English with Role main, and the second has neither a language nor Role main", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-8c-"));
    let appExpOrig: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const webmFixture = makeWebmStreamBytes(200);

      const unusedYtDlp: YtDlpRunner = {
        async isBgutilAvailable() { return false; },
        async extractVideoInfo() { throw new Error("should not call yt-dlp"); },
        async downloadFormat() { throw new Error("unused"); },
      };

      const explicitOverInferredInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              return {
                playability_status: { status: "OK" },
                basic_info: { title: "Explicit Original First", duration: 120, author: "Creator", channel_id: "UC1234567890123456789012" },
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
                      is_original: true, // Inferred by youtubei.js for untagged stream
                      content_length: webmFixture.bytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
                    },
                    {
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      language: "en",
                      is_original: true,
                      audio_track: { id: "en.4", display_name: "English original", audio_is_default: true },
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

      appExpOrig = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: unusedYtDlp,
        innertube: explicitOverInferredInnertube,
      });
      const expOrigMpd = await (await appExpOrig.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang12"))).text();
      const expOrigSets = [...expOrigMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(expOrigSets.length).toBe(2);
      expect(expOrigSets[0]![1]).toContain('lang="en"');
      expect(expOrigSets[0]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>');
      expect(expOrigSets[1]![1]).not.toContain("lang=");
      expect(expOrigSets[1]![2]).not.toContain('value="main"');
    } finally {
      appExpOrig?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
