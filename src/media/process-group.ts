import { spawn, type ChildProcess } from "node:child_process";

const MAX_EXTRACT_STDOUT_BYTES = 32 * 1024 * 1024; // 32 MiB cap on yt-dlp -J JSON
const MAX_STDERR_BYTES = 2 * 1024 * 1024; // 2 MiB cap on stderr logs

export interface ProcessGroupHandle {
  child: ChildProcess;
  exited: Promise<number>;
  stdoutPromise: Promise<string>;
  stderrPromise: Promise<string>;
  killGroupSync(): void;
}

/**
 * Terminate a detached process and its entire POSIX process group (`-pid`)
 * so descendant processes (e.g. deno/ffmpeg/subshells) never outlive timeout or shutdown.
 */
export function killProcessGroupSync(child: ChildProcess): void {
  const pid = child.pid;
  if (pid && pid > 0) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall back to direct child kill (e.g. already exited or non-leader)
    }
  }
  try {
    child.kill("SIGKILL");
  } catch {
    // Already exited
  }
}

function collectBoundedStream(
  stream: NodeJS.ReadableStream | null,
  maxBytes: number,
): Promise<string> {
  if (!stream) return Promise.resolve("");
  return new Promise<string>((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total).toString("utf8"));
    };
    stream.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      const remaining = maxBytes - total;
      if (remaining > 0) {
        const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
        chunks.push(slice);
        total += slice.byteLength;
      }
    });
    stream.on("end", finish);
    stream.on("close", finish);
    stream.on("error", finish);
  });
}

export function spawnProcessGroup(
  cmd: string[],
  opts: {
    stdout: "pipe" | "ignore";
    stderr: "pipe" | "ignore";
    env?: Record<string, string | undefined>;
    maxStdoutBytes?: number;
    maxStderrBytes?: number;
  },
): ProcessGroupHandle {
  const child = spawn(cmd[0]!, cmd.slice(1), {
    detached: true,
    stdio: ["ignore", opts.stdout, opts.stderr],
    env: opts.env,
  });

  const stdoutPromise = collectBoundedStream(
    child.stdout,
    opts.maxStdoutBytes ?? MAX_EXTRACT_STDOUT_BYTES,
  );
  const stderrPromise = collectBoundedStream(
    child.stderr,
    opts.maxStderrBytes ?? MAX_STDERR_BYTES,
  );

  const exited = new Promise<number>((resolve, reject) => {
    let done = false;
    child.once("error", (err) => {
      if (done) return;
      done = true;
      reject(err);
    });
    child.once("exit", (code) => {
      if (done) return;
      done = true;
      resolve(code ?? -1);
    });
  });

  return {
    child,
    exited,
    stdoutPromise,
    stderrPromise,
    killGroupSync: () => killProcessGroupSync(child),
  };
}
