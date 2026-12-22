import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Innertube } from "youtubei.js";
import { AnonymousInnertubeProvider, createGuardedInnertubeFetch } from "../src/innertube/client.ts";

const fakeClient = (clientCtx: Record<string, unknown> = {}) =>
  ({ session: { context: { client: clientCtx } } }) as unknown as Innertube;

describe("AnonymousInnertubeProvider", () => {
  afterEach(() => {
    setSystemTime();
  });

  test("concurrent callers share one session creation", async () => {
    const client = fakeClient();
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const provider = new AnonymousInnertubeProvider(undefined, async () => {
      calls++;
      await gate;
      return client;
    });

    const pending = Promise.all([provider.getClient(), provider.getClient()]);
    release();
    const [first, second] = await pending;

    expect(first).toBe(client);
    expect(second).toBe(client);
    expect(await provider.getClient()).toBe(client);
    expect(calls).toBe(1);
  });

  test("a failed creation is not kept; the next call creates a session again", async () => {
    const client = fakeClient();
    let calls = 0;
    const provider = new AnonymousInnertubeProvider(undefined, async () => {
      calls++;
      if (calls === 1) throw new Error("bootstrap failed");
      return client;
    });

    await expect(provider.getClient()).rejects.toThrow("bootstrap failed");
    expect(await provider.getClient()).toBe(client);
    expect(calls).toBe(2);
  });

  test("a session is replaced once it is four hours old", async () => {
    const sessions = [fakeClient(), fakeClient()];
    let calls = 0;
    const provider = new AnonymousInnertubeProvider(undefined, async () => sessions[calls++]!);
    const start = Date.UTC(2026, 0, 1);
    const fourHoursMs = 4 * 60 * 60 * 1000;

    setSystemTime(start);
    expect(await provider.getClient()).toBe(sessions[0]!);
    setSystemTime(start + fourHoursMs - 1);
    expect(await provider.getClient()).toBe(sessions[0]!);
    setSystemTime(start + fourHoursMs);
    expect(await provider.getClient()).toBe(sessions[1]!);
    expect(calls).toBe(2);
  });

  test("a session is replaced once when callers discard it before, while and after its replacement starts", async () => {
    const sessions = [fakeClient(), fakeClient()];
    let calls = 0;
    const provider = new AnonymousInnertubeProvider(undefined, async () => sessions[calls++]!);

    const first = await provider.getClient();
    provider.discardClient(first);
    const second = provider.getClient();
    provider.discardClient(first);
    const third = provider.getClient();
    expect(await second).toBe(sessions[1]!);
    expect(await third).toBe(sessions[1]!);
    provider.discardClient(first);
    expect(await provider.getClient()).toBe(sessions[1]!);
    expect(calls).toBe(2);
  });

  test("the session's client context is forced to UTC", async () => {
    const clientCtx = { timeZone: "Europe/Berlin", utcOffsetMinutes: 60 };
    let config: unknown;
    const provider = new AnonymousInnertubeProvider(undefined, async (options) => {
      config = options;
      return fakeClient(clientCtx);
    });

    await provider.getClient();

    expect(clientCtx).toEqual({ timeZone: "UTC", utcOffsetMinutes: 0 });
    expect(config).toMatchObject({ lang: "en", timezone: "UTC" });
  });

  test("the session fetches through the InnerTube guard", async () => {
    let sessionFetch: typeof fetch | undefined;
    const provider = new AnonymousInnertubeProvider(undefined, async (options) => {
      sessionFetch = options?.fetch;
      return fakeClient();
    });

    await provider.getClient();

    // Loopback is outside the InnerTube host allowlist, so the guard refuses it before connecting.
    await expect(sessionFetch!("https://127.0.0.1/youtubei/v1/config")).rejects.toThrow(
      "Refusing disallowed upstream host: 127.0.0.1",
    );
  });
});

