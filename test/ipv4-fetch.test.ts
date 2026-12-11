import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import {
  clearIpv4DnsCache,
  ipv4Fetch,
  ipv4FetchRaw,
  isPrivateOrReservedIpv4,
} from "../src/net/ipv4-fetch.ts";

/**
 * Rejects if `promise` is still pending after `ms`. A wait that never ends can make bun test hang
 * instead of reporting a test timeout, for example when the only timer left is unref'd.
 */
function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T> {
  return Promise.race([
    promise,
    Bun.sleep(ms).then(() => {
      throw new Error(`still pending after ${ms} ms`);
    }),
  ]);
}

describe("ipv4-fetch", () => {
  let server: ReturnType<typeof Bun.serve>;
  let baseUrl: string;

  beforeAll(() => {
    clearIpv4DnsCache();
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        if (url.pathname === "/echo-host") {
          return Response.json({
            host: req.headers.get("host"),
            method: req.method,
            range: req.headers.get("range"),
            cookie: req.headers.get("cookie"),
            xNew: req.headers.get("x-new"),
            xOld: req.headers.get("x-old"),
          });
        }
        if (url.pathname === "/redirect") {
          return new Response(null, {
            status: 302,
            headers: { Location: "/echo-host" },
          });
        }
        if (url.pathname === "/redirect-303") {
          return new Response(null, {
            status: 303,
            headers: { Location: "/range" },
          });
        }
        if (url.pathname === "/gzip") {
          const gz = zlib.gzipSync(Buffer.from("hello-ipv4-gzip"));
          return new Response(gz, {
            status: 200,
            headers: {
              "Content-Type": "text/plain",
              "Content-Encoding": "gzip",
            },
          });
        }
        if (url.pathname === "/bad-gzip") {
          return new Response(new Uint8Array([0x1f, 0x8b, 0xff, 0xff, 0x00, 0x01, 0x02, 0x03]), {
            status: 200,
            headers: {
              "Content-Type": "text/plain",
              "Content-Encoding": "gzip",
            },
          });
        }
        if (url.pathname === "/slow-body") {
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("chunk1"));
              // Hold stream open until client aborts
            },
          });
          return new Response(body, {
            status: 200,
            headers: { "Content-Type": "text/plain" },
          });
        }
        if (url.pathname === "/range") {
          const payload = "0123456789abcdefghij";
          const range = req.headers.get("range");
          if (range === "bytes=4-9") {
            return new Response(payload.slice(4, 10), {
              status: 206,
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Range": "bytes 4-9/20",
                "Content-Length": "6",
                "Accept-Ranges": "bytes",
              },
            });
          }
          return new Response(req.method === "HEAD" ? null : payload, {
            status: 200,
            headers: { "Content-Length": "20", "Accept-Ranges": "bytes" },
          });
        }
        if (url.pathname === "/reset-205") {
          return new Response(null, { status: 205 });
        }
        if (url.pathname === "/echo-body") {
          return Response.json({
            method: req.method,
            contentLength: req.headers.get("content-length"),
            body: await req.text(),
          });
        }
        if (url.pathname === "/deflate") {
          return new Response(zlib.deflateSync(Buffer.from("hello-ipv4-deflate")), {
            headers: { "Content-Encoding": "deflate" },
          });
        }
        if (url.pathname === "/br") {
          return new Response(zlib.brotliCompressSync(Buffer.from("hello-ipv4-br")), {
            headers: { "Content-Encoding": "br" },
          });
        }
        if (url.pathname === "/gzip-1000") {
          return new Response(zlib.gzipSync(Buffer.alloc(1000, "a")), {
            headers: { "Content-Encoding": "gzip" },
          });
        }
        if (url.pathname === "/stream-bytes") {
          // Sent chunked, without Content-Length, in chunks of up to 4 bytes. With `open`, the
          // body never ends after the last byte.
          let left = Number(url.searchParams.get("n"));
          const keepOpen = url.searchParams.has("open");
          return new Response(
            new ReadableStream<Uint8Array>({
              async pull(controller) {
                if (left <= 0) {
                  if (keepOpen) return new Promise<void>(() => {});
                  controller.close();
                  return;
                }
                const size = Math.min(4, left);
                left -= size;
                controller.enqueue(new Uint8Array(size).fill(0x61));
                await Bun.sleep(1);
              },
            }),
          );
        }
        const redirectStatus = /^\/redirect-status\/(\d+)$/.exec(url.pathname);
        if (redirectStatus) {
          return new Response(null, { status: Number(redirectStatus[1]), headers: { Location: "/echo-host" } });
        }
        const chain = /^\/redirect-chain\/(\d+)$/.exec(url.pathname);
        if (chain) {
          const left = Number(chain[1]);
          if (left === 0) return new Response("end");
          return new Response(null, { status: 302, headers: { Location: `/redirect-chain/${left - 1}` } });
        }
        return new Response("not found", { status: 404 });
      },
    });
    baseUrl = `http://127.0.0.1:${server.port}`;
  });

  afterAll(() => {
    server.stop(true);
  });

  test("freshConnection opens a new TCP socket per request and completes gzip requests", async () => {
    const portServer = http.createServer((req, res) => {
      if (req.url === "/port") {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(String(req.socket.remotePort ?? 0));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => portServer.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = portServer.address() as net.AddressInfo;
      const clientPorts: string[] = [];
      for (let i = 0; i < 3; i++) {
        const portRes = await ipv4Fetch(`http://127.0.0.1:${port}/port`, { freshConnection: true });
        expect(portRes.status).toBe(200);
        clientPorts.push(await portRes.text());
      }
      expect(new Set(clientPorts).size).toBe(3);

      const gzRes = await ipv4Fetch(`${baseUrl}/gzip`, { freshConnection: true, alternateIpv4: true });
      expect(gzRes.status).toBe(200);
      expect(await gzRes.text()).toBe("hello-ipv4-gzip");
    } finally {
      portServer.close();
    }
  });

  test("follows redirects over IPv4 and preserves Host header", async () => {
    const res = await ipv4Fetch(`${baseUrl}/redirect`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { host: string; method: string };
    expect(data.host).toBe(`127.0.0.1:${server.port}`);
    expect(data.method).toBe("GET");

    // RFC 9110 §15.4.4: 303 See Other must preserve HEAD (never turn HEAD into GET)
    const head303 = await ipv4Fetch(`${baseUrl}/redirect-303`, { method: "HEAD" });
    expect(head303.status).toBe(200);
    expect(head303.headers.get("content-length")).toBe("20");
    expect(await head303.text()).toBe("");
  });

  test("automatically decompresses gzip in ipv4Fetch and keeps raw in ipv4FetchRaw", async () => {
    const decoded = await ipv4Fetch(`${baseUrl}/gzip`);
    expect(decoded.status).toBe(200);
    expect(await decoded.text()).toBe("hello-ipv4-gzip");
    expect(decoded.headers.get("content-encoding")).toBeNull();

    const raw = await ipv4FetchRaw(`${baseUrl}/gzip`);
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-encoding")).toBe("gzip");
    const rawBuf = Buffer.from(await raw.arrayBuffer());
    expect(zlib.gunzipSync(rawBuf).toString("utf8")).toBe("hello-ipv4-gzip");
  });

  test("streams Range 206 and HEAD requests accurately", async () => {
    const res = await ipv4FetchRaw(`${baseUrl}/range`, {
      headers: { Range: "bytes=4-9" },
    });
    expect(res.status).toBe(206);
    expect(res.headers.get("content-range")).toBe("bytes 4-9/20");
    expect(await res.text()).toBe("456789");

    const head = await ipv4FetchRaw(`${baseUrl}/range`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("content-length")).toBe("20");
  });

  test("classifies private/reserved IPv4 addresses and blocks SSRF targets when enforced", async () => {
    expect(isPrivateOrReservedIpv4("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIpv4("10.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIpv4("172.16.5.1")).toBe(true);
    expect(isPrivateOrReservedIpv4("192.168.1.1")).toBe(true);
    expect(isPrivateOrReservedIpv4("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIpv4("100.64.0.1")).toBe(true);
    expect(isPrivateOrReservedIpv4("8.8.8.8")).toBe(false);
    expect(isPrivateOrReservedIpv4("142.250.185.78")).toBe(false);

    await expect(
      ipv4Fetch(`${baseUrl}/echo-host`, { publicIpv4Only: true }),
    ).rejects.toThrow(/private\/reserved IPv4/);

    await expect(
      ipv4Fetch(`${baseUrl}/echo-host`, { httpsOnly: true }),
    ).rejects.toThrow(/non-HTTPS/);

    await expect(
      ipv4Fetch(`${baseUrl}/echo-host`, {
        allowedHost: (h) => /^(?:www\.)?youtube\.com$/i.test(h),
      }),
    ).rejects.toThrow(/disallowed upstream host/);
  });

  test("honors AbortSignal before DNS/request, aborts mid-body cleanly, and tears down corrupt gzip streams", async () => {
    // 1) Pre-aborted signal rejects immediately with AbortError
    const preCtrl = new AbortController();
    preCtrl.abort(new DOMException("Pre-aborted", "AbortError"));
    let preErr: Error | null = null;
    try {
      await ipv4Fetch(`${baseUrl}/echo-host`, { signal: preCtrl.signal });
    } catch (err) {
      preErr = err as Error;
    }
    expect(preErr).not.toBeNull();
    expect(preErr!.name).toBe("AbortError");

    // 2) Mid-body abort rejects with AbortError
    const bodyCtrl = new AbortController();
    const slowRes = await ipv4Fetch(`${baseUrl}/slow-body`, { signal: bodyCtrl.signal });
    const reader = slowRes.body!.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe("chunk1");
    const pending = reader.read();
    bodyCtrl.abort(new DOMException("Client gone", "AbortError"));
    let bodyErr: Error | null = null;
    try {
      await pending;
    } catch (err) {
      bodyErr = err as Error;
    }
    expect(bodyErr).not.toBeNull();
    expect(bodyErr!.name).toBe("AbortError");

    // 3) Corrupt gzip payload fails stream and cleans up socket
    const badGzRes = await ipv4Fetch(`${baseUrl}/bad-gzip`);
    await expect(badGzRes.text()).rejects.toThrow();

    // 4) maxBodyBytes enforces hard cap on response bodies and special-purpose IPv4 blocks are rejected
    expect(isPrivateOrReservedIpv4("192.0.2.1")).toBe(true);
    expect(isPrivateOrReservedIpv4("198.18.0.1")).toBe(true);
    expect(isPrivateOrReservedIpv4("198.51.100.5")).toBe(true);
    expect(isPrivateOrReservedIpv4("203.0.113.9")).toBe(true);
    const cappedRes = await ipv4Fetch(`${baseUrl}/range`, { maxBodyBytes: 8 });
    await expect(cappedRes.text()).rejects.toThrow(/exceeded limit/i);

    // 5) Fetch-spec header replacement: explicit init.headers replaces Request.headers so deleted Cookie never leaks
    const reqWithCookie = new Request(`${baseUrl}/echo-host`, {
      headers: { Cookie: "PREF=tz=Europe.Berlin", "X-Old": "stale" },
    });
    const replacedHeaders = new Headers(reqWithCookie.headers);
    replacedHeaders.delete("cookie");
    replacedHeaders.delete("x-old");
    replacedHeaders.set("x-new", "clean");
    const noCookieRes = await ipv4Fetch(reqWithCookie, { headers: replacedHeaders });
    const echoed = (await noCookieRes.json()) as { cookie: string | null; xNew: string | null; xOld: string | null };
    expect(echoed.cookie).toBeNull();
    expect(echoed.xOld).toBeNull();
    expect(echoed.xNew).toBe("clean");

    // 6) Null-body status 205 Reset Content does not throw in Response construction
    const res205 = await ipv4Fetch(`${baseUrl}/reset-205`);
    expect(res205.status).toBe(205);
    expect(await res205.text()).toBe("");

    // 7) Round 6 #14: HTTP 101 Switching Protocols upgrade rejects cleanly instead of hanging or throwing RangeError
    const upgradeServer = net.createServer((socket) => {
      socket.once("data", () => {
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n",
        );
      });
    });
    await new Promise<void>((resolve) => upgradeServer.listen(0, "127.0.0.1", resolve));
    try {
      const addr = upgradeServer.address() as net.AddressInfo;
      await expect(
        ipv4Fetch(`http://127.0.0.1:${addr.port}/upgrade`, { timeoutMs: 2000 }),
      ).rejects.toThrow(/101|upgrade/i);
    } finally {
      upgradeServer.close();
    }
  });

  test("maxBodyBytes counts the streamed bytes of a body without Content-Length and the decoded bytes of a compressed one", async () => {
    const atLimit = await ipv4Fetch(`${baseUrl}/stream-bytes?n=12`, { maxBodyBytes: 12 });
    expect(atLimit.headers.get("content-length")).toBeNull();
    expect(await atLimit.text()).toBe("a".repeat(12));

    // The body stays open after 13 bytes, so the limit has to apply before the body ends.
    const overLimit = await ipv4Fetch(`${baseUrl}/stream-bytes?n=13&open`, { maxBodyBytes: 12 });
    expect(overLimit.headers.get("content-length")).toBeNull();
    await expect(settleWithin(overLimit.text(), 2_000)).rejects.toThrow(
      /^Upstream response body exceeded limit \(\d+ > 12\)$/,
    );

    // The compressed body is far below the limit; only its decoded size is over it.
    const decodedOverLimit = await ipv4Fetch(`${baseUrl}/gzip-1000`, { maxBodyBytes: 100 });
    await expect(decodedOverLimit.text()).rejects.toThrow(/^Upstream response body exceeded limit \(\d+ > 100\)$/);
    const decodedAtLimit = await ipv4Fetch(`${baseUrl}/gzip-1000`, { maxBodyBytes: 1000 });
    expect((await decodedAtLimit.text()).length).toBe(1000);
  });

  test("returns a redirect with redirect: manual, rejects every redirect status with redirect: error and follows it by default", async () => {
    const manual = await ipv4Fetch(`${baseUrl}/redirect`, { redirect: "manual" });
    expect(manual.status).toBe(302);
    expect(manual.headers.get("location")).toBe("/echo-host");
    expect(manual.url).toBe(`${baseUrl}/redirect`);

    for (const status of [301, 302, 303, 307, 308]) {
      const url = `${baseUrl}/redirect-status/${status}`;
      await expect(ipv4Fetch(url, { redirect: "error" })).rejects.toThrow(`Unexpected redirect (${status}) for ${url}`);
      const followed = await ipv4Fetch(url);
      expect(followed.url).toBe(`${baseUrl}/echo-host`);
      expect(followed.status).toBe(200);
      await followed.arrayBuffer();
    }
  });

  test("follows at most eight redirects", async () => {
    const eight = await ipv4Fetch(`${baseUrl}/redirect-chain/8`);
    expect(eight.status).toBe(200);
    expect(eight.url).toBe(`${baseUrl}/redirect-chain/0`);
    expect(await eight.text()).toBe("end");

    await expect(ipv4Fetch(`${baseUrl}/redirect-chain/9`)).rejects.toThrow(
      `Too many redirects (>8) fetching ${baseUrl}/redirect-chain/1`,
    );
  });

  test("sends every supported request body type with a matching Content-Length", async () => {
    const send = async (body: BodyInit, method = "POST") => {
      const res = await ipv4Fetch(`${baseUrl}/echo-body`, { method, body });
      return (await res.json()) as { method: string; contentLength: string | null; body: string };
    };
    const twoChunks = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("stream-"));
          controller.enqueue(new TextEncoder().encode("body"));
          controller.close();
        },
      });

    expect(await send("text-body")).toEqual({ method: "POST", contentLength: "9", body: "text-body" });
    expect(await send(new URLSearchParams({ a: "1", b: "x y" }))).toEqual({
      method: "POST",
      contentLength: "9",
      body: "a=1&b=x+y",
    });
    expect(await send(new TextEncoder().encode("array-buffer").buffer)).toEqual({
      method: "POST",
      contentLength: "12",
      body: "array-buffer",
    });
    // Only the bytes the view covers, not the whole buffer behind it.
    expect(await send(new TextEncoder().encode("[[view]]").subarray(2, 6), "PUT")).toEqual({
      method: "PUT",
      contentLength: "4",
      body: "view",
    });
    expect(await send(new Blob(["blob-body"]))).toEqual({ method: "POST", contentLength: "9", body: "blob-body" });
    expect(await send(twoChunks())).toEqual({ method: "POST", contentLength: "11", body: "stream-body" });

    const request = new Request(`${baseUrl}/echo-body`, { method: "POST", body: "request-body" });
    const fromRequest = await ipv4Fetch(request);
    expect(await fromRequest.json()).toEqual({ method: "POST", contentLength: "12", body: "request-body" });
    // The caller's Request stays unread, so the caller can still send it again.
    expect(request.bodyUsed).toBe(false);
  });

  test("decodes deflate and br bodies", async () => {
    const deflated = await ipv4Fetch(`${baseUrl}/deflate`);
    expect(deflated.headers.get("content-encoding")).toBeNull();
    expect(deflated.headers.get("content-length")).toBeNull();
    expect(await deflated.text()).toBe("hello-ipv4-deflate");

    const brotli = await ipv4Fetch(`${baseUrl}/br`);
    expect(brotli.headers.get("content-encoding")).toBeNull();
    expect(brotli.headers.get("content-length")).toBeNull();
    expect(await brotli.text()).toBe("hello-ipv4-br");
  });
});
