import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";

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
});
