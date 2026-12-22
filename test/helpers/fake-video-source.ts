import type { AnonymousInnertubeProvider } from "../../src/innertube/client.ts";
import { noopLogger } from "../../src/logger.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner, YtDlpVideoInfo } from "../../src/media/ytdlp.ts";
import { makeMp4StreamBytes, makeWebmStreamBytes } from "./media-bytes.ts";

export interface FakeVideoSourceState {
  videoExpireSec: number;
  /** The Range header of every upstream request, null where none was sent. */
  seenUpstreamRanges: Array<string | null>;
  /** When true, every upstream request gets 403, so playback falls through to a Tier 3 download. */
  failUpstream: boolean;
  /** Set once the progressive download is cancelled. */
  startupCancelCalled: boolean;
  /** Called when the progressive download is cancelled. */
  releaseStartup?: () => void;
}

// One video (abc123XYZ99) with an MP4 video format (137) and a WebM audio format (251). InnerTube
// reports their DASH ranges, yt-dlp their URLs, and the upstream serves the MP4 bytes. A
// progressive download never delivers a byte; it only ends when it is cancelled.
export function makeFakeVideoSource() {
  const state: FakeVideoSourceState = {
    videoExpireSec: 1_999_999_999,
    seenUpstreamRanges: [],
    failUpstream: false,
    startupCancelCalled: false,
  };

  const mp4Bytes = makeMp4StreamBytes(800);
  const webmFixture = makeWebmStreamBytes(400);

  const mockYtDlp: YtDlpRunner = {
    async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
      return {
        id: videoId,
        title: "Edge Cases",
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
            url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=120&expire=${state.videoExpireSec}&clen=${mp4Bytes.byteLength}`,
          },
          {
            format_id: "251",
            ext: "webm",
            protocol: "https",
            container: "webm_dash",
            vcodec: "none",
            acodec: "opus",
            tbr: 128,
            filesize: webmFixture.bytes.byteLength,
            url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=251&dur=120&expire=1999999999&clen=${webmFixture.bytes.byteLength}`,
          },
        ],
      };
    },
    async downloadFormat() {
      throw new Error("unused");
    },
    async startProgressiveDownload(videoId, formatSelector, outputPath, opts): Promise<ProgressiveDownloadHandle> {
      let rejectWait!: (err: Error) => void;
      const waitPromise = new Promise<void>((_, reject) => {
        rejectWait = reject;
      });
      return {
        videoId,
        formatId: opts.cacheFormatId || formatSelector,
        mimeType: opts.mimeType,
        expectedSize: opts.expectedSize,
        done: waitPromise.then(() => ({ filePath: outputPath, size: 0 })),
        getReadablePath: () => outputPath,
        getAvailableBytes: () => 0,
        getStatus: () => (state.startupCancelCalled ? "failed" : "downloading"),
        getError: () => (state.startupCancelCalled ? new Error("cancelled") : null),
        touch: () => {},
        cancel: (reason) => {
          state.startupCancelCalled = true;
          rejectWait(new Error(reason || "cancelled"));
          state.releaseStartup?.();
        },
        waitForBytes: () => waitPromise,
      };
    },
  };

  const fakeInnertube = {
    async getClient() {
      return {
        async getInfo() {
          return {
            streaming_data: {
              adaptive_formats: [
                { itag: 137, init_range: { start: 0, end: 231 }, index_range: { start: 232, end: 303 } },
                {
                  itag: 251,
                  init_range: { start: webmFixture.initStart, end: webmFixture.initEnd },
                  index_range: { start: webmFixture.indexStart, end: webmFixture.indexEnd },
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

  const mockFetchRaw = async (_input: string | URL | Request, init?: RequestInit) => {
    const hdrs = new Headers(init?.headers);
    state.seenUpstreamRanges.push(hdrs.get("range"));
    if (state.failUpstream) return new Response("Forbidden", { status: 403 });
    return new Response(mp4Bytes, {
      status: 200,
      headers: { "Content-Type": "video/mp4", "Content-Length": String(mp4Bytes.byteLength) },
    });
  };

  return {
    state,
    webmFixture,
    deps: { logger: noopLogger, ytDlp: mockYtDlp, innertube: fakeInnertube, fetchRawFn: mockFetchRaw },
  };
}
