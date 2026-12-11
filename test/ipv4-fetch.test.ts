import { afterAll, afterEach, beforeAll, describe, expect, mock, setSystemTime, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import zlib from "node:zlib";
import {
  clearIpv4DnsCache,
  ipv4Fetch,
  ipv4FetchRaw,
  isPrivateOrReservedIpv4,
  nextRedirectHop,
  readBoundedResponseBytes,
  resolveIpv4,
} from "../src/net/ipv4-fetch.ts";
import { rotateIpv4OnError } from "../src/net/ipv4-dns.ts";

async function listenLocal(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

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

/** Answers `hostname` with 127.0.0.1 first and a second address, so a rotation is visible. */
function spyOnTwoAddressDns(hostname: string, onLookup?: () => void) {
  return spyOn(dns, "resolve4").mockImplementation((async (name: string) => {
    if (name !== hostname) throw new Error(`Unexpected DNS lookup for ${name}`);
    onLookup?.();
    return ["127.0.0.1", "93.184.216.35"];
  }) as typeof dns.resolve4);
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

  test("resolveIpv4 accepts IPv4 & localhost and rejects IPv6 literals", async () => {
    expect(await resolveIpv4("127.0.0.1")).toBe("127.0.0.1");
    expect(await resolveIpv4("localhost")).toBe("127.0.0.1");
    expect(await resolveIpv4("localhost", { alternate: true })).toBe("127.0.0.1");
    await expect(resolveIpv4("2001:4860:4860::8888")).rejects.toThrow(/IPv6/);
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

  test("resolveIpv4 selects alternate A records, rotates on primary failure/timeout, and does not rotate on alternate or non-timeout abort", async () => {
    const hangServer = http.createServer((_req, _res) => {
      // Intentionally never respond so timeout/abort paths are exercised deterministically.
    });
    await new Promise<void>((resolve) => hangServer.listen(0, "127.0.0.1", resolve));

    const closedProbe = net.createServer();
    await new Promise<void>((resolve) => closedProbe.listen(0, "127.0.0.1", resolve));
    const closedPort = (closedProbe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closedProbe.close(() => resolve()));

    const hangPort = (hangServer.address() as net.AddressInfo).port;
    const records = new Map<string, string[]>([
      ["dual-ok.example", ["93.184.216.34", "93.184.216.35"]],
      ["dual-private-alt.example", ["93.184.216.34", "127.0.0.1"]],
      ["dual-refused.example", ["127.0.0.1", "93.184.216.35"]],
      ["dual-timeout.example", ["127.0.0.1", "93.184.216.35"]],
      ["dual-abort.example", ["127.0.0.1", "93.184.216.35"]],
      ["triple-alt.example", ["93.184.216.34", "127.0.0.1", "93.184.216.36"]],
    ]);
    const resolveSpy = spyOn(dns, "resolve4").mockImplementation((async (hostname: string) => {
      const ips = records.get(hostname);
      if (!ips) throw new Error(`Unexpected DNS lookup for ${hostname}`);
      return [...ips];
    }) as typeof dns.resolve4);

    try {
      clearIpv4DnsCache();

      // 1) Multi-record alternate selection + publicIpv4Only enforcement on alternate
      expect(await resolveIpv4("dual-ok.example", { publicIpv4Only: true })).toBe("93.184.216.34");
      expect(await resolveIpv4("dual-ok.example", { publicIpv4Only: true, alternate: true })).toBe("93.184.216.35");
      expect(await resolveIpv4("dual-private-alt.example", { publicIpv4Only: true })).toBe("93.184.216.34");
      await expect(
        resolveIpv4("dual-private-alt.example", { publicIpv4Only: true, alternate: true }),
      ).rejects.toThrow(/private\/reserved IPv4/);

      // 2) Primary socket error rotates sticky IP A -> B so non-alternate retry dials B (not A)
      await expect(
        ipv4Fetch(`http://dual-refused.example:${closedPort}/`, { timeoutMs: 2000 }),
      ).rejects.toThrow();
      expect(await resolveIpv4("dual-refused.example")).toBe("93.184.216.35");

      // 3) Primary TimeoutError abort rotates sticky IP A -> B
      await expect(
        ipv4Fetch(`http://dual-timeout.example:${hangPort}/`, {
          timeoutMs: 2000,
          signal: AbortSignal.timeout(40),
        }),
      ).rejects.toThrow();
      expect(await resolveIpv4("dual-timeout.example")).toBe("93.184.216.35");

      // 4) Non-timeout AbortError does NOT rotate sticky IP
      const abortCtrl = new AbortController();
      const abortTimer = setTimeout(() => abortCtrl.abort(new DOMException("Canceled", "AbortError")), 30);
      try {
        await expect(
          ipv4Fetch(`http://dual-abort.example:${hangPort}/`, {
            timeoutMs: 2000,
            signal: abortCtrl.signal,
          }),
        ).rejects.toThrow();
      } finally {
        clearTimeout(abortTimer);
      }
      expect(await resolveIpv4("dual-abort.example")).toBe("127.0.0.1");

      // 5) Alternate-IP timeout does NOT rotate the sticky IP (prevents double rotation)
      expect(await resolveIpv4("triple-alt.example")).toBe("93.184.216.34");
      await expect(
        ipv4Fetch(`http://triple-alt.example:${hangPort}/`, {
          timeoutMs: 2000,
          alternateIpv4: true,
          signal: AbortSignal.timeout(40),
        }),
      ).rejects.toThrow();
      expect(await resolveIpv4("triple-alt.example")).toBe("93.184.216.34");
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      hangServer.closeAllConnections();
      hangServer.close();
    }
  });

  test("cancelling a response body does not rotate the sticky IPv4 address", async () => {
    let serverSawClose!: () => void;
    const connectionClosed = new Promise<void>((resolve) => {
      serverSawClose = resolve;
    });
    // A raw server, so the test can wait for the client to close the socket.
    const bodyServer = net.createServer((socket) => {
      socket.on("close", serverSawClose);
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\nchunk1");
      });
    });
    await new Promise<void>((resolve) => bodyServer.listen(0, "127.0.0.1", resolve));
    const port = (bodyServer.address() as net.AddressInfo).port;
    const resolveSpy = spyOnTwoAddressDns("cancel-body.example");
    try {
      clearIpv4DnsCache();
      const res = await ipv4Fetch(`http://cancel-body.example:${port}/`);
      const reader = res.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("chunk1");
      await reader.cancel();
      await connectionClosed;
      // Leaves time for the response's remaining close events, which could also rotate.
      await Bun.sleep(50);
      expect(await resolveIpv4("cancel-body.example")).toBe("127.0.0.1");
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      bodyServer.close();
    }
  });

  test("a client abort before the response head does not rotate the sticky IPv4 address once the header timeout has passed", async () => {
    let requestArrived!: () => void;
    const arrived = new Promise<void>((resolve) => {
      requestArrived = resolve;
    });
    const hangServer = http.createServer(() => {
      requestArrived();
    });
    const port = await listenLocal(hangServer);
    const resolveSpy = spyOnTwoAddressDns("abort-header-timer.example");
    try {
      clearIpv4DnsCache();
      const ctrl = new AbortController();
      const pending = ipv4Fetch(`http://abort-header-timer.example:${port}/`, {
        timeoutMs: 150,
        signal: ctrl.signal,
      });
      await arrived;
      ctrl.abort(new DOMException("Canceled", "AbortError"));
      await expect(pending).rejects.toMatchObject({ name: "AbortError" });
      await Bun.sleep(300);
      expect(await resolveIpv4("abort-header-timer.example")).toBe("127.0.0.1");
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      hangServer.closeAllConnections();
      hangServer.close();
    }
  });

  test("a header timeout does not leave an abort listener that rotates the address on a later timeout abort", async () => {
    const hangServer = http.createServer(() => {});
    const port = await listenLocal(hangServer);
    const resolveSpy = spyOnTwoAddressDns("header-timeout-listener.example");
    try {
      clearIpv4DnsCache();
      const ctrl = new AbortController();
      await expect(
        ipv4Fetch(`http://header-timeout-listener.example:${port}/`, {
          timeoutMs: 100,
          signal: ctrl.signal,
        }),
      ).rejects.toThrow(/timed out/);
      expect(await resolveIpv4("header-timeout-listener.example")).toBe("93.184.216.35");
      // The second address fails too, which makes the first one sticky again.
      rotateIpv4OnError("header-timeout-listener.example", "93.184.216.35");
      ctrl.abort(new DOMException("Signal timed out.", "TimeoutError"));
      expect(await resolveIpv4("header-timeout-listener.example")).toBe("127.0.0.1");
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      hangServer.closeAllConnections();
      hangServer.close();
    }
  });

  test("bounds a redirect chain by one deadline, and a hop that would start after it fails without rotating", async () => {
    const requested: string[] = [];
    const redirectServer = http.createServer((req, res) => {
      requested.push(req.url ?? "");
      if (req.url === "/slow-1") {
        setTimeout(() => res.writeHead(302, { Location: "/slow-2" }).end(), 200);
      } else if (req.url === "/slow-2") {
        setTimeout(() => res.writeHead(200).end("ok"), 200);
      } else if (req.url === "/jump") {
        // Moves the clock past the deadline while the first hop is in flight.
        setSystemTime(new Date(Date.now() + 5_000));
        res.writeHead(302, { Location: "/after-deadline" }).end();
      } else if (req.url === "/to-named-host") {
        res.writeHead(302, {
          Location: `http://redirect-deadline.example:${req.socket.localPort}/after-deadline`,
        }).end();
      } else {
        res.writeHead(200).end("ok");
      }
    });
    const port = await listenLocal(redirectServer);
    let jumpClockOnLookup = false;
    const resolveSpy = spyOnTwoAddressDns("redirect-deadline.example", () => {
      if (jumpClockOnLookup) setSystemTime(new Date(Date.now() + 5_000));
    });
    try {
      // Each hop answers within timeoutMs, but the two together take longer.
      await expect(
        ipv4Fetch(`http://127.0.0.1:${port}/slow-1`, { timeoutMs: 300 }),
      ).rejects.toThrow(/timed out/);

      clearIpv4DnsCache();
      await expect(
        ipv4Fetch(`http://redirect-deadline.example:${port}/jump`, { timeoutMs: 1_000 }),
      ).rejects.toThrow(/timed out/);
      setSystemTime();
      expect(requested).not.toContain("/after-deadline");
      expect(await resolveIpv4("redirect-deadline.example")).toBe("127.0.0.1");

      // The deadline passes during the next hop's DNS lookup: that hop must not dial either.
      clearIpv4DnsCache();
      jumpClockOnLookup = true;
      await expect(
        ipv4Fetch(`http://127.0.0.1:${port}/to-named-host`, { timeoutMs: 1_000 }),
      ).rejects.toThrow(/timed out/);
      jumpClockOnLookup = false;
      setSystemTime();
      expect(requested).not.toContain("/after-deadline");
      expect(await resolveIpv4("redirect-deadline.example")).toBe("127.0.0.1");
    } finally {
      setSystemTime();
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      redirectServer.closeAllConnections();
      redirectServer.close();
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

  test("a premature close of the upstream connection fails the body and rotates the sticky IPv4 address", async () => {
    // Promises 100 bytes and sends one; the test closes the connection once the client has read it.
    const sockets: net.Socket[] = [];
    const closingServer = net.createServer((socket) => {
      sockets.push(socket);
      socket.once("data", () => {
        socket.write("HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 100\r\n\r\nx");
      });
    });
    await new Promise<void>((resolve) => closingServer.listen(0, "127.0.0.1", resolve));
    const port = (closingServer.address() as net.AddressInfo).port;
    const resolveSpy = spyOnTwoAddressDns("premature-close.example");
    try {
      clearIpv4DnsCache();
      const res = await ipv4Fetch(`http://premature-close.example:${port}/`);
      const reader = res.body!.getReader();
      // Bounded, so a read that never settles fails the test and still reaches the cleanup below.
      expect(new TextDecoder().decode((await settleWithin(reader.read(), 2_000)).value)).toBe("x");
      for (const socket of sockets) socket.destroy();
      await expect(settleWithin(reader.read(), 2_000)).rejects.toThrow(
        /^Upstream connection (aborted|closed prematurely)$/,
      );
      expect(await resolveIpv4("premature-close.example")).toBe("93.184.216.35");
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      for (const socket of sockets) socket.destroy();
      closingServer.close();
    }
  });
});

describe("nextRedirectHop", () => {
  const hop = (url: string, method: string, headers: HeadersInit = {}, body: string | null = null) => ({
    url: new URL(url),
    method,
    headers: new Headers(headers),
    bodyBuf: body === null ? null : Buffer.from(body),
  });
  const credentials = { Authorization: "Bearer t", Cookie: "SID=1", "X-Keep": "1" };

  test("strips Authorization and Cookie on a cross-origin hop and keeps them on a same-origin one", () => {
    const current = hop("https://a.example/dir/page", "GET", credentials);

    const sameOrigin = nextRedirectHop({ status: 302, location: "../other?q=1" }, current, {});
    expect(sameOrigin.url.toString()).toBe("https://a.example/other?q=1");
    expect(sameOrigin.headers.get("authorization")).toBe("Bearer t");
    expect(sameOrigin.headers.get("cookie")).toBe("SID=1");

    for (const location of ["https://b.example/", "https://a.example:8443/", "http://a.example/"]) {
      const crossOrigin = nextRedirectHop({ status: 302, location }, current, {});
      expect(crossOrigin.url.toString()).toBe(location);
      expect(crossOrigin.headers.get("authorization")).toBeNull();
      expect(crossOrigin.headers.get("cookie")).toBeNull();
      expect(crossOrigin.headers.get("x-keep")).toBe("1");
    }
    // The next hop works on a copy.
    expect(current.headers.get("authorization")).toBe("Bearer t");
    expect(current.headers.get("cookie")).toBe("SID=1");
  });

  test("307 and 308 keep the method, the body and its headers", () => {
    for (const status of [307, 308]) {
      const current = hop("https://a.example/form", "POST", { "Content-Type": "text/plain", "Content-Length": "4" }, "data");
      const next = nextRedirectHop({ status, location: "/moved" }, current, {});
      expect(next.method).toBe("POST");
      expect(next.bodyBuf?.toString()).toBe("data");
      expect(next.headers.get("content-type")).toBe("text/plain");
      expect(next.headers.get("content-length")).toBe("4");
    }
  });

  test("301 and 302 turn POST into a bodyless GET and keep other methods", () => {
    for (const status of [301, 302]) {
      const post = hop(
        "https://a.example/form",
        "POST",
        { ...credentials, "Content-Type": "text/plain", "Content-Length": "4" },
        "data",
      );
      // Cross-origin, so the rewrite to GET must strip the credentials as well.
      const fromPost = nextRedirectHop({ status, location: "https://b.example/moved" }, post, {});
      expect(fromPost.method).toBe("GET");
      expect(fromPost.bodyBuf).toBeNull();
      expect(fromPost.headers.get("content-type")).toBeNull();
      expect(fromPost.headers.get("content-length")).toBeNull();
      expect(fromPost.headers.get("authorization")).toBeNull();
      expect(fromPost.headers.get("cookie")).toBeNull();

      const put = hop("https://a.example/form", "PUT", { "Content-Type": "text/plain" }, "data");
      const fromPut = nextRedirectHop({ status, location: "/moved" }, put, {});
      expect(fromPut.method).toBe("PUT");
      expect(fromPut.bodyBuf?.toString()).toBe("data");
    }
  });

  test("303 turns every method but HEAD into a bodyless GET", () => {
    for (const method of ["POST", "PUT"]) {
      const current = hop("https://a.example/form", method, { "Content-Type": "text/plain", "Content-Length": "4" }, "data");
      const next = nextRedirectHop({ status: 303, location: "/result" }, current, {});
      expect(next.method).toBe("GET");
      expect(next.bodyBuf).toBeNull();
      expect(next.headers.get("content-type")).toBeNull();
      expect(next.headers.get("content-length")).toBeNull();
    }

    const head = nextRedirectHop({ status: 303, location: "/result" }, hop("https://a.example/form", "HEAD"), {});
    expect(head.method).toBe("HEAD");
  });

  test("applies the URL policy to the redirect target", () => {
    const current = hop("https://www.youtube.com/watch", "GET");
    const policy = { httpsOnly: true, allowedHost: (host: string) => host.endsWith(".youtube.com") };
    expect(nextRedirectHop({ status: 302, location: "https://m.youtube.com/watch" }, current, policy).url.host).toBe(
      "m.youtube.com",
    );
    expect(() =>
      nextRedirectHop({ status: 302, location: "http://www.youtube.com/" }, current, policy),
    ).toThrow("Refusing non-HTTPS URL: http://www.youtube.com");
    expect(() =>
      nextRedirectHop({ status: 302, location: "https://evil.example/" }, current, policy),
    ).toThrow("Refusing disallowed upstream host: evil.example");
    expect(() => nextRedirectHop({ status: 302, location: "ftp://www.youtube.com/" }, current, {})).toThrow(
      "Unsupported protocol for ipv4Fetch: ftp:",
    );
  });
});

describe("resolveIpv4 DNS lookups", () => {
  const spies: { mockRestore(): void }[] = [];
  const track = <T extends { mockRestore(): void }>(spy: T): T => {
    spies.push(spy);
    return spy;
  };
  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    clearIpv4DnsCache();
  });

  test("falls back to dns.lookup when resolve4 fails and keeps only its IPv4 answers", async () => {
    track(spyOn(dns, "resolve4").mockRejectedValue(new Error("queryA ENOTFOUND")));
    const lookupSpy = track(spyOn(dns, "lookup")).mockResolvedValue([
      { address: "2001:db8::1", family: 6 },
      { address: "93.184.216.40", family: 4 },
      { address: "93.184.216.41", family: 4 },
    ] as never);
    clearIpv4DnsCache();

    expect(await resolveIpv4("lookup-fallback.example")).toBe("93.184.216.40");
    expect(await resolveIpv4("lookup-fallback.example", { alternate: true })).toBe("93.184.216.41");
    expect(lookupSpy).toHaveBeenCalledWith("lookup-fallback.example", { family: 4, all: true });
  });

  test("rejects when the dns.lookup fallback finds no IPv4 address", async () => {
    track(spyOn(dns, "resolve4").mockRejectedValue(new Error("queryA ENODATA")));
    track(spyOn(dns, "lookup").mockResolvedValue([{ address: "2001:db8::1", family: 6 }] as never));
    clearIpv4DnsCache();

    await expect(resolveIpv4("ipv6-only.example")).rejects.toThrow(
      "No IPv4 A records found for host: ipv6-only.example",
    );
  });

  test("times out a DNS lookup that does not answer, and an abort ends it early", async () => {
    let answer!: (ips: string[]) => void;
    track(
      spyOn(dns, "resolve4").mockImplementation((() =>
        new Promise<string[]>((resolve) => {
          answer = resolve;
        })) as unknown as typeof dns.resolve4),
    );
    clearIpv4DnsCache();
    try {
      await expect(settleWithin(ipv4Fetch("http://dns-hang.example/", { timeoutMs: 50 }), 1_000)).rejects.toThrow(
        "IPv4 DNS resolution timed out after 50ms: dns-hang.example",
      );

      const ctrl = new AbortController();
      const pending = ipv4Fetch("http://dns-hang.example/", { timeoutMs: 2_000, signal: ctrl.signal });
      setTimeout(() => ctrl.abort(), 20);
      await expect(settleWithin(pending, 1_000)).rejects.toMatchObject({ name: "AbortError" });
    } finally {
      answer?.([]);
    }
  });
});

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
