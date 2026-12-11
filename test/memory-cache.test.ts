import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Semaphore, TtlLruCache } from "../src/cache/memory-cache.ts";

// Settles every pending microtask, so a permit or result that is due has been handed over.
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function track<T>(promise: Promise<T>) {
  const state = { settled: false };
  promise.then(
    () => {
      state.settled = true;
    },
    () => {
      state.settled = true;
    },
  );
  return state;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe("TtlLruCache", () => {
  let now = 0;
  let clock: ReturnType<typeof spyOn>;

  beforeEach(() => {
    now = 1_000;
    clock = spyOn(Date, "now").mockImplementation(() => now);
  });

  afterEach(() => {
    clock.mockRestore();
  });

  const byLength = { sizeOf: (value: string) => value.length };

  test("serves an entry until its TTL ends and drops it from then on", () => {
    const cache = new TtlLruCache<string, number>(10, 1_000);
    cache.set("a", 1, 100);

    now = 1_099;
    expect(cache.get("a")).toBe(1);
    now = 1_100;
    expect(cache.get("a")).toBeUndefined();
    expect(cache.size).toBe(0);
  });

  test("ignores a non-positive TTL and a value larger than the byte cap", () => {
    const cache = new TtlLruCache<string, string>(10, 1_000, { maxTotalBytes: 10, ...byLength });
    cache.set("kept", "xxxx");
    cache.set("zero-ttl", "x", 0);
    cache.set("too-big", "x".repeat(11));

    expect(cache.get("zero-ttl")).toBeUndefined();
    expect(cache.get("too-big")).toBeUndefined();
    expect(cache.get("kept")).toBe("xxxx");
    expect(cache.bytes).toBe(4);
  });

  test("replacing or deleting a key releases its old bytes", () => {
    const cache = new TtlLruCache<string, string>(10, 1_000, byLength);
    cache.set("a", "xxxx");
    cache.set("a", "xxxxxx");
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(6);

    expect(cache.delete("a")).toBe(true);
    expect(cache.bytes).toBe(0);
  });

  test("pruneExpired removes only expired entries, counts them and releases their bytes", () => {
    const cache = new TtlLruCache<string, string>(10, 1_000, byLength);
    cache.set("short", "xxx", 100);
    cache.set("long", "xxxxx", 200);
    cache.set("shorter", "xx", 50);

    now = 1_150;
    expect(cache.pruneExpired()).toBe(2);
    expect(cache.size).toBe(1);
    expect(cache.bytes).toBe(5);
    expect(cache.get("long")).toBe("xxxxx");
  });

  test("at the entry limit, evicts the entry read least recently", () => {
    const cache = new TtlLruCache<string, number>(2, 1_000);
    cache.set("a", 1);
    cache.set("b", 2);
    cache.get("a");
    cache.set("c", 3);

    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe(1);
    expect(cache.get("c")).toBe(3);
  });

  test("at the byte cap, evicts the oldest entries until the new value fits", () => {
    const cache = new TtlLruCache<string, string>(10, 1_000, { maxTotalBytes: 10, ...byLength });
    cache.set("a", "xxxx");
    cache.set("b", "xxxx");
    cache.set("c", "xxxxx");

    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe("xxxx");
    expect(cache.get("c")).toBe("xxxxx");
    expect(cache.bytes).toBe(9);
  });

  test("makes room by dropping expired entries before evicting a live one", () => {
    const cache = new TtlLruCache<string, number>(2, 1_000);
    cache.set("live-oldest", 1, 1_000);
    cache.set("expired", 2, 50);

    now = 1_100;
    cache.set("new", 3);

    expect(cache.get("live-oldest")).toBe(1);
    expect(cache.get("new")).toBe(3);
    expect(cache.size).toBe(2);
  });

  test("getOrCompute runs one computation for concurrent callers and caches its value", async () => {
    const cache = new TtlLruCache<string, string>(10, 1_000);
    const work = deferred<{ value: string }>();
    let calls = 0;
    const compute = () => {
      calls++;
      return work.promise;
    };

    const first = cache.getOrCompute("k", compute);
    const second = cache.getOrCompute("k", compute);
    work.resolve({ value: "v" });

    expect(await first).toBe("v");
    expect(await second).toBe("v");
    expect(calls).toBe(1);
    expect(cache.get("k")).toBe("v");
  });

  test("getOrCompute keeps neither an uncacheable value nor a failure", async () => {
    const cache = new TtlLruCache<string, string>(10, 1_000);
    let calls = 0;

    expect(
      await cache.getOrCompute("k", async () => {
        calls++;
        return { value: "fresh", cache: false };
      }),
    ).toBe("fresh");
    expect(cache.get("k")).toBeUndefined();

    await expect(
      cache.getOrCompute("k", async () => {
        calls++;
        throw new Error("upstream failed");
      }),
    ).rejects.toThrow("upstream failed");

    expect(
      await cache.getOrCompute("k", async () => {
        calls++;
        return { value: "retried" };
      }),
    ).toBe("retried");
    expect(calls).toBe(3);
  });
});

describe("Semaphore", () => {
  test("grants permits up to its limit, then to waiters in arrival order", async () => {
    const semaphore = new Semaphore(2);
    const releaseA = await semaphore.acquirePermit();
    const releaseB = await semaphore.acquirePermit();
    const third = semaphore.acquirePermit();
    const fourth = semaphore.acquirePermit();
    const thirdState = track(third);
    const fourthState = track(fourth);

    await flush();
    expect(thirdState.settled).toBe(false);

    releaseA();
    await flush();
    expect(thirdState.settled).toBe(true);
    expect(fourthState.settled).toBe(false);

    releaseB();
    await flush();
    expect(fourthState.settled).toBe(true);
    (await third)();
    (await fourth)();
  });

  test("a release function frees one permit however often it is called", async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquirePermit();
    const second = semaphore.acquirePermit();
    const third = semaphore.acquirePermit();
    const secondState = track(second);
    const thirdState = track(third);

    release();
    release();
    await flush();
    expect(secondState.settled).toBe(true);
    expect(thirdState.settled).toBe(false);

    (await second)();
    (await third)();
  });

  test("run releases its permit when the work throws", async () => {
    const semaphore = new Semaphore(1);
    await expect(
      semaphore.run(async () => {
        throw new Error("work failed");
      }),
    ).rejects.toThrow("work failed");

    const release = semaphore.tryAcquireSparePermit();
    expect(release).not.toBeNull();
    release?.();
  });

  test("an aborted signal rejects with its reason, also when a permit is free", async () => {
    const semaphore = new Semaphore(1);
    const reason = new Error("caller gone");
    await expect(semaphore.acquirePermit(undefined, AbortSignal.abort(reason))).rejects.toBe(reason);

    const release = semaphore.tryAcquireSparePermit();
    expect(release).not.toBeNull();
    release?.();
  });

  test("an abort while queued rejects that waiter and hands the permit to the next one", async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquirePermit();
    const controller = new AbortController();
    const reason = new Error("caller gone");
    const aborted = semaphore.acquirePermit(undefined, controller.signal);
    const next = semaphore.acquirePermit();
    const nextState = track(next);

    controller.abort(reason);
    await expect(aborted).rejects.toBe(reason);

    release();
    await flush();
    expect(nextState.settled).toBe(true);
    (await next)();
  });

  test("tryAcquireSparePermit takes a free permit and refuses when none is free", async () => {
    const semaphore = new Semaphore(2);
    const spare = semaphore.tryAcquireSparePermit();
    expect(spare).not.toBeNull();
    const regular = await semaphore.acquirePermit();

    expect(semaphore.tryAcquireSparePermit()).toBeNull();

    spare?.();
    const again = semaphore.tryAcquireSparePermit();
    expect(again).not.toBeNull();
    again?.();
    regular();
  });

  test("waitForSpareCapacity wakes only after queued waiters have their permits", async () => {
    const semaphore = new Semaphore(1);
    expect(await semaphore.waitForSpareCapacity()).toBe(true);

    const release = await semaphore.acquirePermit();
    const queued = semaphore.acquirePermit();
    const spare = semaphore.waitForSpareCapacity();
    const queuedState = track(queued);
    const spareState = track(spare);

    release();
    await flush();
    expect(queuedState.settled).toBe(true);
    expect(spareState.settled).toBe(false);

    (await queued)();
    expect(await spare).toBe(true);
  });

  test("waitForSpareCapacity resolves false when its signal aborts first", async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquirePermit();
    const controller = new AbortController();
    const spare = semaphore.waitForSpareCapacity(controller.signal);

    controller.abort();
    expect(await spare).toBe(false);
    expect(await semaphore.waitForSpareCapacity(AbortSignal.abort())).toBe(false);
    release();
  });
});
