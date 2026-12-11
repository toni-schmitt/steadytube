import { describe, expect, test } from "bun:test";
import { deduplicateYtDlpFormats } from "../src/media/video-resolver.ts";
import { getYtDlpFormatApproxSize } from "../src/media/ytdlp-formats.ts";

describe("deduplicateYtDlpFormats", () => {
  test("deduplicateYtDlpFormats prefers VISIONOS client URLs and prevents default client overwrite", () => {
    const deduped1 = deduplicateYtDlpFormats([
      {
        format_id: "313",
        url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=313&c=VISIONOS",
      },
      {
        format_id: "313",
        url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=313&c=WEB",
      },
      {
        format_id: "251",
        url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=251&c=WEB",
      },
      {
        format_id: "251",
        url: "https://rr1---sn-test.googlevideo.com/videoplayback?itag=251&c=VISIONOS",
      },
    ]);

    expect(deduped1.length).toBe(2);
    expect(deduped1[0]!.url).toContain("c=VISIONOS");
    expect(deduped1[1]!.url).toContain("c=VISIONOS");
  });
});

describe("getYtDlpFormatApproxSize", () => {
  test("prefers the exact size, falls back to the approximate one, and counts a non-numeric approximate size as unknown", () => {
    expect(getYtDlpFormatApproxSize({ format_id: "137", filesize: 1000, filesize_approx: 900 })).toBe(1000);
    expect(getYtDlpFormatApproxSize({ format_id: "137", filesize_approx: 900 })).toBe(900);
    // yt-dlp's JSON is not validated; NaN here would disable the disk budget of the reservation it feeds
    expect(getYtDlpFormatApproxSize({ format_id: "137", filesize_approx: "N/A" as unknown as number })).toBe(0);
  });
});
