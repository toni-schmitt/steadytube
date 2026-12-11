import type { InnertubeMetaHints } from "../../src/media/innertube-hints.ts";

// The hints fetchInnertubeHints returns when its lookup finds nothing, with `overrides` applied.
export function makeEmptyHints(overrides: Partial<InnertubeMetaHints> = {}): InnertubeMetaHints {
  return {
    rangesByKey: new Map(),
    rangesByItag: new Map(),
    colorByItag: new Map(),
    projectionByItag: new Map(),
    authorThumbnails: [],
    subCountText: "",
    genre: "",
    isFamilyFriendly: true,
    recommendedVideos: [],
    storyboards: [],
    captions: [],
    ...overrides,
  };
}
