import { afterEach, describe, expect, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { clearIpv4DnsCache, ipv4Fetch, resolveIpv4 } from "../src/net/ipv4-fetch.ts";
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

describe("IPv4 address selection and rotation", () => {
  test("resolveIpv4 accepts IPv4 & localhost and rejects IPv6 literals", async () => {
    expect(await resolveIpv4("127.0.0.1")).toBe("127.0.0.1");
    expect(await resolveIpv4("localhost")).toBe("127.0.0.1");
    expect(await resolveIpv4("localhost", { alternate: true })).toBe("127.0.0.1");
    await expect(resolveIpv4("2001:4860:4860::8888")).rejects.toThrow(/IPv6/);
  });

  test("resolveIpv4 returns the first A record, or the second for an alternate lookup, and rejects a private alternate when only public addresses are allowed", async () => {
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

      // Multi-record alternate selection + publicIpv4Only enforcement on alternate
      expect(await resolveIpv4("dual-ok.example", { publicIpv4Only: true })).toBe("93.184.216.34");
      expect(await resolveIpv4("dual-ok.example", { publicIpv4Only: true, alternate: true })).toBe("93.184.216.35");
      expect(await resolveIpv4("dual-private-alt.example", { publicIpv4Only: true })).toBe("93.184.216.34");
      await expect(
        resolveIpv4("dual-private-alt.example", { publicIpv4Only: true, alternate: true }),
      ).rejects.toThrow(/private\/reserved IPv4/);
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      hangServer.closeAllConnections();
      hangServer.close();
    }
  });

  test("a connection error on the primary address rotates the host to its second address", async () => {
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

      // Primary socket error rotates sticky IP A -> B so non-alternate retry dials B (not A)
      await expect(
        ipv4Fetch(`http://dual-refused.example:${closedPort}/`, { timeoutMs: 2000 }),
      ).rejects.toMatchObject({ code: "ECONNREFUSED" });
      expect(await resolveIpv4("dual-refused.example")).toBe("93.184.216.35");
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      hangServer.closeAllConnections();
      hangServer.close();
    }
  });

  test("a timeout abort on the primary address rotates the host to its second address", async () => {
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

      // Primary TimeoutError abort rotates sticky IP A -> B
      await expect(
        ipv4Fetch(`http://dual-timeout.example:${hangPort}/`, {
          timeoutMs: 2000,
          signal: AbortSignal.timeout(40),
        }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
      expect(await resolveIpv4("dual-timeout.example")).toBe("93.184.216.35");
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      hangServer.closeAllConnections();
      hangServer.close();
    }
  });

  test("a non-timeout abort does not rotate the host's address", async () => {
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

      // Non-timeout AbortError does NOT rotate sticky IP
      const abortCtrl = new AbortController();
      const abortTimer = setTimeout(() => abortCtrl.abort(new DOMException("Canceled", "AbortError")), 30);
      try {
        await expect(
          ipv4Fetch(`http://dual-abort.example:${hangPort}/`, {
            timeoutMs: 2000,
            signal: abortCtrl.signal,
          }),
        ).rejects.toMatchObject({ name: "AbortError" });
        expect(abortCtrl.signal.aborted).toBe(true);
      } finally {
        clearTimeout(abortTimer);
      }
      expect(await resolveIpv4("dual-abort.example")).toBe("127.0.0.1");
    } finally {
      resolveSpy.mockRestore();
      clearIpv4DnsCache();
      hangServer.closeAllConnections();
      hangServer.close();
    }
  });

  test("a timeout on the alternate address does not rotate the host's address", async () => {
    // The caller's timeout fires when the request reaches this server, the alternate address; the
    // primary is a public address. A fixed timer could fire before a slow runner sends the request.
    const timeoutCtrl = new AbortController();
    const hangServer = http.createServer((_req, _res) => {
      // Intentionally never respond so timeout/abort paths are exercised deterministically.
      timeoutCtrl.abort(new DOMException("The operation timed out.", "TimeoutError"));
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

      // Alternate-IP timeout does NOT rotate the sticky IP (prevents double rotation)
      expect(await resolveIpv4("triple-alt.example")).toBe("93.184.216.34");
      await expect(
        ipv4Fetch(`http://triple-alt.example:${hangPort}/`, {
          timeoutMs: 2000,
          alternateIpv4: true,
          signal: timeoutCtrl.signal,
        }),
      ).rejects.toMatchObject({ name: "TimeoutError" });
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
