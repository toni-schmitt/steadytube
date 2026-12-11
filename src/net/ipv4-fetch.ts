import http from "node:http";
import https from "node:https";
import { getAbortError } from "./abort.ts";
import { resolveIpv4, rotateIpv4OnError } from "./ipv4-dns.ts";
import { createIpv4ResponseStream } from "./ipv4-response-stream.ts";

export { clearIpv4DnsCache, isPrivateOrReservedIpv4, resolveIpv4 } from "./ipv4-dns.ts";
export { readBoundedResponseBytes } from "./bounded-body.ts";

/**
 * Bun's built-in fetch() and node:https `{ family: 4 }` both still dial IPv6
 * on dual-stack hosts on macOS. To guarantee 100% IPv4 outbound networking, we
 * explicitly resolve IPv4 A records via dns.resolve4() and connect to the
 * literal IPv4 address while preserving TLS SNI (`servername`) and the `Host`
 * header.
 */

const MAX_REDIRECTS = 8;

const httpAgent = new http.Agent({
  keepAlive: true,
  maxSockets: 96,
  keepAliveMsecs: 30_000,
});

const httpsAgent = new https.Agent({
  keepAlive: true,
  maxSockets: 96,
  keepAliveMsecs: 30_000,
});

const httpFreshAgent = new http.Agent({ keepAlive: false });
const httpsFreshAgent = new https.Agent({ keepAlive: false });

function isTimeoutSignal(signal: AbortSignal | null | undefined): boolean {
  if (!signal?.aborted) return false;
  const reason = signal.reason;
  return reason instanceof Error && reason.name === "TimeoutError";
}

async function normalizeBody(body: BodyInit | null | undefined): Promise<Buffer | null> {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return Buffer.from(body, "utf8");
  if (body instanceof URLSearchParams) return Buffer.from(body.toString(), "utf8");
  if (body instanceof ArrayBuffer) return Buffer.from(body);
  if (ArrayBuffer.isView(body)) {
    return Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  }
  if (body instanceof Blob) {
    return Buffer.from(await body.arrayBuffer());
  }
  if (body instanceof ReadableStream) {
    const chunks: Uint8Array[] = [];
    const reader = body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) chunks.push(value);
    }
    return Buffer.concat(chunks);
  }
  return Buffer.from(String(body), "utf8");
}

function buildHeadersRecord(input: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  input.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

function buildOutboundHeaders(
  url: URL,
  headers: Headers,
  bodyBuf: Buffer | null,
  raw: boolean,
): Record<string, string> {
  const reqHeaders = buildHeadersRecord(headers);
  reqHeaders["host"] = url.port ? `${url.hostname}:${url.port}` : url.hostname;
  if (!reqHeaders["accept-encoding"]) {
    reqHeaders["accept-encoding"] = raw ? "identity" : "gzip, deflate, br";
  }
  // Bun's node:http client replaces this with the real length of a body it writes. An empty body
  // is never written, and for some methods (OPTIONS) this is then the only Content-Length sent.
  if (bodyBuf && !reqHeaders["content-length"]) {
    reqHeaders["content-length"] = String(bodyBuf.byteLength);
  }
  return reqHeaders;
}

function buildResponseHeaders(input: http.IncomingHttpHeaders): Headers {
  const resHeaders = new Headers();
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) resHeaders.append(k, item);
    } else {
      resHeaders.set(k, v);
    }
  }
  return resHeaders;
}

export interface Ipv4FetchOptions extends RequestInit {
  /**
   * Timeout for DNS resolution + receiving response headers (ms), one deadline shared by every
   * redirect hop. Default: 20000
   */
  timeoutMs?: number;
  /** Disable automatic gzip/deflate/br decompression & keep raw Content-Length/Content-Encoding. */
  raw?: boolean;
  /** Refuse loopback / RFC1918 / link-local / CGNAT IPv4 destinations on every hop. */
  publicIpv4Only?: boolean;
  /** Require HTTPS on initial request and every redirect hop. */
  httpsOnly?: boolean;
  /** Optional allowlist validator invoked on the initial URL and every redirect hop. */
  allowedHost?: (hostname: string) => boolean;
  /** Optional hard upper bound on response body bytes (errors stream and destroys socket if exceeded). */
  maxBodyBytes?: number;
  /** Disable keep-alive socket reuse for this request (useful for retries and hedged attempts). */
  freshConnection?: boolean;
  /** Prefer an alternate cached IPv4 address when multiple A records exist. */
  alternateIpv4?: boolean;
}

