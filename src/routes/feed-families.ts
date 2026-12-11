import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.ts";
import type { Logger } from "../logger.ts";

export const VALID_FEED_ID = /^[A-Za-z0-9_-]{8,64}$/;
const SLOW_FEED_THRESHOLD_MS = 1_000;
const FEED_FAMILIES_FILENAME = "rss-families.json";
const FEED_FAMILIES_SAVE_DEBOUNCE_MS = 2_000;

// Requests within one refresh arrive ~70 ms apart; a feed family idle this long starts a new refresh.
const FEED_REFRESH_GAP_MS = 60_000;
// Feeds no refresh has asked for in this long (e.g. unsubscribed channels) stop being prefetched.
const FEED_REMEMBER_MS = 30 * 24 * 60 * 60 * 1000;
const FEED_REMEMBER_MAX = 2000;

export type FeedKind = "playlist" | "channel";

interface RememberedFeed {
  requestedAt: number;
  slowMs: number;
}

interface FeedFamilyState {
  lastRequestAt: number;
  ids: Map<string, RememberedFeed>;
}

interface PersistedFeedFamilies {
  version: 1;
  families: Record<string, Array<{ id: string; requestedAt: number; slowMs?: number }>>;
}

/**
 * Merges one family's entries from disk and from memory, dropping entries older than
 * FEED_REMEMBER_MS. For an id on both sides, requestedAt is the later of the two, and slowMs comes
 * from the side with the later request (memory on a tie), or from the other side when that is 0.
 */
function mergeRememberedFeeds(
  diskIds: Map<string, RememberedFeed> | undefined,
  memIds: Map<string, RememberedFeed> | undefined,
  now: number,
): Map<string, RememberedFeed> {
  const combined = new Map<string, RememberedFeed>();
  if (diskIds) {
    for (const [id, meta] of diskIds) {
      if (now - meta.requestedAt <= FEED_REMEMBER_MS) {
        combined.set(id, { ...meta });
      }
    }
  }
  if (memIds) {
    for (const [id, memMeta] of memIds) {
      if (now - memMeta.requestedAt > FEED_REMEMBER_MS) continue;
      const prev = combined.get(id);
      if (!prev) {
        combined.set(id, { ...memMeta });
      } else {
        const requestedAt = Math.max(prev.requestedAt, memMeta.requestedAt);
        const slowMs =
          memMeta.requestedAt >= prev.requestedAt
            ? (memMeta.slowMs > 0 ? memMeta.slowMs : prev.slowMs)
            : (prev.slowMs > 0 ? prev.slowMs : memMeta.slowMs);
        combined.set(id, { requestedAt, slowMs });
      }
    }
  }
  return combined;
}

