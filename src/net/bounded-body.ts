/**
 * Drain an HTTP Response body into memory with a strict upper byte limit,
 * cancelling the stream immediately if Content-Length or streamed bytes exceed `maxBytes`.
 */
export async function readBoundedResponseBytes(
  res: Response,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declaredLen = Number(res.headers.get("content-length") || "0");
  if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Upstream response Content-Length exceeded limit (${declaredLen} > ${maxBytes})`);
  }
  if (!res.body) return new Uint8Array(0);

  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Upstream response body exceeded limit (${total} > ${maxBytes})`);
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  }

  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}
