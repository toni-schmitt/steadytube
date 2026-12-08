import fs from "node:fs";
import path from "node:path";
import {
  registerActiveStagingDir,
  unregisterActiveStagingDir,
  type EphemeralStore,
} from "../cache/ephemeral-store.ts";
import { hasValidGlobalMp4Sidx, probeLocalFileDashRanges } from "./container-probe.ts";
import type { ActiveRemuxProc, DiskWorkTracker } from "./disk-work.ts";
import { withTimeoutNull } from "./with-timeout.ts";
import { spawnProcessGroup } from "./ytdlp.ts";

export interface EnsureDashIndexedFileDeps {
  ffmpegPath: string | null;
  ephemeralStore: EphemeralStore;
  diskWork: DiskWorkTracker;
}

export async function ensureDashIndexedFile(
  deps: EnsureDashIndexedFileDeps,
  filePath: string,
  mimeType: string,
  reserveKey?: string,
  alreadyRegisteredSize = 0,
): Promise<string> {
  if (mimeType.includes("webm")) {
    return filePath;
  }
  // For MP4/M4A, require a SINGLE global sidx covering all fragments (not per-fragment sidx)
  if (hasValidGlobalMp4Sidx(filePath) && probeLocalFileDashRanges(filePath, mimeType)) {
    return filePath;
  }
  const ffmpeg = deps.ffmpegPath;
  if (!ffmpeg || deps.diskWork.isStopped()) return filePath;

  const inputSize = fs.statSync(filePath).size;
  const remuxReserveKey = reserveKey ? `${reserveKey}:remux` : null;
  const inputDelta = Math.max(0, inputSize - alreadyRegisteredSize);
  if (reserveKey && inputDelta > 0) {
    // Ensure any uncounted input size is accounted for while remux output coexists on disk
    if (!deps.ephemeralStore.reserveBytes(reserveKey, inputDelta)) {
      throw new Error(`Insufficient ephemeral disk budget for remux input ${filePath}`);
    }
  }
  if (remuxReserveKey) {
    if (!deps.ephemeralStore.reserveBytes(remuxReserveKey, inputSize)) {
      throw new Error(`Insufficient ephemeral disk budget to remux ${filePath}`);
    }
  }

  const parentDir = path.dirname(filePath);
  const remuxStageDir = path.join(parentDir, `.stage-${process.pid}-${Date.now()}-remux-${deps.diskWork.nextRemuxSeq()}`);
  fs.mkdirSync(remuxStageDir, { recursive: true });
  registerActiveStagingDir(remuxStageDir);
  const remuxPath = path.join(remuxStageDir, "remux.dash.mp4");

  let code = -1;
  let timedOut = false;
  let budgetExceeded = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let sizePollTimer: ReturnType<typeof setInterval> | null = null;
  let trackedRemux: ActiveRemuxProc | null = null;

  const cleanupRemuxStage = () => {
    unregisterActiveStagingDir(remuxStageDir);
    try {
      fs.rmSync(remuxStageDir, { recursive: true, force: true });
    } catch {
      // Ignore
    }
  };

  try {
    if (deps.diskWork.isStopped()) {
      throw new Error("Server shutting down");
    }
    const proc = spawnProcessGroup(
      [
        ffmpeg,
        "-y",
        "-i",
        filePath,
        "-c",
        "copy",
        "-movflags",
        "+dash+global_sidx+frag_keyframe+empty_moov+default_base_moof",
        "-f",
        "mp4",
        remuxPath,
      ],
      { stdout: "ignore", stderr: "pipe" },
    );

    trackedRemux = {
      killSync: () => {
        proc.killGroupSync();
        cleanupRemuxStage();
      },
      exited: proc.exited.catch(() => {}),
    };
    deps.diskWork.addRemuxProc(trackedRemux);

    // Scale remux budget modestly with input size (60s floor, 180s cap)
    const remuxTimeoutMs = Math.min(
      180_000,
      Math.max(60_000, Math.ceil(inputSize / (10 * 1024 * 1024)) * 1000),
    );
    timer = setTimeout(() => {
      timedOut = true;
      proc.killGroupSync();
    }, remuxTimeoutMs);
    timer.unref?.();

    if (remuxReserveKey) {
      let highWater = inputSize;
      sizePollTimer = setInterval(() => {
        try {
          const st = fs.statSync(remuxPath);
          if (st.size > highWater) {
            highWater = st.size;
            if (!deps.ephemeralStore.reserveBytes(remuxReserveKey, st.size)) {
              budgetExceeded = true;
              proc.killGroupSync();
            }
          }
        } catch {
          // File not yet created
        }
      }, 100);
      sizePollTimer.unref?.();
    }

    code = await proc.exited;
    proc.killGroupSync();
    await withTimeoutNull(proc.stderrPromise, timedOut || budgetExceeded ? 100 : 500);

    if (budgetExceeded) {
      const budgetErr = new Error(`Remux output exceeded shared ephemeral disk budget for ${filePath}`);
      budgetErr.name = "BudgetExceededError";
      throw budgetErr;
    }

    if (
      !deps.diskWork.isStopped() &&
      !timedOut &&
      code === 0 &&
      fs.existsSync(remuxPath)
    ) {
      const finalRemuxSize = fs.statSync(remuxPath).size;
      if (remuxReserveKey && !deps.ephemeralStore.reserveBytes(remuxReserveKey, finalRemuxSize)) {
        const budgetErr = new Error(
          `Remux final output (${finalRemuxSize} bytes) exceeded shared ephemeral disk budget`,
        );
        budgetErr.name = "BudgetExceededError";
        throw budgetErr;
      }
      if (hasValidGlobalMp4Sidx(remuxPath) && probeLocalFileDashRanges(remuxPath, "video/mp4")) {
        fs.renameSync(remuxPath, filePath);
        return filePath;
      }
    }
    return filePath;
  } finally {
    if (timer) clearTimeout(timer);
    if (sizePollTimer) clearInterval(sizePollTimer);
    if (trackedRemux) {
      deps.diskWork.deleteRemuxProc(trackedRemux);
    }
    cleanupRemuxStage();
    if (remuxReserveKey) {
      deps.ephemeralStore.releaseReservation(remuxReserveKey);
    }
  }
}
