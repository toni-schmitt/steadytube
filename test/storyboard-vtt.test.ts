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

  const origin = "http://127.0.0.1:8787";
  const board = (overrides: Partial<Parameters<typeof buildStoryboardWebVtt>[0][number]> = {}) => ({
    template_url: "https://i.ytimg.com/sb/abc/storyboard3_L2/M$M.jpg",
    thumbnail_width: 160,
    thumbnail_height: 90,
    thumbnail_count: 3,
    interval: 0,
    columns: 2,
    rows: 2,
    ...overrides,
  });
  const cueTimes = (vtt: string) => [...vtt.matchAll(/^(\S+) --> (\S+)$/gm)].map((m) => [m[1]!, m[2]!]);

  test("without an interval, spreads the thumbnails over the whole duration", () => {
    expect(cueTimes(buildStoryboardWebVtt([board()], 6, 90, origin))).toEqual([
      ["00:00:00.000", "00:00:02.000"],
      ["00:00:02.000", "00:00:04.000"],
      ["00:00:04.000", "00:00:06.000"],
    ]);
  });

  test("writes only valid WebVTT timestamps", () => {
    const vtt = buildStoryboardWebVtt([board({ thumbnail_count: 100, columns: 10, rows: 10 })], 599.9996, 90, origin);
    const stamps = cueTimes(vtt).flat();

    expect(stamps).toHaveLength(200);
    for (const stamp of stamps) expect(stamp).toMatch(/^\d{2}:[0-5]\d:[0-5]\d\.\d{3}$/);
    expect(stamps.at(-1)).toBe("00:10:00.000");
  });

  test("skips an unusable board that is closest to the requested height", () => {
    const vtt = buildStoryboardWebVtt(
      [board({ thumbnail_count: 0 }), board({ thumbnail_height: 45, template_url: "https://i.ytimg.com/sb/abc/L1/M$M.jpg" })],
      6,
      90,
      origin,
    );

    expect(cueTimes(vtt)).toHaveLength(3);
    expect(vtt).toContain(`${origin}/ggpht/sb/abc/L1/M0.jpg#xywh=0,0,160,45`);
  });
});
