import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/server.ts";
import { makeTestConfig } from "./helpers/app.ts";
import { makeFakeVideoSource } from "./helpers/fake-video-source.ts";

describe("shutdown", () => {
  test("stop() cancels a progressive download that has not delivered its first byte, and the request gets 503", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-stop-startup-"));
    let app: ReturnType<typeof createApp> | undefined;
    try {
      const { state, webmFixture, deps } = makeFakeVideoSource();
      app = createApp(makeTestConfig(tmpDir, { authEnabled: false }), deps);

      const vidRes = await app.fetch(new Request("http://127.0.0.1:8787/api/v1/videos/abc123XYZ99"));
      const vidJson = (await vidRes.json()) as any;
      const playUrl137 = vidJson.adaptiveFormats.find((f: any) => f.itag === "137").url as string;
      const playUrl251 = vidJson.adaptiveFormats.find((f: any) => f.itag === "251").url as string;

      // An upstream 403 sends the request to a progressive Tier 3 download. The cache already
      // holds a buffered copy of another format, the WebM audio, which recovery has to pass over.
      // It is set up as in the local-buffer test: registered as video/webm, then served once,
      // which corrects its MIME type to audio/webm.
      state.failUpstream = true;
      const audioPath = app.ephemeralStore.getPathFor("abc123XYZ99", "251", "webm");
      fs.writeFileSync(audioPath, webmFixture.bytes);
      app.ephemeralStore.register("abc123XYZ99", "251", audioPath, "video/webm");
      await app.fetch(new Request(playUrl251, { headers: { Range: "bytes=0-99" } }));

      const startupDone = new Promise<void>((resolve) => {
        state.releaseStartup = resolve;
      });
      const pendingRes = app.fetch(
        new Request(playUrl137, { headers: { Range: "bytes=0-99" } }),
      );
      await new Promise((r) => setTimeout(r, 20));
      app.stop();
      await startupDone;
      const resAfterStop = await pendingRes;
      expect(state.startupCancelCalled).toBe(true);
      expect(resAfterStop.status).toBe(503);
    } finally {
      app?.stop();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
