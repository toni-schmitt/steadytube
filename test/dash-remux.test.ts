import { describe, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EphemeralStore } from "../src/cache/ephemeral-store.ts";
import { type Logger, noopLogger } from "../src/logger.ts";
import { ensureDashIndexedFile } from "../src/media/dash-remux.ts";
import { DiskWorkTracker } from "../src/media/disk-work.ts";
import type { YtDlpRunner } from "../src/media/ytdlp.ts";
import { concatBytes, makeGlobalSidxMp4Bytes, makeMp4Box } from "./helpers/media-bytes.ts";

// Root ignores directory permissions, so a read-only directory cannot make mkdir fail.
const isRoot = process.getuid?.() === 0;

const RESERVE_KEY = "abc123XYZ99:137";
// An MP4 without a sidx box, so ensureDashIndexedFile has to remux it.
const INPUT = concatBytes(makeMp4Box("ftyp", 16), makeMp4Box("moov", 120), makeMp4Box("mdat", 400));

interface Warning {
  msg: string;
  meta?: Record<string, unknown>;
}

// Builds a stand-in ffmpeg (a POSIX sh script that reads the output path from its last argument
// into $OUT and then runs `body`), an input file, a store and a disk-work tracker. As in the cold
// Tier 3 builder, the input is already reserved under the caller's key before the remux starts.
function setup(ffmpegBody: string | null) {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-remux-"));
  const mediaDir = path.join(tmpRoot, "media");
  fs.mkdirSync(mediaDir);
  const inputPath = path.join(mediaDir, "137.mp4");
  fs.writeFileSync(inputPath, INPUT);

  let ffmpegPath: string | null = null;
  if (ffmpegBody !== null) {
    ffmpegPath = path.join(tmpRoot, "ffmpeg");
    fs.writeFileSync(ffmpegPath, `#!/bin/sh\nfor arg; do OUT="$arg"; done\n${ffmpegBody}\n`, { mode: 0o755 });
  }

  const ephemeralStore = new EphemeralStore(path.join(tmpRoot, "cache"), 50_000, 60_000);
  const diskWork = new DiskWorkTracker(ephemeralStore, {} as YtDlpRunner);
  const cleanup = () => {
    diskWork.stop();
    ephemeralStore.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  };
  // The calling test's finally runs only once setup has returned.
  try {
    expect(ephemeralStore.reserveBytes(RESERVE_KEY, INPUT.byteLength)).toBe(true);
  } catch (err) {
    cleanup();
    throw err;
  }

  const warnings: Warning[] = [];
  const logger: Logger = { ...noopLogger, warn: (msg, meta) => warnings.push({ msg, meta }) };

  return {
    tmpRoot,
    mediaDir,
    inputPath,
    deps: { ffmpegPath, ephemeralStore, diskWork, logger },
    warnings,
    stageDirs: () => fs.readdirSync(mediaDir).filter((name) => name.startsWith(".stage-")),
    cleanup,
  };
}

