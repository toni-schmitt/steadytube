import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../logger.ts";
import { noopLogger } from "../logger.ts";
import {
  getMetaSidecarPath,
  isRegularFile,
  META_SIDECAR_SUFFIX,
  readMetaSidecar,
  unlinkWithMetaSidecar,
  writeMetaSidecar,
} from "./meta-sidecar.ts";
import { tryOsFlockExNb } from "./os-flock.ts";
import {
  serveFile,
  serveProgressive,
  type ProgressiveStreamSource,
} from "./serve.ts";
import {
  activeStagingDirs,
  extractStagingOwnerPid,
  isPidAlive,
} from "./staging-registry.ts";

export { parseHttpRangeHeader, type ParsedByteRange } from "./http-range.ts";
export type { ProgressiveStreamSource } from "./serve.ts";
export {
  registerActiveStagingDir,
  unregisterActiveStagingDir,
} from "./staging-registry.ts";

export interface EphemeralEntryMeta {
  /** Logical client formatId (e.g. "137" or "tier3-v-137") */
  formatId?: string;
  /** Exact MIME type persisted across restarts (prevents .webm audio -> video/webm fallback) */
  mimeType?: string;
  /** Authoritative DASH layout key ("<init>_<index>") */
  layout?: string | null;
  /** Authoritative representation revision (lmt or init/index digest) */
  rev?: string | null;
  /** Upstream source revision (lmt) bound to cold Tier 3 cached tracks */
  sourceRev?: string | null;
  /** Upstream exact content length bound to cold Tier 3 cached tracks (before optional remux) */
  sourceClen?: number;
  /** Audio/variant xtags if present */
  xtags?: string | null;
  initHash?: string;
  indexHash?: string;
}

export interface EphemeralFileEntry {
  key: string;
  filePath: string;
  size: number;
  mimeType: string;
  createdAt: number;
  lastAccessedAt: number;
  meta?: EphemeralEntryMeta;
}

const LOCK_FILENAME = ".steadytube.lock";
const FLOCK_FILENAME = ".steadytube.flock";
const CACHE_MARKER_FILENAME = ".steadytube.cache-v1";
const KNOWN_MEDIA_FILE_RE = /\.(?:mp4|webm|m4a)$/i;
const KNOWN_WEBM_AUDIO_ITAG_RE = /^(?:171|172|249|250|251|338|380|600)(?:\D|$)/;

const activeStoreLocks = new Map<string, symbol>();

function sanitizeSegment(input: string, label: string): string {
  // Explicitly reject path separators and traversal sequences
  if (input.includes("/") || input.includes("\\") || input.includes("..")) {
    throw new Error(`Invalid ephemeral cache ${label} segment`);
  }
  const cleaned = input.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  if (!cleaned || /^_+$/.test(cleaned)) {
    throw new Error(`Invalid ephemeral cache ${label} segment`);
  }
  return cleaned;
}

export interface EphemeralStoreOptions {
  /** Skip initial startup scan in constructor (call `initialize()` after binding server port) */
  deferScan?: boolean;
  /** Adopt an existing non-empty unmarked directory (used only for the unconfigured default cacheDir) */
  adoptUnmarked?: boolean;
}

function hasValidCacheMarker(dir: string): boolean {
  const markerPath = path.join(dir, CACHE_MARKER_FILENAME);
  try {
    const st = fs.lstatSync(markerPath);
    return st.isFile() && st.size === 0;
  } catch {
    return false;
  }
}

