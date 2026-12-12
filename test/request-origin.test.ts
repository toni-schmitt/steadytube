import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AppConfig } from "../src/config.ts";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig, ROUTER_CONFIG_OVERRIDES } from "./helpers/app.ts";
describe("request origin rebinding", () => {
  test("rebinds cached and in-flight resolved video URLs to each caller's request origin", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-origin-vid-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      let extractCalls = 0;
      let releaseExtract!: () => void;
      const extractGate = new Promise<void>((resolve) => {
        releaseExtract = resolve;
      });
      let extractStarted!: () => void;
      const extractStartedP = new Promise<void>((resolve) => {
        extractStarted = resolve;
      });

      const innertubeWithRecs = {
        async getClient() {
          return {
            async getInfo() {
              return {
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
                secondary_info: {
                  owner: {
                    author: {
                      thumbnails: [{ url: "https://yt3.ggpht.com/chan=s88", width: 88, height: 88 }],
                    },
                    subscriber_count: { text: "10K subscribers" },
                  },
                },
                watch_next_feed: [
                  {
                    type: "Video",
                    id: "recVid12345",
                    title: { text: "Recommended Video" },
                    author: { name: "Rec Channel", id: "UC1234567890123456789012" },
                    duration: { seconds: 90 },
                    view_count: { text: "500 views" },
                    published: { text: "2 days ago" },
                  },
                ],
                storyboards: { boards: [] },
                captions: { caption_tracks: [] },
              };
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      app = createApp(makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }), {
        logger: noopLogger,
        innertube: innertubeWithRecs,
        ytDlp: {
          async extractVideoInfo(videoId) {
            extractCalls++;
            extractStarted();
            await extractGate;
            return {
              id: videoId,
              title: "Origin Rebind Test",
              duration: 120,
              channel: "Origin Channel",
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
                  tbr: 2000,
                  filesize: 10000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=137&dur=120&expire=1999999999&clen=10000",
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "https",
                  container: "m4a_dash",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  tbr: 128,
                  filesize: 2000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=140&dur=120&expire=1999999999&clen=2000",
                },
                {
                  format_id: "18",
                  ext: "mp4",
                  protocol: "https",
                  vcodec: "avc1.42001E",
                  acodec: "mp4a.40.2",
                  width: 640,
                  height: 360,
                  fps: 30,
                  tbr: 500,
                  filesize: 5000,
                  url: "https://rr1---origin.googlevideo.com/videoplayback?itag=18&dur=120&expire=1999999999&clen=5000",
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const assertAllUrlsMatchOrigin = (payload: any, expectedOrigin: string) => {
        expect(payload.dashUrl).toBe(`${expectedOrigin}/api/manifest/dash/id/origVid1234`);
        expect(payload.videoThumbnails.length).toBe(5);
        expect(payload.videoThumbnails.every((t: any) => t.url.startsWith(`${expectedOrigin}/vi/`))).toBe(true);
        expect(payload.authorThumbnails.length).toBe(4);
        expect(payload.authorThumbnails.every((t: any) => t.url.startsWith(`${expectedOrigin}/ggpht/`))).toBe(true);
        expect(payload.adaptiveFormats.length).toBe(2);
        expect(payload.adaptiveFormats.every((f: any) => f.url.startsWith(`${expectedOrigin}/videoplayback?`))).toBe(true);
        expect(payload.formatStreams.length).toBe(1);
        expect(payload.formatStreams.every((f: any) => f.url.startsWith(`${expectedOrigin}/videoplayback?`))).toBe(true);
        expect(payload.recommendedVideos.length).toBe(1);
        expect(payload.recommendedVideos[0].videoThumbnails.length).toBe(5);
        expect(
          payload.recommendedVideos[0].videoThumbnails.every((t: any) =>
            t.url.startsWith(`${expectedOrigin}/vi/`),
          ),
        ).toBe(true);
        expect(payload.recommendedVideos[0].published).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
        expect(payload.recommendedVideos[0].publishedText).toBe("2 days ago");
      };

      // Concurrent in-flight callers from two origins share ONE upstream extraction yet each gets its own origin
      const reqA = app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/origVid1234"));
      await extractStartedP;
      const reqB = app.fetch(new Request("http://localhost:9090/api/v1/videos/origVid1234"));
      releaseExtract();

      const [resA, resB] = await Promise.all([reqA, reqB]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);
      expect(extractCalls).toBe(1);

      const jsonA = (await resA.json()) as any;
      const jsonB = (await resB.json()) as any;
      assertAllUrlsMatchOrigin(jsonA, "http://127.0.0.1:8787");
      assertAllUrlsMatchOrigin(jsonB, "http://localhost:9090");

      // Subsequent cache hits under a third host/port rebind both JSON and DASH MPD without re-extracting
      const resC = await app.fetch(new Request("http://[::1]:8787/api/v1/videos/origVid1234"));
      expect(resC.status).toBe(200);
      assertAllUrlsMatchOrigin(await resC.json(), "http://[::1]:8787");

      const dashC = await app.fetch(new Request("http://[::1]:8787/api/manifest/dash/id/origVid1234"));
      expect(dashC.status).toBe(200);
      const dashXml = await dashC.text();
      expect(dashXml).toContain("<BaseURL>http://[::1]:8787/videoplayback?");
      expect(dashXml).not.toContain("127.0.0.1");
      expect(dashXml).not.toContain("localhost");
      expect(extractCalls).toBe(1);

      // Re-reading from the original origin still returns the original origin cleanly
      const resA2 = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/origVid1234"));
      expect(resA2.status).toBe(200);
      assertAllUrlsMatchOrigin(await resA2.json(), "http://127.0.0.1:8787");
      expect(extractCalls).toBe(1);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("isolates cached video, search, channel search, and playlist origins across callers when allowRemoteBind is enabled", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-poison-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const makeVideoNode = (id: string, title: string) => ({
        type: "Video",
        id,
        title: { text: title },
        author: { name: "Test Channel", id: "UC1234567890123456789012" },
        duration: { seconds: 60 },
        view_count: { text: "1K views" },
        published: { text: "1 day ago" },
      });

      const makeChannelNode = (id: string) => ({
        type: "Channel",
        id,
        author: {
          name: "Found Channel",
          id,
          thumbnails: [{ url: "https://yt3.ggpht.com/ch_avatar=s88", width: 88, height: 88 }],
        },
        subscriber_count: { text: "10K subscribers" },
        video_count: { text: "50 videos" },
        description_snippet: { text: "Channel bio" },
      });

      const makePlaylistNode = (id: string) => ({
        type: "Playlist",
        id,
        title: { text: "Found Playlist" },
        author: { name: "List Owner", id: "UC1234567890123456789012" },
        thumbnails: [{ url: "https://i.ytimg.com/vi/plThumb0001/hqdefault.jpg" }],
        video_count: { text: "2 videos" },
        first_videos: [
          {
            id: "plPrev00001",
            title: { text: "Preview Video" },
            duration: { seconds: 45 },
          },
        ],
      });

      const makeSearchPage = (pageNum: number): any => ({
        results:
          pageNum === 1
            ? [
                makeVideoNode("srchVid0001", "Search Video 1"),
                makeChannelNode("UC9999999999999999999999"),
                makePlaylistNode("PLsearch0001"),
              ]
            : [makeVideoNode(`srchVid000${pageNum}`, `Search Video ${pageNum}`)],
        has_continuation: pageNum < 2,
        async getContinuation() {
          return makeSearchPage(pageNum + 1);
        },
      });

      const makeChannelSearchFeed = (pageNum: number): any => ({
        videos: [makeVideoNode(`chSrch000${pageNum}`, `Channel Search ${pageNum}`)],
        has_continuation: pageNum < 2,
        async getContinuation() {
          return makeChannelSearchFeed(pageNum + 1);
        },
      });

      const makePlaylistFeed = (batchNum: number): any => ({
        info: {
          title: { text: "LAN Playlist" },
          author: {
            name: { text: "Playlist Author" },
            id: "UC1234567890123456789012",
            thumbnails: [{ url: "https://yt3.ggpht.com/pl_author=s88", width: 88, height: 88 }],
          },
          total_items: "105 videos",
        },
        items: Array.from({ length: batchNum === 1 ? 100 : 5 }, (_, i) =>
          makeVideoNode(`plItem_${batchNum}_${i}`, `Item ${batchNum}-${i}`),
        ),
        has_continuation: batchNum < 2,
        async getContinuation() {
          return makePlaylistFeed(batchNum + 1);
        },
      });

      const fakeInnertube = {
        async getClient() {
          return {
            async getInfo() {
              return {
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
                secondary_info: {
                  owner: {
                    author: {
                      thumbnails: [{ url: "https://yt3.ggpht.com/vid_author=s88", width: 88, height: 88 }],
                    },
                  },
                },
                watch_next_feed: [makeVideoNode("recLan00001", "LAN Rec")],
                storyboards: { boards: [] },
                captions: { caption_tracks: [] },
              };
            },
            async search() {
              return makeSearchPage(1);
            },
            async getChannel() {
              return {
                metadata: { title: "Chan", external_id: "UC1234567890123456789012" },
                async search() {
                  return makeChannelSearchFeed(1);
                },
              };
            },
            async getPlaylist() {
              return makePlaylistFeed(1);
            },
          };
        },
        reset() {},
      } as unknown as AnonymousInnertubeProvider;

      const remoteConfig: AppConfig = {
        ...makeTestConfig(tmpDir, { ...ROUTER_CONFIG_OVERRIDES, authEnabled: false }),
        host: "0.0.0.0",
        allowRemoteBind: true,
      };
      app = createApp(remoteConfig, {
        logger: noopLogger,
        innertube: fakeInnertube,
        ytDlp: {
          async extractVideoInfo(videoId) {
            return {
              id: videoId,
              title: "LAN Video",
              duration: 90,
              channel: "LAN Creator",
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
                  tbr: 2000,
                  filesize: 10000,
                  url: "https://rr1---lan.googlevideo.com/videoplayback?itag=137&dur=90&expire=1999999999&clen=10000",
                },
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "https",
                  container: "m4a_dash",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  tbr: 128,
                  filesize: 2000,
                  url: "https://rr1---lan.googlevideo.com/videoplayback?itag=140&dur=90&expire=1999999999&clen=2000",
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
      });

      const evilOrigin = "http://evil.example:9999";
      const lanOrigin = "http://192.168.1.10:8787";

      // 1) Video & DASH manifest: attacker primes cache with forged Host, victim must only see lanOrigin
      const evilVid = await app.fetch(new Request(`${evilOrigin}/api/v1/videos/lanVid12345`));
      expect(evilVid.status).toBe(200);

      const lanVid = await app.fetch(new Request(`${lanOrigin}/api/v1/videos/lanVid12345`));
      expect(lanVid.status).toBe(200);
      const lanVidText = await lanVid.text();
      expect(lanVidText).not.toContain("evil.example");
      expect(lanVidText).not.toContain("steadytube.invalid");
      const lanVidJson = JSON.parse(lanVidText) as any;
      expect(lanVidJson.dashUrl).toBe(`${lanOrigin}/api/manifest/dash/id/lanVid12345`);
      expect(lanVidJson.adaptiveFormats.every((f: any) => f.url.startsWith(`${lanOrigin}/videoplayback?`))).toBe(true);
      expect(lanVidJson.authorThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/ggpht/`))).toBe(true);
      expect(lanVidJson.recommendedVideos[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      const lanDash = await app.fetch(new Request(`${lanOrigin}/api/manifest/dash/id/lanVid12345`));
      expect(lanDash.status).toBe(200);
      const lanDashXml = await lanDash.text();
      expect(lanDashXml).not.toContain("evil.example");
      expect(lanDashXml).toContain(`<BaseURL>${lanOrigin}/videoplayback?`);

      // Edge case: forged origin matching an upstream YouTube image host must not skip /ggpht rewriting
      const spoofImageOriginVid = await app.fetch(
        new Request("https://yt3.ggpht.com/api/v1/videos/lanVid22222"),
      );
      expect(spoofImageOriginVid.status).toBe(200);
      const lanVid2 = await (await app.fetch(new Request(`${lanOrigin}/api/v1/videos/lanVid22222`))).json() as any;
      expect(lanVid2.authorThumbnails[0].url).toStartWith(`${lanOrigin}/ggpht/`);

      // 2) Search: attacker primes page 1 & page 2 with forged Host, victim reads page 2 (and concurrent page 1)
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/search?q=cats&page=1`))).status).toBe(200);
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/search?q=cats&page=2`))).status).toBe(200);

      const lanSearchP2Res = await app.fetch(new Request(`${lanOrigin}/api/v1/search?q=cats&page=2`));
      expect(lanSearchP2Res.status).toBe(200);
      const lanSearchP2Text = await lanSearchP2Res.text();
      expect(lanSearchP2Text).not.toContain("evil.example");
      expect(lanSearchP2Text).not.toContain("steadytube.invalid");
      const lanSearchP2 = JSON.parse(lanSearchP2Text) as any[];
      expect(lanSearchP2[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      const [evilConcurrentP1, lanConcurrentP1] = await Promise.all([
        app.fetch(new Request(`${evilOrigin}/api/v1/search?q=concurrent&page=1`)),
        app.fetch(new Request(`${lanOrigin}/api/v1/search?q=concurrent&page=1`)),
      ]);
      expect(evilConcurrentP1.status).toBe(200);
      expect(lanConcurrentP1.status).toBe(200);
      const lanConcText = await lanConcurrentP1.text();
      expect(lanConcText).not.toContain("evil.example");
      const lanConcItems = JSON.parse(lanConcText) as any[];
      expect(lanConcItems[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);
      expect(lanConcItems[1].authorThumbnails[0].url).toStartWith(`${lanOrigin}/ggpht/`);
      expect(lanConcItems[2].playlistThumbnail).toStartWith(`${lanOrigin}/ggpht/`);
      expect(lanConcItems[2].videos[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      // 3) Channel search: attacker primes page 1 & page 2, victim reads page 2
      expect(
        (await app.fetch(new Request(`${evilOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=1`))).status,
      ).toBe(200);
      expect(
        (await app.fetch(new Request(`${evilOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=2`))).status,
      ).toBe(200);
      const lanChSearchRes = await app.fetch(
        new Request(`${lanOrigin}/api/v1/channels/UC1234567890123456789012/search?q=cats&page=2`),
      );
      expect(lanChSearchRes.status).toBe(200);
      const lanChSearchText = await lanChSearchRes.text();
      expect(lanChSearchText).not.toContain("evil.example");
      expect(JSON.parse(lanChSearchText)[0].videoThumbnails[0].url).toStartWith(`${lanOrigin}/vi/`);

      // 4) Playlist: attacker primes index=50 & index=150, victim reads cached slice (index=51), page 2 (index=150), and past-end (index=6000)
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/playlists/PLpoison123?index=50`))).status).toBe(200);
      expect((await app.fetch(new Request(`${evilOrigin}/api/v1/playlists/PLpoison123?index=150`))).status).toBe(200);

      for (const [idx, expectedCount] of [
        [51, 100],
        [150, 5],
        [6000, 0],
      ] as const) {
        const res = await app.fetch(new Request(`${lanOrigin}/api/v1/playlists/PLpoison123?index=${idx}`));
        expect(res.status).toBe(200);
        const text = await res.text();
        expect(text).not.toContain("evil.example");
        expect(text).not.toContain("steadytube.invalid");
        const json = JSON.parse(text) as any;
        expect(json.videos.length).toBe(expectedCount);
        expect(json.authorThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/ggpht/`))).toBe(true);
        for (const v of json.videos) {
          expect(v.videoThumbnails.every((t: any) => t.url.startsWith(`${lanOrigin}/vi/`))).toBe(true);
        }
      }
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
