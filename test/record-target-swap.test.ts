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

function cachedRecord(byFid: StreamTarget[], byItag: StreamTarget[]) {
  const cache = new TtlLruCache<string, ResolvedVideoRecord>(10, 60_000);
  const record = {
    videoId: VIDEO_ID,
    targetsByFid: new Map(byFid.map((t) => [t.formatId, t])),
    targetsByItag: new Map(byItag.map((t) => [t.itag, t])),
  } as unknown as ResolvedVideoRecord;
  cache.set(VIDEO_ID, record);
  return { cache, record };
}

function promote(cache: TtlLruCache<string, ResolvedVideoRecord>, formatId: string, expectedCurrent: StreamTarget) {
  return promoteToLocalTarget(VIDEO_ID, formatId, 140, filePath, `key-${formatId}`, "audio/mp4", cache, undefined, null, null, expectedCurrent);
}

describe("promoting a recovered target into the cached record", () => {
  test("replaces the failed target under its format id and its itag", () => {
    const failed = remote("140", 140);
    const { cache, record } = cachedRecord([failed], [failed]);

    const local = promote(cache, "140", failed);

    expect(record.targetsByFid.get("140")).toBe(local);
    expect(record.targetsByItag.get(140)).toBe(local);
  });

  test("leaves the record alone when a newer target already replaced the failed one", () => {
    const failed = remote("140", 140);
    const newer = remote("140", 140);
    const { cache, record } = cachedRecord([newer], [newer]);

    promote(cache, "140", failed);

    expect(record.targetsByFid.get("140")).toBe(newer);
    expect(record.targetsByItag.get(140)).toBe(newer);
  });

  test("a DRC format leaves the itag to another format, and a standard format takes it from a DRC one", () => {
    const standard = remote("140", 140);
    const drc = remote("140-drc", 140);

    const standardHeld = cachedRecord([standard, drc], [standard]);
    const drcLocal = promote(standardHeld.cache, "140-drc", drc);
    expect(standardHeld.record.targetsByFid.get("140-drc")).toBe(drcLocal);
    expect(standardHeld.record.targetsByItag.get(140)).toBe(standard);

    const drcHeld = cachedRecord([standard, drc], [drc]);
    const standardLocal = promote(drcHeld.cache, "140", standard);
    expect(drcHeld.record.targetsByItag.get(140)).toBe(standardLocal);
  });

  test("a DRC format takes the itag when it is free or held by an older target of the same format", () => {
    const drc = remote("140-drc", 140);

    const free = cachedRecord([drc], []);
    const intoFree = promote(free.cache, "140-drc", drc);
    expect(free.record.targetsByItag.get(140)).toBe(intoFree);

    const sameFormat = cachedRecord([drc], [remote("140-drc", 140)]);
    const overSameFormat = promote(sameFormat.cache, "140-drc", drc);
    expect(sameFormat.record.targetsByItag.get(140)).toBe(overSameFormat);
  });
});
