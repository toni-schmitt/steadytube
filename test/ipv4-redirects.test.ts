import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import dns from "node:dns/promises";
import http from "node:http";
import net from "node:net";
import { clearIpv4DnsCache, ipv4Fetch, nextRedirectHop, resolveIpv4 } from "../src/net/ipv4-fetch.ts";

async function listenLocal(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as net.AddressInfo).port;
}

/** Answers `hostname` with 127.0.0.1 first and a second address, so a rotation is visible. */
function spyOnTwoAddressDns(hostname: string, onLookup?: () => void) {
  return spyOn(dns, "resolve4").mockImplementation((async (name: string) => {
    if (name !== hostname) throw new Error(`Unexpected DNS lookup for ${name}`);
    onLookup?.();
    return ["127.0.0.1", "93.184.216.35"];
  }) as typeof dns.resolve4);
}

describe("ipv4Fetch redirect deadline", () => {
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
      // The first hop answered in time: the deadline ran out during the second.
      expect(requested).toEqual(["/slow-1", "/slow-2"]);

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