export type FetchLike = (
  input: string | URL | Request,
  init?: Ipv4FetchOptions,
) => Promise<Response>;

function validateUrlPolicy(
  url: URL,
  opts: { httpsOnly?: boolean; allowedHost?: (hostname: string) => boolean },
): void {
  if (opts.httpsOnly && url.protocol !== "https:") {
    throw new Error(`Refusing non-HTTPS URL: ${url.protocol}//${url.host}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Unsupported protocol for ipv4Fetch: ${url.protocol}`);
  }
  if (opts.allowedHost && !opts.allowedHost(url.hostname)) {
    throw new Error(`Refusing disallowed upstream host: ${url.hostname}`);
  }
}

function requestTimeoutError(url: URL, timeoutMs: number): Error {
  return new Error(`IPv4 request timed out after ${timeoutMs}ms: ${url.host}${url.pathname}`);
}

/**
 * Races `lookup` against the request deadline and the abort signal. The caller awaits `promise`
 * itself and calls `clear` in its own `finally`, so no extra promise hop sits between a
 * shared in-flight lookup settling and the request continuing.
 */
function raceDnsDeadline(
  lookup: Promise<string>,
  url: URL,
  options: { signal?: AbortSignal | null; timeoutMs: number; deadlineAt: number },
): { promise: Promise<string>; clear: () => void } {
  let dnsTimer: ReturnType<typeof setTimeout> | null = null;
  let onDnsAbort: (() => void) | null = null;
  const promise = Promise.race([
    lookup,
    new Promise<never>((_, reject) => {
      dnsTimer = setTimeout(
        () =>
          reject(
            new Error(`IPv4 DNS resolution timed out after ${options.timeoutMs}ms: ${url.hostname}`),
          ),
        Math.max(0, options.deadlineAt - Date.now()),
      );
      dnsTimer.unref?.();
      if (options.signal) {
        onDnsAbort = () => reject(getAbortError(options.signal));
        options.signal.addEventListener("abort", onDnsAbort, { once: true });
      }
    }),
  ]);
  const clear = () => {
    if (dnsTimer) clearTimeout(dnsTimer);
    if (onDnsAbort && options.signal) {
      options.signal.removeEventListener("abort", onDnsAbort);
    }
  };
  return { promise, clear };
}

