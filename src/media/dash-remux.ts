import fs from "node:fs";
import path from "node:path";
import {
  registerActiveStagingDir,
  unregisterActiveStagingDir,
  type EphemeralStore,
} from "../cache/ephemeral-store.ts";
import type { Logger } from "../logger.ts";
import { hasValidGlobalMp4Sidx, probeLocalFileDashRanges } from "./container-probe.ts";
import type { ActiveRemuxProc, DiskWorkTracker } from "./disk-work.ts";
import { withTimeoutNull } from "./with-timeout.ts";
import { spawnProcessGroup } from "./ytdlp.ts";

export interface EnsureDashIndexedFileDeps {
  ffmpegPath: string | null;
  ephemeralStore: EphemeralStore;
  diskWork: DiskWorkTracker;
  logger: Logger;
}

/** Ensures an MP4 or M4A file has one global sidx, remuxing it with ffmpeg when it has not. */
export async function ensureDashIndexedFile(
  deps: EnsureDashIndexedFileDeps,
  filePath: string,
  mimeType: string,
  reserveKey?: string,
  alreadyRegisteredSize = 0,
): Promise<string> {
  // Require a SINGLE global sidx covering all fragments (not per-fragment sidx)
  if (hasValidGlobalMp4Sidx(filePath) && probeLocalFileDashRanges(filePath, mimeType)) {
    return filePath;
  }
  const ffmpeg = deps.ffmpegPath;
  if (!ffmpeg) {
    deps.logger.warn("Cannot remux to a DASH-indexed MP4: ffmpeg is not available", { filePath });
    return filePath;
  }
  if (deps.diskWork.isStopped()) return filePath;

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
    // Inside the try, so a failed mkdir still releases the remux reservation in the finally.
    fs.mkdirSync(remuxStageDir, { recursive: true });
    registerActiveStagingDir(remuxStageDir);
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
    const stderr = await withTimeoutNull(proc.stderrPromise, timedOut || budgetExceeded ? 100 : 500);
    // ffmpeg prints its banner and stream details first and the error last.
    const stderrTail = stderr?.slice(-400) ?? "";

    if (budgetExceeded) {
      const budgetErr = new Error(`Remux output exceeded shared ephemeral disk budget for ${filePath}`);
      budgetErr.name = "BudgetExceededError";
      throw budgetErr;
    }

    if (deps.diskWork.isStopped()) return filePath;
    if (timedOut) {
      deps.logger.warn("ffmpeg remux timed out", { filePath, timeoutMs: remuxTimeoutMs, stderr: stderrTail });
      return filePath;
    }
    if (code !== 0 || !fs.existsSync(remuxPath)) {
      deps.logger.warn("ffmpeg remux failed", { filePath, exitCode: code, stderr: stderrTail });
      return filePath;
    }

    const finalRemuxSize = fs.statSync(remuxPath).size;
    if (remuxReserveKey && !deps.ephemeralStore.reserveBytes(remuxReserveKey, finalRemuxSize)) {
      const budgetErr = new Error(
        `Remux final output (${finalRemuxSize} bytes) exceeded shared ephemeral disk budget`,
      );
      budgetErr.name = "BudgetExceededError";
      throw budgetErr;
    }
    if (!hasValidGlobalMp4Sidx(remuxPath) || !probeLocalFileDashRanges(remuxPath, "video/mp4")) {
      deps.logger.warn("ffmpeg remux output has no usable global DASH index", {
        filePath,
        outputBytes: finalRemuxSize,
        stderr: stderrTail,
      });
      return filePath;
    }
    fs.renameSync(remuxPath, filePath);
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
