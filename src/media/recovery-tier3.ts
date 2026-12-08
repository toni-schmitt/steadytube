import fs from "node:fs";
import type { EphemeralEntryMeta, EphemeralStore } from "../cache/ephemeral-store.ts";
import { Semaphore, type TtlLruCache } from "../cache/memory-cache.ts";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";
import {
  computeFileRangeSha256,
  MAX_DASH_HEADER_PROBE_BYTES,
  probeLocalFileDashRanges,
} from "./container-probe.ts";
import type { ActiveProgressiveEntry, DiskWorkTracker } from "./disk-work.ts";
import type { MidPlaybackRecoveryContext } from "./recovery-identity.ts";
import {
  attachProgressiveBinding,
  cleanupCancelledProgressiveHandle,
  findCompatibleActiveProgressive,
  startProgressiveRecoveryAttempt,
} from "./recovery-progressive.ts";
import type { RemoteRecoveryOutcome } from "./recovery-remote.ts";
import {
  computeRepresentationRev,
  type DashRangeIdentity,
  formatDashLayoutKey,
  parseRangeBounds,
  type PlaybackMetrics,
  type ResolvedVideoRecord,
  type StreamTarget,
  type StreamTargetLocal,
  type StreamTargetRemote,
} from "./stream-target.ts";
import { findMatchingYtDlpFormatId } from "./ytdlp-formats.ts";
import { type ProgressiveDownloadHandle, YtDlpError, type YtDlpRunner } from "./ytdlp.ts";

export interface Tier3RecoveryState {
  tier3Semaphore: Semaphore;
}

export function createTier3RecoveryState(): Tier3RecoveryState {
  return {
    tier3Semaphore: new Semaphore(2, 256),
  };
}

export interface Tier3RecoveryDeps extends Tier3RecoveryState {
  config: AppConfig;
  cache: TtlLruCache<string, ResolvedVideoRecord>;
  ytDlp: YtDlpRunner;
  ephemeralStore: EphemeralStore;
  diskWork: DiskWorkTracker;
  logger: Logger;
  metrics: PlaybackMetrics;
  invalidateVideoIfTargetMatches: (
    videoId: string,
    formatId: string,
    expectedTarget: StreamTarget,
  ) => void;
  markNeedsMetadataRefresh: (
    videoId: string,
    formatId: string,
    expectedTarget: StreamTarget,
  ) => void;
}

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

