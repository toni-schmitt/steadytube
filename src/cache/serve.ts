import fs from "node:fs";
import type { EphemeralFileEntry } from "./ephemeral-store.ts";
import { parseHttpRangeHeader, type ParsedByteRange } from "./http-range.ts";

export interface ProgressiveStreamSource {
  readonly videoId: string;
  readonly formatId: string;
  readonly mimeType: string;
  readonly expectedSize: number;
  getReadablePath(): string;
  getAvailableBytes(): number;
  getStatus(): "downloading" | "completed" | "failed";
  getError(): Error | null;
  touch(): void;
  cancel?(reason?: string): void;
  onReaderStart?(): void;
  onReaderEnd?(): void;
  waitForBytes(minBytes: number, signal: AbortSignal | undefined, timeoutMs: number): Promise<void>;
}

const MAX_PROGRESSIVE_SEEK_AHEAD_BYTES = 64 * 1024 * 1024; // 64 MiB

export interface ServeStoreDeps {
  pin(key: string): void;
  unpin(key: string): void;
  makeKey(videoId: string, formatId: string): string;
  assertContainedPath(candidatePath: string): string;
}

interface RangeHead {
  headers: Record<string, string>;
  range: ParsedByteRange;
}

// The response head both serve paths share: the full answer for HEAD and for an unsatisfiable
// range, otherwise the headers and the range a body has to deliver. The tier header tells the
// client whether the bytes came from a finished file or a running download.
function resolveRangeHead(
  req: Request,
  totalSize: number,
  mimeType: string,
  tier: "3-buffer" | "3-stream",
): RangeHead | Response {
  const headers: Record<string, string> = {
    "Content-Type": mimeType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=300",
    "X-SteadyTube-Tier": tier,
  };

  // RFC 9110 §14.2: HEAD returns full metadata (200) rather than 206
  if (req.method === "HEAD") {
    return new Response(null, {
      status: 200,
      headers: {
        ...headers,
        "Content-Length": String(totalSize),
      },
    });
  }

  // If-Range: if client sends an If-Range validator we don't match, fall back to full 200
  const ifRange = req.headers.get("if-range");
  const effectiveRangeHeader = ifRange ? null : req.headers.get("range");
  const range = parseHttpRangeHeader(effectiveRangeHeader, totalSize);

  if (range === "unsatisfiable") {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Length": "0",
        "Content-Range": `bytes */${totalSize}`,
      },
    });
  }
  return { headers, range };
}

function rangeResponse(body: ReadableStream<Uint8Array>, head: RangeHead, totalSize: number): Response {
  const { headers, range } = head;
  const outHeaders: Record<string, string> = {
    ...headers,
    "Content-Length": String(range.isPartial ? range.end - range.start + 1 : totalSize),
  };
  if (range.isPartial) {
    outHeaders["Content-Range"] = `bytes ${range.start}-${range.end}/${totalSize}`;
  }

  return new Response(body, {
    status: range.isPartial ? 206 : 200,
    headers: outHeaders,
  });
}

// The open descriptor behind one response body. Abort, cancel, a read error and the end of the
// range can each end the body, in any order, so `close` closes the descriptor, runs `release`
// and detaches the abort listener only on its first call; `fd` is null from then on.
interface BodyHandle {
  fd: number | null;
  close(): void;
}

function openBodyHandle(fd: number, signal: AbortSignal, release: () => void): BodyHandle {
  let released = false;
  const onAbort = () => handle.close();
  const handle: BodyHandle = {
    fd,
    close() {
      if (handle.fd !== null) {
        const toClose = handle.fd;
        handle.fd = null;
        try {
          fs.closeSync(toClose);
        } catch {
          // Already closed
        }
      }
      if (!released) {
        released = true;
        release();
      }
      signal.removeEventListener("abort", onAbort);
    },
  };
  if (!signal.aborted) {
    signal.addEventListener("abort", onAbort, { once: true });
  }
  return handle;
}

function abortError(signal: AbortSignal): unknown {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException("The operation was aborted.", "AbortError");
}

