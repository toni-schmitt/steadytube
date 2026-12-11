import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { StreamTargetRemote } from "../src/media/stream-target.ts";
import { IdleCancelledError, type ProgressiveDownloadHandle, type YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeMp4StreamBytes } from "./helpers/media-bytes.ts";

describe("progressive download fallback", () => {
  test("a progressive download reused by a newer record restores that record's remote target when it fails", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-progressive-settle-"));
    let appC5: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let rejectProg!: (err: Error) => void;
      let progStarts = 0;
      appC5 = createApp(makeTestConfig(path.join(tmpDir, "c5"), { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        fetchRawFn: async () => new Response("Forbidden", { status: 403 }),
        ytDlp: {
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Progressive Multi-Binding",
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
          async downloadFormat() { throw new Error("unused"); },
          async startProgressiveDownload(videoId, sel, outPath, opts): Promise<ProgressiveDownloadHandle> {
            progStarts++;
            const tmpPath = `${outPath}.c5.tmp.mp4`;
            fs.writeFileSync(tmpPath, mp4Bytes);
            let status: "downloading" | "completed" | "failed" = "downloading";
            let rejectDone!: (err: Error) => void;
            const done = new Promise<{ filePath: string; size: number }>((_, reject) => {
              rejectDone = reject;
              rejectProg = (err) => {
                status = "failed";
                reject(err);
              };
            });
            return {
              videoId,
              formatId: opts.cacheFormatId || sel,
              mimeType: opts.mimeType,
              expectedSize: opts.expectedSize,
              done,
              getReadablePath: () => tmpPath,
              getAvailableBytes: () => mp4Bytes.byteLength,
              getStatus: () => status,
              getError: () => (status === "failed" ? new Error("idle") : null),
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

      const uC5 = ((await (await appC5.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url as string;
      const pRes1 = await appC5.fetch(new Request(uC5, { headers: { Range: "bytes=0-49" } }));
      expect(pRes1.status).toBe(206);
      expect(progStarts).toBe(1);

      // Invalidate cache & resolve fresh record gen 2 -> reuses the SAME active progressive handle!
      appC5.resolver.invalidateVideo("abc123XYZ99");
      await appC5.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const pRes2 = await appC5.fetch(new Request(uC5, { headers: { Range: "bytes=0-49" } }));
      expect(pRes2.status).toBe(206);
      expect(progStarts).toBe(1); // Reused!

      // Fail progressive handle with IdleCancelledError -> MUST restore gen 2's cache slot back to remote target!
      rejectProg(new IdleCancelledError("idle cancelled"));
      await new Promise((r) => setTimeout(r, 20));
      const slotAfterFail = appC5.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(slotAfterFail?.kind).toBe("remote");
      expect((slotAfterFail as StreamTargetRemote).tier3CooldownUntil).toBeUndefined();
    } finally {
      appC5?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("when a newer record's progressive download fails mid-wait, its own remote target is restored and the waiting request is served from it", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-progressive-fallback-"));
    let appR6: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let genCount = 0;
      let failProgNow!: () => void;
      let allowGen2Upstream = false;
      appR6 = createApp(makeTestConfig(path.join(tmpDir, "r6"), { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        fetchRawFn: async (input, init) => {
          if (allowGen2Upstream && input.toString().includes("gen2")) {
            const range = new Headers(init?.headers).get("range") || "bytes=0-49";
            const m = /^bytes=(\d+)-(\d+)$/.exec(range);
            const s = m ? Number(m[1]) : 0;
            const e = m ? Number(m[2]) : 49;
            const slice = mp4Bytes.slice(s, e + 1);
            return new Response(slice, {
              status: 206,
              headers: {
                "Content-Range": `bytes ${s}-${e}/${mp4Bytes.byteLength}`,
                "Content-Length": String(slice.byteLength),
              },
            });
          }
          return new Response("Forbidden", { status: 403 });
        },
        ytDlp: {
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            const g = ++genCount;
            return {
              id: videoId,
              title: `Gen ${g}`,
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
                  url: `https://rr1---gen${g}.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
          async startProgressiveDownload(videoId, sel, outPath, opts): Promise<ProgressiveDownloadHandle> {
            const tmpPath = `${outPath}.r6.tmp.mp4`;
            fs.writeFileSync(tmpPath, mp4Bytes.subarray(0, 350));
            let status: "downloading" | "completed" | "failed" = "downloading";
            const waiters: Array<() => void> = [];
            let rejectDone!: (err: Error) => void;
            const done = new Promise<{ filePath: string; size: number }>((_, reject) => {
              rejectDone = reject;
              failProgNow = () => {
                status = "failed";
                for (const w of waiters.splice(0)) w();
                reject(new Error("upstream dropped"));
              };
            });
            return {
              videoId,
              formatId: opts.cacheFormatId || sel,
              mimeType: opts.mimeType,
              expectedSize: opts.expectedSize,
              done,
              getReadablePath: () => tmpPath,
              getAvailableBytes: () => 350,
              getStatus: () => status,
              getError: () => (status === "failed" ? new Error("upstream dropped") : null),
              touch: () => {},
              // Cancelling fails it too, as a real download does when the app stops.
              cancel: () => {
                status = "failed";
                rejectDone(new Error("cancelled"));
              },
              waitForBytes(minBytes) {
                if (status !== "downloading" || 350 >= minBytes) return Promise.resolve();
                return new Promise<void>((resolve) => waiters.push(resolve));
              },
            };
          },
        },
      });
      const uG1 = ((await (await appR6.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url as string;
      expect((await appR6.fetch(new Request(uG1, { headers: { Range: "bytes=0-49" } }))).status).toBe(206);
      appR6.resolver.invalidateVideo("abc123XYZ99");
      const uG2 = ((await (await appR6.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url as string;
      expect((await appR6.fetch(new Request(uG2, { headers: { Range: "bytes=0-49" } }))).status).toBe(206);

      // Start a Gen 2 read waiting past available bytes (400..449), then fail progressive handle while Gen 2 upstream works!
      allowGen2Upstream = true;
      const midWaitReq = appR6.fetch(new Request(uG2, { headers: { Range: "bytes=400-449" } }));
      await new Promise((r) => setTimeout(r, 10));
      failProgNow();
      await new Promise((r) => setTimeout(r, 20));
      const slotG2 = appR6.resolver.getStreamTarget("abc123XYZ99", "137", 137);
      expect(slotG2?.kind).toBe("remote");
      // MUST restore Gen 2's URL (rr1---gen2), NEVER Gen 1's (rr1---gen1)!
      expect(slotG2?.kind === "remote" && slotG2.url.includes("rr1---gen2")).toBe(true);
      const midWaitRes = await midWaitReq;
      // Fell through to fallbackRemote (rr1---gen2) instead of returning 503!
      expect(midWaitRes.status).toBe(206);
    } finally {
      appR6?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a progressive download started by recovery falls back to the remote target when it fails mid-wait", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-recovered-progressive-"));
    let appProg8: ReturnType<typeof createApp> | undefined;
    try {
      const progMp4 = makeMp4StreamBytes(600);
      let failFirstUpstream8 = true;
      let failProg8!: () => void;
      let reachedWait!: () => void;
      const reachedWaitP = new Promise<void>((r) => { reachedWait = r; });
      appProg8 = createApp(makeTestConfig(path.join(tmpDir, "r6-prog8"), { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        fetchRawFn: async (_u, init) => {
          if (failFirstUpstream8) {
            failFirstUpstream8 = false;
            return new Response("Forbidden", { status: 403 });
          }
          const range = new Headers(init?.headers).get("range") || "bytes=400-449";
          const m = /^bytes=(\d+)-(\d+)$/.exec(range)!;
          const s = Number(m[1]);
          const e = Number(m[2]);
          const slice = progMp4.slice(s, e + 1);
          return new Response(slice, {
            status: 206,
            headers: { "Content-Range": `bytes ${s}-${e}/${progMp4.byteLength}`, "Content-Length": String(slice.byteLength) },
          });
        },
        ytDlp: {
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Recovered Prog Fallback",
              duration: 60,
              formats: [
                { format_id: "137", ext: "mp4", protocol: "https", container: "mp4_dash", vcodec: "avc1.640028", acodec: "none", width: 1920, height: 1080, fps: 30, filesize: progMp4.byteLength, url: `https://rr1---prog8.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${progMp4.byteLength}` },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
          async startProgressiveDownload(videoId, sel, outPath, opts): Promise<ProgressiveDownloadHandle> {
            const tmpPath = `${outPath}.p8.tmp.mp4`;
            fs.writeFileSync(tmpPath, progMp4.subarray(0, 350));
            let status: "downloading" | "completed" | "failed" = "downloading";
            const waiters: Array<() => void> = [];
            let rejectDone!: (err: Error) => void;
            const done = new Promise<{ filePath: string; size: number }>((_, reject) => {
              rejectDone = reject;
              failProg8 = () => {
                status = "failed";
                for (const w of waiters.splice(0)) w();
                reject(new Error("prog failed mid-wait"));
              };
            });
            return {
              videoId,
              formatId: opts.cacheFormatId || sel,
              mimeType: opts.mimeType,
              expectedSize: opts.expectedSize,
              done,
              getReadablePath: () => tmpPath,
              getAvailableBytes: () => 350,
              getStatus: () => status,
              getError: () => (status === "failed" ? new Error("prog failed mid-wait") : null),
              touch: () => {},
              // Cancelling fails it too, as a real download does when the app stops.
              cancel: () => {
                status = "failed";
                rejectDone(new Error("cancelled"));
              },
              waitForBytes(minBytes, signal) {
                if (status !== "downloading" || 350 >= minBytes) return Promise.resolve();
                // Only the playback request's wait carries its signal; the startup check waits without one.
                // Fail one tick later, so a request that answered without waiting has already settled.
                if (signal) setImmediate(reachedWait);
                return new Promise<void>((resolve) => waiters.push(resolve));
              },
            };
          },
        },
      });
      const v8Url = ((await (await appProg8.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/vidProg8111"))).json()) as any).adaptiveFormats[0].url as string;
      // First request hits 403 -> recovers to progressive handle (in recovered branch) -> waits past 350B -> prog fails -> falls through to fallbackRemote!
      const req8 = appProg8.fetch(new Request(v8Url, { headers: { Range: "bytes=400-449" } }));
      await reachedWaitP;
      failProg8();
      const res8 = await req8;
      expect(res8.status).toBe(206);
      expect((await res8.arrayBuffer()).byteLength).toBe(50);
    } finally {
      appProg8?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