function promoteToLocalTarget(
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

async function resolveYtDlpFormatIdForMode(
  videoId: string,
  target: StreamTargetRemote,
  useAuth: boolean,
  ytDlp: YtDlpRunner,
): Promise<string | "timeout" | null> {
  try {
    const ytInfo = await ytDlp.extractVideoInfo(videoId, { useAuth });
    return findMatchingYtDlpFormatId(ytInfo.formats || [], {
      formatId: target.ytDlpFormatId ?? target.formatId,
      itag: target.itag,
      clen: target.clen,
      isDrc: target.isDrc,
      lmt: target.lmt,
      xtags: target.xtags,
    });
  } catch (err) {
    if (err instanceof YtDlpError && err.kind === "timeout") {
      return "timeout";
    }
    return null;
  }
}

async function resolveYtDlpFormatIdForTarget(
  videoId: string,
  target: StreamTargetRemote,
  config: AppConfig,
  ytDlp: YtDlpRunner,
): Promise<{ selector: string; useAuth: boolean } | "timeout" | null> {
  const initialUseAuth = target.tier === 2 && config.playback.authFallback.enabled;
  const matched = await resolveYtDlpFormatIdForMode(videoId, target, initialUseAuth, ytDlp);
  if (matched === "timeout") return "timeout";
  if (matched) return { selector: matched, useAuth: initialUseAuth };
  if (!initialUseAuth && config.playback.authFallback.enabled) {
    const authMatched = await resolveYtDlpFormatIdForMode(videoId, target, true, ytDlp);
    if (authMatched === "timeout") return "timeout";
    if (authMatched) return { selector: authMatched, useAuth: true };
  }
  return null;
}

// Verify the selector in the destination auth mode before switching download modes
async function resolveVerifiedFallbackAttempt(
  ctx: MidPlaybackRecoveryContext,
  fallbackAttempt: { useAuth: boolean; selector?: string } | null,
  ytDlp: YtDlpRunner,
): Promise<{ useAuth: boolean; selector: string } | null> {
  if (!fallbackAttempt) return null;
  if (fallbackAttempt.selector) {
    return { useAuth: fallbackAttempt.useAuth, selector: fallbackAttempt.selector };
  }
  const matchedSel = await resolveYtDlpFormatIdForMode(
    ctx.videoId,
    ctx.failedTarget,
    fallbackAttempt.useAuth,
    ytDlp,
  );
  if (!matchedSel || matchedSel === "timeout") {
    return null;
  }
  return { useAuth: fallbackAttempt.useAuth, selector: matchedSel };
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

export async function runTier3Phase(
  ctx: MidPlaybackRecoveryContext,
  remoteOutcome: RemoteRecoveryOutcome,
  deps: Tier3RecoveryDeps,
): Promise<StreamTarget | null> {
  if (deps.diskWork.isStopped()) return null;

  const recheckLocalPre = findAndReuseValidLocal(ctx, deps.ephemeralStore, deps.cache);
  if (recheckLocalPre) return recheckLocalPre;
  const recheckProgPre = findCompatibleActiveProgressive(ctx, deps.diskWork);
  if (recheckProgPre) return attachProgressiveBinding(ctx, recheckProgPre, deps.cache);

  if (
    ctx.failedTarget.tier3CooldownUntil &&
    Date.now() < ctx.failedTarget.tier3CooldownUntil
  ) {
    deps.logger.debug("Skipping Tier 3 mid-playback buffer during cooldown", {
      videoId: ctx.videoId,
      formatId: ctx.cacheFormatId,
    });
    return null;
  }

  const maxCacheBytes = deps.config.playback.ephemeralBuffer.maxCacheBytes;
  const sizeEstimate = ctx.failedTarget.clen || ctx.failedTarget.approxSize || 0;
  if (sizeEstimate > 0 && sizeEstimate > maxCacheBytes) {
    deps.logger.warn("Skipping Tier 3 mid-playback buffer: stream exceeds maxCacheBytes", {
      videoId: ctx.videoId,
      formatId: ctx.cacheFormatId,
      sizeEstimate,
      maxCacheBytes,
    });
    ctx.failedTarget.tier3CooldownUntil = Date.now() + 5 * 60_000;
    return null;
  }

  // Verify the real yt-dlp format_id selector per auth mode (never blindly pass synthetic
  // InnerTube IDs, and never let a signed-in mismatch discard a verified anonymous selector)
  const authEnabled = deps.config.playback.authFallback.enabled;
  const anonState = remoteOutcome.anonSelector;
  const authState = remoteOutcome.authSelector;

  let primaryAttempt: { useAuth: boolean; selector: string } | null = null;
  let fallbackAttempt: { useAuth: boolean; selector?: string } | null = null;
  let selectorLookupTimedOut = false;

  if (ctx.failedTarget.tier === 2 && authEnabled) {
    if (authState.status === "matched") {
      primaryAttempt = { useAuth: true, selector: authState.selector };
    } else if (authState.status === "unchecked") {
      if (authState.selector) {
        primaryAttempt = { useAuth: true, selector: authState.selector };
      } else {
        const sel = await resolveYtDlpFormatIdForMode(
          ctx.videoId,
          ctx.failedTarget,
          true,
          deps.ytDlp,
        );
        if (sel === "timeout") {
          selectorLookupTimedOut = true;
        } else if (sel) {
          primaryAttempt = { useAuth: true, selector: sel };
        }
      }
    }
  } else if (anonState.status === "matched") {
    primaryAttempt = { useAuth: false, selector: anonState.selector };
    if (authEnabled && authState.status !== "unmatched") {
      fallbackAttempt = {
        useAuth: true,
        selector: authState.status === "matched" ? authState.selector : undefined,
      };
    }
  } else if (authEnabled && authState.status === "matched") {
    // Prefer a freshly matched signed-in selector over an unchecked cached anonymous one,
    // and allow falling back to anonymous if unchecked and verified after a retryable failure
    primaryAttempt = { useAuth: true, selector: authState.selector };
    if (anonState.status === "unchecked") {
      fallbackAttempt = { useAuth: false };
    }
  } else if (anonState.status === "unmatched") {
    // Anon was checked and unmatched, and auth did not match -> skip Tier 3
  } else if (anonState.selector) {
    if (authState.status === "unmatched") {
      const verifiedAnon = await resolveYtDlpFormatIdForMode(
        ctx.videoId,
        ctx.failedTarget,
        false,
        deps.ytDlp,
      );
      if (verifiedAnon === "timeout") {
        selectorLookupTimedOut = true;
      } else if (verifiedAnon) {
        primaryAttempt = { useAuth: false, selector: verifiedAnon };
      }
    } else {
      primaryAttempt = { useAuth: false, selector: anonState.selector };
      if (authEnabled) {
        fallbackAttempt = { useAuth: true };
      }
    }
  } else if (authState.status !== "unmatched") {
    const resolved = await resolveYtDlpFormatIdForTarget(
      ctx.videoId,
      ctx.failedTarget,
      deps.config,
      deps.ytDlp,
    );
    if (resolved === "timeout") {
      selectorLookupTimedOut = true;
    } else if (resolved) {
      primaryAttempt = resolved;
      if (!resolved.useAuth && authEnabled) {
        fallbackAttempt = { useAuth: true };
      }
    }
  }

  if (selectorLookupTimedOut) {
    deps.logger.warn(
      "Skipping Tier 3 mid-playback buffer after yt-dlp extraction timeout",
      { videoId: ctx.videoId, formatId: ctx.cacheFormatId, itag: ctx.itag },
    );
    return null;
  }

  if (!primaryAttempt) {
    deps.logger.warn(
      "Skipping Tier 3 mid-playback buffer: no byte-compatible yt-dlp format matched track",
      {
        videoId: ctx.videoId,
        formatId: ctx.cacheFormatId,
        itag: ctx.itag,
        clen: ctx.failedTarget.clen,
      },
    );
    ctx.failedTarget.tier3CooldownUntil = Date.now() + 60_000;
    return null;
  }
  const ytDlpSelector = primaryAttempt.selector;

  const ext = ctx.failedTarget.mimeType.includes("webm")
    ? "webm"
    : ctx.failedTarget.mimeType.startsWith("audio/")
      ? "m4a"
      : "mp4";

  // Synchronously claim an exclusive destination path before any await so concurrent
  // writers across different generations NEVER target the same path on disk.
  const { storageFormatId, outPath, storeKey, releaseClaim } = deps.diskWork.claimUniqueDestination(
    ctx.videoId,
    ctx.baseStorageFormatId,
    ext,
  );
  const reserveKey = `${storeKey}:w${deps.diskWork.nextWriterSeq()}`;
  let claimOwnedByBackground = false;

  try {
    // Compute how many initial bytes must be written AND verified before serving 206 progressive.
    // We NEVER serve unverified bytes:
    // - Non-DASH tracks carrying `rev`/`xtags` skip progressive so exact completed size is verified first.
    // - DASH tracks whose index sits beyond MAX_DASH_HEADER_PROBE_BYTES (2 MiB) also use completed fallback.
    let startupVerifyBytes = 1;
    let canVerifyProgressively =
      ctx.failedTarget.clen > 0 &&
      typeof deps.ytDlp.startProgressiveDownload === "function" &&
      (Boolean(ctx.failedTarget.dashRanges) || (!ctx.failedTarget.rev && !ctx.failedTarget.xtags));
    if (canVerifyProgressively && ctx.failedTarget.dashRanges) {
      const initB = parseRangeBounds(ctx.failedTarget.dashRanges.init);
      const indexB = parseRangeBounds(ctx.failedTarget.dashRanges.index);
      if (!initB || !indexB) {
        canVerifyProgressively = false;
      } else {
        const requiredBytes = Math.max(initB.end, indexB.end) + 1;
        if (requiredBytes > MAX_DASH_HEADER_PROBE_BYTES || requiredBytes > ctx.failedTarget.clen) {
          canVerifyProgressively = false;
        } else {
          startupVerifyBytes = requiredBytes;
        }
      }
    }

    // Progressive streaming path: ONLY when `clen` is strictly authoritative exact AND full
    // init+index verification can complete within startupVerifyBytes BEFORE serving a single byte!
    if (canVerifyProgressively) {
      let releasePermit: () => void;
      try {
        releasePermit = await deps.tier3Semaphore.acquirePermit(5_000);
      } catch {
        deps.logger.warn("Skipping Tier 3 progressive buffer: concurrent Tier 3 slots busy", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
        });
        return null;
      }
      let permitOwnedByBackground = false;
      let reservationActive = false;
      deps.ephemeralStore.pin(storeKey);

      try {
        if (deps.diskWork.isStopped()) return null;

        const recheckLocal = findAndReuseValidLocal(ctx, deps.ephemeralStore, deps.cache);
        if (recheckLocal) {
          return recheckLocal;
        }
        const recheckProgressive = findCompatibleActiveProgressive(ctx, deps.diskWork);
        if (recheckProgressive) {
          return attachProgressiveBinding(ctx, recheckProgressive, deps.cache);
        }

        if (!deps.ephemeralStore.reserveBytes(reserveKey, ctx.failedTarget.clen)) {
          deps.logger.warn(
            "Skipping Tier 3 progressive buffer: insufficient shared ephemeral disk budget",
            {
              videoId: ctx.videoId,
              formatId: ctx.cacheFormatId,
              clen: ctx.failedTarget.clen,
              maxCacheBytes,
            },
          );
          return null;
        }
        reservationActive = true;

        const progressiveAttempt = {
          outPath,
          storeKey,
          storageFormatId,
          reserveKey,
          maxCacheBytes,
          startupVerifyBytes,
        };
        const progressiveAttemptDeps = {
          config: deps.config,
          ytDlp: deps.ytDlp,
          ephemeralStore: deps.ephemeralStore,
          diskWork: deps.diskWork,
          doesLocalFileMatchDashRanges,
        };

        let handle: ProgressiveDownloadHandle;
        try {
          handle = await startProgressiveRecoveryAttempt(
            ctx,
            primaryAttempt.useAuth,
            primaryAttempt.selector,
            progressiveAttempt,
            progressiveAttemptDeps,
          );
        } catch (firstErr) {
          const isLayoutErr =
            firstErr instanceof Error && firstErr.name === "LayoutMismatchError";
          const isBudgetErr =
            firstErr instanceof Error && firstErr.name === "BudgetExceededError";
          const isTimeoutErr = firstErr instanceof YtDlpError && firstErr.kind === "timeout";
          if (
            !deps.diskWork.isStopped() &&
            !isLayoutErr &&
            !isBudgetErr &&
            !isTimeoutErr &&
            fallbackAttempt
          ) {
            const retryAttempt = await resolveVerifiedFallbackAttempt(
              ctx,
              fallbackAttempt,
              deps.ytDlp,
            );
            if (!retryAttempt) {
              throw firstErr;
            }
            handle = await startProgressiveRecoveryAttempt(
              ctx,
              retryAttempt.useAuth,
              retryAttempt.selector,
              progressiveAttempt,
              progressiveAttemptDeps,
            );
          } else {
            throw firstErr;
          }
        }

        if (deps.diskWork.isStopped()) {
          await cleanupCancelledProgressiveHandle(
            handle,
            "Server shutting down",
            outPath,
            storeKey,
            deps.ephemeralStore,
          );
          return null;
        }

        const verifiedDashRanges = attachVerifiedLocalHashes(
          handle.getReadablePath(),
          ctx.failedTarget.dashRanges,
        );
        const targetRev =
          ctx.failedTarget.rev ??
          computeRepresentationRev({ lmt: ctx.failedTarget.lmt, dashRanges: verifiedDashRanges });
        const targetXtags = ctx.failedTarget.xtags ?? null;
        const activeEntry: ActiveProgressiveEntry = {
          videoId: ctx.videoId,
          logicalFormatId: ctx.cacheFormatId,
          handle,
          storeKey,
          storageFormatId,
          expectedSize: ctx.failedTarget.clen,
          mimeType: ctx.failedTarget.mimeType,
          dashRanges: verifiedDashRanges,
          rev: targetRev,
          xtags: targetXtags,
          bindings: [],
        };
        deps.diskWork.setActiveProgressive(storeKey, activeEntry);
        const progressiveTarget = attachProgressiveBinding(ctx, activeEntry, deps.cache);
        deps.metrics.tier3Hits++;
        deps.logger.info("Mid-playback recovery escalated to Tier 3 progressive stream", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
          storageFormatId,
          ytDlpSelector,
          expectedSize: ctx.failedTarget.clen,
        });

        permitOwnedByBackground = true;
        claimOwnedByBackground = true;
        deps.diskWork.trackDiskJob(
          handle.done
            .then(({ filePath }) => {
              if (deps.diskWork.isStopped() || deps.ephemeralStore.isClosed()) {
                try {
                  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                } catch {
                  // Ignore
                }
                return;
              }
              // Verify final file DASH ranges + hashes before registering/promoting
              if (
                verifiedDashRanges &&
                !doesLocalFileMatchDashRanges(
                  filePath,
                  ctx.failedTarget.mimeType,
                  verifiedDashRanges,
                )
              ) {
                try {
                  if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
                } catch {
                  // Ignore
                }
                for (const binding of activeEntry.bindings) {
                  deps.invalidateVideoIfTargetMatches(
                    ctx.videoId,
                    binding.formatId,
                    binding.progressiveTarget,
                  );
                }
                return;
              }
              const entryMeta: EphemeralEntryMeta = {
                formatId: ctx.cacheFormatId,
                layout: formatDashLayoutKey(verifiedDashRanges),
                rev: targetRev,
                xtags: targetXtags,
                initHash: verifiedDashRanges?.initHash,
                indexHash: verifiedDashRanges?.indexHash,
              };
              // Release reservation immediately before register() so cleanup() never double-counts
              deps.ephemeralStore.releaseReservation(reserveKey);
              deps.ephemeralStore.register(
                ctx.videoId,
                storageFormatId,
                filePath,
                ctx.failedTarget.mimeType,
                entryMeta,
              );
              const rec = deps.cache.get(ctx.videoId);
              if (rec) {
                for (const binding of activeEntry.bindings) {
                  const cur = rec.targetsByFid.get(binding.formatId);
                  if (cur === binding.progressiveTarget) {
                    promoteToLocalTarget(
                      ctx.videoId,
                      binding.formatId,
                      binding.itag,
                      filePath,
                      storeKey,
                      ctx.failedTarget.mimeType,
                      deps.cache,
                      verifiedDashRanges,
                      targetRev,
                      targetXtags,
                      cur,
                    );
                  }
                }
              }
            })
            .catch((err) => {
              const errMsg = err instanceof Error ? err.message : String(err);
              const isIdleCancel = err instanceof Error && err.name === "IdleCancelledError";
              deps.logger.warn("Tier 3 progressive download terminated with error", {
                videoId: ctx.videoId,
                formatId: ctx.cacheFormatId,
                error: errMsg,
              });
              if (err instanceof Error && err.name === "SizeMismatchError") {
                for (const binding of activeEntry.bindings) {
                  deps.invalidateVideoIfTargetMatches(
                    ctx.videoId,
                    binding.formatId,
                    binding.progressiveTarget,
                  );
                }
                return;
              }
              const rec = deps.cache.get(ctx.videoId);
              for (const binding of activeEntry.bindings) {
                binding.fallbackTarget.stale = false;
                if (!isIdleCancel) {
                  binding.fallbackTarget.tier3CooldownUntil = Date.now() + 60_000;
                }
                const cur = rec?.targetsByFid.get(binding.formatId);
                if (rec && cur === binding.progressiveTarget) {
                  rec.targetsByFid.set(binding.formatId, binding.fallbackTarget);
                  if (binding.itag > 0 && rec.targetsByItag.get(binding.itag) === cur) {
                    rec.targetsByItag.set(binding.itag, binding.fallbackTarget);
                  }
                }
              }
            })
            .finally(() => {
              deps.diskWork.deleteActiveProgressiveIfMatch(storeKey, activeEntry);
              deps.ephemeralStore.releaseReservation(reserveKey);
              deps.ephemeralStore.unpin(storeKey);
              releaseClaim();
              releasePermit();
            }),
        );

        return progressiveTarget;
      } catch (err) {
        if (err instanceof Error && err.name === "LayoutMismatchError") {
          deps.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
        } else if (!deps.diskWork.isStopped()) {
          ctx.failedTarget.tier3CooldownUntil = Date.now() + 60_000;
        }
        deps.logger.error("Tier 3 progressive mid-playback startup failed", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      } finally {
        if (!permitOwnedByBackground) {
          if (reservationActive) {
            deps.ephemeralStore.releaseReservation(reserveKey);
          }
          deps.ephemeralStore.unpin(storeKey);
          releasePermit();
        }
      }
    }

    // Fallback non-progressive path (unknown exact clen, late-Cues WebM beyond startup window,
    // non-DASH with rev/xtags, or runner without progressive support): verifies completed file before serving!
    let fallbackPermit: () => void;
    try {
      fallbackPermit = await deps.tier3Semaphore.acquirePermit(5_000);
    } catch {
      deps.logger.warn("Skipping Tier 3 fallback buffer: concurrent Tier 3 slots busy", {
        videoId: ctx.videoId,
        formatId: ctx.cacheFormatId,
      });
      return null;
    }
    try {
      if (deps.diskWork.isStopped()) return null;
      const recheck = findAndReuseValidLocal(ctx, deps.ephemeralStore, deps.cache);
      if (recheck) {
        return recheck;
      }

      const budgetBefore = deps.ephemeralStore.getAvailableBudgetFor(reserveKey);
      if (ctx.failedTarget.clen > 0) {
        if (!deps.ephemeralStore.reserveBytes(reserveKey, ctx.failedTarget.clen)) {
          deps.logger.warn(
            "Skipping Tier 3 fallback buffer: insufficient shared ephemeral disk budget",
            {
              videoId: ctx.videoId,
              formatId: ctx.cacheFormatId,
              clen: ctx.failedTarget.clen,
              maxCacheBytes,
            },
          );
          return null;
        }
      } else if (budgetBefore <= 0) {
        return null;
      }

      const downloadMaxBytes =
        ctx.failedTarget.clen > 0
          ? Math.min(maxCacheBytes, Math.max(ctx.failedTarget.clen, budgetBefore))
          : Math.min(maxCacheBytes, budgetBefore);
      const onStagingBytes = (bytes: number) =>
        deps.ephemeralStore.reserveBytes(reserveKey, Math.max(ctx.failedTarget.clen, bytes));

      deps.ephemeralStore.pin(storeKey);

      // Non-DASH targets carrying rev/xtags cannot verify container hashes; require exact clen
      // and never switch auth mode without re-verifying that auth mode serves the same metadata.
      if (
        !ctx.failedTarget.dashRanges &&
        (ctx.failedTarget.rev || ctx.failedTarget.xtags) &&
        ctx.failedTarget.clen <= 0
      ) {
        return null;
      }

      try {
        try {
          await deps.ytDlp.downloadFormat(ctx.videoId, primaryAttempt.selector, outPath, {
            useAuth: primaryAttempt.useAuth,
            maxBytes: downloadMaxBytes,
            onStagingBytes,
          });
        } catch (firstErr) {
          const isBudgetErr =
            firstErr instanceof Error && firstErr.name === "BudgetExceededError";
          const isTimeoutErr = firstErr instanceof YtDlpError && firstErr.kind === "timeout";
          if (
            !deps.diskWork.isStopped() &&
            !isBudgetErr &&
            !isTimeoutErr &&
            fallbackAttempt
          ) {
            const retryAttempt = await resolveVerifiedFallbackAttempt(
              ctx,
              fallbackAttempt,
              deps.ytDlp,
            );
            if (!retryAttempt) {
              throw firstErr;
            }
            await deps.ytDlp.downloadFormat(ctx.videoId, retryAttempt.selector, outPath, {
              useAuth: retryAttempt.useAuth,
              maxBytes: downloadMaxBytes,
              onStagingBytes,
            });
          } else {
            throw firstErr;
          }
        }

        if (deps.diskWork.isStopped() || deps.ephemeralStore.isClosed()) {
          try {
            if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
          } catch {
            // Ignore
          }
          return null;
        }

        const downloadedSize = fs.statSync(outPath).size;
        deps.ephemeralStore.releaseReservation(reserveKey);
        const allowedBytes = deps.ephemeralStore.getAvailableBudgetFor(reserveKey);
        if (downloadedSize > maxCacheBytes || downloadedSize > allowedBytes) {
          deps.logger.warn("Tier 3 downloaded file exceeded available cache budget; discarding", {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
            actualSize: downloadedSize,
            maxCacheBytes,
            allowedBytes,
          });
          try {
            if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
          } catch {
            // Ignore
          }
          ctx.failedTarget.tier3CooldownUntil = Date.now() + 5 * 60_000;
          return null;
        }
        // Verify byte length and DASH init/index compatibility BEFORE registering
        if (
          (ctx.failedTarget.clen > 0 && downloadedSize !== ctx.failedTarget.clen) ||
          !doesLocalFileMatchDashRanges(
            outPath,
            ctx.failedTarget.mimeType,
            ctx.failedTarget.dashRanges,
          )
        ) {
          deps.logger.warn("Tier 3 downloaded stream differs from original layout/size; forcing reload", {
            videoId: ctx.videoId,
            formatId: ctx.cacheFormatId,
            expectedClen: ctx.failedTarget.clen,
            actualSize: downloadedSize,
            expectedLayout: formatDashLayoutKey(ctx.failedTarget.dashRanges),
          });
          try {
            if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
          } catch {
            // Ignore
          }
          deps.markNeedsMetadataRefresh(ctx.videoId, ctx.cacheFormatId, ctx.failedTarget);
          return null;
        }
        const verifiedRanges = attachVerifiedLocalHashes(outPath, ctx.failedTarget.dashRanges);
        const targetRev =
          ctx.failedTarget.rev ??
          computeRepresentationRev({ lmt: ctx.failedTarget.lmt, dashRanges: verifiedRanges });
        const targetXtags = ctx.failedTarget.xtags ?? null;
        const entryMeta: EphemeralEntryMeta = {
          formatId: ctx.cacheFormatId,
          layout: formatDashLayoutKey(verifiedRanges),
          rev: targetRev,
          xtags: targetXtags,
          initHash: verifiedRanges?.initHash,
          indexHash: verifiedRanges?.indexHash,
        };
        deps.ephemeralStore.register(
          ctx.videoId,
          storageFormatId,
          outPath,
          ctx.failedTarget.mimeType,
          entryMeta,
        );
        const localTarget = promoteToLocalTarget(
          ctx.videoId,
          ctx.cacheFormatId,
          ctx.itag,
          outPath,
          storeKey,
          ctx.failedTarget.mimeType,
          deps.cache,
          verifiedRanges,
          targetRev,
          targetXtags,
          ctx.failedTarget,
        );
        deps.metrics.tier3Hits++;
        deps.logger.info("Mid-playback recovery escalated to Tier 3 ephemeral buffer", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
          storageFormatId,
          ytDlpSelector,
        });
        return localTarget;
      } catch (err) {
        if (!deps.diskWork.isStopped()) {
          ctx.failedTarget.tier3CooldownUntil = Date.now() + 60_000;
        }
        deps.logger.error("Tier 3 mid-playback buffer failed", {
          videoId: ctx.videoId,
          formatId: ctx.cacheFormatId,
          error: err instanceof Error ? err.message : String(err),
        });
        return null;
      } finally {
        deps.ephemeralStore.releaseReservation(reserveKey);
        deps.ephemeralStore.unpin(storeKey);
      }
    } finally {
      fallbackPermit();
    }
  } finally {
    if (!claimOwnedByBackground) {
      releaseClaim();
    }
  }
}
