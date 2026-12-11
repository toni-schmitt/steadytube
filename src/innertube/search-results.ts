import { mapYoutubeiChannelCard } from "./channel-mappers.ts";
import type { InvidiousSearchItem } from "./invidious-types.ts";
import { LOCKUP_VIDEO_CONTENT_TYPES } from "./lockup-video-card.ts";
import { LOCKUP_PLAYLIST_CONTENT_TYPES, mapYoutubeiPlaylistCard } from "./playlist-card.ts";
import { mapYoutubeiVideoNode } from "./video-card.ts";

export function mapSearchResultNode(node: unknown, origin: string): InvidiousSearchItem | null {
  if (!node || typeof node !== "object") return null;
  const obj = node as Record<string, any>;
  const t = String(obj.type || "");

  if (
    t === "Video" ||
    t === "CompactVideo" ||
    t === "GridVideo" ||
    t === "Movie" ||
    t === "ShortsLockupView" ||
    t === "ReelItem"
  ) {
    return mapYoutubeiVideoNode(obj, origin);
  }
  if (t === "Channel" || t === "CompactChannel" || t === "GridChannel") {
    return mapYoutubeiChannelCard(obj, origin);
  }
  if (t === "Playlist" || t === "GridPlaylist" || t === "CompactPlaylist" || t === "GridShow") {
    return mapYoutubeiPlaylistCard(obj, origin);
  }
  if (t === "LockupView") {
    const ct = String(obj.content_type || "");
    if (LOCKUP_VIDEO_CONTENT_TYPES.has(ct)) {
      return mapYoutubeiVideoNode(obj, origin);
    }
    if (ct === "CHANNEL") {
      return mapYoutubeiChannelCard(obj, origin);
    }
    if (LOCKUP_PLAYLIST_CONTENT_TYPES.has(ct)) {
      return mapYoutubeiPlaylistCard(obj, origin);
    }
  }
  return null;
}

function searchItemRichness(item: InvidiousSearchItem): number {
  if (item.type === "video") {
    let score = 0;
    if (item.author) score += 2;
    if (item.authorId) score += 2;
    if (item.lengthSeconds > 0) score += 1;
    if (item.published > 0) score += 1;
    if (item.description) score += 1;
    if (item.viewCount > 0) score += 1;
    return score;
  }
  if (item.type === "channel") {
    let score = 0;
    if (item.author) score += 2;
    if (item.description) score += 1;
    if (item.subCount > 0) score += 1;
    return score;
  }
  return (item.author ? 2 : 0) + (item.videoCount > 0 ? 1 : 0);
}

/**
 * Map a page of YouTube search results.
 * When `flattenShortsShelves` is true (used for explicit `type=shorts` searches),
 * flattens `GridShelfView` / `ReelShelf` carousels so Shorts-filtered searches return items
 * without flooding normal (`type=all` / `type=video`) searches with Shorts shelves.
 */
export function mapSearchResultsList(
  nodes: unknown[] | undefined | null,
  origin: string,
  seenKeys?: Set<string>,
  options?: { flattenShortsShelves?: boolean },
): InvidiousSearchItem[] {
  if (!Array.isArray(nodes) || nodes.length === 0) return [];
  const flattenShortsShelves = Boolean(options?.flattenShortsShelves);
  const out: InvidiousSearchItem[] = [];
  const seen = seenKeys ?? new Set<string>();
  const pageIndexByKey = new Map<string, number>();

  const pushUnique = (mapped: InvidiousSearchItem | null) => {
    if (!mapped) return;
    const key =
      mapped.type === "video"
        ? `v:${mapped.videoId}`
        : mapped.type === "channel"
          ? `c:${mapped.authorId}`
          : `p:${mapped.playlistId}`;
    const existingIdx = pageIndexByKey.get(key);
    if (existingIdx !== undefined) {
      if (searchItemRichness(mapped) > searchItemRichness(out[existingIdx]!)) {
        out[existingIdx] = mapped;
      }
      return;
    }
    if (seen.has(key)) return;
    seen.add(key);
    pageIndexByKey.set(key, out.length);
    out.push(mapped);
  };

  for (const node of nodes) {
    if (!node || typeof node !== "object") continue;
    const obj = node as Record<string, any>;
    const t = String(obj.type || "");
    if (t === "GridShelfView" || t === "ReelShelf") {
      if (!flattenShortsShelves) continue;
      const children: unknown[] = Array.isArray(obj.contents)
        ? obj.contents
        : Array.isArray(obj.items)
          ? obj.items
          : [];
      for (const child of children) {
        pushUnique(mapSearchResultNode(child, origin));
      }
      continue;
    }
    pushUnique(mapSearchResultNode(obj, origin));
  }

  return out;
}
