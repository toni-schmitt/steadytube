import path from "node:path";

// Process-local tracking so a second store instance in the same process never deletes
// live staging directories or active temp artifacts.
export const activeStagingDirs = new Set<string>();

export function registerActiveStagingDir(dirPath: string): void {
  activeStagingDirs.add(path.resolve(dirPath));
}

export function unregisterActiveStagingDir(dirPath: string): void {
  activeStagingDirs.delete(path.resolve(dirPath));
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export function extractStagingOwnerPid(name: string): number | null {
  const m = /^\.stage-(\d+)-/.exec(name) || /\.pid-(\d+)\.dash\.mp4$/.exec(name);
  if (!m) return null;
  const pid = Number(m[1]);
  return Number.isInteger(pid) && pid > 0 ? pid : null;
}
