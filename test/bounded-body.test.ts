import { describe, expect, mock, test } from "bun:test";
import { readBoundedResponseBytes } from "../src/net/ipv4-fetch.ts";

describe("readBoundedResponseBytes", () => {
  const streamOf = (chunks: string[], onCancel = () => {}) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
        controller.close();
      },
      cancel: onCancel,
    });

  test("joins every chunk of a body up to and including the limit", async () => {
    const bytes = await readBoundedResponseBytes(new Response(streamOf(["ab", "", "cd", "e"])), 5);
    expect(new TextDecoder().decode(bytes)).toBe("abcde");
  });

  test("returns no bytes for a response without a body", async () => {
    expect((await readBoundedResponseBytes(new Response(null), 5)).byteLength).toBe(0);
  });

  test("rejects a declared Content-Length over the limit and cancels the body unread", async () => {
    const onCancel = mock(() => {});
    const res = new Response(streamOf(["0123456789"], onCancel), { headers: { "Content-Length": "10" } });
    await expect(readBoundedResponseBytes(res, 5)).rejects.toThrow(
      "Upstream response Content-Length exceeded limit (10 > 5)",
    );
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  test("rejects a streamed body over the limit and cancels the stream", async () => {
    const onCancel = mock(() => {});
    const res = new Response(streamOf(["abc", "def", "ghi"], onCancel));
    await expect(readBoundedResponseBytes(res, 5)).rejects.toThrow(
      "Upstream response body exceeded limit (6 > 5)",
    );
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
});
