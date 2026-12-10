import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { tryOsFlockExNb } from "./os-flock.ts";
import { isPidAlive } from "./staging-registry.ts";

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

    const finalizeOwnership = (heldFd: number | null): "acquired" => {
      this.lockFd = heldFd;
      activeStoreLocks.set(this.resolvedBaseDir, this.lockToken);
      this.ownsCleanupLock = true;
      return "acquired";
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
        return "failed";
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
          return "failed";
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
      return "failed";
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
            return "failed";
          }
        }
      }
      if (!holdsGuard) return "failed";
      fs.writeFileSync(guardOwnerPath, payload);

      if (fs.existsSync(lockPath)) {
        if (!isLockFileStale()) return "failed";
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
      if (verified.lockId !== this.lockId) return "failed";
      return finalizeOwnership(null);
    } catch {
      return "failed";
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
