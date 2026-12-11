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

    const deadline = new AbortController();
    const ranges = await probeRemoteDashRanges(
      "https://rr1---sn-test.googlevideo.com/videoplayback?itag=251",
      "audio/webm",
      mockFetch,
      undefined,
      deadline.signal,
    );
    expect(ranges).not.toBeNull();
    expect(seenOpts.length).toBe(2);
    deadline.abort();
    for (const opts of seenOpts) {
      // The caller's signal reaches the Cues request too, not only the first one
      expect(opts.signal?.aborted).toBe(true);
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

  test("probeRemoteDashRanges reads an HTTP 200 answer as the start of the file and stops after 16 KiB", async () => {
    const url = "https://rr1---sn-test.googlevideo.com/videoplayback?itag=137";
    // ftyp 0-27, moov 28-235, sidx 236-303.
    const file = concatBytes(makeMp4Box("ftyp", 20), makeMp4Box("moov", 200), makeMp4Box("sidx", 60));
    const ranges = {
      init: "0-235",
      index: "236-303",
      initStart: 0,
      initEnd: 235,
      indexStart: 236,
      indexEnd: 303,
      initHash: sha256Hex(file.subarray(0, 236)),
      indexHash: sha256Hex(file.subarray(236, 304)),
    };
    const answer = (body: Uint8Array<ArrayBuffer> | ReadableStream<Uint8Array>, init: ResponseInit) => async () =>
      new Response(body, init);

    // Without a Content-Length of digits only, a body under 16 KiB is the whole file. "303.0"
    // would reject the sidx if it were read as a number.
    expect(await probeRemoteDashRanges(url, "video/mp4", answer(file, { status: 200 }))).toEqual(ranges);
    const decimalLength = { status: 200, headers: { "Content-Length": "303.0" } };
    expect(await probeRemoteDashRanges(url, "video/mp4", answer(file, decimalLength))).toEqual(ranges);
    // A numeric Content-Length is the file size, and a range that ends at or past it is rejected.
    const exactLength = { status: 200, headers: { "Content-Length": "304" } };
    expect(await probeRemoteDashRanges(url, "video/mp4", answer(file, exactLength))).toEqual(ranges);
    const shortLength = { status: 200, headers: { "Content-Length": "303" } };
    expect(await probeRemoteDashRanges(url, "video/mp4", answer(file, shortLength))).toBeNull();
    // The same holds for the body length: a sidx that ends past the end of the body is rejected.
    expect(await probeRemoteDashRanges(url, "video/mp4", answer(file.subarray(0, 300), { status: 200 }))).toBeNull();

    // The ftyp and moov above, then a sidx header at `sidxStart` whose last byte is at offset
    // `indexEnd`, with a free box filling the space before it.
    const headWithSidx = (sidxStart: number, indexEnd: number) => {
      const free = sidxStart > 236 ? [makeMp4Box("free", sidxStart - 236 - 8)] : [];
      const sidxHeader = makeMp4Box("sidx", 0);
      new DataView(sidxHeader.buffer).setUint32(0, indexEnd - sidxStart + 1, false);
      return concatBytes(file.subarray(0, 236), ...free, sidxHeader);
    };
    // A 200 body of `length` bytes (Infinity for one that does not end) that starts with `head`
    // and is zero after it. It is handed out only when read, in 4096-byte chunks up to 16 KiB and
    // single bytes after that, and records the bytes handed out and whether it was released.
    const chunkedAnswer = (length: number, head: Uint8Array) => {
      const state = { sentBytes: 0, released: false };
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (state.sentBytes >= length) {
              controller.close();
              return;
            }
            const chunkSize = state.sentBytes < 16384 ? 4096 : 1;
            const chunk = new Uint8Array(Math.min(chunkSize, length - state.sentBytes));
            chunk.set(head.subarray(state.sentBytes, state.sentBytes + chunk.byteLength));
            state.sentBytes += chunk.byteLength;
            controller.enqueue(chunk);
          },
          cancel() {
            state.released = true;
          },
        },
        { highWaterMark: 0 },
      );
      return { state, answer: answer(body, { status: 200 }) };
    };
    // A body that does not end is read to one byte past 16 KiB and then released. Its size
    // stays unknown, so the index may run past the probed bytes, and only ranges inside the
    // first 16 KiB get a hash: this index ends at byte 16384, the first byte after them.
    const endless = chunkedAnswer(Infinity, headWithSidx(236, 16384));
    expect(await probeRemoteDashRanges(url, "video/mp4", endless.answer)).toEqual({
      init: "0-235",
      index: "236-16384",
      initStart: 0,
      initEnd: 235,
      indexStart: 236,
      indexEnd: 16384,
      initHash: ranges.initHash,
    });
    expect(endless.state).toEqual({ sentBytes: 16385, released: true });
    // The 16,385 bytes read are not taken as the file size either.
    const pastReadBytes = chunkedAnswer(Infinity, headWithSidx(236, 16385));
    expect(await probeRemoteDashRanges(url, "video/mp4", pastReadBytes.answer)).not.toBeNull();
    // A body that ends at 16 KiB is the whole file, which this index overruns.
    const overrun = chunkedAnswer(16384, headWithSidx(236, 16384));
    expect(await probeRemoteDashRanges(url, "video/mp4", overrun.answer)).toBeNull();
    // The byte read past 16 KiB only tells that the body goes on; the boxes are parsed from the
    // first 16 KiB alone, so a sidx header has to end inside them to be found.
    const lastHeader = chunkedAnswer(Infinity, headWithSidx(16376, 16500));
    expect(await probeRemoteDashRanges(url, "video/mp4", lastHeader.answer)).not.toBeNull();
    const headerPastPrefix = chunkedAnswer(Infinity, headWithSidx(16377, 16500));
    expect(await probeRemoteDashRanges(url, "video/mp4", headerPastPrefix.answer)).toBeNull();

    // Any status other than 200 and 206, or a compressed 200, is released without being parsed.
    const refused: ResponseInit[] = [{ status: 403 }, { status: 200, headers: { "Content-Encoding": "gzip" } }];
    for (const init of refused) {
      let refusedReleased = false;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(file);
          controller.close();
        },
        cancel: () => {
          refusedReleased = true;
        },
      });
      const result = await probeRemoteDashRanges(url, "video/mp4", answer(body, init));
      expect({ init, result, refusedReleased }).toEqual({ init, result: null, refusedReleased: true });
    }
  });

  test("probeRemoteDashRanges rejects a 206 prefix shorter than its Content-Range or under 16 bytes", async () => {
    const url = "https://rr1---sn-test.googlevideo.com/videoplayback?itag=251";
    const answer = (body: Uint8Array<ArrayBuffer>) => async () =>
      new Response(body, { status: 206, headers: { "Content-Range": `bytes 0-${body.byteLength - 1}/2000` } });

    // 300 bytes would parse, but the Content-Range promises 304.
    const mp4 = concatBytes(makeMp4Box("ftyp", 20), makeMp4Box("moov", 200), makeMp4Box("sidx", 60));
    const cutShort = async () =>
      new Response(mp4.subarray(0, 300), { status: 206, headers: { "Content-Range": "bytes 0-303/2000" } });
    expect(await probeRemoteDashRanges(url, "video/mp4", answer(mp4))).not.toBeNull();
    expect(await probeRemoteDashRanges(url, "video/mp4", cutShort)).toBeNull();

    // The smallest WebM with inline Cues: EBML header, Segment header and Cues header of 5
    // bytes each, then the Cues body. At 15 bytes it parses, but the probe requires 16.
    const ebml = makeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(0));
    const webm = (cuesBodySize: number) =>
      concatBytes(
        ebml,
        new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x80 | (5 + cuesBodySize)]), // Segment holding the Cues
        makeEbmlElement([0x1c, 0x53, 0xbb, 0x6b], new Uint8Array(cuesBodySize)),
      );
    expect(await probeRemoteDashRanges(url, "audio/webm", answer(webm(1)))).not.toBeNull();
    expect(await probeRemoteDashRanges(url, "audio/webm", answer(webm(0)))).toBeNull();
  });

  test("probeRemoteDashRanges returns null for every unusable answer to the second WebM Cues request", async () => {
    const url = "https://rr1---sn-test.googlevideo.com/videoplayback?itag=251";
    const ebml = makeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(12));
    const segHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    // The SeekHead places the Cues 512 bytes into the Segment, past the end of this prefix.
    const seekId = makeEbmlElement([0x53, 0xab], new Uint8Array([0x1c, 0x53, 0xbb, 0x6b]));
    const seekPos = makeEbmlElement([0x53, 0xac], new Uint8Array([0x02, 0x00]));
    const seek = makeEbmlElement([0x4d, 0xbb], concatBytes(seekId, seekPos));
    const seekHead = makeEbmlElement([0x11, 0x4d, 0x9b, 0x74], seek);
    const tracks = makeEbmlElement([0x16, 0x54, 0xae, 0x6b], new Uint8Array(20));
    const cluster = makeEbmlElement([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(10));
    const prefix = concatBytes(ebml, segHeader, seekHead, tracks, cluster);
    const cuesOffset = ebml.byteLength + segHeader.byteLength + 512;
    const initEnd = ebml.byteLength + segHeader.byteLength + seekHead.byteLength + tracks.byteLength - 1;
    // 4-byte ID, 1-byte size and 100 bytes of body: the index ends 104 bytes after its start.
    const cues = makeEbmlElement([0x1c, 0x53, 0xbb, 0x6b], new Uint8Array(100));
    const cuesRange = `bytes ${cuesOffset}-${cuesOffset + 31}`;

    // Answers the prefix request with a 206 that states `prefixTotal` as the file size, and the
    // Cues request with `answerCues`.
    const probe = async (prefixTotal: string, answerCues: () => Response) => {
      const requests: string[] = [];
      const ranges = await probeRemoteDashRanges(url, "audio/webm", async (_url, init) => {
        requests.push((init?.headers as Record<string, string>).Range!);
        if (requests.length > 1) return answerCues();
        return new Response(prefix, {
          status: 206,
          headers: { "Content-Range": `bytes 0-${prefix.byteLength - 1}/${prefixTotal}` },
        });
      });
      return { ranges, requests };
    };
    const answer206 = (contentRange: string, body: Uint8Array<ArrayBuffer>) => () =>
      new Response(body, { status: 206, headers: { "Content-Range": contentRange } });

    expect(await probe("2000", answer206(`${cuesRange}/2000`, cues.slice(0, 32)))).toEqual({
      ranges: {
        init: `0-${initEnd}`,
        index: `${cuesOffset}-${cuesOffset + 104}`,
        initStart: 0,
        initEnd,
        indexStart: cuesOffset,
        indexEnd: cuesOffset + 104,
        initHash: sha256Hex(prefix.subarray(0, initEnd + 1)),
      },
      requests: ["bytes=0-16383", `bytes=${cuesOffset}-${cuesOffset + 31}`],
    });

    // A SeekHead that points at or past the end of the file is not followed.
    const noCuesRequest = () => {
      throw new Error("unexpected Cues request");
    };
    expect(await probe(String(cuesOffset), noCuesRequest)).toEqual({ ranges: null, requests: ["bytes=0-16383"] });

    // Answers whose headers rule them out are released without being read. Each body holds
    // exactly the bytes its Content-Range promises, so only the header check rejects it.
    const rejectedByHeaders: Array<[string, number, Record<string, string>, number]> = [
      ["a 200", 200, { "Content-Range": `${cuesRange}/2000` }, 32],
      ["a compressed body", 206, { "Content-Range": `${cuesRange}/2000`, "Content-Encoding": "gzip" }, 32],
      ["no Content-Range", 206, {}, 32],
      ["a Content-Range without the file size", 206, { "Content-Range": cuesRange }, 32],
      ["a range that starts elsewhere", 206, { "Content-Range": `bytes ${cuesOffset + 1}-${cuesOffset + 31}/2000` }, 31],
      ["a range past the 32 requested bytes", 206, { "Content-Range": `bytes ${cuesOffset}-${cuesOffset + 32}/2000` }, 33],
      ["a different file size", 206, { "Content-Range": `${cuesRange}/3000` }, 32],
      ["a Content-Length other than the range length", 206, { "Content-Range": `${cuesRange}/2000`, "Content-Length": "31" }, 32],
      ["a Content-Length that is not digits only", 206, { "Content-Range": `${cuesRange}/2000`, "Content-Length": "32.0" }, 32],
    ];
    for (const [label, status, headers, bodyLength] of rejectedByHeaders) {
      let released = false;
      const body = new ReadableStream<Uint8Array>({
        start: (controller) => {
          controller.enqueue(cues.slice(0, bodyLength));
          controller.close();
        },
        cancel: () => {
          released = true;
        },
      });
      const { ranges } = await probe("2000", () => new Response(body, { status, headers }));
      expect({ label, ranges, released }).toEqual({ label, ranges: null, released: true });
    }

    const rejectedByBody: Array<[string, Uint8Array<ArrayBuffer>]> = [
      ["a body shorter than its Content-Range", cues.slice(0, 20)],
      ["a body longer than its Content-Range", cues.slice(0, 33)],
      ["Cues of unknown size", concatBytes(new Uint8Array([0x1c, 0x53, 0xbb, 0x6b, 0xff]), new Uint8Array(27))],
      ["an element other than Cues", makeEbmlElement([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(100)).slice(0, 32)],
      // This index would end at byte 2546 of the 2000-byte file.
      ["Cues that end past the file", makeEbmlElement([0x1c, 0x53, 0xbb, 0x6b], new Uint8Array(2000)).slice(0, 32)],
    ];
    for (const [label, body] of rejectedByBody) {
      const { ranges } = await probe("2000", answer206(`${cuesRange}/2000`, body));
      expect({ label, ranges }).toEqual({ label, ranges: null });
    }

    // Without a size in the prefix answer, the size in the Cues answer bounds the index.
    const withCuesTotal = (total: number) => probe("*", answer206(`${cuesRange}/${total}`, cues.slice(0, 32)));
    expect((await withCuesTotal(cuesOffset + 105)).ranges).not.toBeNull();
    expect((await withCuesTotal(cuesOffset + 104)).ranges).toBeNull();
    // Without a size in the Cues answer, the size in the prefix answer does.
    const withPrefixTotal = (total: number) => probe(String(total), answer206(`${cuesRange}/*`, cues.slice(0, 32)));
    expect((await withPrefixTotal(cuesOffset + 105)).ranges).not.toBeNull();
    expect((await withPrefixTotal(cuesOffset + 104)).ranges).toBeNull();
  });
});
