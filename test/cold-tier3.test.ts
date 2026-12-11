import { describe, expect, test } from "bun:test";
import { selectColdTier3Formats } from "../src/media/video-resolver.ts";

describe("cold Tier 3 format selection", () => {
  test("selectColdTier3Formats picks 1080p avc1 video and non-DRC AAC audio", () => {
    const selected = selectColdTier3Formats(
      [
        { format_id: "134", ext: "mp4", vcodec: "avc1.4d401e", acodec: "none", height: 360, fps: 30, tbr: 400 },
        { format_id: "399", ext: "mp4", vcodec: "av01.0.08M.08", acodec: "none", height: 1080, fps: 60, tbr: 2800 },
        { format_id: "137", ext: "mp4", vcodec: "avc1.640028", acodec: "none", height: 1080, fps: 30, tbr: 2200 },
        { format_id: "138", ext: "mp4", vcodec: "avc1.640032", acodec: "none", height: 2160, fps: 30, tbr: 9000 },
        { format_id: "140-drc", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 130, format_note: "medium, DRC" },
        { format_id: "140", ext: "m4a", vcodec: "none", acodec: "mp4a.40.2", abr: 128 },
      ],
      1080,
    );
    expect(selected.video?.format_id).toBe("137");
    expect(selected.audio?.format_id).toBe("140");
  });
});
