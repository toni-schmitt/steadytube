import type { ClientRequest, IncomingMessage } from "node:http";
import zlib from "node:zlib";
import type { Readable } from "node:stream";
import { getAbortError } from "./abort.ts";

export interface ResponseStreamHooks {
  /** The request's abort listener; removed from the signal once the body ends, fails or is cancelled. */
  onAbort: () => void;
  /**
   * Sets or clears the handler that `onAbort` hands an abort to while the body streams. The cell
   * belongs to the request, so an abort before and after the response head runs through one listener.
   */
  setBodyAbort: (handler: (() => void) | null) => void;
  /** Moves the host's sticky IPv4 address on after the connection fails mid-body. */
  rotateIpv4: () => void;
}

/**
 * Picks the decoder for the response's Content-Encoding (removing Content-Encoding and
 * Content-Length from `resHeaders` when it decodes) and wraps the body in a web stream.
 */
export function createIpv4ResponseStream(
  res: IncomingMessage,
  req: ClientRequest,
  resHeaders: Headers,
  options: {
    signal?: AbortSignal | null;
    raw: boolean;
    maxBodyBytes?: number;
    alternateIpv4?: boolean;
  },
  hooks: ResponseStreamHooks,
): ReadableStream<Uint8Array> {
  const { onAbort, setBodyAbort, rotateIpv4 } = hooks;

  let sourceStream: Readable = res;
  if (!options.raw) {
    const encoding = (resHeaders.get("content-encoding") || "").toLowerCase().trim();
    if (encoding === "gzip" || encoding === "x-gzip") {
      sourceStream = res.pipe(zlib.createGunzip());
      resHeaders.delete("content-encoding");
      resHeaders.delete("content-length");
    } else if (encoding === "deflate") {
      sourceStream = res.pipe(zlib.createInflate());
      resHeaders.delete("content-encoding");
      resHeaders.delete("content-length");
    } else if (encoding === "br") {
      sourceStream = res.pipe(zlib.createBrotliDecompress());
      resHeaders.delete("content-encoding");
      resHeaders.delete("content-length");
    }
  }

  // Outside start() so cancel() can set it too. The `aborted` handler, which Bun fires synchronously
  // inside res.destroy(), rotates the address only while it is unset, so a body the caller cancels
  // or that exceeds maxBodyBytes does not count as an upstream failure.
  let closed = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      let receivedBytes = 0;
      const cleanup = () => {
        setBodyAbort(null);
        options.signal?.removeEventListener("abort", onAbort);
      };

      const abortBodyStream = () => {
        cleanup();
        if (!closed) {
          closed = true;
          try {
            controller.error(getAbortError(options.signal));
          } catch {
            // Already closed
          }
        }
        if (sourceStream !== res) sourceStream.destroy();
        res.destroy();
        req.destroy();
      };

      setBodyAbort(abortBodyStream);
      if (options.signal?.aborted) {
        abortBodyStream();
        return;
      }

      if (options.maxBodyBytes && options.maxBodyBytes > 0) {
        const declaredLen = Number(resHeaders.get("content-length") || "0");
        if (Number.isFinite(declaredLen) && declaredLen > options.maxBodyBytes) {
          closed = true;
          cleanup();
          if (sourceStream !== res) sourceStream.destroy();
          res.destroy();
          req.destroy();
          controller.error(
            new Error(
              `Upstream response Content-Length exceeded limit (${declaredLen} > ${options.maxBodyBytes})`,
            ),
          );
          return;
        }
      }

      sourceStream.on("data", (chunk: Buffer | Uint8Array) => {
        if (closed) return;
        try {
          const bytes = chunk instanceof Uint8Array
            ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
            : new Uint8Array(chunk);
          receivedBytes += bytes.byteLength;
          if (options.maxBodyBytes && options.maxBodyBytes > 0 && receivedBytes > options.maxBodyBytes) {
            closed = true;
            cleanup();
            if (sourceStream !== res) sourceStream.destroy();
            req.destroy();
            res.destroy();
            controller.error(
              new Error(
                `Upstream response body exceeded limit (${receivedBytes} > ${options.maxBodyBytes})`,
              ),
            );
            return;
          }
          controller.enqueue(bytes);
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            sourceStream.pause();
          }
        } catch {
          closed = true;
          cleanup();
          if (sourceStream !== res) sourceStream.destroy();
          req.destroy();
          res.destroy();
        }
      });

      sourceStream.on("end", () => {
        cleanup();
        if (!closed) {
          closed = true;
          try {
            if (options.signal?.aborted) {
              controller.error(getAbortError(options.signal));
            } else {
              controller.close();
            }
          } catch {
            // Already closed
          }
        }
      });

      const onStreamError = (err: Error) => {
        cleanup();
        if (sourceStream !== res) sourceStream.destroy();
        res.destroy();
        req.destroy();
        if (!closed) {
          closed = true;
          try {
            controller.error(options.signal?.aborted ? getAbortError(options.signal) : err);
          } catch {
            // Already closed
          }
        }
      };

      sourceStream.on("error", onStreamError);
      if (sourceStream !== res) {
        res.on("error", onStreamError);
      }

      res.on("aborted", () => {
        cleanup();
        if (!closed && !options.alternateIpv4 && !options.signal?.aborted) {
          rotateIpv4();
        }
        if (sourceStream !== res) sourceStream.destroy();
        if (!closed) {
          closed = true;
          try {
            controller.error(
              options.signal?.aborted
                ? getAbortError(options.signal)
                : new Error("Upstream connection aborted"),
            );
          } catch {
            // Already closed
          }
        }
      });

      res.on("close", () => {
        if (!closed && !res.complete) {
          cleanup();
          if (!options.alternateIpv4 && !options.signal?.aborted) {
            rotateIpv4();
          }
          if (sourceStream !== res) sourceStream.destroy();
          closed = true;
          try {
            controller.error(
              options.signal?.aborted
                ? getAbortError(options.signal)
                : new Error("Upstream connection closed prematurely"),
            );
          } catch {
            // Already closed
          }
        }
      });
    },
    pull() {
      sourceStream.resume();
    },
    cancel() {
      closed = true;
      setBodyAbort(null);
      options.signal?.removeEventListener("abort", onAbort);
      sourceStream.destroy();
      res.destroy();
      req.destroy();
    },
  });
}
