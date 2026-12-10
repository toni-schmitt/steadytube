import type { DashByteRanges } from "../media/container-probe.ts";

export type { AdaptiveFormatOutput } from "../media/dash-manifest.ts";
export {
  buildMimeTypeFromYtDlp,
  buildProxyPlaybackUrl,
  buildStaticDashMpdXml,
  inferAudioQuality,
} from "../media/dash-manifest.ts";
export {
  mapChannelHeaderAndMeta,
  mapYoutubeiChannelCard,
} from "./channel-mappers.ts";
export { mapCommentThreadToInvidious } from "./comment-mapper.ts";
export type {
  InvidiousChannelCard,
  InvidiousComment,
  InvidiousPlaylistCard,
  InvidiousSearchItem,
  InvidiousThumbnail,
  InvidiousVideoCard,
} from "./invidious-types.ts";
export {
  parseRelativeTimeToUnixSec,
  parseScheduledTimeToUnixSec,
  parseUploadDateToUnixSec,
} from "./mapper-dates.ts";
export {
  CACHE_ORIGIN,
  buildVideoThumbnails,
  descriptionToHtml,
  escapeHtml,
  formatCompactCount,
  normalizeAuthorThumbnails,
  normalizeHttpsUrl,
  parseCompactNumber,
  parseDurationTextToSeconds,
  rebindThumbnailsOrigin,
  rebindUrlOrigin,
  rewriteImageToOrigin,
  textOf,
} from "./mapper-helpers.ts";
export { mapYoutubeiPlaylistCard } from "./playlist-card.ts";
export {
  mapSearchResultNode,
  mapSearchResultsList,
} from "./search-results.ts";
export { buildStoryboardWebVtt } from "./storyboard-vtt.ts";
export { mapYoutubeiVideoNode } from "./video-card.ts";

export type { DashByteRanges };