export class FeedFamilyHistory {
  private readonly feedFamilies = new Map<string, FeedFamilyState>();
  private readonly feedFamiliesPath: string;
  private feedFamiliesDirty = false;
  private feedFamiliesSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly config: AppConfig,
    private readonly logger: Logger,
    private readonly persistFeedFamilies: boolean,
    private readonly canPersistFeedFamilies: () => boolean,
  ) {
    this.feedFamiliesPath = path.join(config.cacheDir, FEED_FAMILIES_FILENAME);
    if (this.persistFeedFamilies) {
      this.loadFeedFamiliesFromDisk();
    }
  }

  stop(): void {
    this.stopped = true;
    if (this.feedFamiliesSaveTimer) {
      clearTimeout(this.feedFamiliesSaveTimer);
      this.feedFamiliesSaveTimer = null;
    }
    this.flushFeedFamilies();
  }

  private getFeedFamilyKey(kind: FeedKind, id: string): string {
    if (kind !== "playlist" || !id.startsWith("UU")) return kind;
    // "UU" plus the 22 characters after "UC" in a channel id is the channel's plain uploads playlist.
    // UULF/UUSH/UULV put a type before those 22 characters: a channel's videos/shorts/live playlists,
    // each refreshed by its own FreeTube tab.
    return id.length === 24 ? "UU" : id.slice(0, 4);
  }

  private readFeedFamiliesFile(): Map<string, Map<string, RememberedFeed>> {
    const parsedFamilies = new Map<string, Map<string, RememberedFeed>>();
    if (!fs.existsSync(this.feedFamiliesPath)) return parsedFamilies;
    const raw = fs.readFileSync(this.feedFamiliesPath, "utf8");
    const parsed = JSON.parse(raw) as Partial<PersistedFeedFamilies>;
    if (!parsed || parsed.version !== 1 || !parsed.families || typeof parsed.families !== "object") {
      return parsedFamilies;
    }
    const now = Date.now();
    for (const [familyKey, entries] of Object.entries(parsed.families)) {
      if (!familyKey || familyKey.length > 32 || !Array.isArray(entries)) continue;
      const ids = new Map<string, RememberedFeed>();
      for (const item of entries) {
        if (!item || typeof item !== "object") continue;
        if (typeof item.id !== "string" || !VALID_FEED_ID.test(item.id)) continue;
        if (typeof item.requestedAt !== "number" || !Number.isFinite(item.requestedAt)) continue;
        if (now - item.requestedAt > FEED_REMEMBER_MS) continue;
        const slowMs =
          typeof item.slowMs === "number" && Number.isFinite(item.slowMs) && item.slowMs > 0
            ? Math.min(Math.round(item.slowMs), 60_000)
            : 0;
        ids.delete(item.id);
        ids.set(item.id, { requestedAt: item.requestedAt, slowMs });
        if (ids.size > FEED_REMEMBER_MAX) {
          ids.delete(ids.keys().next().value!);
        }
      }
      if (ids.size > 0) {
        parsedFamilies.set(familyKey, ids);
      }
    }
    return parsedFamilies;
  }

  private loadFeedFamiliesFromDisk(): void {
    try {
      const parsedFamilies = this.readFeedFamiliesFile();
      for (const [familyKey, ids] of parsedFamilies) {
        // Initialize lastRequestAt to 0 so the very first refresh after a restart prefetches immediately.
        this.feedFamilies.set(familyKey, { lastRequestAt: 0, ids });
      }
    } catch (err) {
      this.logger.debug("Ignoring unreadable persisted RSS feed families file", {
        path: this.feedFamiliesPath,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private scheduleSaveFeedFamilies(): void {
    this.feedFamiliesDirty = true;
    if (!this.persistFeedFamilies || this.stopped) return;
    if (this.feedFamiliesSaveTimer) return;
    this.feedFamiliesSaveTimer = setTimeout(() => {
      this.feedFamiliesSaveTimer = null;
      this.flushFeedFamilies();
    }, FEED_FAMILIES_SAVE_DEBOUNCE_MS);
    this.feedFamiliesSaveTimer.unref?.();
  }

  private flushFeedFamilies(): void {
    if (!this.persistFeedFamilies || !this.feedFamiliesDirty) return;
    // Only the instance owning the cache directory lock may write rss-families.json,
    // preventing standby instances from clobbering the primary's remembered feed history.
    // Keep feedFamiliesDirty set so a standby that later acquires the lock reconciles and flushes.
    if (!this.canPersistFeedFamilies()) return;

    const now = Date.now();
    let diskFamilies = new Map<string, Map<string, RememberedFeed>>();
    try {
      diskFamilies = this.readFeedFamiliesFile();
    } catch {
      // Ignore unreadable prior file and overwrite cleanly below.
    }

    const allFamilyKeys = new Set<string>([...diskFamilies.keys(), ...this.feedFamilies.keys()]);
    const families: PersistedFeedFamilies["families"] = {};

    for (const familyKey of allFamilyKeys) {
      const memFamily = this.feedFamilies.get(familyKey);
      const combined = mergeRememberedFeeds(diskFamilies.get(familyKey), memFamily?.ids, now);
      if (combined.size === 0) continue;

      // Sort least-recently-requested first so the cap evicts the stalest entries consistently.
      const sorted = Array.from(combined.entries()).sort((a, b) => a[1].requestedAt - b[1].requestedAt);
      const bounded = sorted.length > FEED_REMEMBER_MAX ? sorted.slice(-FEED_REMEMBER_MAX) : sorted;

      if (!this.stopped) {
        this.feedFamilies.set(familyKey, {
          lastRequestAt: memFamily?.lastRequestAt ?? 0,
          ids: new Map(bounded),
        });
      }

      families[familyKey] = bounded.map(([id, meta]) => ({
        id,
        requestedAt: meta.requestedAt,
        ...(meta.slowMs > 0 ? { slowMs: meta.slowMs } : {}),
      }));
    }

    // Cleared only once the file is replaced, so a failed write is retried by the next flush.
    if (this.writeFeedFamiliesFile({ version: 1, families })) {
      this.feedFamiliesDirty = false;
    }
  }

  /**
   * Writes through a temp file and a rename, so a failed write leaves the previous file intact.
   * Returns whether the file was replaced.
   */
  private writeFeedFamiliesFile(payload: PersistedFeedFamilies): boolean {
    const tmpPath = `${this.feedFamiliesPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      fs.mkdirSync(this.config.cacheDir, { recursive: true });
      fs.writeFileSync(tmpPath, JSON.stringify(payload), { mode: 0o600 });
      fs.renameSync(tmpPath, this.feedFamiliesPath);
      return true;
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore temp cleanup errors
      }
      this.logger.debug("Failed to persist RSS feed families", {
        path: this.feedFamiliesPath,
        error: err instanceof Error ? err.message : String(err),
      });
      return false;
    }
  }

  recordFeedLatency(kind: FeedKind, id: string, elapsedMs: number): void {
    const family = this.feedFamilies.get(this.getFeedFamilyKey(kind, id));
    if (!family) return;
    const entry = family.ids.get(id);
    if (!entry) return;
    const measured = Math.max(0, Math.min(Math.round(elapsedMs), 60_000));
    // Jump immediately on slow measurements, decay gradually on fast ones so intermittently slow
    // channels (e.g. 3+ s when cold on YouTube's edge, 350 ms when warm) keep getting prefetched first.
    const nextSlowMs =
      measured > entry.slowMs ? measured : Math.round(entry.slowMs * 0.7 + measured * 0.3);
    if (nextSlowMs !== entry.slowMs) {
      entry.slowMs = nextSlowMs;
      this.scheduleSaveFeedFamilies();
    }
  }

  /**
   * FreeTube sends a whole subscription refresh at once, but Chromium only opens ~6 connections
   * per host, so ~300 feeds at ~370 ms upstream each take 20+ s. On the first request of a
   * refresh, fetch every feed of the same family that earlier refreshes asked for, at full
   * upstream concurrency; FreeTube's queued requests then join those fetches or hit the cache.
   * Records the request and returns the feeds to prefetch in queue order; the list is empty
   * unless this request starts a refresh.
   */
  prefetchFeedFamily(kind: FeedKind, id: string): string[] {
    const familyKey = this.getFeedFamilyKey(kind, id);
    const now = Date.now();
    let family = this.feedFamilies.get(familyKey);
    if (!family) {
      family = { lastRequestAt: 0, ids: new Map() };
      this.feedFamilies.set(familyKey, family);
    }
    const startsRefresh = now - family.lastRequestAt > FEED_REFRESH_GAP_MS;
    family.lastRequestAt = now;
    // Re-insert so Map order stays least-recently-requested first for the size cap.
    const existing = family.ids.get(id);
    family.ids.delete(id);
    family.ids.set(id, { requestedAt: now, slowMs: existing?.slowMs ?? 0 });
    if (family.ids.size > FEED_REMEMBER_MAX) family.ids.delete(family.ids.keys().next().value!);
    this.scheduleSaveFeedFamilies();
    if (!startsRefresh) return [];

    const candidates: Array<{ id: string; slowMs: number }> = [];
    for (const [knownId, meta] of family.ids) {
      if (now - meta.requestedAt > FEED_REMEMBER_MS) {
        family.ids.delete(knownId);
        this.scheduleSaveFeedFamilies();
        continue;
      }
      if (knownId !== id) {
        candidates.push({ id: knownId, slowMs: meta.slowMs });
      }
    }

    // Start the slowest known feeds (e.g. 2-4 s channels) immediately at t=0 so they run in
    // parallel with the bulk of the refresh instead of adding seconds to the tail, while capping
    // promotions to 25% of workers so FreeTube's front-of-list requests still get prefetched first.
    const maxPromotedSlow = Math.max(1, Math.floor(this.config.rss.maxConcurrentUpstream / 4));
    const promotedSlow = candidates
      .filter((c) => c.slowMs >= SLOW_FEED_THRESHOLD_MS)
      .sort((a, b) => b.slowMs - a.slowMs)
      .slice(0, maxPromotedSlow);
    const promotedSet = new Set(promotedSlow.map((c) => c.id));

    return [...promotedSlow, ...candidates.filter((c) => !promotedSet.has(c.id))].map((c) => c.id);
  }
}
