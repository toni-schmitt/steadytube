import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeFileRangeSha256,
  hasValidGlobalMp4Sidx,
  probeLocalFileDashRanges,
  probeMp4TrackMetadata,
  sha256Hex,
} from "../src/media/container-probe.ts";

const ffmpegBin =
  Bun.which("ffmpeg") ||
  (fs.existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : null);

// Fails the test with ffmpeg's stderr when a call exits non-zero, so the assertions never run
// against a file that ffmpeg did not write.
function runFfmpeg(ffmpeg: string, args: string[]): void {
  const proc = Bun.spawnSync([ffmpeg, "-y", ...args]);
  if (proc.exitCode !== 0) {
    throw new Error(`ffmpeg ${args.join(" ")} exited with ${proc.exitCode}:\n${proc.stderr.toString()}`);
  }
}

describe("container-probe on files remuxed by a real ffmpeg", () => {
  test.skipIf(!ffmpegBin)("hasValidGlobalMp4Sidx rejects an ffmpeg +dash remux without global_sidx and accepts one with it, whose ranges, track metadata and range digest probe correctly", () => {
    if (!ffmpegBin) throw new Error("test.skipIf skips this test when ffmpeg is missing");
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-ffmpeg-sidx-"));
    try {
      const srcMp4 = path.join(tmpDir, "src.mp4");
      const badRemux = path.join(tmpDir, "bad-remux.mp4");
      const goodRemux = path.join(tmpDir, "good-remux.mp4");

      runFfmpeg(ffmpegBin, [
        "-f",
        "lavfi",
        "-i",
        "testsrc=duration=2.5:size=160x90:rate=10",
        "-g",
        "10",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        srcMp4,
      ]);
      runFfmpeg(ffmpegBin, [
        "-i",
        srcMp4,
        "-c",
        "copy",
        "-movflags",
        "+dash+frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        badRemux,
      ]);
      runFfmpeg(ffmpegBin, [
        "-i",
        srcMp4,
        "-c",
        "copy",
        "-movflags",
        "+dash+global_sidx+frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        goodRemux,
      ]);
      // hasValidGlobalMp4Sidx is false for a missing or empty file as well.
      expect(fs.statSync(badRemux).size).toBeGreaterThan(0);
      expect(hasValidGlobalMp4Sidx(badRemux)).toBe(false);
      expect(hasValidGlobalMp4Sidx(goodRemux)).toBe(true);
      const probedRanges = probeLocalFileDashRanges(goodRemux, "video/mp4");
      expect(probedRanges).not.toBeNull();
      const probedMeta = probeMp4TrackMetadata(goodRemux);
      expect(probedMeta).not.toBeNull();
      expect(probedMeta!.codec).toMatch(/^avc1\./);
      expect(probedMeta!.width).toBe(160);
      expect(probedMeta!.height).toBe(90);
      expect(probedMeta!.durationSec).toBeGreaterThan(2);
      expect(probedMeta!.durationSec).toBeLessThan(3.5);
      // Verify SHA-256 range helper
      const fileBytes = fs.readFileSync(goodRemux);
      expect(computeFileRangeSha256(goodRemux, 0, probedRanges!.initEnd)).toBe(
        sha256Hex(fileBytes.subarray(0, probedRanges!.initEnd + 1)),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
