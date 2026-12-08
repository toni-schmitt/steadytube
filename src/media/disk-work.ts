import crypto from "node:crypto";
import fs from "node:fs";
import type { EphemeralStore } from "../cache/ephemeral-store.ts";
import type {
  DashRangeIdentity,
  StreamTargetProgressive,
  StreamTargetRemote,
} from "./stream-target.ts";
import { withTimeoutNull } from "./with-timeout.ts";
import type { ProgressiveDownloadHandle, YtDlpRunner } from "./ytdlp.ts";

export interface ProgressiveBinding {
  formatId: string;
  itag: number;
  progressiveTarget: StreamTargetProgressive;
  fallbackTarget: StreamTargetRemote;
}

export interface ActiveProgressiveEntry {
  videoId: string;
  logicalFormatId: string;
  handle: ProgressiveDownloadHandle;
  storeKey: string;
  storageFormatId: string;
  expectedSize: number;
  mimeType: string;
  dashRanges?: DashRangeIdentity;
  rev?: string | null;
  xtags?: string | null;
  bindings: ProgressiveBinding[];
}

export interface ActiveRemuxProc {
  killSync: () => void;
  exited: Promise<unknown>;
}

export class DiskWorkTracker {
  private readonly activeProgressive = new Map<string, ActiveProgressiveEntry>();
  private readonly startingHandles = new Set<ProgressiveDownloadHandle>();
  private readonly claimedDestinations = new Set<string>();
  private readonly activeDiskJobs = new Set<Promise<unknown>>();
  private readonly activeRemuxProcs = new Set<ActiveRemuxProc>();
  private remuxSeq = 0;
  private writerSeq = 0;
  private stopped = false;

  constructor(
    private readonly ephemeralStore: EphemeralStore,
    private readonly ytDlp: YtDlpRunner,
  ) {}

  isStopped(): boolean {
    return this.stopped;
  }

  nextWriterSeq(): number {
    return ++this.writerSeq;
  }

  nextRemuxSeq(): number {
    return ++this.remuxSeq;
  }

  isDestinationClaimed(filePath: string): boolean {
    return this.claimedDestinations.has(filePath);
  }

  claimExistingDestination(filePath: string): () => void {
    this.claimedDestinations.add(filePath);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.claimedDestinations.delete(filePath);
    };
  }

  addStartingHandle(handle: ProgressiveDownloadHandle): void {
    this.startingHandles.add(handle);
  }

  deleteStartingHandle(handle: ProgressiveDownloadHandle): void {
    this.startingHandles.delete(handle);
  }

  getActiveProgressive(storeKey: string): ActiveProgressiveEntry | undefined {
    return this.activeProgressive.get(storeKey);
  }

  activeProgressiveEntries(): IterableIterator<ActiveProgressiveEntry> {
    return this.activeProgressive.values();
  }

  setActiveProgressive(storeKey: string, entry: ActiveProgressiveEntry): void {
    this.activeProgressive.set(storeKey, entry);
  }

  deleteActiveProgressiveIfMatch(storeKey: string, entry: ActiveProgressiveEntry): void {
    if (this.activeProgressive.get(storeKey) === entry) {
      this.activeProgressive.delete(storeKey);
    }
  }

  addRemuxProc(proc: ActiveRemuxProc): void {
    this.activeRemuxProcs.add(proc);
  }

  deleteRemuxProc(proc: ActiveRemuxProc): void {
    this.activeRemuxProcs.delete(proc);
  }

  stop(): void {
    this.stopped = true;
    for (const handle of this.startingHandles) {
      handle.cancel("Server shutting down");
    }
    this.startingHandles.clear();
    for (const entry of this.activeProgressive.values()) {
      entry.handle.cancel("Server shutting down");
    }
    this.activeProgressive.clear();
    for (const remux of [...this.activeRemuxProcs]) {
      remux.killSync();
    }
    this.ytDlp.stop?.();
  }

  trackDiskJob<T>(promise: Promise<T>): Promise<T> {
    const settled = promise.then(
      () => {},
      () => {},
    );
    this.activeDiskJobs.add(settled);
    settled.finally(() => {
      this.activeDiskJobs.delete(settled);
    });
    return promise;
  }

  claimUniqueDestination(
    videoId: string,
    baseStorageFormatId: string,
    ext: string,
    allowReuseExisting = false,
  ): { storageFormatId: string; outPath: string; storeKey: string; releaseClaim: () => void } {
    let storageFormatId = baseStorageFormatId;
    let outPath = this.ephemeralStore.getPathFor(videoId, storageFormatId, ext);
    let storeKey = this.ephemeralStore.makeKey(videoId, storageFormatId);
    while (
      this.claimedDestinations.has(outPath) ||
      (!allowReuseExisting &&
        (this.ephemeralStore.isRetired(storeKey, outPath) ||
          Boolean(this.ephemeralStore.getByKey(storeKey)) ||
          fs.existsSync(outPath)))
    ) {
      storageFormatId = `${baseStorageFormatId.slice(0, 56)}-g${++this.writerSeq}-${crypto.randomBytes(3).toString("hex")}`;
      outPath = this.ephemeralStore.getPathFor(videoId, storageFormatId, ext);
      storeKey = this.ephemeralStore.makeKey(videoId, storageFormatId);
    }
    this.claimedDestinations.add(outPath);
    let released = false;
    return {
      storageFormatId,
      outPath,
      storeKey,
      releaseClaim: () => {
        if (released) return;
        released = true;
        this.claimedDestinations.delete(outPath);
      },
    };
  }

  hasActiveDiskWork(): boolean {
    return (
      this.activeDiskJobs.size > 0 ||
      this.activeProgressive.size > 0 ||
      this.startingHandles.size > 0 ||
      this.activeRemuxProcs.size > 0
    );
  }

  async waitForAllDiskWorkSettled(): Promise<void> {
    while (true) {
      const waiters: Array<Promise<unknown>> = [];
      for (const job of [...this.activeDiskJobs]) {
        waiters.push(job);
      }
      for (const entry of [...this.activeProgressive.values()]) {
        waiters.push(entry.handle.done.catch(() => {}));
      }
      for (const h of [...this.startingHandles]) {
        waiters.push(h.done.catch(() => {}));
      }
      for (const remux of [...this.activeRemuxProcs]) {
        waiters.push(remux.exited);
      }
      if (waiters.length === 0) break;
      await Promise.allSettled(waiters);
    }
    if (this.ytDlp.awaitShutdown) {
      await this.ytDlp.awaitShutdown(60_000).catch(() => {});
    }
  }

  async awaitShutdown(timeoutMs = 1000): Promise<void> {
    await withTimeoutNull(this.waitForAllDiskWorkSettled(), timeoutMs);
  }
}