export function serveFile(
  entry: EphemeralFileEntry,
  req: Request,
  deps: Pick<ServeStoreDeps, "pin" | "unpin" | "assertContainedPath">,
): Response {
  entry.lastAccessedAt = Date.now();
  const totalSize = entry.size;

  const head = resolveRangeHead(req, totalSize, entry.mimeType, "3-buffer");
  if (head instanceof Response) return head;

  if (!head.range.isPartial && totalSize === 0) {
    return new Response(null, {
      status: 200,
      headers: {
        ...head.headers,
        "Content-Length": "0",
      },
    });
  }

  // Open the descriptor synchronously BEFORE committing 200/206 headers so
  // evicted/unlinked files return a clean 503 instead of a truncated 206 stream.
  let openFd: number;
  try {
    deps.assertContainedPath(entry.filePath);
    openFd = fs.openSync(entry.filePath, "r");
  } catch {
    return new Response("Cached stream expired; reload required", { status: 503 });
  }

  // Pin the entry for the lifetime of this open descriptor so quota cleanup or
  // explicit retirement keeps disk accounting accurate until the reader closes.
  deps.pin(entry.key);
  const signal = req.signal;
  const handle = openBodyHandle(openFd, signal, () => deps.unpin(entry.key));
  let cursor = head.range.start;
  const end = head.range.end;

  if (signal.aborted) {
    handle.close();
    return new Response(null, { status: 499 });
  }

  // Backpressure-aware bounded reads directly from the opened FD
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (handle.fd === null || signal.aborted) {
        handle.close();
        if (signal.aborted) {
          try {
            controller.error(abortError(signal));
          } catch {
            // Already closed
          }
        }
        return;
      }
      try {
        const toRead = Math.min(64 * 1024, end - cursor + 1);
        const buf = Buffer.allocUnsafe(toRead);
        const bytesRead = fs.readSync(handle.fd, buf, 0, toRead, cursor);
        if (bytesRead <= 0) {
          handle.close();
          controller.error(new Error("Cached ephemeral file truncated mid-stream"));
          return;
        }
        cursor += bytesRead;
        controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
        if (cursor > end) {
          handle.close();
          controller.close();
        }
      } catch (err) {
        handle.close();
        try {
          controller.error(err);
        } catch {
          // Already closed
        }
      }
    },
    cancel() {
      handle.close();
    },
  });

  return rangeResponse(body, head, totalSize);
}

/**
 * Progressively stream an HTTP Range (or full GET/HEAD) directly from an active
 * Tier 3 download as bytes land on disk, without waiting for the entire file to finish.
 */
