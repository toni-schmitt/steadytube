import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import type { Innertube } from "youtubei.js";
import { AnonymousInnertubeProvider } from "../src/innertube/client.ts";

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
});