export class EphemeralStore {
  private readonly resolvedBaseDir: string;
  private readonly adoptUnmarked: boolean;
  private readonly entries = new Map<string, EphemeralFileEntry>();
  private readonly retiredEntriesByKey = new Map<string, EphemeralFileEntry[]>();
  private readonly failedUnlinkEntries = new Map<string, EphemeralFileEntry>();
  private readonly retiredPaths = new Set<string>();
  private readonly pinnedCounts = new Map<string, number>();
  private readonly reservedBytesByKey = new Map<string, number>();
  private readonly lockToken = Symbol("ephemeral-store-lock");
  private readonly lockId = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
  private lockFd: number | null = null;
  private ownsCleanupLock = false;
  private initialized = false;
  private closed = false;
  private periodicCleanupIntervalMs: number | null = null;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly baseDir: string,
    private readonly maxCacheBytes: number,
    private readonly ttlMs: number,
    private readonly logger: Logger = noopLogger,
    options: EphemeralStoreOptions = {},
  ) {
    this.adoptUnmarked = Boolean(options.adoptUnmarked);
    this.resolvedBaseDir = path.resolve(this.baseDir);
    this.ensureOwnedCacheDir();
    if (!options.deferScan) {
      this.initialize();
    }
  }

  private ensureCacheMarker(): void {
    const markerPath = path.join(this.resolvedBaseDir, CACHE_MARKER_FILENAME);
    try {
      const fd = fs.openSync(markerPath, "wx");
      fs.closeSync(fd);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && hasValidCacheMarker(this.resolvedBaseDir)) {
        return;
      }
      throw err;
    }
  }

  private ensureOwnedCacheDir(): void {
    const recoveryHint =
      "Point cacheDir (config.json) or STEADYTUBE_CACHE_DIR at an empty directory, or remove both settings to use the default cache directory.";
    const notDirError = () =>
      new Error(`Refusing cache directory path "${this.resolvedBaseDir}" because it is not a directory. ${recoveryHint}`);

    let dirExists = false;
    try {
      const st = fs.statSync(this.resolvedBaseDir);
      if (!st.isDirectory()) {
        throw notDirError();
      }
      dirExists = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOTDIR") {
        throw notDirError();
      }
      if (code !== "ENOENT") {
        throw err;
      }
    }

    if (!dirExists) {
      try {
        fs.mkdirSync(this.resolvedBaseDir, { recursive: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if (code === "ENOTDIR" || code === "EEXIST") {
          throw notDirError();
        }
        throw err;
      }
    }

    if (hasValidCacheMarker(this.resolvedBaseDir)) {
      return;
    }

    if (this.adoptUnmarked) {
      // Default cacheDir belongs to SteadyTube; defer marker creation until lock acquisition.
      return;
    }

    const entries = fs.readdirSync(this.resolvedBaseDir, { withFileTypes: true });
    if (hasValidCacheMarker(this.resolvedBaseDir)) {
      return;
    }

    const isEmpty = entries.every((entry) => entry.isFile() && entry.name === ".DS_Store");
    if (isEmpty) {
      this.ensureCacheMarker();
      return;
    }

    if (hasValidCacheMarker(this.resolvedBaseDir)) {
      return;
    }

    throw new Error(
      `Refusing to use non-empty cache directory "${this.resolvedBaseDir}" without a SteadyTube cache marker (${CACHE_MARKER_FILENAME}). ${recoveryHint}`,
    );
  }

  hasExclusiveLock(): boolean {
    return this.ownsCleanupLock && !this.closed;
  }

  isClosed(): boolean {
    return this.closed;
  }

  initialize(): void {
    if (this.initialized || this.closed) return;
    this.initialized = true;
    this.scanExistingFiles();
  }

  startPeriodicCleanup(intervalMs = 5 * 60 * 1000): void {
    this.periodicCleanupIntervalMs = intervalMs;
    if (this.cleanupTimer || this.closed) return;
    this.cleanupTimer = setInterval(() => {
      this.cleanup();
    }, intervalMs);
    this.cleanupTimer.unref?.();
  }

  stopPeriodicCleanup(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
  }

  /**
   * Mark shutdown in progress: blocks all new lock acquisitions, reservations,
   * and registrations immediately while keeping the current lock held until
   * active disk jobs finish draining, after which `close()` releases the lock.
   */
  beginShutdown(): void {
    this.closed = true;
    this.stopPeriodicCleanup();
  }

  close(): void {
    this.closed = true;
    this.stopPeriodicCleanup();
    this.releaseCleanupLock();
  }

  private tryAcquireCleanupLock(isInitialScan = false): boolean {
    if (this.closed) return false;
    if (this.ownsCleanupLock) return true;
    const existingToken = activeStoreLocks.get(this.resolvedBaseDir);
    if (existingToken && existingToken !== this.lockToken) {
      return false;
    }

    const lockPath = path.join(this.resolvedBaseDir, LOCK_FILENAME);
    const flockPath = path.join(this.resolvedBaseDir, FLOCK_FILENAME);
    const tmpPath = `${lockPath}.tmp-${this.lockId}`;
    const payload = JSON.stringify({ pid: process.pid, lockId: this.lockId, ts: Date.now() });

    const finalizeOwnership = (heldFd: number | null): boolean => {
      this.lockFd = heldFd;
      activeStoreLocks.set(this.resolvedBaseDir, this.lockToken);
      this.ownsCleanupLock = true;
      if (this.adoptUnmarked) {
        try {
          this.ensureCacheMarker();
        } catch (err) {
          this.logger.warn("Failed to write SteadyTube cache marker in default cacheDir", {
            markerPath: path.join(this.resolvedBaseDir, CACHE_MARKER_FILENAME),
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      // Standby takeover after startup: rebuild disk inventory under the newly acquired lock
      // and ensure periodic cleanup is running BEFORE admitting any new writes.
      if (!isInitialScan && this.initialized) {
        this.rescanExistingFilesUnderLock();
        if (this.periodicCleanupIntervalMs !== null && !this.cleanupTimer && !this.closed) {
          this.startPeriodicCleanup(this.periodicCleanupIntervalMs);
        }
      }
      return true;
    };

    // Primary path (macOS & Linux): kernel-enforced exclusive flock on a never-unlinked inode.
    // The OS guarantees mutual exclusion across processes and releases instantly on crash/exit,
    // eliminating stale-lock reclaim races and timer-based guard theft.
    let openedFlockFd: number | null = null;
    try {
      openedFlockFd = fs.openSync(flockPath, "a+");
      const osLocked = tryOsFlockExNb(openedFlockFd);
      if (osLocked === false) {
        fs.closeSync(openedFlockFd);
        return false;
      }
      if (osLocked === true) {
        try {
          const tmpFd = fs.openSync(tmpPath, "wx");
          try {
            fs.writeFileSync(tmpFd, payload);
          } finally {
            fs.closeSync(tmpFd);
          }
          fs.renameSync(tmpPath, lockPath);
        } catch {
          try {
            if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
          } catch {
            // Ignore
          }
          try {
            fs.closeSync(openedFlockFd);
          } catch {
            // Ignore
          }
          return false;
        }
        return finalizeOwnership(openedFlockFd);
      }
      // OS flock unavailable on this platform; close and fall back to serialized guard directory
      fs.closeSync(openedFlockFd);
      openedFlockFd = null;
    } catch {
      if (openedFlockFd !== null) {
        try {
          fs.closeSync(openedFlockFd);
        } catch {
          // Ignore
        }
      }
      return false;
    }

    // Fallback path (non-macOS/Linux): serialize BOTH publication and stale reclamation through
    // one shared guard directory with PID-checked owner metadata.
    const guardDir = `${lockPath}.guard`;
    const guardOwnerPath = path.join(guardDir, "owner");

    const isLockFileStale = (): boolean => {
      try {
        const raw = fs.readFileSync(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { pid?: number; lockId?: string };
        if (typeof parsed.pid === "number" && parsed.pid > 0) {
          if (parsed.pid !== process.pid && isPidAlive(parsed.pid)) return false;
          if (parsed.pid === process.pid && activeStoreLocks.has(this.resolvedBaseDir)) return false;
          return true;
        }
      } catch {
        // Fall through to age check
      }
      try {
        return Date.now() - fs.statSync(lockPath).mtimeMs > 2000;
      } catch {
        return false;
      }
    };

    const isGuardDirStale = (): boolean => {
      try {
        const parsed = JSON.parse(fs.readFileSync(guardOwnerPath, "utf8")) as { pid?: number };
        if (typeof parsed.pid === "number" && parsed.pid > 0) {
          return parsed.pid !== process.pid && !isPidAlive(parsed.pid);
        }
      } catch {
        // Owner file missing/unwritten yet: only stale if guard dir aged >5s
        try {
          return Date.now() - fs.statSync(guardDir).mtimeMs > 5000;
        } catch {
          return false;
        }
      }
      return false;
    };

    let holdsGuard = false;
    try {
      try {
        fs.mkdirSync(guardDir);
        holdsGuard = true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "EEXIST" && isGuardDirStale()) {
          try {
            if (fs.existsSync(guardOwnerPath)) fs.unlinkSync(guardOwnerPath);
            fs.rmdirSync(guardDir);
            fs.mkdirSync(guardDir);
            holdsGuard = true;
          } catch {
            return false;
          }
        }
      }
      if (!holdsGuard) return false;
      fs.writeFileSync(guardOwnerPath, payload);

      if (fs.existsSync(lockPath)) {
        if (!isLockFileStale()) return false;
        fs.unlinkSync(lockPath);
      }
      const fd = fs.openSync(tmpPath, "wx");
      try {
        fs.writeFileSync(fd, payload);
      } finally {
        fs.closeSync(fd);
      }
      fs.linkSync(tmpPath, lockPath);
      const verified = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { lockId?: string };
      if (verified.lockId !== this.lockId) return false;
      return finalizeOwnership(null);
    } catch {
      return false;
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore
      }
      if (holdsGuard) {
        try {
          if (fs.existsSync(guardOwnerPath)) fs.unlinkSync(guardOwnerPath);
          fs.rmdirSync(guardDir);
        } catch {
          // Ignore
        }
      }
    }
  }

  private releaseCleanupLock(): void {
    if (!this.ownsCleanupLock && this.lockFd === null) return;
    this.ownsCleanupLock = false;
    const lockPath = path.join(this.resolvedBaseDir, LOCK_FILENAME);
    try {
      if (fs.existsSync(lockPath)) {
        const raw = fs.readFileSync(lockPath, "utf8");
        const parsed = JSON.parse(raw) as { lockId?: string };
        // Remove owner metadata BEFORE releasing the kernel flock
        if (parsed.lockId === this.lockId) {
          fs.unlinkSync(lockPath);
        }
      }
    } catch {
      // Ignore
    }
    if (this.lockFd !== null) {
      const fd = this.lockFd;
      this.lockFd = null;
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore
      }
    }
    if (activeStoreLocks.get(this.resolvedBaseDir) === this.lockToken) {
      activeStoreLocks.delete(this.resolvedBaseDir);
    }
  }

  private assertContainedPath(candidatePath: string): string {
    const resolved = path.resolve(candidatePath);
    if (!resolved.startsWith(this.resolvedBaseDir + path.sep)) {
      throw new Error(`Refusing cache path outside base directory: ${candidatePath}`);
    }
    return resolved;
  }

  getPathFor(videoId: string, formatId: string, ext: string): string {
    const safeVideo = sanitizeSegment(videoId, "videoId");
    const safeFormat = sanitizeSegment(formatId, "formatId");
    const safeExt = ext.replace(/^\./, "").replace(/[^A-Za-z0-9]/g, "").slice(0, 12) || "bin";
    const videoDir = this.assertContainedPath(path.join(this.resolvedBaseDir, safeVideo));
    fs.mkdirSync(videoDir, { recursive: true });
    return this.assertContainedPath(path.join(videoDir, `${safeFormat}.${safeExt}`));
  }

  makeKey(videoId: string, formatId: string): string {
    const safeVideo = videoId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
    const safeFormat = formatId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
    return `${safeVideo}:${safeFormat}`;
  }

  pin(key: string): void {
    this.pinnedCounts.set(key, (this.pinnedCounts.get(key) ?? 0) + 1);
  }

  unpin(key: string): void {
    const count = this.pinnedCounts.get(key) ?? 0;
    if (count <= 1) {
      this.pinnedCounts.delete(key);
      const retired = this.retiredEntriesByKey.get(key);
      if (retired) {
        this.retiredEntriesByKey.delete(key);
        const liveEntry = this.entries.get(key);
        for (const entry of retired) {
          this.retiredPaths.delete(entry.filePath);
          if (liveEntry && liveEntry.filePath === entry.filePath) continue;
          if (this.ownsCleanupLock) {
            if (!unlinkWithMetaSidecar(entry.filePath)) {
              this.failedUnlinkEntries.set(entry.filePath, entry);
            }
          }
        }
        if (this.ownsCleanupLock) {
          this.pruneEmptySubdirs();
        }
      }
    } else {
      this.pinnedCounts.set(key, count - 1);
    }
  }

  isPinned(key: string): boolean {
    return (this.pinnedCounts.get(key) ?? 0) > 0;
  }

  isRetired(key: string, filePath?: string): boolean {
    if (filePath && this.retiredPaths.has(path.resolve(filePath))) {
      return true;
    }
    return this.retiredEntriesByKey.has(key);
  }

  getReservedBytes(): number {
    let sum = 0;
    for (const bytes of this.reservedBytesByKey.values()) {
      sum += bytes;
    }
    return sum;
  }

  private getRetiredBytes(): number {
    let sum = 0;
    for (const list of this.retiredEntriesByKey.values()) {
      for (const entry of list) {
        sum += entry.size;
      }
    }
    for (const entry of this.failedUnlinkEntries.values()) {
      sum += entry.size;
    }
    return sum;
  }

  /**
   * Reserve space in the shared disk budget before starting a Tier 3 writer
   * (progressive download, fallback download, or remux). Evicts unpinned
   * completed entries first if needed to fit within `maxCacheBytes`.
   * Requires exclusive cache-directory ownership so a second daemon cannot
   * evict or over-subscribe the primary daemon's cache.
   */
  reserveBytes(key: string, bytes: number): boolean {
    if (this.closed) return false;
    if (!this.ownsCleanupLock && !this.tryAcquireCleanupLock()) {
      return false;
    }
    const needed = Math.max(0, Math.ceil(bytes));
    const existingForKey = this.reservedBytesByKey.get(key) ?? 0;
    const otherReserved = this.getReservedBytes() - existingForKey;
    const retiredBytes = this.getRetiredBytes();
    if (retiredBytes + otherReserved + needed > this.maxCacheBytes) {
      return false;
    }

    // Fail before evicting unpinned entries if pinned/retired entries already make reservation impossible
    let pinnedBytes = retiredBytes;
    for (const entry of this.entries.values()) {
      if (entry.key !== key && this.isPinned(entry.key)) {
        pinnedBytes += entry.size;
      }
    }
    if (pinnedBytes + otherReserved + needed > this.maxCacheBytes) {
      return false;
    }

    // Reserve before cleanup so pruneEmptySubdirs never deletes this video's empty directory
    this.reservedBytesByKey.set(key, needed);

    // Evict expired/LRU unpinned completed entries to make room for reserved writers
    this.cleanup(otherReserved + needed);

    // Recompute retained bytes AFTER cleanup() so any failed unlinks remain charged against quota
    let registeredBytes = this.getRetiredBytes();
    for (const entry of this.entries.values()) {
      if (entry.key !== key) {
        registeredBytes += entry.size;
      }
    }
    if (registeredBytes + otherReserved + needed > this.maxCacheBytes) {
      if (existingForKey > 0) {
        this.reservedBytesByKey.set(key, existingForKey);
      } else {
        this.reservedBytesByKey.delete(key);
      }
      return false;
    }

    return true;
  }

  releaseReservation(key: string): void {
    this.reservedBytesByKey.delete(key);
  }

  /**
   * Remaining disk budget for an unknown-size writer after accounting for pinned
   * entries, retired pinned entries, and other active reservations.
   */
  getAvailableBudgetFor(key: string): number {
    if (this.closed) return 0;
    if (!this.ownsCleanupLock && !this.tryAcquireCleanupLock()) {
      return 0;
    }
    const existingForKey = this.reservedBytesByKey.get(key) ?? 0;
    const otherReserved = this.getReservedBytes() - existingForKey;
    let pinnedBytes = this.getRetiredBytes();
    for (const entry of this.entries.values()) {
      if (entry.key !== key && this.isPinned(entry.key)) {
        pinnedBytes += entry.size;
      }
    }
    return Math.max(0, this.maxCacheBytes - pinnedBytes - otherReserved);
  }

  register(
    videoId: string,
    formatId: string,
    filePath: string,
    mimeType: string,
    meta?: EphemeralEntryMeta,
  ): EphemeralFileEntry {
    if (this.closed) {
      throw new Error("EphemeralStore is closed");
    }
    const safePath = this.assertContainedPath(filePath);
    if (this.retiredPaths.has(safePath)) {
      throw new Error(`Refusing to re-register retired cache path: ${safePath}`);
    }
    const stat = fs.statSync(safePath);
    const now = Date.now();
    const key = this.makeKey(videoId, formatId);
    const prev = this.entries.get(key);
    if (prev && prev.filePath !== safePath) {
      if (this.isPinned(key)) {
        const list = this.retiredEntriesByKey.get(key) ?? [];
        list.push(prev);
        this.retiredEntriesByKey.set(key, list);
        this.retiredPaths.add(prev.filePath);
      } else if (this.ownsCleanupLock) {
        // Unpinned replacement at a different path: unlink previous file so it is never orphaned
        this.removeEntry(key, prev);
      }
    }
    const mergedMeta: EphemeralEntryMeta = {
      formatId,
      mimeType,
      ...(meta ?? {}),
    };
    if (this.ownsCleanupLock) {
      writeMetaSidecar(safePath, mergedMeta);
    }
    const entry: EphemeralFileEntry = {
      key,
      filePath: safePath,
      size: stat.size,
      mimeType,
      createdAt: now,
      lastAccessedAt: now,
      meta: mergedMeta,
    };
    this.failedUnlinkEntries.delete(safePath);
    this.entries.set(key, entry);
    this.cleanup();
    return entry;
  }

  delete(videoId: string, formatId: string): void {
    this.deleteByKey(this.makeKey(videoId, formatId));
  }

  deleteByKey(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    if (this.isPinned(key)) {
      // Retire from lookup immediately, but defer unlink and accounting release until
      // the last active reader unpins this key so readers and disk budget stay consistent.
      this.entries.delete(key);
      const list = this.retiredEntriesByKey.get(key) ?? [];
      list.push(entry);
      this.retiredEntriesByKey.set(key, list);
      this.retiredPaths.add(entry.filePath);
      return;
    }
    if (!this.ownsCleanupLock) {
      this.entries.delete(key);
      return;
    }
    this.removeEntry(key, entry);
  }

  get(videoId: string, formatId: string): EphemeralFileEntry | null {
    return this.getByKey(this.makeKey(videoId, formatId));
  }

  getByKey(key: string): EphemeralFileEntry | null {
    const entry = this.entries.get(key);
    if (!entry) return null;
    if (this.retiredPaths.has(entry.filePath) || !fs.existsSync(entry.filePath)) {
      this.entries.delete(key);
      return null;
    }
    entry.lastAccessedAt = Date.now();
    return entry;
  }

  /**
   * Iterate live entries belonging to `videoId` (used for representation-verified lookup
   * across immutable per-representation storage keys).
   */
  findEntriesForVideo(videoId: string): EphemeralFileEntry[] {
    const safeVideo = videoId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
    const prefix = `${safeVideo}:`;
    const out: EphemeralFileEntry[] = [];
    for (const [key, entry] of this.entries) {
      if (!key.startsWith(prefix)) continue;
      if (this.retiredPaths.has(entry.filePath) || !fs.existsSync(entry.filePath)) {
        this.entries.delete(key);
        continue;
      }
      out.push(entry);
    }
    return out;
  }

  serveFile(entry: EphemeralFileEntry, req: Request): Response {
    return serveFile(entry, req, {
      pin: (key) => this.pin(key),
      unpin: (key) => this.unpin(key),
      assertContainedPath: (candidatePath) => this.assertContainedPath(candidatePath),
    });
  }

  /**
   * Progressively stream an HTTP Range (or full GET/HEAD) directly from an active
   * Tier 3 download as bytes land on disk, without waiting for the entire file to finish.
   */
  serveProgressive(
    source: ProgressiveStreamSource,
    req: Request,
    stallTimeoutMs: number,
  ): Promise<Response> {
    return serveProgressive(source, req, stallTimeoutMs, {
      pin: (key) => this.pin(key),
      unpin: (key) => this.unpin(key),
      makeKey: (videoId, formatId) => this.makeKey(videoId, formatId),
      assertContainedPath: (candidatePath) => this.assertContainedPath(candidatePath),
    });
  }

  cleanup(extraReservedBytes = this.getReservedBytes()): { removedCount: number; freedBytes: number } {
    // Never evict or unlink files from disk unless this instance owns the exclusive cacheDir lock.
    if (!this.ownsCleanupLock || this.closed) {
      return { removedCount: 0, freedBytes: 0 };
    }
    const now = Date.now();
    let removedCount = 0;
    let freedBytes = 0;

    // First retry any previously failed unlinks so stuck files stay accounted until actually removed
    for (const [failedPath, failedEntry] of [...this.failedUnlinkEntries]) {
      if (unlinkWithMetaSidecar(failedPath)) {
        this.failedUnlinkEntries.delete(failedPath);
        freedBytes += failedEntry.size;
        removedCount++;
      }
    }

    for (const [key, entry] of this.entries) {
      if (this.isPinned(key)) continue;
      if (now - entry.lastAccessedAt >= this.ttlMs) {
        const freed = this.removeEntry(key, entry);
        if (freed > 0) {
          freedBytes += freed;
          removedCount++;
        }
      }
    }

    let totalBytes = this.getRetiredBytes();
    for (const entry of this.entries.values()) {
      totalBytes += entry.size;
    }

    const effectiveCap = Math.max(0, this.maxCacheBytes - Math.max(0, extraReservedBytes));
    if (totalBytes > effectiveCap) {
      const sorted = [...this.entries.values()].sort(
        (a, b) => a.lastAccessedAt - b.lastAccessedAt,
      );
      for (const entry of sorted) {
        if (totalBytes <= effectiveCap) break;
        if (this.isPinned(entry.key)) continue;
        const freed = this.removeEntry(entry.key, entry);
        if (freed > 0) {
          totalBytes -= freed;
          freedBytes += freed;
          removedCount++;
        }
      }
    }

    this.pruneEmptySubdirs();

    if (removedCount > 0) {
      this.logger.info("Ephemeral cache cleaned up", { removedCount, freedBytes });
    }
    return { removedCount, freedBytes };
  }

  getStats(): { fileCount: number; totalBytes: number; baseDir: string } {
    let totalBytes = this.getRetiredBytes();
    for (const entry of this.entries.values()) {
      totalBytes += entry.size;
    }
    return {
      fileCount: this.entries.size,
      totalBytes,
      baseDir: this.resolvedBaseDir,
    };
  }

  private removeEntry(key: string, entry: EphemeralFileEntry): number {
    this.entries.delete(key);
    if (!this.ownsCleanupLock) {
      return 0;
    }
    if (!unlinkWithMetaSidecar(entry.filePath)) {
      this.failedUnlinkEntries.set(entry.filePath, entry);
      this.logger.warn("Failed to delete ephemeral cache file; keeping disk bytes accounted", {
        filePath: entry.filePath,
        size: entry.size,
      });
      return 0;
    }
    this.failedUnlinkEntries.delete(entry.filePath);
    return entry.size;
  }

  private scanExistingFiles(): void {
    const canCleanStaging = this.tryAcquireCleanupLock(true);
    if (!canCleanStaging) {
      this.logger.warn("Another SteadyTube instance owns cacheDir; running read-only without evicting or cleaning staging files", {
        baseDir: this.resolvedBaseDir,
      });
    }
    this.performDiskScan(canCleanStaging, false);
  }

  private rescanExistingFilesUnderLock(): void {
    this.performDiskScan(true, true);
  }

  private performDiskScan(canCleanStaging: boolean, preservePinnedExisting: boolean): void {
    if (preservePinnedExisting) {
      for (const key of [...this.entries.keys()]) {
        if (!this.isPinned(key)) {
          this.entries.delete(key);
        }
      }
    }
    try {
      const videoDirs = fs.readdirSync(this.resolvedBaseDir, { withFileTypes: true });
      const now = Date.now();
      for (const dirent of videoDirs) {
        if (!dirent.isDirectory()) continue;
        if (dirent.name.startsWith(".")) continue;
        const dirPath = path.join(this.resolvedBaseDir, dirent.name);
        const files = fs.readdirSync(dirPath, { withFileTypes: true });
        for (const f of files) {
          const filePath = path.join(dirPath, f.name);
          if (f.isDirectory()) {
            // Delete orphaned private staging directories ONLY when we own the cache lock
            // and the staging owner process is verified dead (and not active in this process).
            if (canCleanStaging && f.name.startsWith(".stage-")) {
              const resolvedStage = path.resolve(filePath);
              if (activeStagingDirs.has(resolvedStage)) continue;
              const ownerPid = extractStagingOwnerPid(f.name);
              if (ownerPid !== null && ownerPid !== process.pid && isPidAlive(ownerPid)) {
                continue;
              }
              try {
                fs.rmSync(filePath, { recursive: true, force: true });
              } catch {
                // Ignore
              }
            }
            continue;
          }
          if (!f.isFile()) continue;
          if (f.name.startsWith(".")) continue;
          // Metadata sidecars are loaded alongside their media file (or cleaned if orphaned)
          if (f.name.endsWith(META_SIDECAR_SUFFIX)) {
            if (canCleanStaging) {
              const mediaPath = filePath.slice(0, -META_SIDECAR_SUFFIX.length);
              if (!fs.existsSync(mediaPath)) {
                try {
                  fs.unlinkSync(filePath);
                } catch {
                  // Ignore
                }
              }
            }
            continue;
          }
          try {
            const stat = fs.statSync(filePath);
            // Delete orphaned staging/temp files and expired entries on startup
            const isStaging =
              f.name.endsWith(".part") ||
              f.name.endsWith(".ytdl") ||
              f.name.endsWith(".downloading") ||
              /\.tmp\.[^.]+$/.test(f.name) ||
              f.name.endsWith(".tmp") ||
              /-Frag\d+/.test(f.name) ||
              f.name.endsWith(".dash.mp4");
            if (isStaging) {
              if (!canCleanStaging) continue;
              const ownerPid = extractStagingOwnerPid(f.name);
              if (ownerPid !== null && ownerPid !== process.pid && isPidAlive(ownerPid)) {
                continue;
              }
              if (!unlinkWithMetaSidecar(filePath)) {
                const resolved = path.resolve(filePath);
                this.failedUnlinkEntries.set(resolved, {
                  key: this.makeKey(dirent.name, f.name.replace(/\.[^.]+$/, "")),
                  filePath: resolved,
                  size: stat.size,
                  mimeType: "application/octet-stream",
                  createdAt: stat.birthtimeMs || stat.mtimeMs,
                  lastAccessedAt: stat.atimeMs || stat.mtimeMs,
                });
              }
              continue;
            }
            if (!KNOWN_MEDIA_FILE_RE.test(f.name) && !isRegularFile(getMetaSidecarPath(filePath))) {
              continue;
            }
            if (now - stat.mtimeMs >= this.ttlMs) {
              if (canCleanStaging) {
                if (!unlinkWithMetaSidecar(filePath)) {
                  const resolved = path.resolve(filePath);
                  this.failedUnlinkEntries.set(resolved, {
                    key: this.makeKey(dirent.name, f.name.replace(/\.[^.]+$/, "")),
                    filePath: resolved,
                    size: stat.size,
                    mimeType: "application/octet-stream",
                    createdAt: stat.birthtimeMs || stat.mtimeMs,
                    lastAccessedAt: stat.atimeMs || stat.mtimeMs,
                  });
                }
              }
              continue;
            }
            const formatId = f.name.replace(/\.[^.]+$/, "");
            const key = this.makeKey(dirent.name, formatId);
            if (this.retiredPaths.has(path.resolve(filePath))) {
              continue;
            }
            const meta = readMetaSidecar(filePath);
            const logicalFid = meta?.formatId || formatId;
            const inferredMime = f.name.endsWith(".webm")
              ? KNOWN_WEBM_AUDIO_ITAG_RE.test(logicalFid) || logicalFid.startsWith("tier3-a-")
                ? "audio/webm"
                : "video/webm"
              : f.name.endsWith(".m4a")
                ? "audio/mp4"
                : "video/mp4";
            const mimeType = meta?.mimeType || inferredMime;
            if (!preservePinnedExisting || !this.entries.has(key)) {
              this.entries.set(key, {
                key,
                filePath,
                size: stat.size,
                mimeType,
                createdAt: stat.birthtimeMs || stat.mtimeMs,
                lastAccessedAt: stat.atimeMs || stat.mtimeMs,
                meta,
              });
            }
          } catch {
            // Ignore unreadable file
          }
        }
      }
      if (canCleanStaging) {
        this.cleanup();
        this.pruneEmptySubdirs();
      }
    } catch {
      // Base dir empty or inaccessible
    }
  }

  private isVideoDirActive(dirName: string): boolean {
    const prefix = `${dirName}:`;
    for (const key of this.pinnedCounts.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    for (const key of this.reservedBytesByKey.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    for (const key of this.retiredEntriesByKey.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  private pruneEmptySubdirs(): void {
    try {
      const dirents = fs.readdirSync(this.resolvedBaseDir, { withFileTypes: true });
      for (const d of dirents) {
        if (!d.isDirectory()) continue;
        if (d.name.startsWith(".")) continue;
        if (this.isVideoDirActive(d.name)) continue;
        const full = path.join(this.resolvedBaseDir, d.name);
        try {
          if (fs.readdirSync(full).length === 0) {
            fs.rmdirSync(full);
          }
        } catch {
          // Ignore
        }
      }
    } catch {
      // Ignore
    }
  }
}
