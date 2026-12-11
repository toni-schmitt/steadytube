import type { AppConfig } from "../../src/config.ts";
import type { AnonymousInnertubeProvider } from "../../src/innertube/client.ts";
import type { YtDlpRunner } from "../../src/media/ytdlp.ts";

export interface TestConfigOverrides {
  authEnabled?: boolean;
  firefoxProfile?: string;
  streamStallTimeoutMs?: number;
  ytDlpTimeoutMs?: number;
  enableBgutilPot?: boolean;
  maxCacheBytes?: number;
  binaries?: AppConfig["binaries"];
}

// The defaults are the values the playback tests were written against; suites written against
// other values pass them as overrides at their call sites.
export function makeTestConfig(cacheDir: string, overrides?: TestConfigOverrides): AppConfig {
  const authEnabled = overrides?.authEnabled ?? true;
  return {
    host: "127.0.0.1",
    port: 8787,
    allowRemoteBind: false,
    logLevel: "error",
    configPath: "/tmp/test-config.json",
    cacheDir,
    logDir: "/tmp/test-logs",
    // A copy, because tests replace binaries.ytDlp on the config they get.
    binaries: { ...(overrides?.binaries ?? { ytDlp: "yt-dlp", deno: "deno", ffmpeg: null }) },
    playback: {
      videoCacheTtlSec: 1800,
      ytDlpTimeoutMs: overrides?.ytDlpTimeoutMs ?? 10_000,
      streamStallTimeoutMs: overrides?.streamStallTimeoutMs ?? 500,
      bgutilPotUrl: "http://127.0.0.1:4416",
      enableBgutilPot: overrides?.enableBgutilPot ?? false,
      authFallback: {
        enabled: authEnabled,
        cookiesFromBrowser: "firefox",
        firefoxProfile: overrides?.firefoxProfile ?? (authEnabled ? "yt-fallback" : ""),
      },
      ephemeralBuffer: {
        enabled: true,
        maxCacheBytes: overrides?.maxCacheBytes ?? 50 * 1024 * 1024,
        ttlSeconds: 3600,
        maxFormatHeight: 1080,
      },
    },
    rss: {
      cacheTtlSec: 300,
      negativeCacheTtlSec: 60,
      maxConcurrentUpstream: 4,
    },
    thumbnails: {
      cacheTtlSec: 1800,
      maxEntries: 100,
      maxEntryBytes: 1024 * 1024,
    },
  };
}

// The router tests were written against a 5-second stall timeout.
export const ROUTER_CONFIG_OVERRIDES: TestConfigOverrides = { streamStallTimeoutMs: 5_000 };

// The values the yt-dlp runner tests were written against. The runner reads binaries, the
// playback timeouts, enableBgutilPot, bgutilPotUrl and authFallback, and no other config field.
export const YTDLP_CONFIG_OVERRIDES: TestConfigOverrides = {
  binaries: {
    ytDlp: "/opt/homebrew/bin/yt-dlp",
    deno: "/opt/homebrew/bin/deno",
    ffmpeg: "/usr/local/bin/ffmpeg",
  },
  ytDlpTimeoutMs: 25_000,
  streamStallTimeoutMs: 15_000,
  enableBgutilPot: true,
};

export interface MockInnertubeOptions {
  adaptiveFormats?: Array<{
    itag: number;
    init_range: { start: number; end: number };
    index_range: { start: number; end: number };
  }>;
  secondaryInfo?: unknown;
}

// By default getInfo returns one video format (itag 137) and no channel owner, as the playback
// tests expect. Every getInfo call returns fresh copies, so a caller that mutates the response
// cannot affect the next call.
export function makeMockInnertube(options?: MockInnertubeOptions): AnonymousInnertubeProvider {
  const fakeClient = {
    async getInfo() {
      return {
        streaming_data: {
          adaptive_formats: structuredClone(
            options?.adaptiveFormats ?? [
              {
                itag: 137,
                init_range: { start: 0, end: 231 },
                index_range: { start: 232, end: 303 },
              },
            ],
          ),
        },
        secondary_info: structuredClone(options?.secondaryInfo ?? null),
        basic_info: { category: "Education", is_family_safe: true },
        watch_next_feed: [],
        storyboards: null,
        captions: null,
      };
    },
    async getSearchSuggestions(q: string) {
      return [`${q} tutorial`, `${q} live`];
    },
    async search(q: string) {
      return {
        results: [
          {
            type: "Video",
            id: "dQw4w9WgXcQ",
            title: { text: `Result for ${q}` },
            author: { name: "Test Channel", id: "UC1234567890123456789012" },
            duration: { seconds: 212 },
            view_count: { text: "10K views" },
            published: { text: "2 days ago" },
          },
        ],
        has_continuation: false,
      };
    },
    async resolveURL() {
      return { payload: { browseId: "UC1234567890123456789012" } };
    },
  };
  return {
    async getClient() {
      return fakeClient as any;
    },
    reset() {},
  } as unknown as AnonymousInnertubeProvider;
}

