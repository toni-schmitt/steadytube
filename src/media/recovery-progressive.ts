import fs from "node:fs";
import type { EphemeralStore, ProgressiveStreamSource } from "../cache/ephemeral-store.ts";
import type { TtlLruCache } from "../cache/memory-cache.ts";
import type { AppConfig } from "../config.ts";
import type { ActiveProgressiveEntry, DiskWorkTracker } from "./disk-work.ts";
import { matchesStrictHashes, type MidPlaybackRecoveryContext } from "./recovery-identity.ts";
import {
  type DashRangeIdentity,
  formatDashLayoutKey,
  type ResolvedVideoRecord,
  type StreamTargetProgressive,
  type StreamTargetRemote,
} from "./stream-target.ts";
import { withTimeoutNull } from "./with-timeout.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner } from "./ytdlp.ts";

export interface StartProgressiveRecoveryAttemptDeps {
  config: AppConfig;
  ytDlp: YtDlpRunner;
  ephemeralStore: EphemeralStore;
  diskWork: DiskWorkTracker;
  doesLocalFileMatchDashRanges: (
    filePath: string,
    mimeType: string,
    expected: DashRangeIdentity | undefined,
  ) => boolean;
}

function doesActiveProgressiveMatch(
  ctx: MidPlaybackRecoveryContext,
  entry: ActiveProgressiveEntry,
): boolean {
  if (entry.videoId !== ctx.videoId || entry.logicalFormatId !== ctx.cacheFormatId) return false;
  if (entry.handle.getStatus() === "failed") return false;
  if (ctx.failedTarget.clen > 0 && entry.expectedSize !== ctx.failedTarget.clen) return false;
  if (ctx.failedTarget.rev && entry.rev !== ctx.failedTarget.rev) return false;
  if (ctx.failedTarget.xtags && entry.xtags !== ctx.failedTarget.xtags) return false;
  return matchesStrictHashes(ctx, entry.dashRanges);
}

function promoteToProgressiveTarget(
  videoId: string,
  formatId: string,
  itag: number,
  source: ProgressiveStreamSource,
  storeKey: string,
  cache: TtlLruCache<string, ResolvedVideoRecord>,
  dashRanges?: DashRangeIdentity,
  rev?: string | null,
  xtags?: string | null,
  expectedCurrent?: StreamTargetRemote,
): StreamTargetProgressive {
  const progressiveTarget: StreamTargetProgressive = {
    kind: "progressive",
    videoId,
    formatId,
    itag,
    storeKey,
    mimeType: source.mimeType,
    size: source.expectedSize,
    dashRanges,
    rev: rev ?? null,
    xtags: xtags ?? null,
    fallbackRemote: expectedCurrent,
    tier: 3,
    source,
  };
  const rec = cache.get(videoId);
  if (rec && (!expectedCurrent || rec.targetsByFid.get(formatId) === expectedCurrent)) {
    rec.targetsByFid.set(formatId, progressiveTarget);
    const isDrc = formatId.includes("drc");
    if (
      itag > 0 &&
      (!rec.targetsByItag.has(itag) ||
        rec.targetsByItag.get(itag) === expectedCurrent ||
        rec.targetsByItag.get(itag)?.formatId === formatId ||
        !isDrc)
    ) {
      rec.targetsByItag.set(itag, progressiveTarget);
    }
  }
  return progressiveTarget;
}

export function findCompatibleActiveProgressive(
  ctx: MidPlaybackRecoveryContext,
  diskWork: DiskWorkTracker,
): ActiveProgressiveEntry | null {
  const direct = diskWork.getActiveProgressive(ctx.baseStoreKey);
  if (direct && doesActiveProgressiveMatch(ctx, direct)) return direct;
  for (const entry of diskWork.activeProgressiveEntries()) {
    if (doesActiveProgressiveMatch(ctx, entry)) return entry;
  }
  return null;
}

