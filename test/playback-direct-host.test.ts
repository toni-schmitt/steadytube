import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { noopLogger } from "../src/logger.ts";
import { createApp } from "../src/server.ts";
import { makeMockInnertube, makeTestConfig } from "./helpers/app.ts";

const tmpDirs: string[] = [];
afterEach(() => {
  for (const dir of tmpDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

test("a ?host= request forwards only its range and identity encoding, and answers as tier 1 with a video/mp4 fallback type", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-direct-host-"));
  tmpDirs.push(tmpDir);
  const upstreamCalls: Array<{ url: string; headers: Record<string, string> }> = [];
  const app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), {
    logger: noopLogger,
    innertube: makeMockInnertube(),
    ytDlp: {
      async isBgutilAvailable() {
        return false;
      },
      async extractVideoInfo() {
        throw new Error("a ?host= request must not resolve the video");
      },
      async downloadFormat() {
        throw new Error("a ?host= request must not download");
      },
    },
    fetchRawFn: async (input, init) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((value, key) => {
        headers[key] = value;
      });
      upstreamCalls.push({ url: String(input), headers });
      return new Response(new Uint8Array(10), {
        status: 206,
        headers: { "Content-Range": "bytes 0-9/100", "Content-Length": "10" },
      });
    },
  });

  try {
    const res = await app.fetch(
      new Request("http://127.0.0.1:8787/videoplayback?host=rr1---sn.googlevideo.com&itag=137&local=true", {
        headers: { Range: "bytes=0-9", Cookie: "a=b" },
      }),
    );

    expect(res.status).toBe(206);
    expect(res.headers.get("Content-Type")).toBe("video/mp4");
    expect(res.headers.get("X-SteadyTube-Tier")).toBe("1");
    expect(res.headers.get("Content-Range")).toBe("bytes 0-9/100");
    expect((await res.arrayBuffer()).byteLength).toBe(10);
    expect(upstreamCalls).toEqual([
      {
        url: "https://rr1---sn.googlevideo.com/videoplayback?itag=137",
        headers: { "accept-encoding": "identity", range: "bytes=0-9" },
      },
    ]);
  } finally {
    app.stop();
  }
});
