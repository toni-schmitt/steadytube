import type { AppConfig } from "../config.ts";
import type { MidPlaybackRecoveryContext } from "./recovery-identity.ts";
import type { RemoteRecoveryOutcome } from "./recovery-remote.ts";
import type { StreamTargetRemote } from "./stream-target.ts";
import { findMatchingYtDlpFormatId } from "./ytdlp-formats.ts";
import { YtDlpError, type YtDlpRunner } from "./ytdlp.ts";

// A yt-dlp format_id selector verified in the auth mode the download runs in
export interface Tier3Attempt {
  useAuth: boolean;
  selector: string;
}

export interface Tier3FallbackAttempt {
  useAuth: boolean;
  // Absent when no selector is verified in this auth mode yet; resolveVerifiedFallbackAttempt
  // verifies one before the retry
  selector?: string;
}

export interface Tier3Attempts {
  primaryAttempt: Tier3Attempt | null;
  fallbackAttempt: Tier3FallbackAttempt | null;
}

// A selector lookup that is still running. runTier3Phase awaits `lookup` itself: awaiting it in
// a helper would settle the shared Tier 3 in-flight promise a microtask later.
export interface PendingTier3AttemptLookup {
  lookup: Promise<Tier3Attempt | "timeout" | null>;
  // Whether an anonymous match gets a signed-in fallback attempt
  fallbackToAuth: boolean;
}

async function resolveYtDlpFormatIdForMode(
  videoId: string,
  target: StreamTargetRemote,
  useAuth: boolean,
  ytDlp: YtDlpRunner,
): Promise<Tier3Attempt | "timeout" | null> {
  try {
    const ytInfo = await ytDlp.extractVideoInfo(videoId, { useAuth });
    const selector = findMatchingYtDlpFormatId(ytInfo.formats || [], {
      formatId: target.ytDlpFormatId ?? target.formatId,
      itag: target.itag,
      clen: target.clen,
      isDrc: target.isDrc,
      lmt: target.lmt,
      xtags: target.xtags,
    });
    return selector ? { useAuth, selector } : null;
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
): Promise<Tier3Attempt | "timeout" | null> {
  const initialUseAuth = target.tier === 2 && config.playback.authFallback.enabled;
  const matched = await resolveYtDlpFormatIdForMode(videoId, target, initialUseAuth, ytDlp);
  if (matched === "timeout") return "timeout";
  if (matched) return matched;
  if (!initialUseAuth && config.playback.authFallback.enabled) {
    const authMatched = await resolveYtDlpFormatIdForMode(videoId, target, true, ytDlp);
    if (authMatched === "timeout") return "timeout";
    if (authMatched) return authMatched;
  }
  return null;
}

// Verify the selector in the destination auth mode before switching download modes
export async function resolveVerifiedFallbackAttempt(
  ctx: MidPlaybackRecoveryContext,
  fallbackAttempt: Tier3FallbackAttempt | null,
  ytDlp: YtDlpRunner,
): Promise<Tier3Attempt | null> {
  if (!fallbackAttempt) return null;
  if (fallbackAttempt.selector) {
    return { useAuth: fallbackAttempt.useAuth, selector: fallbackAttempt.selector };
  }
  const matched = await resolveYtDlpFormatIdForMode(
    ctx.videoId,
    ctx.failedTarget,
    fallbackAttempt.useAuth,
    ytDlp,
  );
  if (!matched || matched === "timeout") {
    return null;
  }
  return matched;
}

function onlyPrimaryAttempt(primaryAttempt: Tier3Attempt): Tier3Attempts {
  return { primaryAttempt, fallbackAttempt: null };
}

function noTier3Attempts(): Tier3Attempts {
  return { primaryAttempt: null, fallbackAttempt: null };
}

// Pick the real yt-dlp format_id selector per auth mode (never blindly pass synthetic InnerTube
// IDs, and never let a signed-in mismatch discard a verified anonymous selector). Returns the
// attempts directly when the remote phase already settled them, or the selector lookup to await.
export function planTier3Attempts(
  ctx: MidPlaybackRecoveryContext,
  remoteOutcome: RemoteRecoveryOutcome,
  config: AppConfig,
  ytDlp: YtDlpRunner,
): Tier3Attempts | PendingTier3AttemptLookup {
  const authEnabled = config.playback.authFallback.enabled;
  const anonState = remoteOutcome.anonSelector;
  const authState = remoteOutcome.authSelector;

  if (ctx.failedTarget.tier === 2 && authEnabled) {
    if (authState.status === "matched") {
      return onlyPrimaryAttempt({ useAuth: true, selector: authState.selector });
    }
    if (authState.status !== "unchecked") return noTier3Attempts();
    if (authState.selector) {
      return onlyPrimaryAttempt({ useAuth: true, selector: authState.selector });
    }
    return {
      lookup: resolveYtDlpFormatIdForMode(ctx.videoId, ctx.failedTarget, true, ytDlp),
      fallbackToAuth: false,
    };
  }
  if (anonState.status === "matched") {
    return {
      primaryAttempt: { useAuth: false, selector: anonState.selector },
      fallbackAttempt:
        authEnabled && authState.status !== "unmatched"
          ? {
              useAuth: true,
              selector: authState.status === "matched" ? authState.selector : undefined,
            }
          : null,
    };
  }
  if (authEnabled && authState.status === "matched") {
    // Prefer a freshly matched signed-in selector over an unchecked cached anonymous one,
    // and allow falling back to anonymous if unchecked and verified after a retryable failure
    return {
      primaryAttempt: { useAuth: true, selector: authState.selector },
      fallbackAttempt: anonState.status === "unchecked" ? { useAuth: false } : null,
    };
  }
  // Anon was checked and unmatched, and auth did not match -> skip Tier 3
  if (anonState.status === "unmatched") return noTier3Attempts();
  if (anonState.selector) {
    if (authState.status === "unmatched") {
      return {
        lookup: resolveYtDlpFormatIdForMode(ctx.videoId, ctx.failedTarget, false, ytDlp),
        fallbackToAuth: false,
      };
    }
    return {
      primaryAttempt: { useAuth: false, selector: anonState.selector },
      fallbackAttempt: authEnabled ? { useAuth: true } : null,
    };
  }
  if (authState.status === "unmatched") return noTier3Attempts();
  return {
    lookup: resolveYtDlpFormatIdForTarget(ctx.videoId, ctx.failedTarget, config, ytDlp),
    fallbackToAuth: authEnabled,
  };
}

export function finishTier3AttemptLookup(
  matched: Tier3Attempt | "timeout" | null,
  fallbackToAuth: boolean,
): Tier3Attempts | "timeout" {
  if (matched === "timeout") return "timeout";
  if (!matched) return noTier3Attempts();
  return {
    primaryAttempt: matched,
    fallbackAttempt: !matched.useAuth && fallbackToAuth ? { useAuth: true } : null,
  };
}
