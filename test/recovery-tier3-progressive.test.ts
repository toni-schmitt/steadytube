import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { StreamTargetRemote } from "../src/media/stream-target.ts";
import { type ProgressiveDownloadHandle, SizeMismatchError, type YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("Tier 3 progressive recovery", () => {
  test("a progressive download that fails with SizeMismatchError drops the cached record instead of restoring the remote target", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-size-mismatch-"));
    const mp4Bytes = makeMp4StreamBytes(600);
    let failDownload!: (err: Error) => void;
    const app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
      logger: noopLogger,
      innertube: makeMockInnertube(),
      // Every upstream read is refused, so the first playback request escalates to Tier 3
      fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      ytDlp: {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Progressive Size Mismatch",
            duration: 60,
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
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() {
          throw new Error("unused");
        },
        async startProgressiveDownload(videoId, sel, outPath, opts): Promise<ProgressiveDownloadHandle> {
          const stagingPath = `${outPath}.staging.mp4`;
          fs.writeFileSync(stagingPath, mp4Bytes);
          let status: "downloading" | "completed" | "failed" = "downloading";
          let error: Error | null = null;
          let rejectDone!: (err: Error) => void;
          const done = new Promise<{ filePath: string; size: number }>((_, reject) => {
            rejectDone = reject;
            failDownload = (err) => {
              status = "failed";
              error = err;
              reject(err);
            };
          });
          return {
            videoId,
            formatId: opts.cacheFormatId || sel,
            mimeType: opts.mimeType,
            expectedSize: opts.expectedSize,
            done,
            getReadablePath: () => stagingPath,
            getAvailableBytes: () => mp4Bytes.byteLength,
            getStatus: () => status,
            getError: () => error,
            touch: () => {},
            // Cancelling fails it too, as a real download does when the app stops.
            cancel: () => {
              status = "failed";
              rejectDone(new Error("cancelled"));
            },
            waitForBytes: () => Promise.resolve(),
          };
        },
      },
    });
    try {
      const videoRes = await app.fetch(
        new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"),
      );
      const url = ((await videoRes.json()) as any).adaptiveFormats[0].url as string;
      const playRes = await app.fetch(new Request(url, { headers: { Range: "bytes=0-49" } }));
      expect(playRes.status).toBe(206);
      await playRes.arrayBuffer();
      expect(app.resolver.getStreamTarget("abc123XYZ99", "137", 137)?.kind).toBe("progressive");

      failDownload(new SizeMismatchError("Tier 3 progressive download size mismatch"));
      // The resolver settles the failure in promise callbacks, which all run before this timer
      await new Promise((r) => setTimeout(r, 0));

      expect(app.resolver.getStreamTarget("abc123XYZ99", "137", 137)).toBeNull();
    } finally {
      app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a progressive download whose bytes do not match the expected DASH layout asks for fresh metadata instead of cooling down Tier 3", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-prog-layout-mismatch-"));
    const mp4Bytes = makeMp4StreamBytes(600);
    let progressiveStarts = 0;
    const app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
      logger: noopLogger,
      innertube: makeMockInnertube(),
      fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
      ytDlp: {
        async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
          return {
            id: videoId,
            title: "Progressive Layout Mismatch",
            duration: 60,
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
                url: `https://rr1---sn-test.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
              },
            ],
          };
        },
        async downloadFormat() {
          throw new Error("unused");
        },
        async startProgressiveDownload(videoId, sel, outPath, opts): Promise<ProgressiveDownloadHandle> {
          progressiveStarts++;
          // Same length as the expected stream, but no MP4 boxes where its index says they are
          const stagingPath = `${outPath}.staging.mp4`;
          fs.writeFileSync(stagingPath, new Uint8Array(mp4Bytes.byteLength));
          let status: "downloading" | "failed" = "downloading";
          // Runs until cancelled, and cancelling fails it, as a real download does when the app stops.
          let rejectDone!: (err: Error) => void;
          const done = new Promise<{ filePath: string; size: number }>((_, reject) => { rejectDone = reject; });
          return {
            videoId,
            formatId: opts.cacheFormatId || sel,
            mimeType: opts.mimeType,
            expectedSize: opts.expectedSize,
            done,
            getReadablePath: () => stagingPath,
            getAvailableBytes: () => mp4Bytes.byteLength,
            getStatus: () => status,
            getError: () => null,
            touch: () => {},
            cancel: () => {
              status = "failed";
              rejectDone(new Error("cancelled"));
            },
            waitForBytes: () => Promise.resolve(),
          };
        },
      },
    });
    try {
      const videoRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const url = ((await videoRes.json()) as any).adaptiveFormats[0].url as string;
      const playRes = await app.fetch(new Request(url, { headers: { Range: "bytes=0-49" } }));
      await playRes.arrayBuffer();

      expect(progressiveStarts).toBe(1);
      const remoteTarget = app.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(remoteTarget?.kind).toBe("remote");
      // A cooldown would block Tier 3 for this track although only the cached metadata is wrong
      expect((remoteTarget as StreamTargetRemote).tier3CooldownUntil).toBeUndefined();
      expect(app.resolver.getCached("abc123XYZ99")?.needsMetadataRefresh).toBe(true);
    } finally {
      app.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
