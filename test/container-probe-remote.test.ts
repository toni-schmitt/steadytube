import { describe, expect, test } from "bun:test";
import {
  probeRemoteDashRanges,
  sha256Hex,
  verifyRemoteDashRangeDigests,
} from "../src/media/container-probe.ts";
import type { Ipv4FetchOptions } from "../src/net/ipv4-fetch.ts";
import { concatBytes, makeEbmlElement, makeMp4Box } from "./helpers/media-bytes.ts";

describe("container-probe against remote googlevideo ranges", () => {
  test("probeRemoteDashRanges enforces googlevideo HTTPS/public-IPv4/host policy on all fetches", async () => {
    const seenOpts: Ipv4FetchOptions[] = [];
    const ebml = makeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(12));
    const segHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const seekId = makeEbmlElement([0x53, 0xab], new Uint8Array([0x1c, 0x53, 0xbb, 0x6b]));
    const seekPos = makeEbmlElement([0x53, 0xac], new Uint8Array([0x02, 0x00]));
    const seek = makeEbmlElement([0x4d, 0xbb], concatBytes(seekId, seekPos));
    const seekHead = makeEbmlElement([0x11, 0x4d, 0x9b, 0x74], seek);
    const tracks = makeEbmlElement([0x16, 0x54, 0xae, 0x6b], new Uint8Array(20));
    const cluster = makeEbmlElement([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(10));
    const headerChunk = concatBytes(ebml, segHeader, seekHead, tracks, cluster);
    const cuesHdr = makeEbmlElement([0x1c, 0x53, 0xbb, 0x6b], new Uint8Array(100));

    let callNum = 0;
    const mockFetch = async (_url: string | URL | Request, init?: Ipv4FetchOptions) => {
      seenOpts.push(init ?? {});
      callNum++;
      if (callNum === 1) {
        return new Response(headerChunk, {
          status: 206,
          headers: { "Content-Range": `bytes 0-${headerChunk.byteLength - 1}/2000` },
        });
      }
      const cuesOffset = ebml.byteLength + segHeader.byteLength + 512;
      return new Response(cuesHdr.slice(0, 32), {
        status: 206,
        headers: { "Content-Range": `bytes ${cuesOffset}-${cuesOffset + 31}/2000` },
      });
    };

    const ranges = await probeRemoteDashRanges(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=251",
      "audio/webm",
      mockFetch,
    );
    expect(ranges).not.toBeNull();
    expect(seenOpts.length).toBe(2);
    for (const opts of seenOpts) {
      expect(opts.httpsOnly).toBe(true);
      expect(opts.publicIpv4Only).toBe(true);
      expect(typeof opts.allowedHost).toBe("function");
      expect(opts.allowedHost!("rr1---sn-test.googlevideo.com")).toBe(true);
      expect(opts.allowedHost!("evil.example.com")).toBe(false);
      expect(opts.allowedHost!("127.0.0.1")).toBe(false);
    }

    // 206 with missing Content-Range header must be rejected rather than parsed as offset 0
    const noCrRes = await probeRemoteDashRanges(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=251",
      "audio/webm",
      async () => new Response(headerChunk, { status: 206 }),
    );
    expect(noCrRes).toBeNull();
  });

  test("verifyRemoteDashRangeDigests verifies exact byte digests and rejects mismatches or bad totals", async () => {
    const payload = new Uint8Array(300);
    for (let i = 0; i < payload.byteLength; i++) payload[i] = (i * 7 + 3) & 0xff;
    const initSlice = payload.subarray(0, 100);
    const indexSlice = payload.subarray(100, 180);
    const expectedInitHash = sha256Hex(initSlice);
    const expectedIndexHash = sha256Hex(indexSlice);

    const serveSlice = (data: Uint8Array, totalHeader: string) => {
      return async (_url: string | URL | Request, init?: Ipv4FetchOptions) => {
        const range = (init?.headers as Record<string, string> | undefined)?.Range || "";
        const m = /^bytes=(\d+)-(\d+)$/.exec(range);
        if (!m) return new Response(null, { status: 400 });
        const s = Number(m[1]);
        const e = Number(m[2]);
        return new Response(data.slice(s, e + 1), {
          status: 206,
          headers: { "Content-Range": `bytes ${s}-${e}/${totalHeader}` },
        });
      };
    };

    const ok = await verifyRemoteDashRangeDigests(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      {
        initRange: { start: 0, end: 99 },
        indexRange: { start: 100, end: 179 },
        initHash: expectedInitHash,
        indexHash: expectedIndexHash,
        expectedTotal: 300,
      },
      serveSlice(payload, "300"),
    );
    expect(ok).toEqual({ initHash: expectedInitHash, indexHash: expectedIndexHash });

    // Mutate one byte inside index range -> MUST reject!
    const mutated = new Uint8Array(payload);
    mutated[120] = (mutated[120] ?? 0) ^ 0xff;
    const badDigest = await verifyRemoteDashRangeDigests(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      {
        initRange: { start: 0, end: 99 },
        indexRange: { start: 100, end: 179 },
        initHash: expectedInitHash,
        indexHash: expectedIndexHash,
        expectedTotal: 300,
      },
      serveSlice(mutated, "300"),
    );
    expect(badDigest).toBeNull();

    // Wrong total in Content-Range -> MUST reject!
    const badTotal = await verifyRemoteDashRangeDigests(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      {
        initRange: { start: 0, end: 99 },
        initHash: expectedInitHash,
        expectedTotal: 300,
      },
      serveSlice(payload, "999"),
    );
    expect(badTotal).toBeNull();

    // Non-identity Content-Encoding on 206 -> MUST reject!
    const compressed = await verifyRemoteDashRangeDigests(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      {
        initRange: { start: 0, end: 99 },
        initHash: expectedInitHash,
        expectedTotal: 300,
      },
      async () =>
        new Response(initSlice, {
          status: 206,
          headers: {
            "Content-Range": "bytes 0-99/300",
            "Content-Encoding": "gzip",
          },
        }),
    );
    expect(compressed).toBeNull();

    // Out-of-bounds Content-Range (end >= total) or mismatched Content-Length -> MUST reject!
    const badBounds = await verifyRemoteDashRangeDigests(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      {
        initRange: { start: 0, end: 99 },
        initHash: expectedInitHash,
      },
      async () =>
        new Response(initSlice, {
          status: 206,
          headers: { "Content-Range": "bytes 0-99/100" },
        }),
    );
    expect(badBounds).toEqual({ initHash: expectedInitHash, indexHash: undefined });

    const endEqTotal = await verifyRemoteDashRangeDigests(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      {
        initRange: { start: 0, end: 99 },
        initHash: expectedInitHash,
      },
      async () =>
        new Response(initSlice, {
          status: 206,
          headers: { "Content-Range": "bytes 0-99/99" },
        }),
    );
    expect(endEqTotal).toBeNull();

    const badCl = await verifyRemoteDashRangeDigests(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      {
        initRange: { start: 0, end: 99 },
        initHash: expectedInitHash,
      },
      async () =>
        new Response(initSlice, {
          status: 206,
          headers: {
            "Content-Range": "bytes 0-99/300",
            "Content-Length": "99",
          },
        }),
    );
    expect(badCl).toBeNull();

    // probeRemoteDashRanges also rejects gzip Content-Encoding and mismatched Content-Length
    const mp4Prefix = concatBytes(makeMp4Box("ftyp", 20), makeMp4Box("moov", 200), makeMp4Box("sidx", 60));
    const gzipProbe = await probeRemoteDashRanges(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      "video/mp4",
      async () =>
        new Response(mp4Prefix, {
          status: 206,
          headers: {
            "Content-Range": `bytes 0-${mp4Prefix.byteLength - 1}/2000`,
            "Content-Encoding": "gzip",
          },
        }),
    );
    expect(gzipProbe).toBeNull();

    const badClProbe = await probeRemoteDashRanges(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      "video/mp4",
      async () =>
        new Response(mp4Prefix, {
          status: 206,
          headers: {
            "Content-Range": `bytes 0-${mp4Prefix.byteLength - 1}/2000`,
            "Content-Length": String(mp4Prefix.byteLength + 10),
          },
        }),
    );
    expect(badClProbe).toBeNull();
  });

  test("Round 6 #10/#13: probeRemoteDashRanges enforces 16 KiB upper bound, total bounds, and strips inherited range headers", async () => {
    const mp4Prefix = concatBytes(makeMp4Box("ftyp", 20), makeMp4Box("moov", 200), makeMp4Box("sidx", 60));
    const oversizeBody = new Uint8Array(20001);
    oversizeBody.set(mp4Prefix, 0);

    // 1) Reject 206 whose Content-Range ends past requested 0-16383
    const overProbe = await probeRemoteDashRanges(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      "video/mp4",
      async () =>
        new Response(oversizeBody, {
          status: 206,
          headers: { "Content-Range": "bytes 0-20000/50000" },
        }),
    );
    expect(overProbe).toBeNull();

    // 2) Reject parsed sidx whose declared indexEnd exceeds numeric Content-Range total
    const hugeSidxPrefix = concatBytes(makeMp4Box("ftyp", 20), makeMp4Box("moov", 200), makeMp4Box("sidx", 600));
    // Serve only the first 260 bytes (sidx header is present, declared sidx end = 819 >= total 300!)
    const partialSlice = hugeSidxPrefix.subarray(0, 260);
    const oobSidxProbe = await probeRemoteDashRanges(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      "video/mp4",
      async () =>
        new Response(partialSlice, {
          status: 206,
          headers: { "Content-Range": "bytes 0-259/300" },
        }),
    );
    expect(oobSidxProbe).toBeNull();

    // 3) Inherited lowercase range / if-range in extraHeaders are stripped before setting canonical Range
    let seenHeaders: Record<string, string> = {};
    const sanitized = await probeRemoteDashRanges(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137",
      "video/mp4",
      async (_u, init) => {
        seenHeaders = (init?.headers as Record<string, string>) || {};
        return new Response(mp4Prefix, {
          status: 206,
          headers: { "Content-Range": `bytes 0-${mp4Prefix.byteLength - 1}/2000` },
        });
      },
      { range: "bytes=999-1000", "if-range": '"stale"', "User-Agent": "TestUA" },
    );
    expect(sanitized).not.toBeNull();
    expect(seenHeaders["range"]).toBeUndefined();
    expect(seenHeaders["if-range"]).toBeUndefined();
    expect(seenHeaders["Range"]).toBe("bytes=0-16383");
    expect(seenHeaders["Accept-Encoding"]).toBe("identity");
    expect(seenHeaders["User-Agent"]).toBe("TestUA");
  });
});
