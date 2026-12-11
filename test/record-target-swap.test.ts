import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TtlLruCache } from "../src/cache/memory-cache.ts";
import { promoteToLocalTarget } from "../src/media/recovery-tier3-local.ts";
import type { ResolvedVideoRecord, StreamTarget } from "../src/media/stream-target.ts";

const VIDEO_ID = "abc123XYZ99";
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-target-swap-"));
const filePath = path.join(tmpDir, "tier3-a-140.m4a");
fs.writeFileSync(filePath, new Uint8Array(64));
afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

function remote(formatId: string, itag: number): StreamTarget {
  return { kind: "remote", videoId: VIDEO_ID, formatId, itag } as unknown as StreamTarget;
}

function cachedRecord(byFid: StreamTarget[]) {
  const cache = new TtlLruCache<string, ResolvedVideoRecord>(10, 60_000);
  const record = {
    videoId: VIDEO_ID,
    targetsByFid: new Map(byFid.map((t) => [t.formatId, t])),
  } as unknown as ResolvedVideoRecord;
  cache.set(VIDEO_ID, record);
  return { cache, record };
}

function promote(cache: TtlLruCache<string, ResolvedVideoRecord>, formatId: string, expectedCurrent: StreamTarget) {
  return promoteToLocalTarget(VIDEO_ID, formatId, 140, filePath, `key-${formatId}`, "audio/mp4", cache, undefined, null, null, expectedCurrent);
}

describe("promoting a recovered target into the cached record", () => {
  test("replaces the failed target under its format id", () => {
    const failed = remote("140", 140);
    const { cache, record } = cachedRecord([failed]);

    const local = promote(cache, "140", failed);

    expect(record.targetsByFid.get("140")).toBe(local);
  });

  test("leaves the record alone when a newer target already replaced the failed one", () => {
    const failed = remote("140", 140);
    const newer = remote("140", 140);
    const { cache, record } = cachedRecord([newer]);

    promote(cache, "140", failed);

    expect(record.targetsByFid.get("140")).toBe(newer);
  });
});
