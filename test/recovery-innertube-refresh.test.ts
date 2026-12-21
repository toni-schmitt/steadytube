import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { AnonymousInnertubeProvider } from "../src/innertube/client.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

const MP4_BYTES = makeMp4StreamBytes(800);
const CLEN = MP4_BYTES.byteLength;

function streamUrl(host: string, itag: number): string {
  return `https://${host}.googlevideo.com/videoplayback?itag=${itag}&dur=60&expire=1999999999&clen=${CLEN}`;
}

// A fast InnerTube answer with one video and one audio format, both served from `host`.
function fastInnertubeInfo(host: string) {
  return {
    playability_status: { status: "OK" },
    basic_info: { title: "Fast InnerTube Refresh", duration: 60 },
    streaming_data: {
      adaptive_formats: [
        {
          itag: 137,
          url: streamUrl(host, 137),
          mime_type: 'video/mp4; codecs="avc1.640028"',
          width: 1920,
          height: 1080,
          fps: 30,
          bitrate: 2_000_000,
          content_length: CLEN,
          init_range: { start: 0, end: 231 },
          index_range: { start: 232, end: 303 },
        },
        {
          itag: 140,
          url: streamUrl(host, 140),
          mime_type: 'audio/mp4; codecs="mp4a.40.2"',
          bitrate: 128_000,
          content_length: CLEN,
          init_range: { start: 0, end: 231 },
          index_range: { start: 232, end: 303 },
        },
      ],
    },
  };
}

interface FastInnertubeState {
  refreshInfo: unknown;
  refreshed: boolean;
  // Metadata lookups (getInfo) made after `refreshed` was set.
  refreshGetInfoCalls: number;
  // The InnerTube clients asked for basic info after `refreshed` was set.
  refreshBasicInfoClients: string[];
}

// The first resolution sees `initialInfo`; every later getBasicInfo call sees `refreshInfo`.
function makeFastInnertube(state: FastInnertubeState): AnonymousInnertubeProvider {
  const initialInfo = fastInnertubeInfo("rr1---old");
  return {
    async getClient() {
      return {
        async getBasicInfo(_videoId: string, opts?: { client?: string }) {
          if (state.refreshed) state.refreshBasicInfoClients.push(opts?.client ?? "");
          return state.refreshed ? state.refreshInfo : initialInfo;
        },
        async getInfo() {
          if (state.refreshed) state.refreshGetInfoCalls++;
          return { streaming_data: { adaptive_formats: [] }, basic_info: {}, watch_next_feed: [] };
        },
      };
    },
    discardClient() {},
  } as unknown as AnonymousInnertubeProvider;
}

// The original host refuses every read; any other host serves the requested byte range.
async function fetchRawRefusingOldHost(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  if (input.toString().includes("rr1---old")) {
    return new Response("Forbidden", { status: 403 });
  }
  const rangeHeader = new Headers(init?.headers).get("range") || "bytes=0-16383";
  const m = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader)!;
  const start = Number(m[1]);
  const end = Math.min(Number(m[2]), CLEN - 1);
  return new Response(MP4_BYTES.subarray(start, end + 1), {
    status: 206,
    headers: {
      "Content-Type": "video/mp4",
      "Content-Range": `bytes ${start}-${end}/${CLEN}`,
      "Content-Length": String(end - start + 1),
    },
  });
}

function ageCachedTarget(app: ReturnType<typeof createApp>, videoId: string, formatId: string): void {
  const cached = app.resolver.getCached(videoId)!;
  cached.resolvedAt = Date.now() - 30_000;
  const target = cached.targetsByFid.get(formatId);
  if (target?.kind === "remote") target.resolvedAt = Date.now() - 30_000;
}

describe("Mid-playback recovery of an aged InnerTube target", () => {
  test("when the fast InnerTube refresh finds nothing, recovery runs anonymous yt-dlp and the metadata lookup once each and serves the audio-only answer with 206", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-fast-refresh-miss-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const state: FastInnertubeState = {
        refreshInfo: { playability_status: { status: "ERROR" }, streaming_data: {} },
        refreshed: false,
        refreshGetInfoCalls: 0,
        refreshBasicInfoClients: [],
      };
      const extractCalls: boolean[] = [];
      let downloadCalls = 0;

      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeFastInnertube(state),
        ytDlp: {
          async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
            extractCalls.push(useAuth);
            return {
              id: videoId,
              title: "Fast InnerTube Refresh",
              duration: 60,
              formats: [
                {
                  format_id: "140",
                  ext: "m4a",
                  protocol: "https",
                  container: "m4a_dash",
                  vcodec: "none",
                  acodec: "mp4a.40.2",
                  abr: 128,
                  tbr: 128,
                  filesize: CLEN,
                  url: streamUrl("rr2---new", 140),
                },
              ],
            };
          },
          async downloadFormat() {
            downloadCalls++;
            throw new Error("recovery should not reach Tier 3");
          },
        },
        fetchRawFn: fetchRawRefusingOldHost,
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/fastMiss001"));
      expect(vidRes.status).toBe(200);
      const audioUrl = ((await vidRes.json()) as any).adaptiveFormats.find((f: any) => f.itag === "140").url as string;
      ageCachedTarget(app, "fastMiss001", "140");

      state.refreshed = true;
      const segRes = await app.fetch(new Request(audioUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(206);
      // Only the fast refresh asks the VISIONOS client, and it runs only for a target older than 20 s.
      expect(state.refreshBasicInfoClients).toContain("VISIONOS");
      expect(extractCalls).toEqual([false]);
      expect(state.refreshGetInfoCalls).toBe(1);
      expect(downloadCalls).toBe(0);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when the fast InnerTube refresh returns the same format at a new URL, recovery serves it with 206 without yt-dlp or a metadata lookup", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-fast-refresh-hit-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const state: FastInnertubeState = {
        refreshInfo: fastInnertubeInfo("rr2---new"),
        refreshed: false,
        refreshGetInfoCalls: 0,
        refreshBasicInfoClients: [],
      };
      let extractCalls = 0;

      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeFastInnertube(state),
        ytDlp: {
          async extractVideoInfo() {
            extractCalls++;
            throw new Error("recovery should not need yt-dlp");
          },
          async downloadFormat() {
            throw new Error("recovery should not reach Tier 3");
          },
        },
        fetchRawFn: fetchRawRefusingOldHost,
      });

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/fastHit0001"));
      expect(vidRes.status).toBe(200);
      const videoUrl = ((await vidRes.json()) as any).adaptiveFormats.find((f: any) => f.itag === "137").url as string;
      ageCachedTarget(app, "fastHit0001", "137");

      state.refreshed = true;
      const segRes = await app.fetch(new Request(videoUrl, { headers: { Range: "bytes=0-99" } }));
      expect(segRes.status).toBe(206);
      expect(extractCalls).toBe(0);
      expect(state.refreshGetInfoCalls).toBe(0);
      const recovered = app.resolver.getStreamTarget("fastHit0001", "137", 137);
      expect(recovered?.kind === "remote" && recovered.url).toBe(streamUrl("rr2---new", 137));
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
