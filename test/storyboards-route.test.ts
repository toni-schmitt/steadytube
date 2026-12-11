import { describe, expect, test } from "bun:test";
import type { VideoResolver } from "../src/media/video-resolver.ts";
import { VideoRoutes } from "../src/routes/video.ts";

const origin = "http://127.0.0.1:8787";

function storyboardsFor(vtt: string) {
  const resolver = { getStoryboardVtt: () => vtt } as unknown as VideoResolver;
  return new VideoRoutes(resolver).handleStoryboards(
    "dQw4w9WgXcQ",
    new URL(`${origin}/api/v1/storyboards/dQw4w9WgXcQ?height=90`),
    origin,
  );
}

describe("GET /api/v1/storyboards/:id", () => {
  test("serves the empty placeholder of a video that is not resolved yet without caching", async () => {
    const res = await storyboardsFor("WEBVTT\n\n");

    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.text()).toBe("WEBVTT\n\n");
  });

  test("lets the client cache a track with cues", async () => {
    const vtt = `WEBVTT\n\n00:00:00.000 --> 00:00:02.000\n${origin}/ggpht/sb/abc/M0.jpg#xywh=0,0,160,90\n\n`;

    const res = await storyboardsFor(vtt);

    expect(res.headers.get("cache-control")).toBe("public, max-age=1800");
    expect(res.headers.get("content-type")).toBe("text/vtt; charset=utf-8");
    expect(await res.text()).toBe(vtt);
  });
});
