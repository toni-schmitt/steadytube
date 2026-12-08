import type { EphemeralStore } from "../cache/ephemeral-store.ts";
import {
  computeRepresentationStorageFormatId,
  type DashRangeIdentity,
  formatDashLayoutKey,
  type StreamTarget,
  type StreamTargetRemote,
} from "./stream-target.ts";

export interface MidPlaybackRecoveryContext {
  readonly videoId: string;
  readonly formatId: string;
  readonly itag: number;
  readonly origin: string;
  readonly failedTarget: StreamTargetRemote;
  readonly cacheFormatId: string;
  readonly inflightKey: string;
  readonly failedIsDrc: boolean;
  readonly failedLmt: string;
  readonly failedLayout: string | null;
  readonly baseStorageFormatId: string;
  readonly baseStoreKey: string;
  readonly legacyStoreKey: string;
}

export function makeRecoveryInflightKey(
  videoId: string,
  cacheFormatId: string,
  target: StreamTargetRemote,
): string {
  const layout = formatDashLayoutKey(target.dashRanges) || "";
  const drc = Boolean(target.isDrc || cacheFormatId.includes("drc")) ? "drc" : "std";
  const xtags = target.xtags || "";
  const lmt = target.lmt && target.lmt !== "0" ? target.lmt : "";
  const rev = target.rev || "";
  const initHash = target.dashRanges?.initHash || "";
  const indexHash = target.dashRanges?.indexHash || "";
  const gen = target.recordGen ?? 0;
  return `${videoId}:${cacheFormatId}:g${gen}:${layout}:${target.clen || 0}:${drc}:${xtags}:${lmt}:${rev}:${initHash}:${indexHash}`;
}

export function createRecoveryContext(
  videoId: string,
  formatId: string,
  itag: number,
  origin: string,
  failedTarget: StreamTargetRemote,
  ephemeralStore: EphemeralStore,
): MidPlaybackRecoveryContext {
  const cacheFormatId = formatId || String(itag);
  // Key recovery single-flight maps by full representation identity (gen, layout, clen, drc,
  // xtags, lmt, rev, initHash, indexHash) so concurrent recoveries NEVER share incompatible results.
  const inflightKey = makeRecoveryInflightKey(videoId, cacheFormatId, failedTarget);
  const failedIsDrc = Boolean(failedTarget.isDrc || cacheFormatId.includes("drc"));
  const failedLmt = failedTarget.lmt && failedTarget.lmt !== "0" ? failedTarget.lmt : "";
  const failedLayout = formatDashLayoutKey(failedTarget.dashRanges);
  const baseStorageFormatId = computeRepresentationStorageFormatId(cacheFormatId, {
    clen: failedTarget.clen,
    layout: failedLayout,
    rev: failedTarget.rev,
    xtags: failedTarget.xtags,
    initHash: failedTarget.dashRanges?.initHash,
    indexHash: failedTarget.dashRanges?.indexHash,
  });
  const baseStoreKey = ephemeralStore.makeKey(videoId, baseStorageFormatId);
  const legacyStoreKey = ephemeralStore.makeKey(videoId, cacheFormatId);
  return {
    videoId,
    formatId,
    itag,
    origin,
    failedTarget,
    cacheFormatId,
    inflightKey,
    failedIsDrc,
    failedLmt,
    failedLayout,
    baseStorageFormatId,
    baseStoreKey,
    legacyStoreKey,
  };
}

export function matchesDashRanges(
  ctx: MidPlaybackRecoveryContext,
  actual?: DashRangeIdentity | null,
): boolean {
  if (!ctx.failedTarget.dashRanges) return true;
  if (
    !actual ||
    actual.init !== ctx.failedTarget.dashRanges.init ||
    actual.index !== ctx.failedTarget.dashRanges.index
  ) {
    return false;
  }
  if (
    ctx.failedTarget.dashRanges.initHash &&
    actual.initHash &&
    actual.initHash !== ctx.failedTarget.dashRanges.initHash
  ) {
    return false;
  }
  if (
    ctx.failedTarget.dashRanges.indexHash &&
    actual.indexHash &&
    actual.indexHash !== ctx.failedTarget.dashRanges.indexHash
  ) {
    return false;
  }
  return true;
}

export function matchesStrictHashes(
  ctx: MidPlaybackRecoveryContext,
  actual?: DashRangeIdentity | null,
): boolean {
  if (!matchesDashRanges(ctx, actual)) return false;
  if (
    ctx.failedTarget.dashRanges?.initHash &&
    actual?.initHash !== ctx.failedTarget.dashRanges.initHash
  ) {
    return false;
  }
  if (
    ctx.failedTarget.dashRanges?.indexHash &&
    actual?.indexHash !== ctx.failedTarget.dashRanges.indexHash
  ) {
    return false;
  }
  return true;
}

export function matchesRemoteIdentity(
  ctx: MidPlaybackRecoveryContext,
  candidate: StreamTargetRemote,
): boolean {
  if (ctx.failedTarget.clen > 0 && candidate.clen !== ctx.failedTarget.clen) {
    return false;
  }
  if (ctx.failedLmt) {
    const candLmt = candidate.lmt && candidate.lmt !== "0" ? candidate.lmt : "";
    if (candLmt !== ctx.failedLmt) {
      return false;
    }
  }
  if (ctx.failedTarget.xtags && candidate.xtags !== ctx.failedTarget.xtags) {
    return false;
  }
  if (
    ctx.failedTarget.rev &&
    !ctx.failedTarget.rev.startsWith("h:") &&
    candidate.rev !== ctx.failedTarget.rev
  ) {
    return false;
  }
  return matchesDashRanges(ctx, candidate.dashRanges);
}

export function isRecoveredTargetCompatible(
  ctx: MidPlaybackRecoveryContext,
  t: StreamTarget,
): boolean {
  const exactSize = t.kind === "remote" ? t.clen : t.size;
  if (ctx.failedTarget.clen > 0 && exactSize !== ctx.failedTarget.clen) return false;
  if (ctx.failedTarget.rev && t.rev !== ctx.failedTarget.rev) return false;
  if (ctx.failedTarget.xtags && t.xtags !== ctx.failedTarget.xtags) return false;
  return matchesStrictHashes(ctx, t.dashRanges);
}
