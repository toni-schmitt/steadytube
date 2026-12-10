import fs from "node:fs";
import path from "node:path";
import {
  registerActiveStagingDir,
  unregisterActiveStagingDir,
} from "../cache/ephemeral-store.ts";

export interface StagingContext {
  stagingSeq: number;
}

export function getDirectoryBytes(dirPath: string): number {
  let total = 0;
  try {
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
      const full = path.join(dirPath, entry.name);
      if (entry.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          // Concurrent rename/delete by yt-dlp
        }
      } else if (entry.isDirectory()) {
        total += getDirectoryBytes(full);
      }
    }
  } catch {
    // Staging dir not yet created or already removed
  }
  return total;
}

export function createStagingLocation(
  ctx: StagingContext,
  outputPath: string,
): { stagingDir: string; stagingFile: string } {
  const parentDir = path.dirname(outputPath);
  fs.mkdirSync(parentDir, { recursive: true });
  const ext = path.extname(outputPath).replace(/[^.A-Za-z0-9]/g, "") || ".bin";
  const uniq = `${process.pid}-${Date.now()}-${++ctx.stagingSeq}`;
  const stagingDir = path.join(parentDir, `.stage-${uniq}`);
  fs.mkdirSync(stagingDir, { recursive: true });
  registerActiveStagingDir(stagingDir);
  return {
    stagingDir,
    stagingFile: path.join(stagingDir, `media${ext}`),
  };
}

export function removeStagingDir(stagingDir: string): void {
  unregisterActiveStagingDir(stagingDir);
  try {
    fs.rmSync(stagingDir, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup
  }
}
