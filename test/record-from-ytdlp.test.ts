import { describe, expect, test } from "bun:test";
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
});