export interface MembersOnlyInnertubeOptions {
  // The playability reason getBasicInfo gives. getInfo always gives MEMBERS_ONLY_REASON.
  basicInfoReason?: string;
  // Called with the client each getBasicInfo call names, or "default" when it names none.
  onBasicInfo?: (client: string) => void;
  // Fields getInfo returns next to its playability status, which they cannot replace.
  infoFields?: Record<string, unknown>;
}

const MEMBERS_ONLY_REASON = "Join this channel to get access to members-only content.";

// Both player calls answer UNPLAYABLE with a members-only reason, as YouTube does for a video only
// channel members may watch. Every getInfo call returns fresh copies of infoFields, so a caller
// that mutates the response cannot affect the next call.
export function makeMembersOnlyInnertube(options?: MembersOnlyInnertubeOptions): AnonymousInnertubeProvider {
  return {
    async getClient() {
      return {
        async getBasicInfo(_videoId: string, opts?: { client?: string }) {
          options?.onBasicInfo?.(opts?.client ?? "default");
          return {
            playability_status: { status: "UNPLAYABLE", reason: options?.basicInfoReason ?? MEMBERS_ONLY_REASON },
          };
        },
        async getInfo() {
          return {
            ...structuredClone(options?.infoFields ?? {}),
            playability_status: { status: "UNPLAYABLE", reason: MEMBERS_ONLY_REASON },
          };
        },
      };
    },
    reset() {},
  } as unknown as AnonymousInnertubeProvider;
}

// The getInfo response the router tests were written against: an audio format (itag 140) next to
// the video one, and a channel owner.
export const ROUTER_INNERTUBE_OPTIONS: MockInnertubeOptions = {
  adaptiveFormats: [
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
  secondaryInfo: {
    owner: {
      author: {
        thumbnails: [{ url: "https://yt3.ggpht.com/chan=s88", width: 88, height: 88 }],
      },
      subscriber_count: { text: "1.5M subscribers" },
    },
  },
};

// For an app whose test never reaches yt-dlp: any call fails the request that made it.
export const unusedYtDlp: YtDlpRunner = {
  async extractVideoInfo() { throw new Error("unused"); },
  async downloadFormat() { throw new Error("unused"); },
};

export interface BrowseInnertube {
  innertube: AnonymousInnertubeProvider;
  // Resolves once the first search's page-2 continuation starts. That continuation then waits
  // until rejectGen1Continuation is called.
  gen1ContinuationStarted: Promise<void>;
  rejectGen1Continuation: (err: Error) => void;
}

// Every video has two comment pages. Every search call starts a new generation g with two pages,
// whose videos are gen<g>_page1 and gen<g>_page2.
export function makeBrowseInnertube(): BrowseInnertube {
  const makeVid = (id: string, title: string) => ({
    type: "Video",
    id,
    title: { text: title },
    author: { name: "Author", id: "UC1111111111111111111111" },
    duration: { seconds: 60 },
    view_count: { text: "100 views" },
    published: { text: "1 day ago" },
  });

  let sGen = 0;
  let errGen1ContStarted!: () => void;
  const errGen1ContStartedP = new Promise<void>((r) => { errGen1ContStarted = r; });
  let rejectGen1Cont!: (err: Error) => void;

  const innertube = {
    async getClient() {
      return {
        async getComments(vid: string) {
          return {
            header: { count: "2" },
            contents: [
              {
                comment: {
                  comment_id: `c_${vid}_1`,
                  author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                  content: { text: `Comment on ${vid}` },
                  published_time: "1 day ago",
                  like_count: "1",
                },
                has_replies: false,
              },
            ],
            has_continuation: true,
            async getContinuation() {
              return {
                header: { count: "2" },
                contents: [
                  {
                    comment: {
                      comment_id: `c_${vid}_2`,
                      author: { name: "User", id: "UC1111111111111111111111", thumbnails: [] },
                      content: { text: `Page 2 on ${vid}` },
                      published_time: "1 day ago",
                      like_count: "2",
                    },
                    has_replies: false,
                  },
                ],
                has_continuation: false,
              };
            },
          };
        },
        async search() {
          const g = ++sGen;
          return {
            results: [makeVid(`gen${g}_page1`, `G${g} P1`)],
            has_continuation: true,
            async getContinuation() {
              if (g === 1) {
                errGen1ContStarted();
                await new Promise<void>((_, reject) => { rejectGen1Cont = reject; });
              }
              return {
                results: [makeVid(`gen${g}_page2`, `G${g} P2`)],
                has_continuation: false,
              };
            },
          };
        },
      };
    },
    reset() {},
  } as unknown as AnonymousInnertubeProvider;

  return {
    innertube,
    gen1ContinuationStarted: errGen1ContStartedP,
    rejectGen1Continuation: (err) => rejectGen1Cont(err),
  };
}
