import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import type { StreamTarget } from "../src/media/video-resolver.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";
import { makeMp4StreamBytes, makeWebmStreamBytes } from "./helpers/media-bytes.ts";

describe("upstream requests", () => {
  test("forwards a request with If-Range upstream without its Range header", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-if-range-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const { state, deps } = makeFakeVideoSource();
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), deps);
      const { seenUpstreamRanges } = state;

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const vidJson = (await vidRes.json()) as any;
      const playUrl137 = vidJson.adaptiveFormats.find((f: any) => f.itag === "137").url as string;

      const ifRangeRes = await app.fetch(
        new Request(playUrl137, { headers: { Range: "bytes=0-99", "If-Range": '"v1"' } }),
      );
      expect(ifRangeRes.status).toBe(200);
      expect(seenUpstreamRanges[0]).toBeNull();
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("malformed or mismatched upstream 206 responses are never forwarded, and an unsatisfiable range gets 416 without an upstream request", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-upstream-framing-"));
    let appC4: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let upstreamMode: "missing-cr" | "wrong-interval" | "wildcard-total" | "bad-cl" | "ok" = "missing-cr";
      let upstreamCalls = 0;
      appC4 = createApp(makeTestConfig(path.join(tmpDir, "c4"), { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Framing Check",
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
        },
        fetchRawFn: async () => {
          upstreamCalls++;
          if (upstreamMode === "missing-cr") {
            return new Response(mp4Bytes.slice(0, 50), { status: 206, headers: { "Content-Length": "50" } });
          }
          if (upstreamMode === "wrong-interval") {
            return new Response(mp4Bytes.slice(10, 60), {
              status: 206,
              headers: { "Content-Range": `bytes 10-59/${mp4Bytes.byteLength}`, "Content-Length": "50" },
            });
          }
          if (upstreamMode === "wildcard-total") {
            return new Response(mp4Bytes.slice(0, 50), {
              status: 206,
              headers: { "Content-Range": "bytes 0-49/*", "Content-Length": "50" },
            });
          }
          if (upstreamMode === "bad-cl") {
            return new Response(mp4Bytes.slice(0, 50), {
              status: 206,
              headers: { "Content-Range": `bytes 0-49/${mp4Bytes.byteLength}`, "Content-Length": "40" },
            });
          }
          return new Response(mp4Bytes.slice(0, 50), {
            status: 206,
            headers: { "Content-Range": `bytes 0-49/${mp4Bytes.byteLength}`, "Content-Length": "50" },
          });
        },
      });
      appC4.config.playback.ephemeralBuffer.enabled = false;

      const uC4 = ((await (await appC4.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any).adaptiveFormats[0].url as string;

      // M7: Unsatisfiable range returns 416 immediately WITHOUT hitting upstream!
      const unsatRes = await appC4.fetch(
        new Request(uC4, { headers: { Range: `bytes=${mp4Bytes.byteLength + 100}-` } }),
      );
      expect(unsatRes.status).toBe(416);
      expect(unsatRes.headers.get("content-range")).toBe(`bytes */${mp4Bytes.byteLength}`);
      expect(unsatRes.headers.get("content-length")).toBe("0");
      expect(upstreamCalls).toBe(0);

      for (const mode of ["missing-cr", "wrong-interval", "wildcard-total", "bad-cl"] as const) {
        upstreamMode = mode;
        const badRes = await appC4.fetch(new Request(uC4, { headers: { Range: "bytes=0-49" } }));
        expect(badRes.status).not.toBe(206);
      }
      upstreamMode = "ok";
      const okC4 = await appC4.fetch(new Request(uC4, { headers: { Range: "bytes=0-49" } }));
      expect(okC4.status).toBe(206);
    } finally {
      appC4?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("a ranged HEAD is answered from the exact clen, gzip or unsolicited 206 responses are rejected (also through ?host=), an upstream 416 is answered without its body and leaves the target fresh, and a 400-digit range end is accepted", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-upstream-framing-r5-"));
    let appFraming: ReturnType<typeof createApp> | undefined;
    try {
      const mp4Bytes = makeMp4StreamBytes(600);

      let directMode: "gzip" | "unsolicited-206" | "416-with-body" | "ok" = "gzip";
      let upstreamHitCount = 0;
      appFraming = createApp(makeTestConfig(path.join(tmpDir, "framing"), { authEnabled: false }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Framing R5",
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
                  url: `https://rr1---sn.googlevideo.com/videoplayback?itag=137&dur=60&expire=1999999999&clen=${mp4Bytes.byteLength}`,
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
                  url: "https://rr1---unknownlen.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999",
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
        fetchRawFn: async () => {
          upstreamHitCount++;
          if (directMode === "gzip") {
            return new Response(mp4Bytes.slice(0, 50), {
              status: 206,
              headers: {
                "Content-Range": `bytes 0-49/${mp4Bytes.byteLength}`,
                "Content-Length": "50",
                "Content-Encoding": "gzip",
              },
            });
          }
          if (directMode === "unsolicited-206") {
            return new Response(mp4Bytes.slice(0, 50), {
              status: 206,
              headers: {
                "Content-Range": `bytes 0-49/${mp4Bytes.byteLength}`,
                "Content-Length": "50",
              },
            });
          }
          if (directMode === "416-with-body") {
            return new Response("<html>Requested Range Not Satisfiable</html>", {
              status: 416,
              headers: { "Content-Range": "bytes */500", "Content-Length": "42" },
            });
          }
          return new Response(mp4Bytes, {
            status: 206,
            headers: {
              "Content-Range": `bytes 0-${mp4Bytes.byteLength - 1}/${mp4Bytes.byteLength}`,
              "Content-Length": String(mp4Bytes.byteLength),
            },
          });
        },
      });
      appFraming.config.playback.ephemeralBuffer.enabled = false;
      const vFraming = (await (await appFraming.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"))).json()) as any;
      const url137 = vFraming.adaptiveFormats[0].url as string;
      const url18 = vFraming.formatStreams[0].url as string;

      // #14: Ranged HEAD hits exact-clen fast path with 0 upstream calls
      const rangedHead = await appFraming.fetch(
        new Request(url137, { method: "HEAD", headers: { Range: "bytes=0-49" } }),
      );
      expect(rangedHead.status).toBe(200);
      expect(rangedHead.headers.get("content-length")).toBe(String(mp4Bytes.byteLength));
      expect(upstreamHitCount).toBe(0);

      // #12: Content-Encoding: gzip on 206 is rejected
      directMode = "gzip";
      const gzipRes = await appFraming.fetch(new Request(url137, { headers: { Range: "bytes=0-49" } }));
      expect(gzipRes.status).not.toBe(206);

      // #12: Unsolicited 206 on multi-range (ignored Range) is rejected
      directMode = "unsolicited-206";
      const multiRes = await appFraming.fetch(
        new Request(url137, { headers: { Range: "bytes=0-10, 20-30" } }),
      );
      expect(multiRes.status).not.toBe(206);

      // #13: Upstream 416 with HTML error body returns clean empty 416 (Content-Length: 0) and does NOT mark target stale!
      directMode = "416-with-body";
      const r416 = await appFraming.fetch(new Request(url18, { headers: { Range: "bytes=1000-2000" } }));
      expect(r416.status).toBe(416);
      expect(r416.headers.get("content-length")).toBe("0");
      expect(r416.headers.get("content-range")).toBe("bytes */500");
      expect((await r416.arrayBuffer()).byteLength).toBe(0);
      const t18 = appFraming.resolver.getStreamTarget("abc123XYZ99", "18", 18);
      expect(t18?.kind === "remote" && !t18.stale).toBe(true);

      // #15: Unknown-length huge rawEnd (400 digits) is NOT treated as unsatisfiable!
      directMode = "ok";
      const hugeEndRes = await appFraming.fetch(
        new Request(url18, { headers: { Range: `bytes=0-${"9".repeat(400)}` } }),
      );
      expect(hugeEndRes.status).toBe(206);

      // GLM Minor 1: Direct ?host= proxy rejects gzip 206 and unsolicited 206
      directMode = "gzip";
      const directGzip = await appFraming.fetch(
        new Request("http://127.0.0.1:8787/videoplayback?host=rr1---sn.googlevideo.com&itag=137", {
          headers: { Range: "bytes=0-49" },
        }),
      );
      expect(directGzip.status).toBe(502);

      directMode = "unsolicited-206";
      const directUnsolicited = await appFraming.fetch(
        new Request("http://127.0.0.1:8787/videoplayback?host=rr1---sn.googlevideo.com&itag=137"),
      );
      expect(directUnsolicited.status).toBe(502);
    } finally {
      appFraming?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("an unsolicited or malformed upstream 416 is not forwarded, a ranged HEAD on a stale target gets 200 from Tier 2 without the format's inherited range header, and a legacy itag-251 WebM entry whose cached metadata has no MIME type is served as audio/webm", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-416-head-legacy-webm-"));
    let appMisc: ReturnType<typeof createApp> | undefined;
    try {
      const webmFixture = makeWebmStreamBytes(180);

      let mode11: "unsolicited-416" | "malformed-416" | "head-ok" = "unsolicited-416";
      const seenRanges13: Array<string | null> = [];
      appMisc = createApp(makeTestConfig(path.join(tmpDir, "r6-misc11"), { authEnabled: true }), {
        logger: noopLogger,
        innertube: makeMockInnertube(),
        ytDlp: {
          async isBgutilAvailable() { return false; },
          async extractVideoInfo(videoId, { useAuth }): Promise<YtDlpVideoInfo> {
            return {
              id: videoId,
              title: "Misc R6",
              duration: 60,
              formats: [
                {
                  format_id: "18",
                  ext: "mp4",
                  protocol: "https",
                  vcodec: "avc1.42001E",
                  acodec: "mp4a.40.2",
                  width: 640,
                  height: 360,
                  fps: 30,
                  url: `https://rr1---${useAuth ? "t2-misc" : "t1-misc"}.googlevideo.com/videoplayback?itag=18&dur=60&expire=1999999999`,
                  http_headers: { range: "bytes=0-1", "if-range": '"injected"', "User-Agent": "CustomUA" },
                },
              ],
            };
          },
          async downloadFormat() { throw new Error("unused"); },
        },
        fetchRawFn: async (_u, init) => {
          const hdrs = new Headers(init?.headers);
          seenRanges13.push(hdrs.get("range"));
          if (mode11 === "unsolicited-416") {
            return new Response(null, { status: 416, headers: { "Content-Range": "bytes */100" } });
          }
          if (mode11 === "malformed-416") {
            return new Response(null, { status: 416, headers: { "Content-Range": "bytes 0-9/100" } });
          }
          return new Response(null, { status: 200, headers: { "Content-Length": "500" } });
        },
      });
      appMisc.config.playback.ephemeralBuffer.enabled = false;
      const vMiscUrl = ((await (await appMisc.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/vidMiscR611"))).json()) as any).formatStreams[0].url as string;

      // #11a: Unsolicited 416 (no outbound Range) is rejected (not forwarded as 416)
      mode11 = "unsolicited-416";
      const unsol416 = await appMisc.fetch(new Request(vMiscUrl));
      expect(unsol416.status).not.toBe(416);

      // #11b: 416 with partial Content-Range (`bytes 0-9/100` instead of `bytes */100`) is rejected
      mode11 = "malformed-416";
      const bad416 = await appMisc.fetch(new Request(vMiscUrl, { headers: { Range: "bytes=500-600" } }));
      expect(bad416.status).not.toBe(416);

      // #12 & #13: Ranged HEAD on stale target recovers cleanly AND strips inherited lowercase `range` header!
      mode11 = "head-ok";
      seenRanges13.length = 0;
      const tMisc = appMisc.resolver.getStreamTarget("vidMiscR611", "18", 18) as Extract<StreamTarget, { kind: "remote" }>;
      tMisc.stale = true;
      const rangedHeadRec = await appMisc.fetch(
        new Request(vMiscUrl, { method: "HEAD", headers: { Range: "bytes=999999999-999999999" } }),
      );
      expect(rangedHeadRec.status).toBe(200);
      expect(rangedHeadRec.headers.get("x-steadytube-tier")).toBe("2");
      expect(seenRanges13[0]).toBeNull(); // Inherited lowercase range was stripped!

      // #16: Cache-miss disk shortcut upgrades legacy audio itag 251 .webm without sidecar mimeType to audio/webm
      const legacyPath = appMisc.ephemeralStore.getPathFor("vidWebmDisk", "legacy-a", "webm");
      fs.writeFileSync(legacyPath, webmFixture.bytes);
      const legacyEntry = appMisc.ephemeralStore.register("vidWebmDisk", "legacy-a", legacyPath, "video/webm");
      // Simulate pre-sidecar legacy entry whose metadata lacks mimeType
      legacyEntry.meta = { formatId: "legacy-a" };
      const diskAudioRes = await appMisc.fetch(
        new Request(
          `http://127.0.0.1:8787/videoplayback?v=vidWebmDisk&fid=legacy-a&itag=251&clen=${webmFixture.bytes.byteLength}`,
          { headers: { Range: "bytes=0-31" } },
        ),
      );
      expect(diskAudioRes.status).toBe(206);
      expect(diskAudioRes.headers.get("content-type")).toBe("audio/webm");
    } finally {
      appMisc?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