describe("ensureDashIndexedFile with a stand-in ffmpeg", () => {
  test("replaces the input with the indexed output and releases the remux reservation", async () => {
    const fixtureBytes = makeGlobalSidxMp4Bytes(200);
    const ctx = setup(`cp "$(dirname "$0")/indexed.mp4" "$OUT"`);
    fs.writeFileSync(path.join(ctx.tmpRoot, "indexed.mp4"), fixtureBytes);
    try {
      const result = await ensureDashIndexedFile(ctx.deps, ctx.inputPath, "video/mp4", RESERVE_KEY);

      expect(result).toBe(ctx.inputPath);
      expect(new Uint8Array(fs.readFileSync(ctx.inputPath))).toEqual(fixtureBytes);
      // Only the caller's own reservation is left.
      expect(ctx.deps.ephemeralStore.getReservedBytes()).toBe(INPUT.byteLength);
      expect(ctx.stageDirs()).toEqual([]);
      expect(ctx.warnings).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });

  test("keeps the input and logs the exit code and the end of stderr when ffmpeg fails", async () => {
    const banner = "ffmpeg version n7.1 Copyright (c) 2000-2024 the FFmpeg developers ".repeat(20);
    const ctx = setup(`echo "${banner}" >&2\necho "Invalid data found when processing input" >&2\nexit 1`);
    try {
      const result = await ensureDashIndexedFile(ctx.deps, ctx.inputPath, "video/mp4", RESERVE_KEY);

      expect(result).toBe(ctx.inputPath);
      expect(new Uint8Array(fs.readFileSync(ctx.inputPath))).toEqual(INPUT);
      expect(ctx.warnings).toHaveLength(1);
      expect(ctx.warnings[0]!.msg).toBe("ffmpeg remux failed");
      expect(ctx.warnings[0]!.meta).toMatchObject({ filePath: ctx.inputPath, exitCode: 1 });
      expect(String(ctx.warnings[0]!.meta?.stderr)).toContain("Invalid data found when processing input");
      expect(ctx.deps.ephemeralStore.getReservedBytes()).toBe(INPUT.byteLength);
      expect(ctx.stageDirs()).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });

  test("kills ffmpeg at its deadline and logs the timeout", async () => {
    const ctx = setup("exec sleep 30");
    const realSetTimeout = globalThis.setTimeout;
    // The remux deadline has a 60 s floor; fire it at once and leave every shorter timer alone.
    const setTimeoutSpy = spyOn(globalThis, "setTimeout").mockImplementation(((
      handler: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => realSetTimeout(handler, ms !== undefined && ms >= 60_000 ? 0 : ms, ...args)) as typeof setTimeout);
    try {
      const result = await ensureDashIndexedFile(ctx.deps, ctx.inputPath, "video/mp4", RESERVE_KEY);

      expect(result).toBe(ctx.inputPath);
      expect(new Uint8Array(fs.readFileSync(ctx.inputPath))).toEqual(INPUT);
      expect(ctx.warnings).toHaveLength(1);
      expect(ctx.warnings[0]!.msg).toBe("ffmpeg remux timed out");
      expect(ctx.warnings[0]!.meta).toMatchObject({ filePath: ctx.inputPath, timeoutMs: 60_000 });
      expect(ctx.deps.ephemeralStore.getReservedBytes()).toBe(INPUT.byteLength);
      expect(ctx.stageDirs()).toEqual([]);
    } finally {
      setTimeoutSpy.mockRestore();
      ctx.cleanup();
    }
  });

  test("keeps the input and logs when the output has no global DASH index", async () => {
    const ctx = setup(`printf 'not an mp4' > "$OUT"`);
    try {
      const result = await ensureDashIndexedFile(ctx.deps, ctx.inputPath, "video/mp4", RESERVE_KEY);

      expect(result).toBe(ctx.inputPath);
      expect(new Uint8Array(fs.readFileSync(ctx.inputPath))).toEqual(INPUT);
      expect(ctx.warnings).toHaveLength(1);
      expect(ctx.warnings[0]!.msg).toBe("ffmpeg remux output has no usable global DASH index");
      expect(ctx.warnings[0]!.meta).toMatchObject({ filePath: ctx.inputPath });
      expect(ctx.deps.ephemeralStore.getReservedBytes()).toBe(INPUT.byteLength);
      expect(ctx.stageDirs()).toEqual([]);
    } finally {
      ctx.cleanup();
    }
  });

  test("logs that ffmpeg is not available when no binary is configured", async () => {
    const ctx = setup(null);
    try {
      const result = await ensureDashIndexedFile(ctx.deps, ctx.inputPath, "video/mp4", RESERVE_KEY);

      expect(result).toBe(ctx.inputPath);
      expect(ctx.warnings).toEqual([
        { msg: "Cannot remux to a DASH-indexed MP4: ffmpeg is not available", meta: { filePath: ctx.inputPath } },
      ]);
      expect(ctx.deps.ephemeralStore.getReservedBytes()).toBe(INPUT.byteLength);
    } finally {
      ctx.cleanup();
    }
  });

  test.skipIf(isRoot)("releases the remux reservation when the staging directory cannot be created", async () => {
    const ctx = setup("exit 0");
    fs.chmodSync(ctx.mediaDir, 0o555);
    try {
      await expect(ensureDashIndexedFile(ctx.deps, ctx.inputPath, "video/mp4", RESERVE_KEY)).rejects.toThrow();

      expect(ctx.deps.ephemeralStore.getReservedBytes()).toBe(INPUT.byteLength);
    } finally {
      fs.chmodSync(ctx.mediaDir, 0o755);
      ctx.cleanup();
    }
  });
});
