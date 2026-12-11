import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../logger.ts";
import type { EphemeralFileEntry } from "./ephemeral-store.ts";
import {
  getMetaSidecarPath,
  isRegularFile,
  META_SIDECAR_SUFFIX,
  readMetaSidecar,
  unlinkWithMetaSidecar,
} from "./meta-sidecar.ts";
import {
  activeStagingDirs,
  extractStagingOwnerPid,
  isPidAlive,
} from "./staging-registry.ts";

const KNOWN_MEDIA_FILE_RE = /\.(?:mp4|webm|m4a)$/i;
const KNOWN_WEBM_AUDIO_ITAG_RE = /^(?:171|172|249|250|251|338|380|600)(?:\D|$)/;

export interface DiskScanOptions {
  resolvedBaseDir: string;
  canCleanStaging: boolean;
  ttlMs: number;
  retiredPaths: ReadonlySet<string>;
  makeKey: (videoId: string, formatId: string) => string;
  logger: Logger;
}

export interface DiskScanResult {
  discoveredEntries: EphemeralFileEntry[];
  failedUnlinkEntries: EphemeralFileEntry[];
  completed: boolean;
}

export function performDiskScan(options: DiskScanOptions): DiskScanResult {
  const { resolvedBaseDir, canCleanStaging, ttlMs, retiredPaths, makeKey, logger } = options;
  const discoveredEntries: EphemeralFileEntry[] = [];
  const failedUnlinkEntries: EphemeralFileEntry[] = [];
  try {
    const videoDirs = fs.readdirSync(resolvedBaseDir, { withFileTypes: true });
    const now = Date.now();
    for (const dirent of videoDirs) {
      if (!dirent.isDirectory()) continue;
      if (dirent.name.startsWith(".")) continue;
      const dirPath = path.join(resolvedBaseDir, dirent.name);
      let files: fs.Dirent[];
      try {
        files = fs.readdirSync(dirPath, { withFileTypes: true });
      } catch (err) {
        logger.warn("Skipping unreadable cache directory", {
          dirPath,
          error: err instanceof Error ? err.message : String(err),
        });
        continue;
      }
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
              failedUnlinkEntries.push({
                key: makeKey(dirent.name, f.name.replace(/\.[^.]+$/, "")),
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
          // Expire by write time, unlike runtime cleanup, which expires by last access: the access
          // times the store keeps in memory are gone after a restart, and the OS access time is
          // unreliable (Linux relatime or noatime, macOS without strictatime can skip updates on read).
          if (now - stat.mtimeMs >= ttlMs) {
            if (canCleanStaging) {
              if (!unlinkWithMetaSidecar(filePath)) {
                const resolved = path.resolve(filePath);
                failedUnlinkEntries.push({
                  key: makeKey(dirent.name, f.name.replace(/\.[^.]+$/, "")),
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
          const key = makeKey(dirent.name, formatId);
          if (retiredPaths.has(path.resolve(filePath))) {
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
          discoveredEntries.push({
            key,
            filePath,
            size: stat.size,
            mimeType,
            createdAt: stat.birthtimeMs || stat.mtimeMs,
            lastAccessedAt: stat.atimeMs || stat.mtimeMs,
            meta,
          });
        } catch {
          // Ignore unreadable file
        }
      }
    }
    return { discoveredEntries, failedUnlinkEntries, completed: true };
  } catch {
    // Base dir empty or inaccessible
    return { discoveredEntries, failedUnlinkEntries, completed: false };
  }
}
