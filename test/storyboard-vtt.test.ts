import { describe, expect, test } from "bun:test";
import { buildStoryboardWebVtt } from "../src/innertube/mappers.ts";

describe("storyboard WebVTT builder", () => {
  test("buildStoryboardWebVtt generates WebVTT cues with rewritten IPv4 proxy URLs", () => {
    const vtt = buildStoryboardWebVtt(
      [
        {
          template_url: "https://i.ytimg.com/sb/abc/storyboard3_L2/M$M.jpg?sqp=1",
          thumbnail_width: 160,
          thumbnail_height: 90,
          thumbnail_count: 3,
          interval: 2000,
          columns: 2,
          rows: 2,
        },
      ],
      6,
      90,
      "http://127.0.0.1:8787",
    );

    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).toContain("00:00:00.000 --> 00:00:02.000");
    expect(vtt).toContain("http://127.0.0.1:8787/ggpht/sb/abc/storyboard3_L2/M0.jpg?sqp=1#xywh=0,0,160,90");
    expect(vtt).toContain("#xywh=160,0,160,90");
    expect(vtt).toContain("#xywh=0,90,160,90");
  });
});