async function doSingleIpv4Request(
  url: URL,
  method: string,
  headers: Headers,
  bodyBuf: Buffer | null,
  options: {
    signal?: AbortSignal | null;
    timeoutMs: number;
    /** Epoch ms by which the response head must arrive; shared by every hop of one fetch. */
    deadlineAt: number;
    raw: boolean;
    publicIpv4Only: boolean;
    httpsOnly: boolean;
    allowedHost?: (hostname: string) => boolean;
    maxBodyBytes?: number;
    freshConnection?: boolean;
    alternateIpv4?: boolean;
  },
): Promise<{
  status: number;
  statusText: string;
  headers: Headers;
  stream: ReadableStream<Uint8Array> | null;
  location: string | null;
}> {
  validateUrlPolicy(url, options);

  const isHttps = url.protocol === "https:";
  const defaultPort = isHttps ? 443 : 80;
  const port = url.port ? Number(url.port) : defaultPort;

  if (options.signal?.aborted) {
    throw getAbortError(options.signal);
  }

  // Enforce deadline and abort signal across DNS resolution as well as socket headers
  const dnsLookup = raceDnsDeadline(
    resolveIpv4(url.hostname, {
      publicIpv4Only: options.publicIpv4Only,
      alternate: options.alternateIpv4,
    }),
    url,
    options,
  );
  let ipv4: string;
  try {
    ipv4 = await dnsLookup.promise;
  } finally {
    dnsLookup.clear();
  }
  // A lookup can settle after the deadline before its timer runs. Dialling then would let the
  // header timer rotate an address that had no time to answer.
  if (Date.now() >= options.deadlineAt) throw requestTimeoutError(url, options.timeoutMs);

  const remainingMs = Math.max(100, options.deadlineAt - Date.now());

  const reqHeaders = buildOutboundHeaders(url, headers, bodyBuf, options.raw);

  return await new Promise((resolve, reject) => {
    let settled = false;
    let onBodyAbort: (() => void) | null = null;

    const onAbort = () => {
      // Under Bun, req.destroy(err) below emits "close" but not "error", so the error handler
      // never clears the timer; left armed, it would rotate the address after a plain abort.
      clearTimeout(headerTimer);
      if (!options.alternateIpv4 && isTimeoutSignal(options.signal)) {
        rotateIpv4OnError(url.hostname, ipv4);
      }
      if (onBodyAbort) {
        onBodyAbort();
        return;
      }
      const abortErr = getAbortError(options.signal);
      req.destroy(abortErr);
      if (!settled) {
        settled = true;
        reject(abortErr);
      }
    };

    if (options.signal?.aborted) {
      reject(getAbortError(options.signal));
      return;
    }

    const requestOptions: https.RequestOptions = {
      host: ipv4,
      port,
      path: `${url.pathname}${url.search}`,
      method,
      headers: reqHeaders,
      agent: options.freshConnection
        ? (isHttps ? httpsFreshAgent : httpFreshAgent)
        : (isHttps ? httpsAgent : httpAgent),
      ...(isHttps ? { servername: url.hostname } : {}),
    };

    const req = isHttps
      ? https.request(requestOptions)
      : http.request(requestOptions);

    const headerTimer = setTimeout(() => {
      const timeoutErr = requestTimeoutError(url, options.timeoutMs);
      // req.destroy() emits no "error" under Bun, so the error handler would not remove it either.
      options.signal?.removeEventListener("abort", onAbort);
      if (!options.alternateIpv4) {
        rotateIpv4OnError(url.hostname, ipv4);
      }
      req.destroy(timeoutErr);
      if (!settled) {
        settled = true;
        reject(timeoutErr);
      }
    }, remainingMs);

    if (options.signal) {
      options.signal.addEventListener("abort", onAbort, { once: true });
    }

    req.on("error", (err) => {
      clearTimeout(headerTimer);
      options.signal?.removeEventListener("abort", onAbort);
      if (!options.alternateIpv4 && (!options.signal?.aborted || isTimeoutSignal(options.signal))) {
        rotateIpv4OnError(url.hostname, ipv4);
      }
      if (!settled) {
        settled = true;
        reject(options.signal?.aborted ? getAbortError(options.signal) : err);
      }
    });

    req.on("upgrade", (_res, socket) => {
      clearTimeout(headerTimer);
      options.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      req.destroy();
      if (!settled) {
        settled = true;
        reject(new Error("HTTP 101 protocol upgrade is not supported by ipv4Fetch"));
      }
    });

    req.on("response", (res) => {
      clearTimeout(headerTimer);

      const status = res.statusCode ?? 500;
      if (status < 200) {
        options.signal?.removeEventListener("abort", onAbort);
        res.destroy();
        req.destroy();
        if (!settled) {
          settled = true;
          reject(new Error(`Unsupported informational HTTP status ${status} in ipv4Fetch`));
        }
        return;
      }
      const statusText = res.statusMessage ?? "";
      const resHeaders = buildResponseHeaders(res.headers);

      const location = resHeaders.get("location");

      if (method === "HEAD" || status === 204 || status === 205 || status === 304) {
        res.resume();
        options.signal?.removeEventListener("abort", onAbort);
        settled = true;
        resolve({ status, statusText, headers: resHeaders, stream: null, location });
        return;
      }

      const webStream = createIpv4ResponseStream(res, req, resHeaders, options, {
        onAbort,
        setBodyAbort: (handler) => {
          onBodyAbort = handler;
        },
        rotateIpv4: () => rotateIpv4OnError(url.hostname, ipv4),
      });

      settled = true;
      resolve({ status, statusText, headers: resHeaders, stream: webStream, location });
    });

    if (bodyBuf && bodyBuf.byteLength > 0) {
      req.write(bodyBuf);
    }
    req.end();
  });
}

interface HopRequest {
  url: URL;
  method: string;
  headers: Headers;
  bodyBuf: Buffer | null;
}

/**
 * The request for the next hop of a followed redirect (`response.location` must be set).
 * It works on a copy of the headers and leaves `current` unchanged.
 */