export function attachProgressiveBinding(
  ctx: MidPlaybackRecoveryContext,
  entry: ActiveProgressiveEntry,
  cache: TtlLruCache<string, ResolvedVideoRecord>,
): StreamTargetProgressive {
  const existingBinding = entry.bindings.find(
    (b) => b.formatId === ctx.cacheFormatId && b.fallbackTarget === ctx.failedTarget,
  );
  if (existingBinding) {
    const rec = cache.get(ctx.videoId);
    if (rec && rec.targetsByFid.get(ctx.cacheFormatId) === ctx.failedTarget) {
      rec.targetsByFid.set(ctx.cacheFormatId, existingBinding.progressiveTarget);
      if (ctx.itag > 0 && rec.targetsByItag.get(ctx.itag) === ctx.failedTarget) {
        rec.targetsByItag.set(ctx.itag, existingBinding.progressiveTarget);
      }
    }
    return existingBinding.progressiveTarget;
  }
  const progressiveTarget = promoteToProgressiveTarget(
    ctx.videoId,
    ctx.cacheFormatId,
    ctx.itag,
    entry.handle,
    entry.storeKey,
    cache,
    entry.dashRanges,
    entry.rev ?? ctx.failedTarget.rev,
    entry.xtags ?? ctx.failedTarget.xtags,
    ctx.failedTarget,
  );
  entry.bindings.push({
    formatId: ctx.cacheFormatId,
    itag: ctx.itag,
    progressiveTarget,
    fallbackTarget: ctx.failedTarget,
  });
  return progressiveTarget;
}

export async function cleanupCancelledProgressiveHandle(
  h: ProgressiveDownloadHandle,
  reason: string,
  outPath: string,
  storeKey: string,
  ephemeralStore: EphemeralStore,
): Promise<void> {
  h.cancel(reason);
  await withTimeoutNull(h.done.catch(() => {}), 500);
  if (fs.existsSync(outPath) && !ephemeralStore.getByKey(storeKey)) {
    try {
      fs.unlinkSync(outPath);
    } catch {
      // Ignore
    }
  }
}

export async function startProgressiveRecoveryAttempt(
  ctx: MidPlaybackRecoveryContext,
  useAuth: boolean,
  selector: string,
  attempt: {
    readonly outPath: string;
    readonly storeKey: string;
    readonly storageFormatId: string;
    readonly reserveKey: string;
    readonly maxCacheBytes: number;
    readonly startupVerifyBytes: number;
  },
  deps: StartProgressiveRecoveryAttemptDeps,
): Promise<ProgressiveDownloadHandle> {
  if (deps.diskWork.isStopped()) throw new Error("Server shutting down");
  const handle = await deps.ytDlp.startProgressiveDownload!(
    ctx.videoId,
    selector,
    attempt.outPath,
    {
      useAuth,
      mimeType: ctx.failedTarget.mimeType,
      expectedSize: ctx.failedTarget.clen,
      maxBytes: attempt.maxCacheBytes,
      cacheFormatId: attempt.storageFormatId,
      onStagingBytes: (bytes) =>
        deps.ephemeralStore.reserveBytes(
          attempt.reserveKey,
          Math.max(ctx.failedTarget.clen, bytes),
        ),
    },
  );
  if (deps.diskWork.isStopped()) {
    await cleanupCancelledProgressiveHandle(
      handle,
      "Server shutting down",
      attempt.outPath,
      attempt.storeKey,
      deps.ephemeralStore,
    );
    throw new Error("Server shutting down");
  }
  deps.diskWork.addStartingHandle(handle);
  const startupWaitMs = Math.min(deps.config.playback.ytDlpTimeoutMs, 20_000);
  try {
    await handle.waitForBytes(attempt.startupVerifyBytes, undefined, startupWaitMs);
    if (deps.diskWork.isStopped()) {
      await cleanupCancelledProgressiveHandle(
        handle,
        "Server shutting down",
        attempt.outPath,
        attempt.storeKey,
        deps.ephemeralStore,
      );
      throw new Error("Server shutting down");
    }
    if (
      ctx.failedTarget.dashRanges &&
      !deps.doesLocalFileMatchDashRanges(
        handle.getReadablePath(),
        ctx.failedTarget.mimeType,
        ctx.failedTarget.dashRanges,
      )
    ) {
      const layoutErr = new Error(
        `Tier 3 progressive download DASH layout mismatched expected ${formatDashLayoutKey(ctx.failedTarget.dashRanges)}`,
      );
      layoutErr.name = "LayoutMismatchError";
      throw layoutErr;
    }
    return handle;
  } catch (err) {
    await cleanupCancelledProgressiveHandle(
      handle,
      "Failed startup verification",
      attempt.outPath,
      attempt.storeKey,
      deps.ephemeralStore,
    );
    throw err;
  } finally {
    deps.diskWork.deleteStartingHandle(handle);
  }
}