export async function serveProgressive(
  source: ProgressiveStreamSource,
  req: Request,
  stallTimeoutMs: number,
  deps: ServeStoreDeps,
): Promise<Response> {
  source.touch();
  const totalSize = source.expectedSize;
  if (!Number.isFinite(totalSize) || totalSize <= 0) {
    return new Response("Tier 3 stream size unknown", { status: 503 });
  }

  const head = resolveRangeHead(req, totalSize, source.mimeType, "3-stream");
  if (head instanceof Response) return head;

  // Fail fast if a seek jumps far ahead of the active sequential download frontier
  if (
    source.getStatus() === "downloading" &&
    head.range.start - source.getAvailableBytes() > MAX_PROGRESSIVE_SEEK_AHEAD_BYTES
  ) {
    return new Response("Requested range too far ahead of progressive download", { status: 503 });
  }

  // Wait until at least the first requested byte is on disk before committing 206/200 headers
  const neededInitialBytes = head.range.start + 1;
  source.onReaderStart?.();
  let readerTrackingActive = true;
  const endReaderTracking = () => {
    if (readerTrackingActive) {
      readerTrackingActive = false;
      source.onReaderEnd?.();
    }
  };

  try {
    await source.waitForBytes(neededInitialBytes, req.signal, stallTimeoutMs);
  } catch {
    endReaderTracking();
    if (req.signal.aborted) {
      return new Response(null, { status: 499 });
    }
    return new Response("Tier 3 progressive stream unavailable", { status: 503 });
  }

  if (req.signal.aborted) {
    endReaderTracking();
    return new Response(null, { status: 499 });
  }

  if (source.getStatus() === "failed") {
    endReaderTracking();
    return new Response("Tier 3 progressive stream failed", { status: 503 });
  }

  if (source.getAvailableBytes() < neededInitialBytes) {
    endReaderTracking();
    return new Response("Tier 3 progressive stream truncated", { status: 503 });
  }

  // Open FD safely, retrying once if an atomic rename to the final path raced with openSync
  let openFd: number;
  try {
    const firstPath = source.getReadablePath();
    deps.assertContainedPath(firstPath);
    openFd = fs.openSync(firstPath, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      try {
        const retryPath = source.getReadablePath();
        deps.assertContainedPath(retryPath);
        openFd = fs.openSync(retryPath, "r");
      } catch {
        endReaderTracking();
        return new Response("Tier 3 progressive file unavailable", { status: 503 });
      }
    } else {
      endReaderTracking();
      return new Response("Tier 3 progressive file unavailable", { status: 503 });
    }
  }

  // Verify the opened inode actually contains the advertised starting byte (guards against truncation)
  try {
    const initialFdSize = fs.fstatSync(openFd).size;
    if (initialFdSize < neededInitialBytes) {
      fs.closeSync(openFd);
      endReaderTracking();
      source.cancel?.("Tier 3 staging file truncated before stream start");
      return new Response("Tier 3 progressive stream truncated", { status: 503 });
    }
  } catch {
    try {
      fs.closeSync(openFd);
    } catch {
      // Ignore
    }
    endReaderTracking();
    return new Response("Tier 3 progressive file unavailable", { status: 503 });
  }

  const signal = req.signal;
  const pinKey = deps.makeKey(source.videoId, source.formatId);
  deps.pin(pinKey);
  const handle = openBodyHandle(openFd, signal, () => {
    deps.unpin(pinKey);
    endReaderTracking();
  });
  let cursor = head.range.start;
  const end = head.range.end;

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (cursor <= end) {
          if (handle.fd === null || signal.aborted) {
            handle.close();
            if (signal.aborted) {
              try {
                controller.error(abortError(signal));
              } catch {
                // Already closed
              }
            }
            return;
          }

          source.touch();
          // Checked before reading: once the download failed, the bytes on disk past what the
          // stream already sent are not served, even though the file still holds them
          if (source.getStatus() === "failed") {
            handle.close();
            controller.error(source.getError() ?? new Error("Tier 3 progressive download failed"));
            return;
          }
          const fdSize = fs.fstatSync(handle.fd).size;
          if (fdSize > cursor) {
            const toRead = Math.min(64 * 1024, fdSize - cursor, end - cursor + 1);
            const buf = Buffer.allocUnsafe(toRead);
            const bytesRead = fs.readSync(handle.fd, buf, 0, toRead, cursor);
            if (bytesRead > 0) {
              cursor += bytesRead;
              controller.enqueue(new Uint8Array(buf.buffer, buf.byteOffset, bytesRead));
              if (cursor > end) {
                handle.close();
                controller.close();
              }
              return;
            }
            // File reported fdSize > cursor yet read 0 bytes (truncated/reopened concurrently)
            handle.close();
            source.cancel?.("Tier 3 staging file truncated during read");
            controller.error(new Error("Tier 3 progressive file truncated mid-stream"));
            return;
          }

          if (source.getStatus() === "completed") {
            // Re-check inode size once after status transitioned to completed
            if (handle.fd !== null && fs.fstatSync(handle.fd).size > cursor) {
              continue;
            }
            handle.close();
            controller.error(new Error("Tier 3 progressive stream ended shorter than expected range"));
            return;
          }

          // CRITICAL guard against non-append-only producer truncation:
          // If the producer still advertises >= cursor + 1 bytes while the open inode is
          // shorter, waitForBytes(cursor + 1) would resolve synchronously in a tight
          // microtask loop and hang the event loop. Fail immediately instead.
          if (source.getAvailableBytes() >= cursor + 1) {
            handle.close();
            source.cancel?.("Tier 3 staging file shorter than advertised bytes");
            controller.error(new Error("Tier 3 progressive file truncated below advertised length"));
            return;
          }

          await source.waitForBytes(cursor + 1, signal, stallTimeoutMs);
        }

        if (handle.fd !== null) {
          handle.close();
          controller.close();
        }
      } catch (err) {
        handle.close();
        try {
          controller.error(signal.aborted ? abortError(signal) : err);
        } catch {
          // Already closed
        }
      }
    },
    cancel() {
      handle.close();
    },
  });

  return rangeResponse(body, head, totalSize);
}
