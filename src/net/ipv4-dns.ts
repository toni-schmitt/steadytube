import dns from "node:dns/promises";
import net from "node:net";

interface DnsCacheEntry {
  ips: string[];
  expiresAt: number;
  activeIndex: number;
}

const DNS_TTL_MS = 60_000;
const MAX_DNS_CACHE_ENTRIES = 500;
const dnsCache = new Map<string, DnsCacheEntry>();
const inflightDns = new Map<string, Promise<string[]>>();

export function clearIpv4DnsCache(): void {
  dnsCache.clear();
  inflightDns.clear();
}

export function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
    return true;
  }
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // 192.0.0.0/24 & 192.0.2.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 TEST-NET-3
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
  if (a >= 224) return true; // Multicast & reserved
  return false;
}

/**
 * Rotate to the next cached IPv4 address for a host after a socket-level failure.
 */
export function rotateIpv4OnError(hostname: string, failedIp: string): void {
  const cleanHost = hostname.replace(/^\[|\]$/g, "");
  const cached = dnsCache.get(cleanHost);
  if (!cached || cached.ips.length <= 1) return;
  if (cached.ips[cached.activeIndex % cached.ips.length] === failedIp) {
    cached.activeIndex = (cached.activeIndex + 1) % cached.ips.length;
  }
}

function pruneDnsCache(now: number): void {
  for (const [k, v] of dnsCache) {
    if (now >= v.expiresAt) dnsCache.delete(k);
  }
  while (dnsCache.size >= MAX_DNS_CACHE_ENTRIES) {
    const oldest = dnsCache.keys().next().value;
    if (oldest === undefined) break;
    dnsCache.delete(oldest);
  }
}

export async function resolveIpv4(
  hostname: string,
  options: { publicIpv4Only?: boolean; alternate?: boolean } = {},
): Promise<string> {
  const cleanHost = hostname.replace(/^\[|\]$/g, "");
  const checkPublic = (ip: string): string => {
    if (options.publicIpv4Only && isPrivateOrReservedIpv4(ip)) {
      throw new Error(`Refusing private/reserved IPv4 address ${ip} for host: ${cleanHost}`);
    }
    return ip;
  };

  if (net.isIPv4(cleanHost)) {
    return checkPublic(cleanHost);
  }
  if (cleanHost === "localhost") {
    return checkPublic("127.0.0.1");
  }
  if (net.isIPv6(cleanHost)) {
    throw new Error(`Refusing IPv6 literal host in IPv4-only client: ${hostname}`);
  }

  const now = Date.now();
  const cached = dnsCache.get(cleanHost);
  if (cached && now < cached.expiresAt && cached.ips.length > 0) {
    // Sticky IPv4 per hostname so keep-alive TLS sockets are reused across bursts (e.g. 200+ RSS feeds);
    // retries/hedges can request an alternate cached IPv4 when multiple A records exist.
    const offset = options.alternate && cached.ips.length > 1 ? 1 : 0;
    const ip = cached.ips[(cached.activeIndex + offset) % cached.ips.length]!;
    return checkPublic(ip);
  }

  // Coalesce concurrent cold lookups for the same hostname
  let lookupPromise = inflightDns.get(cleanHost);
  if (!lookupPromise) {
    lookupPromise = (async () => {
      let ips: string[] = [];
      try {
        ips = await dns.resolve4(cleanHost);
      } catch {
        const looked = await dns.lookup(cleanHost, { family: 4, all: true });
        ips = looked.map((item) => item.address).filter((addr) => net.isIPv4(addr));
      }
      const validIps = ips.filter((ip) => net.isIPv4(ip));
      if (validIps.length === 0) {
        throw new Error(`No IPv4 A records found for host: ${cleanHost}`);
      }
      pruneDnsCache(Date.now());
      dnsCache.set(cleanHost, {
        ips: validIps,
        expiresAt: Date.now() + DNS_TTL_MS,
        activeIndex: 0,
      });
      return validIps;
    })().finally(() => {
      inflightDns.delete(cleanHost);
    });
    inflightDns.set(cleanHost, lookupPromise);
  }

  const validIps = await lookupPromise;
  const idx = options.alternate && validIps.length > 1 ? 1 : 0;
  return checkPublic(validIps[idx]!);
}
