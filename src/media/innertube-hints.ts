import { textOf } from "../innertube/mappers.ts";
import type { DashByteRanges } from "./container-probe.ts";
import type { CaptionTrackRef, ResolvedVideoRecord } from "./stream-target.ts";
import { isMembersOnlyOrPaywalledMessage } from "./ytdlp.ts";

export interface HintedRange extends DashByteRanges {
  clen?: number;
  isDrc?: boolean;
  lmt?: string;
}

export interface InnertubeMetaHints {
  rangesByKey: Map<string, HintedRange>;
  rangesByItag: Map<number, HintedRange>;
  colorByItag: Map<
    number,
    { primaries?: string; transferCharacteristics?: string; matrixCoefficients?: string }
  >;
  projectionByItag: Map<number, string>;
  authorThumbnails: Array<{ url: string; width: number; height: number }>;
  subCountText: string;
  genre: string;
  isFamilyFriendly: boolean;
  recommendedVideos: Array<Record<string, unknown>>;
  storyboards: ResolvedVideoRecord["storyboards"];
  captions: CaptionTrackRef[];
  title?: string;
  description?: string;
  author?: string;
  authorId?: string;
  viewCount?: number;
  likeCount?: number;
  published?: number;
  durationSec?: number;
  isListed?: boolean;
}

/**
 * Inspect an InnerTube `playability_status` object and return a user-facing
 * reason if the video is gated behind channel membership or payment/purchase.
 * Returns `null` for playable videos or non-paywall / client-specific errors.
 */
export function extractInnertubeMembersOnlyReason(playability: unknown): string | null {
  if (!playability || typeof playability !== "object") return null;
  const ps = playability as Record<string, any>;
  const status = String(ps.status || "").toUpperCase();
  if (status === "OK") return null;

  const reasonParts: string[] = [];
  const pushText = (val: unknown) => {
    const s = textOf(val).trim();
    if (s) reasonParts.push(s);
  };

  pushText(ps.reason);
  pushText(ps.subreason);
  if (Array.isArray(ps.messages)) {
    for (const msg of ps.messages) {
      pushText(msg);
    }
  }

  const errorScreen = ps.error_screen;
  const errorScreenType =
    typeof errorScreen?.type === "string"
      ? errorScreen.type
      : typeof errorScreen?.constructor?.type === "string"
        ? errorScreen.constructor.type
        : "";
  const isYpcPaywallScreen =
    errorScreenType === "PlayerLegacyDesktopYpcOffer" ||
    errorScreenType === "PlayerLegacyDesktopYpcTrailer" ||
    errorScreenType === "YpcTrailer";

  if (errorScreen && typeof errorScreen === "object") {
    pushText(errorScreen.reason);
    pushText(errorScreen.subreason);
    if (!isYpcPaywallScreen) {
      pushText(errorScreen.title);
    }
    pushText(errorScreen.description);
    pushText(errorScreen.offer_headline);
    pushText(errorScreen.offer_description);
    pushText(errorScreen.video_message);
    pushText(errorScreen.offer_button_text);
    if (errorScreen.content && typeof errorScreen.content === "object") {
      pushText(errorScreen.content.title);
      pushText(errorScreen.content.description);
    }
  }

  const combined = reasonParts.join(" ").trim();
  const isExplicitPaywallStatus = status === "MEMBERS_ONLY" || status === "PURCHASE_REQUIRED";

  if (
    isExplicitPaywallStatus ||
    isYpcPaywallScreen ||
    (combined && isMembersOnlyOrPaywalledMessage(combined))
  ) {
    return (
      textOf(ps.reason).trim() ||
      textOf(errorScreen?.reason).trim() ||
      textOf(errorScreen?.subreason).trim() ||
      textOf(errorScreen?.content?.title).trim() ||
      textOf(errorScreen?.content?.description).trim() ||
      textOf(errorScreen?.offer_description).trim() ||
      textOf(errorScreen?.video_message).trim() ||
      textOf(errorScreen?.offer_headline).trim() ||
      (!isYpcPaywallScreen ? textOf(errorScreen?.title).trim() : "") ||
      textOf(errorScreen?.description).trim() ||
      "This video requires channel membership or purchase."
    );
  }

  return null;
}
