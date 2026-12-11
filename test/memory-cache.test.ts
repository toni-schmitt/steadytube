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

// The byte accounting is checked through eviction: an entry that a stale byte count would push out
// is expected to stay.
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

  const bytesCappedAt = (maxTotalBytes: number) =>
    new TtlLruCache<string, string>(10, 100, { maxTotalBytes, sizeOf: (value) => value.length });

  test("serves an entry until the default TTL ends, then drops it and frees its bytes", () => {
    const cache = bytesCappedAt(8);
    cache.set("a", "xxxx");

    now = 1_099;
    expect(cache.get("a")).toBe("xxxx");
    now = 1_100;
    expect(cache.get("a")).toBeUndefined();
    expect(cache.pruneExpired()).toBe(0);

    cache.set("b", "xxxx");
    cache.set("c", "xxxx");
    expect(cache.get("b")).toBe("xxxx");
    expect(cache.get("c")).toBe("xxxx");
  });

  test("ignores a non-positive TTL and a value larger than the byte cap without evicting", () => {
    const cache = bytesCappedAt(8);
    cache.set("kept", "xxxx");
    cache.set("zero-ttl", "xxxxxx", 0);
    cache.set("too-big", "x".repeat(9));

    expect(cache.get("kept")).toBe("xxxx");
    expect(cache.get("zero-ttl")).toBeUndefined();
    expect(cache.get("too-big")).toBeUndefined();
  });

  test("replacing or deleting a key frees its old bytes", () => {
    const cache = bytesCappedAt(8);
    cache.set("a", "xxxxxx");
    cache.set("a", "xx");
    cache.set("b", "xxxxxx");
    expect(cache.get("a")).toBe("xx");

    expect(cache.delete("b")).toBe(true);
    cache.set("c", "xxxxxx");
    expect(cache.get("a")).toBe("xx");
    expect(cache.get("c")).toBe("xxxxxx");
  });

  test("pruneExpired removes entries from their expiry time on, counts them and frees their bytes", () => {
    const cache = bytesCappedAt(10);
    cache.set("expires-now", "xxx", 100);
    cache.set("live", "xxxxx", 200);
    cache.set("expired", "xx", 50);

    now = 1_100;
    expect(cache.pruneExpired()).toBe(2);
    expect(cache.get("live")).toBe("xxxxx");

    cache.set("next", "xxxxx");
    expect(cache.get("live")).toBe("xxxxx");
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

  test("at the byte cap, evicts the oldest entries until the new value fits exactly", () => {
    const cache = bytesCappedAt(10);
    cache.set("a", "xxx");
    cache.set("b", "xxx");
    cache.set("c", "xxxx");
    cache.set("d", "xxxxxx");

    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("c")).toBe("xxxx");
    expect(cache.get("d")).toBe("xxxxxx");
  });

  test("makes room by dropping expired entries before evicting a live one", () => {
    const cache = new TtlLruCache<string, number>(2, 1_000);
    cache.set("live-oldest", 1, 1_000);
    cache.set("expired", 2, 50);

    now = 1_100;
    cache.set("new", 3);

    expect(cache.get("live-oldest")).toBe(1);
    expect(cache.get("new")).toBe(3);
  });

  test("getOrCompute runs one computation for concurrent callers and a new one once it settled", async () => {
    const cache = new TtlLruCache<string, string>(10, 1_000);
    const work = deferred<{ value: string; cache: false }>();
    let calls = 0;
    const compute = () => {
      calls++;
      return work.promise;
    };

    const first = cache.getOrCompute("k", compute);
    const second = cache.getOrCompute("k", compute);
    work.resolve({ value: "v", cache: false });
    expect(await first).toBe("v");
    expect(await second).toBe("v");
    expect(calls).toBe(1);

    expect(
      await cache.getOrCompute("k", async () => {
        calls++;
        return { value: "fresh", cache: false };
      }),
    ).toBe("fresh");
    expect(calls).toBe(2);
  });

  test("getOrCompute shares a failure with concurrent callers and computes again on the next call", async () => {
    const cache = new TtlLruCache<string, string>(10, 1_000);
    const work = deferred<{ value: string; cache: false }>();
    let calls = 0;
    const compute = () => {
      calls++;
      return work.promise;
    };

    const failure = new Error("upstream failed");
    const settled = Promise.allSettled([cache.getOrCompute("k", compute), cache.getOrCompute("k", compute)]);
    work.reject(failure);
    expect(await settled).toEqual([
      { status: "rejected", reason: failure },
      { status: "rejected", reason: failure },
    ]);
    expect(calls).toBe(1);

    expect(
      await cache.getOrCompute("k", async () => {
        calls++;
        return { value: "retried", cache: false };
      }),
    ).toBe("retried");
    expect(calls).toBe(2);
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

  // Both ways to take a permit hand out their own release function
  test.each([
    ["acquirePermit", (semaphore: Semaphore) => semaphore.acquirePermit()],
    ["tryAcquireSparePermit", async (semaphore: Semaphore) => semaphore.tryAcquireSparePermit()!],
  ] as const)(
    "a release function from %s hands one permit to the next waiter however often it is called",
    async (_name, take) => {
      const semaphore = new Semaphore(1);
      const release = await take(semaphore);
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
    },
  );

  test("run holds its permit until the work settles, also when the work throws", async () => {
    const semaphore = new Semaphore(1);
    const work = deferred<string>();
    const running = semaphore.run(() => work.promise);
    await flush();
    expect(semaphore.tryAcquireSparePermit()).toBeNull();

    work.resolve("done");
    expect(await running).toBe("done");
    const afterSuccess = semaphore.tryAcquireSparePermit();
    expect(afterSuccess).not.toBeNull();
    afterSuccess?.();

    const failing = deferred<string>();
    const failingRun = semaphore.run(() => failing.promise);
    await flush();
    expect(semaphore.tryAcquireSparePermit()).toBeNull();

    failing.reject(new Error("work failed"));
    await expect(failingRun).rejects.toThrow("work failed");
    const afterFailure = semaphore.tryAcquireSparePermit();
    expect(afterFailure).not.toBeNull();
    afterFailure?.();
  });

  test("an aborted signal rejects with its reason, also when a permit is free", async () => {
    const semaphore = new Semaphore(1);
    const reason = new Error("caller gone");
    await expect(semaphore.acquirePermit(undefined, AbortSignal.abort(reason))).rejects.toBe(reason);

    const release = semaphore.tryAcquireSparePermit();
    expect(release).not.toBeNull();
    release?.();
  });

  test("an abort while queued rejects that waiter and leaves the permit for the next one", async () => {
    const semaphore = new Semaphore(1);
    const release = await semaphore.acquirePermit();
    const controller = new AbortController();
    const reason = new Error("caller gone");
    const aborted = semaphore.acquirePermit(undefined, controller.signal);
    const next = semaphore.acquirePermit();
    const nextState = track(next);

    controller.abort(reason);
    await expect(aborted).rejects.toBe(reason);
    await flush();
    expect(nextState.settled).toBe(false);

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

  test("waitForSpareCapacity wakes every waiter, without taking a permit, once queued callers are served", async () => {
    const semaphore = new Semaphore(1);
    expect(await semaphore.waitForSpareCapacity()).toBe(true);

    const release = await semaphore.acquirePermit();
    const queued = semaphore.acquirePermit();
    const live = new AbortController();
    const spares = [semaphore.waitForSpareCapacity(live.signal), semaphore.waitForSpareCapacity(live.signal)];
    const queuedState = track(queued);
    const spareStates = spares.map(track);

    release();
    await flush();
    expect(queuedState.settled).toBe(true);
    expect(spareStates.map((state) => state.settled)).toEqual([false, false]);

    (await queued)();
    await flush();
    expect(spareStates.map((state) => state.settled)).toEqual([true, true]);
    expect(await Promise.all(spares)).toEqual([true, true]);
    const permit = semaphore.tryAcquireSparePermit();
    expect(permit).not.toBeNull();
    permit?.();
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
