import { describe, expect, test } from "bun:test";
import { deduplicateYtDlpFormats } from "../src/media/video-resolver.ts";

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
