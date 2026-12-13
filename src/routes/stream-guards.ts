import crypto from "node:crypto";
import { getAbortError } from "../net/abort.ts";

/**
 * Pass-through incremental SHA-256 tap for small init/index byte ranges so
 * mid-playback Tier 3 recovery can verify not just range bounds but also
 * exact init/index bytes against what Shaka already parsed.
 */
export function tapStreamHash(
  source: ReadableStream<Uint8Array>,
  expectedLength: number,
  onDigest: (hex: string) => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  const hash = crypto.createHash("sha256");
  let seen = 0;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          if (seen === expectedLength) {
            onDigest(hash.digest("hex"));
          }
          controller.close();
          return;
        }
        if (value && value.byteLength > 0) {
          seen += value.byteLength;
          hash.update(value);
          controller.enqueue(value);
        }
      } catch (err) {
        controller.error(err);
      }
    },
    async cancel(reason) {
      await reader.cancel(reason).catch(() => {});
    },
  });
}

export type BodyOutcome = "complete" | "aborted" | "error";

/**
 * Pass-through that reports once how a response body ended and how many bytes had been
 * handed to the HTTP server by then. The access log line is written when the headers are
 * ready, so a body that stalls, fails or is dropped by the player leaves no other trace.
 *
 * `aborted` means the consumer went away first: the request signal fired or the server
 * cancelled the stream. `bytes` counts what the consumer pulled, which can run one chunk
 * ahead of what reached the socket.
 */
export function tapBodyOutcome(
  source: ReadableStream<Uint8Array>,
  signal: AbortSignal,
  onEnd: (outcome: BodyOutcome, bytes: number, error?: unknown) => void,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let bytes = 0;
  let ended = false;
  const end = (outcome: BodyOutcome, error?: unknown) => {
    if (ended) return;
    ended = true;
    signal.removeEventListener("abort", onAbort);
    onEnd(outcome, bytes, error);
  };
  // A player that gives up while no chunk is in flight triggers neither a read error nor a pull,
  // and one that left before this point fires no event either.
  const onAbort = () => end("aborted");
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });

  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        try {
          const { done, value } = await reader.read();
          if (done) {
            end("complete");
            controller.close();
            return;
          }
          bytes += value.byteLength;
          controller.enqueue(value);
        } catch (err) {
          if (signal.aborted) end("aborted");
          else end("error", err);
          controller.error(err);
        }
      },
      async cancel(reason) {
        end("aborted");
        await reader.cancel(reason).catch(() => {});
      },
    },
    // Read only when the consumer asks. A queued chunk would start the stall watchdog's next
    // timer before the player wants the data, and would report the end of a body while the
    // pacer still holds its last bytes back.
    { highWaterMark: 0 },
  );
}

/**
 * Wraps an upstream ReadableStream with a per-chunk stall watchdog and optional
 * exact `expectedBodyBytes` enforcement so truncated EOFs or over-length upstream
 * bodies fail cleanly and mark the cached target stale for recovery on retry.
 *
 * Client-initiated aborts (`signal.aborted` or stream `cancel()`) never invoke
 * `onStall`, avoiding false stale-marking when FreeTube/Shaka cancels a seek,
 * quality switch, or timed-out segment fetch.
 */
export function withStallWatchdog(
  source: ReadableStream<Uint8Array>,
  stallTimeoutMs: number,
  signal: AbortSignal | undefined,
  onStall: () => void,
  expectedBodyBytes?: number | null,
): ReadableStream<Uint8Array> {
  const reader = source.getReader();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stalled = false;
  let cancelled = false;
  let clientAborted = Boolean(signal?.aborted);
  let stallReported = false;
  let totalRead = 0;

  const clearTimer = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const reportStallOnce = () => {
    if (stallReported || cancelled || clientAborted || signal?.aborted) return;
    stallReported = true;
    onStall();
  };

  const onSignalAbort = () => {
    clientAborted = true;
    clearTimer();
    reader.cancel(getAbortError(signal)).catch(() => {});
  };

  const cleanup = () => {
    clearTimer();
    signal?.removeEventListener("abort", onSignalAbort);
  };

  if (signal && !signal.aborted) {
    signal.addEventListener("abort", onSignalAbort, { once: true });
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (cancelled) {
        cleanup();
        return;
      }
      if (clientAborted || signal?.aborted) {
        cleanup();
        await reader.cancel(getAbortError(signal)).catch(() => {});
        try {
          controller.error(getAbortError(signal));
        } catch {
          // Already closed
        }
        return;
      }

      clearTimer();
      timer = setTimeout(() => {
        if (cancelled || clientAborted || signal?.aborted) {
          cleanup();
          return;
        }
        stalled = true;
        cleanup();
        reportStallOnce();
        reader.cancel(new Error("Upstream stream stalled")).catch(() => {});
        try {
          controller.error(new Error(`Upstream stream stalled for ${stallTimeoutMs}ms`));
        } catch {
          // Already closed
        }
      }, stallTimeoutMs);

      try {
        const { done, value } = await reader.read();
        clearTimer();
        if (stalled || cancelled) return;
        if (clientAborted || signal?.aborted) {
          cleanup();
          try {
            controller.error(getAbortError(signal));
          } catch {
            // Already closed
          }
          return;
        }
        if (done) {
          cleanup();
          if (
            expectedBodyBytes !== null &&
            expectedBodyBytes !== undefined &&
            totalRead < expectedBodyBytes
          ) {
            reportStallOnce();
            controller.error(
              new Error(`Upstream stream truncated early (${totalRead} < ${expectedBodyBytes} bytes)`),
            );
            return;
          }
          controller.close();
        } else if (value) {
          totalRead += value.byteLength;
          if (
            expectedBodyBytes !== null &&
            expectedBodyBytes !== undefined &&
            totalRead > expectedBodyBytes
          ) {
            cleanup();
            reportStallOnce();
            await reader.cancel(new Error("Upstream stream exceeded expected byte length")).catch(() => {});
            controller.error(
              new Error(`Upstream stream exceeded expected length (${totalRead} > ${expectedBodyBytes} bytes)`),
            );
            return;
          }
          controller.enqueue(value);
        }
      } catch (err) {
        cleanup();
        if (!stalled && !cancelled) {
          if (!clientAborted && !signal?.aborted) {
            reportStallOnce();
          }
          try {
            controller.error(clientAborted || signal?.aborted ? getAbortError(signal) : err);
          } catch {
            // Already closed
          }
        }
      }
    },
    async cancel(reason) {
      cancelled = true;
      cleanup();
      await reader.cancel(reason).catch(() => {});
    },
  });
}
