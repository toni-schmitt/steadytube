import fs from "node:fs";
import type { EphemeralStore } from "../cache/ephemeral-store.ts";
import type { TtlLruCache } from "../cache/memory-cache.ts";
import {
  computeFileRangeSha256,
  MAX_DASH_HEADER_PROBE_BYTES,
  probeLocalFileDashRanges,
} from "./container-probe.ts";
import type { MidPlaybackRecoveryContext } from "./recovery-identity.ts";
import {
  computeRepresentationRev,
  type DashRangeIdentity,
  parseRangeBounds,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetLocal,
} from "./stream-target.ts";

export function doesLocalFileMatchDashRanges(
  filePath: string,
  mimeType: string,
  expected: DashRangeIdentity | undefined,
): boolean {
  if (!expected) return true;
  const expectedInit = parseRangeBounds(expected.init);
  const expectedIndex = parseRangeBounds(expected.index);
  if (!expectedInit || !expectedIndex) return false;

  const neededHeaderRead = Math.min(
    MAX_DASH_HEADER_PROBE_BYTES,
    Math.max(65536, Math.max(expectedInit.end, expectedIndex.end) + 1),
  );
  const probed = probeLocalFileDashRanges(
    filePath,
    mimeType,
    neededHeaderRead,
    expectedIndex.start,
  );
  if (!probed || probed.init !== expected.init || probed.index !== expected.index) {
    return false;
  }
  if (expected.initHash) {
    const actualInitHash = computeFileRangeSha256(filePath, expectedInit.start, expectedInit.end);
    if (!actualInitHash || actualInitHash !== expected.initHash) {
      return false;
    }
  }
  if (expected.indexHash) {
    const actualIndexHash = computeFileRangeSha256(filePath, expectedIndex.start, expectedIndex.end);
    if (!actualIndexHash || actualIndexHash !== expected.indexHash) {
      return false;
    }
  }
  return true;
}

export function attachVerifiedLocalHashes(
  filePath: string,
  ranges: DashRangeIdentity | undefined,
): DashRangeIdentity | undefined {
  if (!ranges) return undefined;
  const initB = parseRangeBounds(ranges.init);
  const indexB = parseRangeBounds(ranges.index);
  const initHash =
    ranges.initHash ??
    (initB ? computeFileRangeSha256(filePath, initB.start, initB.end) ?? undefined : undefined);
  const indexHash =
    ranges.indexHash ??
    (indexB ? computeFileRangeSha256(filePath, indexB.start, indexB.end) ?? undefined : undefined);
  return {
    init: ranges.init,
    index: ranges.index,
    ...(initHash ? { initHash } : {}),
    ...(indexHash ? { indexHash } : {}),
  };
}

export function promoteToLocalTarget(
  videoId: string,
  formatId: string,
  itag: number,
  filePath: string,
  storeKey: string,
  mimeType: string,
  cache: TtlLruCache<string, ResolvedVideoRecord>,
  dashRanges?: DashRangeIdentity,
  rev?: string | null,
  xtags?: string | null,
  expectedCurrent?: StreamTarget,
): StreamTargetLocal {
  const size = fs.statSync(filePath).size;
  const localTarget: StreamTargetLocal = {
    kind: "local",
    videoId,
    formatId,
    itag,
    filePath,
    storeKey,
    mimeType,
    size,
    dashRanges,
    rev: rev ?? null,
    xtags: xtags ?? null,
    tier: 3,
  };
  const rec = cache.get(videoId);
  if (rec && (!expectedCurrent || rec.targetsByFid.get(formatId) === expectedCurrent)) {
    rec.targetsByFid.set(formatId, localTarget);
    const isDrc = formatId.includes("drc");
    if (
      itag > 0 &&
      (!rec.targetsByItag.has(itag) ||
        rec.targetsByItag.get(itag) === expectedCurrent ||
        rec.targetsByItag.get(itag)?.formatId === formatId ||
        !isDrc)
    ) {
      rec.targetsByItag.set(itag, localTarget);
    }
  }
  return localTarget;
}

export function findAndReuseValidLocal(
  ctx: MidPlaybackRecoveryContext,
  ephemeralStore: EphemeralStore,
  cache: TtlLruCache<string, ResolvedVideoRecord>,
): StreamTargetLocal | null {
  const candidates = ephemeralStore.findEntriesForVideo(ctx.videoId);
  for (const entry of candidates) {
    const matchesLogicalFid =
      entry.meta?.formatId === ctx.cacheFormatId ||
      (!entry.meta?.formatId && entry.key === ctx.legacyStoreKey) ||
      entry.key === ctx.baseStoreKey;
    if (!matchesLogicalFid) continue;
    if (ctx.failedTarget.clen > 0 && entry.size !== ctx.failedTarget.clen) {
      // Only discard if this exact immutable representation key is corrupt on disk
      if (entry.key === ctx.baseStoreKey) {
        ephemeralStore.deleteByKey(entry.key);
      }
      continue;
    }
    if (ctx.failedTarget.rev && entry.meta?.rev !== ctx.failedTarget.rev) {
      continue;
    }
    if (ctx.failedTarget.xtags && entry.meta?.xtags !== ctx.failedTarget.xtags) {
      continue;
    }
    if (ctx.failedLayout && entry.meta?.layout && entry.meta.layout !== ctx.failedLayout) {
      continue;
    }
    if (
      !doesLocalFileMatchDashRanges(
        entry.filePath,
        ctx.failedTarget.mimeType,
        ctx.failedTarget.dashRanges,
      )
    ) {
      if (entry.key === ctx.baseStoreKey) {
        ephemeralStore.deleteByKey(entry.key);
      }
      continue;
    }
    // Restore accurate MIME type (startup disk scan labels .webm audio as video/webm)
    entry.mimeType = ctx.failedTarget.mimeType;
    const verifiedRanges = attachVerifiedLocalHashes(entry.filePath, ctx.failedTarget.dashRanges);
    const targetRev =
      entry.meta?.rev ??
      ctx.failedTarget.rev ??
      computeRepresentationRev({ lmt: ctx.failedTarget.lmt, dashRanges: verifiedRanges });
    return promoteToLocalTarget(
      ctx.videoId,
      ctx.cacheFormatId,
      ctx.itag,
      entry.filePath,
      entry.key,
      ctx.failedTarget.mimeType,
      cache,
      verifiedRanges,
      targetRev,
      entry.meta?.xtags ?? ctx.failedTarget.xtags ?? null,
      ctx.failedTarget,
    );
  }
  return null;
}
