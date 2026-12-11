import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tryOsFlockExNb } from "./os-flock.ts";

const LOCK_FILENAME = ".steadytube.lock";
const FLOCK_FILENAME = ".steadytube.flock";

const activeStoreLocks = new Map<string, symbol>();

export type CacheDirLockAcquireResult = "acquired" | "already-owned" | "failed";

export class CacheDirLock {
  private readonly resolvedBaseDir: string;
  private readonly lockToken = Symbol("ephemeral-store-lock");
  private readonly lockId = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`;
  private lockFd: number | null = null;
  private ownsCleanupLock = false;

  constructor(baseDir: string) {
    this.resolvedBaseDir = path.resolve(baseDir);
  }

  isOwned(): boolean {
    return this.ownsCleanupLock;
  }

  /**
   * Takes the lock, or returns "failed" while another store in this process or another process
   * holds it. Throws when the lock file cannot be opened or written, and where flock(2) cannot be
   * loaded: without it a second instance could not be kept out, so the directory is not used.
   */
  tryAcquire(): CacheDirLockAcquireResult {
    if (this.ownsCleanupLock) return "already-owned";
    const existingToken = activeStoreLocks.get(this.resolvedBaseDir);
    if (existingToken && existingToken !== this.lockToken) {
      return "failed";
    }

    const lockPath = path.join(this.resolvedBaseDir, LOCK_FILENAME);
    const flockPath = path.join(this.resolvedBaseDir, FLOCK_FILENAME);
    const tmpPath = `${lockPath}.tmp-${this.lockId}`;
    const payload = JSON.stringify({ pid: process.pid, lockId: this.lockId, ts: Date.now() });

    // A kernel-enforced exclusive flock on a never-unlinked inode: the OS keeps every other open of
    // the file out, also in this process, and releases the lock when the process exits or crashes.
    const flockFd = fs.openSync(flockPath, "a+");
    const osLocked = tryOsFlockExNb(flockFd);
    if (osLocked === null) {
      fs.closeSync(flockFd);
      throw new Error(`Could not lock cache directory "${this.resolvedBaseDir}": flock is not available on this platform`);
    }
    if (!osLocked) {
      fs.closeSync(flockFd);
      return "failed";
    }

    // The lock file only records the owner for people looking at the directory; the flock excludes.
    try {
      const tmpFd = fs.openSync(tmpPath, "wx");
      try {
        fs.writeFileSync(tmpFd, payload);
      } finally {
        fs.closeSync(tmpFd);
      }
      fs.renameSync(tmpPath, lockPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // Ignore
      }
      fs.closeSync(flockFd);
      throw err;
    }

    this.lockFd = flockFd;
    activeStoreLocks.set(this.resolvedBaseDir, this.lockToken);
    this.ownsCleanupLock = true;
    return "acquired";
  }

  release(): void {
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
}
