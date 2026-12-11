import crypto from "node:crypto";
import fs from "node:fs";
import type { EphemeralEntryMeta } from "./ephemeral-store.ts";

export const META_SIDECAR_SUFFIX = ".meta.json";

export function getMetaSidecarPath(filePath: string): string {
  return `${filePath}${META_SIDECAR_SUFFIX}`;
}

export function readMetaSidecar(filePath: string): EphemeralEntryMeta | undefined {
  const metaPath = getMetaSidecarPath(filePath);
  try {
    if (!fs.existsSync(metaPath)) return undefined;
    const raw = fs.readFileSync(metaPath, "utf8");
    const parsed = JSON.parse(raw) as EphemeralEntryMeta;
    return parsed && typeof parsed === "object" ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function writeMetaSidecar(filePath: string, meta?: EphemeralEntryMeta): boolean {
  const metaPath = getMetaSidecarPath(filePath);
  if (!meta) {
    try {
      if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
    } catch {
      // Ignore
    }
    return true;
  }
  const tmpPath = `${metaPath}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmpPath, JSON.stringify(meta));
    fs.renameSync(tmpPath, metaPath);
    return true;
  } catch {
    // A sidecar left from an earlier file at this path would give these bytes its identity after a restart
    for (const stalePath of [tmpPath, metaPath]) {
      try {
        if (fs.existsSync(stalePath)) fs.unlinkSync(stalePath);
      } catch {
        // Ignore
      }
    }
    return false;
  }
}

export function unlinkWithMetaSidecar(filePath: string): boolean {
  let mediaRemoved = true;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    mediaRemoved = !fs.existsSync(filePath);
  }
  const metaPath = getMetaSidecarPath(filePath);
  try {
    if (fs.existsSync(metaPath)) fs.unlinkSync(metaPath);
  } catch {
    // Ignore sidecar unlink errors
  }
  return mediaRemoved && !fs.existsSync(filePath);
}

export function isRegularFile(filePath: string): boolean {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}
