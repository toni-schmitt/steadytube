import { Mixins, YTNodes, type Types } from "youtubei.js";

const VALID_SEARCH_FEATURES = new Set<Types.Feature>([
  "hd",
  "subtitles",
  "creative_commons",
  "3d",
  "live",
  "purchased",
  "4k",
  "360",
  "location",
  "hdr",
  "vr180",
]);

const SEARCH_FEATURE_ALIASES: Record<string, Types.Feature> = {
  commons: "creative_commons",
  cc: "creative_commons",
  livestream: "live",
  fourk: "4k",
};

export function mapSearchFilters(url: URL): Types.SearchFilters {
  const filters: Types.SearchFilters = {};
  const sortBy = (
    url.searchParams.get("sort_by") ||
    url.searchParams.get("sort") ||
    url.searchParams.get("prioritize") ||
    ""
  ).toLowerCase();
  if (sortBy === "view_count" || sortBy === "views" || sortBy === "popularity") {
    filters.prioritize = "popularity";
  } else if (sortBy === "relevance") {
    filters.prioritize = "relevance";
  }

  const date = (url.searchParams.get("date") || "").toLowerCase();
  if (date === "today" || date === "week" || date === "month" || date === "year") {
    filters.upload_date = date;
  }

  const duration = (url.searchParams.get("duration") || "").toLowerCase();
  if (duration === "short" || duration === "under_three_mins") {
    filters.duration = "under_three_mins";
  } else if (duration === "medium" || duration === "three_to_twenty_mins") {
    filters.duration = "three_to_twenty_mins";
  } else if (duration === "long" || duration === "over_twenty_mins") {
    filters.duration = "over_twenty_mins";
  }

  const type = (url.searchParams.get("type") || "").toLowerCase();
  if (
    type === "video" ||
    type === "shorts" ||
    type === "channel" ||
    type === "playlist" ||
    type === "movie"
  ) {
    filters.type = type;
  } else if (type === "film") {
    filters.type = "movie";
  }

  const rawFeatures = url.searchParams.getAll("features");
  if (rawFeatures.length > 0) {
    const parsed = new Set<Types.Feature>();
    for (const entry of rawFeatures) {
      for (const token of entry.split(",")) {
        const raw = token.trim().toLowerCase();
        const normalized = (SEARCH_FEATURE_ALIASES[raw] ?? raw) as Types.Feature;
        if (VALID_SEARCH_FEATURES.has(normalized)) {
          parsed.add(normalized);
        }
      }
    }
    if (parsed.size > 0) {
      filters.features = [...parsed].sort();
    }
  }

  return filters;
}

/**
 * Advance a youtubei.js Search feed to its next continuation page safely.
 * youtubei.js v18.3.0's `Search` constructor throws when a headerless continuation
 * returns `AppendContinuationItemsAction` (e.g. `type=shorts` pagination) because it
 * casts `on_response_received_commands` to `ReloadContinuationItemsCommand`.
 * Reading `getContinuationData()` via `Mixins.Feed` avoids that cast crash.
 */
export async function getNextSearchPage(lastResult: any): Promise<any> {
  if (typeof lastResult?.getContinuationData === "function" && lastResult.actions) {
    const data = await lastResult.getContinuationData();
    if (!data) {
      return { results: [], has_continuation: false };
    }
    const feed = new Mixins.Feed(lastResult.actions, data, true);
    const page: any = feed.page;
    const rawContents: any =
      page?.contents_memo?.getType?.(YTNodes.SectionList)?.[0]?.contents ||
      page?.on_response_received_commands_memo?.getType?.(YTNodes.SectionList)?.[0]?.contents ||
      page?.on_response_received_commands?.find?.(
        (cmd: any) => Array.isArray(cmd?.contents) && cmd.contents.length > 0,
      )?.contents ||
      [];
    const results: unknown[] = [];
    for (const entry of rawContents) {
      if (entry?.type === "ItemSection" && Array.isArray(entry.contents)) {
        results.push(...entry.contents);
      } else if (
        entry &&
        entry.type !== "ContinuationItem" &&
        entry.type !== "ContinuationItemView"
      ) {
        results.push(entry);
      }
    }
    return {
      results,
      has_continuation: feed.has_continuation,
      actions: feed.actions,
      getContinuationData: () => feed.getContinuationData(),
    };
  }
  return await lastResult.getContinuation();
}
