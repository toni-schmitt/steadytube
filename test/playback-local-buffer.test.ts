import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";

describe("local buffer reuse", () => {
  test("reuses a matching local WebM buffer registered as video/webm and serves it as audio/webm", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-local-webm-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const { state, webmFixture, deps } = makeFakeVideoSource();
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), deps);

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const vidJson = (await vidRes.json()) as any;
      const playUrl251 = vidJson.adaptiveFormats.find((f: any) => f.itag === "251").url as string;

      const audioPath = app.ephemeralStore.getPathFor("abc123XYZ99", "251", "webm");
      fs.writeFileSync(audioPath, webmFixture.bytes);
      // Simulate startup scan registering audio .webm as video/webm
      app.ephemeralStore.register("abc123XYZ99", "251", audioPath, "video/webm");
      state.failUpstream = true;
      const audioRes = await app.fetch(
        new Request(playUrl251, { headers: { Range: "bytes=0-99" } }),
      );
      expect(audioRes.status).toBe(206);
      expect(audioRes.headers.get("content-type")).toBe("audio/webm");
      expect(audioRes.headers.get("x-steadytube-tier")).toBe("3-buffer");
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