export function nextRedirectHop(
  response: { status: number; location: string | null },
  current: HopRequest,
  policy: { httpsOnly?: boolean; allowedHost?: (hostname: string) => boolean },
): HopRequest {
  const nextUrl = new URL(response.location!, current.url);
  validateUrlPolicy(nextUrl, policy);
  const headers = new Headers(current.headers);
  if (nextUrl.origin !== current.url.origin) {
    headers.delete("authorization");
    headers.delete("cookie");
  }
  if (
    (response.status === 303 && current.method !== "HEAD") ||
    ((response.status === 301 || response.status === 302) && current.method === "POST")
  ) {
    headers.delete("content-length");
    headers.delete("content-type");
    return { url: nextUrl, method: "GET", headers, bodyBuf: null };
  }
  return { url: nextUrl, method: current.method, headers, bodyBuf: current.bodyBuf };
}

export async function ipv4Fetch(
  input: string | URL | Request,
  init: Ipv4FetchOptions = {},
): Promise<Response> {
  const isRequest = input instanceof Request;
  let currentUrl = new URL(isRequest ? input.url : input.toString());
  let method = (init.method || (isRequest ? input.method : "GET")).toUpperCase();
  const redirectMode = init.redirect || (isRequest ? input.redirect : "follow");
  const signal = init.signal ?? (isRequest ? input.signal : undefined);
  const timeoutMs = init.timeoutMs ?? 20_000;
  const raw = init.raw ?? false;
  const publicIpv4Only = init.publicIpv4Only ?? false;
  const httpsOnly = init.httpsOnly ?? false;
  const allowedHost = init.allowedHost;
  const maxBodyBytes = init.maxBodyBytes;
  const freshConnection = init.freshConnection ?? false;
  const alternateIpv4 = init.alternateIpv4 ?? false;

  // Per Fetch spec, explicit `init.headers` replaces `input.headers` rather than merging on top
  // (preventing deleted headers such as stripped `Cookie` from resurfacing via `input.headers`).
  let headers = new Headers(
    init.headers !== undefined ? init.headers : isRequest ? input.headers : undefined,
  );

  let bodyBuf: Buffer | null = null;
  if (init.body !== undefined) {
    bodyBuf = await normalizeBody(init.body);
  } else if (isRequest && method !== "GET" && method !== "HEAD" && input.body !== null) {
    bodyBuf = Buffer.from(await input.clone().arrayBuffer());
  }

  const deadlineAt = Date.now() + timeoutMs;
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const result = await doSingleIpv4Request(currentUrl, method, headers, bodyBuf, {
      signal,
      timeoutMs,
      deadlineAt,
      raw,
      publicIpv4Only,
      httpsOnly,
      allowedHost,
      maxBodyBytes,
      freshConnection,
      alternateIpv4,
    });

    const isRedirect =
      (result.status === 301 ||
        result.status === 302 ||
        result.status === 303 ||
        result.status === 307 ||
        result.status === 308) &&
      result.location !== null;

    if (isRedirect && redirectMode === "follow") {
      if (result.stream) {
        await result.stream.cancel().catch(() => {});
      }
      if (redirects === MAX_REDIRECTS) {
        throw new Error(`Too many redirects (>${MAX_REDIRECTS}) fetching ${currentUrl.toString()}`);
      }
      ({ url: currentUrl, method, headers, bodyBuf } = nextRedirectHop(
        result,
        { url: currentUrl, method, headers, bodyBuf },
        { httpsOnly, allowedHost },
      ));
      // The next host has not been tried, so running out of time is no reason to rotate its address.
      if (Date.now() >= deadlineAt) throw requestTimeoutError(currentUrl, timeoutMs);
      continue;
    }

    if (isRedirect && redirectMode === "error") {
      if (result.stream) {
        await result.stream.cancel().catch(() => {});
      }
      throw new Error(`Unexpected redirect (${result.status}) for ${currentUrl.toString()}`);
    }

    const response = new Response(result.stream, {
      status: result.status,
      statusText: result.statusText,
      headers: result.headers,
    });
    Object.defineProperty(response, "url", {
      value: currentUrl.toString(),
      writable: false,
      configurable: true,
    });
    return response;
  }

  throw new Error(`Redirect loop fetching ${currentUrl.toString()}`);
}

export function ipv4FetchRaw(
  input: string | URL | Request,
  init: Omit<Ipv4FetchOptions, "raw"> = {},
): Promise<Response> {
  return ipv4Fetch(input, { ...init, raw: true });
}
