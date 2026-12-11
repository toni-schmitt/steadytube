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

describe("DASH audio track variants", () => {
  test("an InnerTube manifest with descriptive, Stable Volume and Voice Boost variants has four audio AdaptationSets carrying the description and enhanced-audio-intelligibility Roles and the Stable Volume and Voice Boost labels", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-3a-"));
    let appVarIt: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const webmFixture = makeWebmStreamBytes(200);

      const unusedYtDlp: YtDlpRunner = {
        async extractVideoInfo() { throw new Error("should not call yt-dlp"); },
        async downloadFormat() { throw new Error("unused"); },
      };

      const variantInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              return {
                playability_status: { status: "OK" },
                basic_info: { title: "Audio Variants", duration: 120, author: "Creator", channel_id: "UC1234567890123456789012" },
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
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      language: "en-US",
                      is_descriptive: true,
                      audio_track: { id: "en-US.2", display_name: "English (US) descriptive", audio_is_default: false },
                      content_length: webmFixture.bytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
                    },
                    {
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      language: "en-US",
                      is_drc: true,
                      audio_track: { id: "en-US.4", display_name: "English (US) original", audio_is_default: true },
                      content_length: webmFixture.bytes.byteLength,
                      init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                      index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
                      url: `https://rr1---it.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
                    },
                    {
                      itag: 251,
                      mime_type: 'audio/webm; codecs="opus"',
                      bitrate: 128000,
                      language: "en-US",
                      is_vb: true,
                      audio_track: { id: "en-US.4", display_name: "English (US) original", audio_is_default: true },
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

      appVarIt = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: unusedYtDlp,
        innertube: variantInnertube,
      });
      const varItMpd = await (await appVarIt.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang03"))).text();
      const varItAudioSets = [...varItMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(varItAudioSets.length).toBe(4);
      expect(varItAudioSets[1]![1]).toContain('lang="en-US"');
      expect(varItAudioSets[1]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="description"/>');
      expect(varItAudioSets[2]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="enhanced-audio-intelligibility"/>');
      expect(varItAudioSets[2]![2]).toContain("<Label>English (US) original (Stable Volume)</Label>");
      expect(varItAudioSets[3]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="enhanced-audio-intelligibility"/>');
      expect(varItAudioSets[3]![2]).toContain("<Label>English (US) original (Voice Boost)</Label>");
    } finally {
      appVarIt?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a yt-dlp audio format whose language has a -desc suffix appears in a second AdaptationSet tagged en-US, not en-US-desc, with Role description", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-3b-"));
    let appDescYt: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();

      const descYtDlpInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
                streaming_data: {
                  adaptive_formats: [
                    { itag: 137, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    { itag: 140, language: "en-US", audio_track: { id: "en-US.4" }, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                    { itag: 140, language: "en-US", is_descriptive: true, audio_track: { id: "en-US.2" }, init_range: { start: 0, end: 180 }, index_range: { start: 181, end: 250 } },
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

      const descYtDlp: YtDlpRunner = {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Descriptive yt-dlp Video",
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
                language: "en-US",
                language_preference: 10,
                format_note: "medium, English (US) original (default)",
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
                language: "en-US-desc",
                // Only the -desc suffix marks this format as descriptive.
                format_note: "medium, English (US)",
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      appDescYt = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: descYtDlp,
        innertube: descYtDlpInnertube,
        // A format that misses its range hint is probed. Answer locally, with a layout (index
        // 152-195) that no hint carries, so a lost hint shows in the ranges.
        fetchRawFn: async () => new Response(makeGlobalSidxMp4Bytes(), { status: 200 }),
      });
      const descMpd = await (await appDescYt.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang04"))).text();
      const descAudioSets = [...descMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(descAudioSets.length).toBe(2);
      expect(descAudioSets[0]![1]).toContain('lang="en-US"');
      expect(descAudioSets[0]![2]).toContain("fid=140-0");
      expect(descAudioSets[0]![2]).toContain('indexRange="232-303"');
      expect(descAudioSets[1]![1]).toContain('lang="en-US"');
      expect(descAudioSets[1]![1]).not.toContain("en-US-desc");
      expect(descAudioSets[1]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="description"/>');
      expect(descAudioSets[1]![2]).toContain("fid=140-1");
      expect(descAudioSets[1]![2]).toContain('indexRange="181-250"');
    } finally {
      appDescYt?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("in a yt-dlp manifest, a manual and an automatic French dub appear in two French AdaptationSets with Role dub, the first without the automatic dub, and only the automatic dub is probed for its byte ranges", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-7-"));
    let appDubKinds: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();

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
      const probedMp4B = makeGlobalSidxMp4Bytes(200); // init 0-151, index 152-195

      const dubKindsYtDlp: YtDlpRunner = {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Manual vs Auto Dub",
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
                format_id: "140-fr-man",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "fr",
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-fr-man.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}&xtags=acont%3Ddubbed%3Alang%3Dfr`,
              },
              {
                format_id: "140-fr-auto",
                ext: "m4a",
                protocol: "https",
                container: "m4a_dash",
                vcodec: "none",
                acodec: "mp4a.40.2",
                tbr: 128,
                language: "fr",
                filesize: mp4Bytes.byteLength,
                url: `https://rr1---sn-fr-auto.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=${mp4Bytes.byteLength}&xtags=acont%3Ddubbed-auto%3Alang%3Dfr`,
              },
            ],
          };
        },
        async downloadFormat() { throw new Error("unused"); },
      };

      const dubKindsProbedUrls: string[] = [];
      appDubKinds = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: dubKindsYtDlp,
        innertube: emptyInnertube,
        fetchRawFn: async (url) => {
          dubKindsProbedUrls.push(String(url));
          return new Response(probedMp4B, {
            status: 206,
            headers: { "Content-Range": `bytes 0-${probedMp4B.byteLength - 1}/${probedMp4B.byteLength}` },
          });
        },
      });
      const dkMpd = await (await appDubKinds.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang08"))).text();
      const dkAudioSets = [...dkMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(dkAudioSets.length).toBe(2);
      expect(dkAudioSets[0]![1]).toContain('lang="fr"');
      expect(dkAudioSets[0]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="dub"/>');
      expect(dkAudioSets[0]![2]).toContain("fid=140-fr-man");
      expect(dkAudioSets[0]![2]).toContain('indexRange="200-271"');
      expect(dkAudioSets[0]![2]).not.toContain("fid=140-fr-auto");
      expect(dkAudioSets[1]![1]).toContain('lang="fr"');
      expect(dkAudioSets[1]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="dub"/>');
      expect(dkAudioSets[1]![2]).toContain("fid=140-fr-auto");
      expect(dkAudioSets[1]![2]).toContain('indexRange="152-195"');
      expect(dubKindsProbedUrls.length).toBe(1);
      expect(dubKindsProbedUrls[0]).toContain("sn-fr-auto");
    } finally {
      appDubKinds?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("with a default-marked French dub and an untagged inferred original, the first audio AdaptationSet is French with Role main, the second has no language, and the others carry the Stable Volume, auto-dubbed Stable Volume and auto-dubbed French labels", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-dash-lang-11-"));
    let appEdgeLabels: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes();
      const webmFixture = makeWebmStreamBytes(200);

      const unusedYtDlp: YtDlpRunner = {
        async extractVideoInfo() { throw new Error("should not call yt-dlp"); },
        async downloadFormat() { throw new Error("unused"); },
      };

      const edgeLabelsInnertube = {
        async getClient() {
          return {
            async getBasicInfo() {
              return {
                playability_status: { status: "OK" },
                basic_info: { title: "Default Dub and Auto-Dub DRC", duration: 120, author: "Creator", channel_id: "UC1234567890123456789012" },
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
                      is_original: true, // Untagged inferred original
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
                      audio_track: { id: "fr.3", display_name: "French", audio_is_default: true },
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
                      is_drc: true,
                      audio_track: { id: "fr.3", display_name: "French", audio_is_default: true },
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
                      is_auto_dubbed: true,
                      is_drc: true,
                      audio_track: { id: "fr.10", display_name: "French", audio_is_default: false },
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
                      is_auto_dubbed: true,
                      audio_track: { id: "fr.10", display_name: "French (Auto-dubbed)", audio_is_default: false },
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

      appEdgeLabels = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        ytDlp: unusedYtDlp,
        innertube: edgeLabelsInnertube,
      });
      const elMpd = await (await appEdgeLabels.fetch(new Request("http://127.0.0.1:8787/api/manifest/dash/id/multiLang14"))).text();
      const elSets = [...elMpd.matchAll(/<AdaptationSet\b([^>]*mimeType="audio\/[^"]*"[^>]*)>([\s\S]*?)<\/AdaptationSet>/g)];
      expect(elSets.length).toBe(5);
      expect(elSets[0]![1]).toContain('lang="fr"');
      expect(elSets[0]![2]).toContain('<Role schemeIdUri="urn:mpeg:dash:role:2011" value="main"/>');
      expect(elSets[1]![1]).not.toContain("lang=");
      expect(elSets[2]![2]).toContain("<Label>French (Stable Volume)</Label>");
      expect(elSets[3]![2]).toContain("<Label>French (Auto-dubbed, Stable Volume)</Label>");
      expect(elSets[4]![2]).toContain("<Label>French (Auto-dubbed)</Label>");
    } finally {
      appEdgeLabels?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