describe("createGuardedInnertubeFetch", () => {
  test("a JSON string body has its client time zone forced to UTC", async () => {
    let forwarded: RequestInit | undefined;
    const guarded = createGuardedInnertubeFetch(async (_input, init) => {
      forwarded = init;
      return new Response("{}");
    });

    // youtubei.js's call shape: a POST Request carrying the caller's payload, and the JSON with the
    // session context, the one that holds the time zone, as a string in init.
    const request = new Request("https://www.youtube.com/youtubei/v1/browse", {
      method: "POST",
      body: JSON.stringify({ browseId: "FEwhat_to_watch" }),
    });
    await guarded(request, {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        context: { client: { clientName: "WEB", timeZone: "Europe/Berlin", utcOffsetMinutes: 120 } },
      }),
    });

    expect(JSON.parse(forwarded!.body as string).context.client).toEqual({
      clientName: "WEB",
      timeZone: "UTC",
      utcOffsetMinutes: 0,
    });
  });

  test("a JSON POST Request body has its client time zone forced to UTC with a zero UTC offset", async () => {
    let capturedBody = "";
    const guarded = createGuardedInnertubeFetch(async (_input, init) => {
      capturedBody = typeof init?.body === "string" ? init.body : "";
      return new Response("{}", { status: 200 });
    });
    const cfgReq = new Request("https://www.youtube.com/youtubei/v1/config", {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: "PREF=tz=Europe.Berlin" },
      body: JSON.stringify({
        context: { client: { clientName: "WEB", timeZone: "Europe/Berlin", utcOffsetMinutes: 120 } },
      }),
    });
    await guarded(cfgReq);
    const parsedBody = JSON.parse(capturedBody);
    expect(parsedBody.context.client.timeZone).toBe("UTC");
    expect(parsedBody.context.client.utcOffsetMinutes).toBe(0);
  });

  test("forwards an allowedHost check that accepts www.youtube.com, youtubei.googleapis.com and suggestqueries-clients6.google.com and rejects an unrelated host", async () => {
    let capturedInnertubeAllowedHost: ((h: string) => boolean) | undefined;
    const guardedFetch = createGuardedInnertubeFetch(async (_input, init) => {
      capturedInnertubeAllowedHost = init?.allowedHost;
      return new Response("{}", { status: 200 });
    });
    await guardedFetch("https://www.youtube.com/youtubei/v1/browse");
    expect(typeof capturedInnertubeAllowedHost).toBe("function");
    expect(capturedInnertubeAllowedHost!("www.youtube.com")).toBe(true);
    expect(capturedInnertubeAllowedHost!("youtubei.googleapis.com")).toBe(true);
    expect(capturedInnertubeAllowedHost!("suggestqueries-clients6.google.com")).toBe(true);
    expect(capturedInnertubeAllowedHost!("evil.example.com")).toBe(false);
  });

  test("a Request's Cookie header is removed, and the wrapped fetch's signal is aborted when the Request was already aborted and when it aborts during the fetch", async () => {
    let seenAborted = false;
    let seenCookie: string | null = "unset";
    let seenSignal: AbortSignal | undefined;
    let holdFetch = false;
    let fetchStarted!: () => void;
    let finishFetch!: () => void;
    const wrapped = createGuardedInnertubeFetch(async (input, init) => {
      // The signal and headers the transport uses: init's when given, else the Request's own.
      seenSignal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
      seenAborted = Boolean(seenSignal?.aborted);
      seenCookie = new Headers(init?.headers !== undefined ? init.headers : (input as Request).headers).get("cookie");
      if (holdFetch) {
        fetchStarted();
        await new Promise<void>((r) => { finishFetch = r; });
      }
      return new Response("ok", { status: 200 });
    });
    const abortedCtrl = new AbortController();
    abortedCtrl.abort(new DOMException("Pre-aborted", "AbortError"));
    const reqWithSignalAndCookie = new Request("https://www.youtube.com/sw.js_data", {
      headers: { Cookie: "PREF=tz=Europe.Berlin;VISITOR_INFO1_LIVE=abc123" },
      signal: abortedCtrl.signal,
    });
    await wrapped(reqWithSignalAndCookie);
    expect(seenAborted).toBe(true);
    expect(seenCookie).toBeNull();

    // Aborted while the fetch runs: the abort has to reach the signal the fetch already holds.
    const laterCtrl = new AbortController();
    const started = new Promise<void>((r) => { fetchStarted = r; });
    holdFetch = true;
    const pending = wrapped(new Request("https://www.youtube.com/sw.js_data", { signal: laterCtrl.signal }));
    await started;
    expect(seenSignal?.aborted).toBe(false);
    laterCtrl.abort();
    expect(seenSignal?.aborted).toBe(true);
    finishFetch();
    await pending;
  });
});
