import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import { Semaphore } from "../src/cache/memory-cache.ts";
import { buildResolvedFromYtDlp } from "../src/media/record-from-ytdlp.ts";
import type { YtDlpVideoInfo } from "../src/media/ytdlp.ts";
import { makeEmptyHints } from "./helpers/innertube-hints.ts";

const NOW_SEC = Math.floor(Date.now() / 1000);
// Both lie before the builder's own six-hour default expiry.
const ADAPTIVE_EXPIRE_SEC = NOW_SEC + 5 * 3600;
const MUXED_EXPIRE_SEC = NOW_SEC + 3600;

function googlevideoUrl(itag: number, expireSec: number): string {
  return `https://rr1---sn-test.googlevideo.com/videoplayback?itag=${itag}&expire=${expireSec}&clen=1000&dur=10.000`;
}

describe("buildResolvedFromYtDlp", () => {
  test("registers the muxed streams and lowers the record expiry to their URL expiry", async () => {
    const ytInfo: YtDlpVideoInfo = {
      id: "abc123XYZ99",
      duration: 10,
      formats: [
        {
          format_id: "137",
          url: googlevideoUrl(137, ADAPTIVE_EXPIRE_SEC),
          protocol: "https",
          ext: "mp4",
          vcodec: "avc1.640028",
          acodec: "none",
          width: 1920,
          height: 1080,
        },
        {
          format_id: "18",
          url: googlevideoUrl(18, MUXED_EXPIRE_SEC),
          protocol: "https",
          ext: "mp4",
          vcodec: "avc1.42001E",
          acodec: "mp4a.40.2",
          width: 640,
          height: 360,
        },
      ],
    };
    // The DASH ranges come from the hints, so the builder probes nothing over the network.
    const hints = makeEmptyHints({
      rangesByItag: new Map([[137, { init: "0-99", index: "100-199", initStart: 0, initEnd: 99, indexStart: 100, indexEnd: 199 }]]),
    });

    const record = await buildResolvedFromYtDlp(ytInfo.id, "http://127.0.0.1:8787", ytInfo, hints, 1, {
      probeSemaphore: new Semaphore(1),
      fetchRaw: async () => {
        throw new Error("no network in this test");
      },
      nextRecordGen: () => 1,
    });

    expect(record.expiresAt).toBe(MUXED_EXPIRE_SEC * 1000);
    expect(record.targetsByFid.get("137")).toMatchObject({ kind: "remote", itag: 137 });
    expect(record.targetsByFid.get("18")).toMatchObject({ kind: "remote", itag: 18, url: googlevideoUrl(18, MUXED_EXPIRE_SEC) });
  });

  test("a DASH probe still running at the 15-second probe deadline is aborted, and its format drops out", async () => {
    const ytInfo: YtDlpVideoInfo = {
      id: "abc123XYZ99",
      duration: 10,
      formats: [
        { format_id: "137", url: googlevideoUrl(137, ADAPTIVE_EXPIRE_SEC), protocol: "https", ext: "mp4", vcodec: "avc1.640028", acodec: "none", width: 1920, height: 1080 },
        { format_id: "18", url: googlevideoUrl(18, MUXED_EXPIRE_SEC), protocol: "https", ext: "mp4", vcodec: "avc1.42001E", acodec: "mp4a.40.2", width: 640, height: 360 },
      ],
    };
    // The 15-second deadline timer fires when the test says so
    const realSetTimeout = globalThis.setTimeout;
    let fireDeadline: (() => void) | undefined;
    const timers = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number, ...args: unknown[]) => {
      if (ms !== 15_000 || fireDeadline) return realSetTimeout(fn, ms, ...args);
      fireDeadline = fn;
      return realSetTimeout(() => {}, 0);
    }) as unknown as typeof setTimeout);
    let probeStarted!: () => void;
    const probing = new Promise<void>((resolve) => {
      probeStarted = resolve;
    });
    let probeAbortReason: unknown;
    try {
      const build = buildResolvedFromYtDlp(ytInfo.id, "http://127.0.0.1:8787", ytInfo, makeEmptyHints(), 1, {
        probeSemaphore: new Semaphore(1),
        // A probe that gets no answer until its signal aborts
        fetchRaw: (_url, init) =>
          new Promise((_resolve, reject) => {
            probeStarted();
            init?.signal?.addEventListener(
              "abort",
              () => {
                probeAbortReason = init.signal!.reason;
                reject(init.signal!.reason);
              },
              { once: true },
            );
          }),
        nextRecordGen: () => 1,
      });
      await probing;
      fireDeadline!();

      const outcome = await Promise.race([build, Bun.sleep(1_000).then(() => "still probing" as const)]);

      expect(outcome).not.toBe("still probing");
      // The request itself is aborted, not merely given up on while it holds its probe slot. An
      // AbortError, unlike a TimeoutError, does not count against the host's IPv4 address.
      expect((probeAbortReason as Error | undefined)?.name).toBe("AbortError");
      const record = outcome as Awaited<typeof build>;
      expect(record.targetsByFid.has("137")).toBe(false);
      expect(record.targetsByFid.get("18")).toMatchObject({ kind: "remote", itag: 18 });
    } finally {
      timers.mockRestore();
    }
  });

  test("a DASH probe queued for a slot still runs after the wall clock jumps forward, as it does when the machine wakes from sleep", async () => {
    const ytInfo: YtDlpVideoInfo = {
      id: "abc123XYZ99",
      duration: 10,
      formats: [
        { format_id: "137", url: googlevideoUrl(137, ADAPTIVE_EXPIRE_SEC), protocol: "https", ext: "mp4", vcodec: "avc1.640028", acodec: "none", width: 1920, height: 1080 },
        { format_id: "136", url: googlevideoUrl(136, ADAPTIVE_EXPIRE_SEC), protocol: "https", ext: "mp4", vcodec: "avc1.4d401f", acodec: "none", width: 1280, height: 720 },
      ],
    };
    let firstProbeStarted!: () => void;
    const firstProbing = new Promise<void>((resolve) => {
      firstProbeStarted = resolve;
    });
    let finishFirstProbe!: () => void;
    const firstProbeFinished = new Promise<void>((resolve) => {
      finishFirstProbe = resolve;
    });
    const probedItags: string[] = [];
    try {
      const build = buildResolvedFromYtDlp(ytInfo.id, "http://127.0.0.1:8787", ytInfo, makeEmptyHints(), 1, {
        // One slot, so the second probe waits for the first
        probeSemaphore: new Semaphore(1),
        fetchRaw: async (url) => {
          probedItags.push(new URL(String(url)).searchParams.get("itag")!);
          if (probedItags.length === 1) {
            firstProbeStarted();
            await firstProbeFinished;
          }
          throw new Error("no network in this test");
        },
        nextRecordGen: () => 1,
      });
      await firstProbing;
      // Timers do not run while the machine sleeps, but the wall clock moves on
      setSystemTime(new Date(Date.now() + 3_600_000));
      finishFirstProbe();
      await build;

      expect(probedItags).toEqual(["137", "136"]);
    } finally {
      setSystemTime();
    }
  });
});
