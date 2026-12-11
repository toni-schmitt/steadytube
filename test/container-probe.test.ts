import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeFileRangeSha256,
  hasValidGlobalMp4Sidx,
  parseCuesElementHeaderAt,
  parseMp4DashRanges,
  parseWebmDashRanges,
  probeLocalFileDashRanges,
  probeMp4TrackMetadata,
  probeRemoteDashRanges,
  sha256Hex,
  verifyRemoteDashRangeDigests,
} from "../src/media/container-probe.ts";
import type { Ipv4FetchOptions } from "../src/net/ipv4-fetch.ts";

function makeMp4Box(type: string, payloadSize: number): Uint8Array {
  const total = 8 + payloadSize;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint32(0, total, false);
  for (let i = 0; i < 4; i++) {
    buf[4 + i] = type.charCodeAt(i);
  }
  return buf;
}

function concatBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const len = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

function makeContainerBox(type: string, ...children: Uint8Array[]): Uint8Array {
  const payload = concatBytes(...children);
  const out = new Uint8Array(8 + payload.byteLength);
  new DataView(out.buffer).setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

// Re-encodes a box built with a 32-bit size in the 64-bit form: size field 1, then
// `largesize` (by default the new box's real length) in the 8 bytes after the type.
function toLargesizeBox(box: Uint8Array, largesize = box.byteLength + 8): Uint8Array {
  const out = new Uint8Array(box.byteLength + 8);
  const view = new DataView(out.buffer);
  view.setUint32(0, 1, false);
  out.set(box.subarray(4, 8), 4);
  view.setBigUint64(8, BigInt(largesize), false);
  out.set(box.subarray(8), 16);
  return out;
}

// Copy of a box built with a 32-bit size whose size field declares `size` instead of its
// real length: 0 means "extends to the end of the file", a larger value runs past its bytes.
function withDeclaredSize(box: Uint8Array, size: number): Uint8Array {
  const out = box.slice();
  new DataView(out.buffer).setUint32(0, size, false);
  return out;
}

// Each reference gets subsegment_duration 1000 at timescale 1000 (one second). Any version
// other than 0 is written in the version 1 layout (64-bit earliest_presentation_time and first_offset).
function makeSidxBox(
  refSizes: number[],
  opts?: { version?: number; firstOffset?: number; referenceType?: 0 | 1 },
): Uint8Array {
  const version = opts?.version ?? 0;
  const fixedLen = version === 0 ? 24 : 32;
  const total = 8 + fixedLen + refSizes.length * 12;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint32(0, total, false);
  buf.set([0x73, 0x69, 0x64, 0x78], 4); // "sidx"
  buf[8] = version;
  view.setUint32(12, 1, false); // reference_ID
  view.setUint32(16, 1000, false); // timescale
  const firstOff = opts?.firstOffset ?? 0;
  let refCountPos: number;
  if (version === 0) {
    view.setUint32(20, 0, false); // earliest_presentation_time
    view.setUint32(24, firstOff, false); // first_offset
    refCountPos = 30;
  } else {
    view.setUint32(28, 0, false);
    view.setUint32(32, firstOff, false);
    refCountPos = 38;
  }
  view.setUint16(refCountPos, refSizes.length, false);
  const refTypeBit = (opts?.referenceType ?? 0) << 31;
  for (let i = 0; i < refSizes.length; i++) {
    const pos = refCountPos + 2 + i * 12;
    view.setUint32(pos, (refTypeBit | (refSizes[i]! & 0x7fffffff)) >>> 0, false);
    view.setUint32(pos + 4, 1000, false);
  }
  return buf;
}

function makeMvhd(timescale: number, duration: number): Uint8Array {
  const body = new Uint8Array(100);
  const v = new DataView(body.buffer);
  v.setUint32(12, timescale, false);
  v.setUint32(16, duration, false);
  return makeContainerBox("mvhd", body);
}

function makeHdlr(handler: string): Uint8Array {
  const body = new Uint8Array(24);
  for (let i = 0; i < 4; i++) body[8 + i] = handler.charCodeAt(i);
  return makeContainerBox("hdlr", body);
}

function makeEsds(objectTypeIndication: number, audioObjectType: number): Uint8Array {
  // FullBox header (4) + ES_Descriptor (0x03) + DecoderConfigDescriptor (0x04) + DecSpecificInfo (0x05)
  const dsi = new Uint8Array([0x05, 0x02, (audioObjectType & 0x1f) << 3, 0x00]);
  const dcHeader = new Uint8Array(13);
  dcHeader[0] = objectTypeIndication;
  const dc = concatBytes(new Uint8Array([0x04, dcHeader.byteLength + dsi.byteLength]), dcHeader, dsi);
  const esHeader = new Uint8Array([0x00, 0x01, 0x00]); // ES_ID=1, flags=0
  const es = concatBytes(new Uint8Array([0x03, esHeader.byteLength + dc.byteLength]), esHeader, dc);
  return makeContainerBox("esds", new Uint8Array(4), es);
}

function encodeEbmlSize(size: number): Uint8Array {
  if (size < 0x7f) {
    return new Uint8Array([0x80 | size]);
  }
  if (size < 0x3fff) {
    return new Uint8Array([0x40 | (size >> 8), size & 0xff]);
  }
  return new Uint8Array([0x20 | (size >> 16), (size >> 8) & 0xff, size & 0xff]);
}

function makeEbmlElement(idBytes: number[], payload: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array(idBytes), encodeEbmlSize(payload.byteLength), payload);
}

describe("container-probe", () => {
  test("parses MP4 ftyp + moov + sidx ranges accurately", () => {
    const ftyp = makeMp4Box("ftyp", 20); // 28 bytes (0..27)
    const moov = makeMp4Box("moov", 700); // 708 bytes (28..735)
    const sidx = makeMp4Box("sidx", 120); // 128 bytes (736..863)
    const moof = makeMp4Box("moof", 64);
    const data = concatBytes(ftyp, moov, sidx, moof);

    const ranges = parseMp4DashRanges(data);
    expect(ranges).not.toBeNull();
    expect(ranges!.init).toBe("0-735");
    expect(ranges!.index).toBe("736-863");
  });

  test("parses MP4 sidx even when sidx body extends past initial probe buffer", () => {
    const ftyp = makeMp4Box("ftyp", 16); // 24 bytes (0..23)
    const moov = makeMp4Box("moov", 600); // 608 bytes (24..631)
    // Declare a 40KB sidx box header, but only include first 16 bytes in the buffer
    const sidxHeader = new Uint8Array(16);
    new DataView(sidxHeader.buffer).setUint32(0, 40960, false);
    sidxHeader.set([0x73, 0x69, 0x64, 0x78], 4); // "sidx"

    const partial = concatBytes(ftyp, moov, sidxHeader);
    const ranges = parseMp4DashRanges(partial);
    expect(ranges).not.toBeNull();
    expect(ranges!.init).toBe("0-631");
    expect(ranges!.index).toBe(`632-${632 + 40960 - 1}`);
  });

  test("parses WebM EBML + Segment + Info + Tracks + inline Cues", () => {
    const ebml = makeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(24));
    const info = makeEbmlElement([0x15, 0x49, 0xa9, 0x66], new Uint8Array(30));
    const tracks = makeEbmlElement([0x16, 0x54, 0xae, 0x6b], new Uint8Array(50));
    const cues = makeEbmlElement([0x1c, 0x53, 0xbb, 0x6b], new Uint8Array(80));
    const cluster = makeEbmlElement([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(40));

    // Segment with unknown size (0x01ffffffffffffff)
    const segHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
    const full = concatBytes(ebml, segHeader, info, tracks, cues, cluster);

    const parsed = parseWebmDashRanges(full);
    expect(parsed.ranges).not.toBeNull();
    const expectedInitEnd = ebml.byteLength + segHeader.byteLength + info.byteLength + tracks.byteLength - 1;
    const expectedCuesStart = expectedInitEnd + 1;
    const expectedCuesEnd = expectedCuesStart + cues.byteLength - 1;
    expect(parsed.ranges!.init).toBe(`0-${expectedInitEnd}`);
    expect(parsed.ranges!.index).toBe(`${expectedCuesStart}-${expectedCuesEnd}`);
  });

  test("extracts Cues offset from SeekHead when Cues is at end of WebM file", () => {
    const ebml = makeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(12));
    const segHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);

    // Seek entry pointing to Cues (0x1c53bb6b) at relative segment offset 0x0200 (512)
    const seekId = makeEbmlElement([0x53, 0xab], new Uint8Array([0x1c, 0x53, 0xbb, 0x6b]));
    const seekPos = makeEbmlElement([0x53, 0xac], new Uint8Array([0x02, 0x00]));
    const seek = makeEbmlElement([0x4d, 0xbb], concatBytes(seekId, seekPos));
    const seekHead = makeEbmlElement([0x11, 0x4d, 0x9b, 0x74], seek);
    const tracks = makeEbmlElement([0x16, 0x54, 0xae, 0x6b], new Uint8Array(20));
    const cluster = makeEbmlElement([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(10));

    const headerChunk = concatBytes(ebml, segHeader, seekHead, tracks, cluster);
    const parsed = parseWebmDashRanges(headerChunk);
    expect(parsed.ranges).toBeNull();
    expect(parsed.cuesOffset).toBe(ebml.byteLength + segHeader.byteLength + 512);
    expect(parsed.initEnd).toBe(ebml.byteLength + segHeader.byteLength + seekHead.byteLength + tracks.byteLength - 1);

    // Now simulate probing 16 bytes at cuesOffset
    const cuesHdr = makeEbmlElement([0x1c, 0x53, 0xbb, 0x6b], new Uint8Array(200));
    const resolved = parseCuesElementHeaderAt(cuesHdr.slice(0, 16), parsed.cuesOffset!, parsed.initEnd!);
    expect(resolved).not.toBeNull();
    expect(resolved!.init).toBe(`0-${parsed.initEnd}`);
    expect(resolved!.index).toBe(`${parsed.cuesOffset}-${parsed.cuesOffset! + cuesHdr.byteLength - 1}`);
  });

  test("probes local MP4 file on disk", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-probe-"));
    const mp4Path = path.join(tmpDir, "sample.mp4");
    const data = concatBytes(
      makeMp4Box("ftyp", 20),
      makeMp4Box("moov", 200),
      makeMp4Box("sidx", 60),
      makeMp4Box("moof", 100),
    );
    fs.writeFileSync(mp4Path, data);
    try {
      const ranges = probeLocalFileDashRanges(mp4Path, "video/mp4");
      expect(ranges).not.toBeNull();
      expect(ranges!.init).toBe("0-235");
      expect(ranges!.index).toBe("236-303");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("hasValidGlobalMp4Sidx accepts single global sidx and rejects per-fragment or partial sidx", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-sidx-"));
    try {
      const ftyp = makeMp4Box("ftyp", 16);
      const moov = makeMp4Box("moov", 120);
      const frag1 = concatBytes(makeMp4Box("moof", 40), makeMp4Box("mdat", 100));
      const frag2 = concatBytes(makeMp4Box("moof", 40), makeMp4Box("mdat", 120));

      // Valid global sidx covering both fragments (v0 and v1)
      const validV0Path = path.join(tmpDir, "valid-v0.mp4");
      fs.writeFileSync(
        validV0Path,
        concatBytes(ftyp, moov, makeSidxBox([frag1.byteLength, frag2.byteLength], { version: 0 }), frag1, frag2),
      );
      expect(hasValidGlobalMp4Sidx(validV0Path)).toBe(true);

      const validV1Path = path.join(tmpDir, "valid-v1.mp4");
      fs.writeFileSync(
        validV1Path,
        concatBytes(ftyp, moov, makeSidxBox([frag1.byteLength, frag2.byteLength], { version: 1 }), frag1, frag2),
      );
      expect(hasValidGlobalMp4Sidx(validV1Path)).toBe(true);

      // Per-fragment multi-sidx (FFmpeg without +global_sidx) -> MUST be rejected!
      const perFragPath = path.join(tmpDir, "per-frag.mp4");
      fs.writeFileSync(
        perFragPath,
        concatBytes(
          ftyp,
          moov,
          makeSidxBox([frag1.byteLength]),
          frag1,
          makeSidxBox([frag2.byteLength]),
          frag2,
        ),
      );
      expect(hasValidGlobalMp4Sidx(perFragPath)).toBe(false);

      // Single sidx covering ONLY fragment 1 while fragment 2 follows -> MUST be rejected!
      const partialPath = path.join(tmpDir, "partial.mp4");
      fs.writeFileSync(
        partialPath,
        concatBytes(ftyp, moov, makeSidxBox([frag1.byteLength]), frag1, frag2),
      );
      expect(hasValidGlobalMp4Sidx(partialPath)).toBe(false);

      // Hierarchical reference_type=1 -> MUST be rejected!
      const hierPath = path.join(tmpDir, "hier.mp4");
      fs.writeFileSync(
        hierPath,
        concatBytes(
          ftyp,
          moov,
          makeSidxBox([frag1.byteLength + frag2.byteLength], { referenceType: 1 }),
          frag1,
          frag2,
        ),
      );
      expect(hasValidGlobalMp4Sidx(hierPath)).toBe(false);

      // sidx skipping fragment 1 via firstOffset -> MUST be rejected!
      const skippedFirstPath = path.join(tmpDir, "skip-first.mp4");
      fs.writeFileSync(
        skippedFirstPath,
        concatBytes(
          ftyp,
          moov,
          makeSidxBox([frag2.byteLength], { firstOffset: frag1.byteLength }),
          frag1,
          frag2,
        ),
      );
      expect(hasValidGlobalMp4Sidx(skippedFirstPath)).toBe(false);

      // sidx with shifted reference boundary not landing on moof -> MUST be rejected!
      const shiftedPath = path.join(tmpDir, "shifted.mp4");
      fs.writeFileSync(
        shiftedPath,
        concatBytes(
          ftyp,
          moov,
          makeSidxBox([frag1.byteLength - 10, frag2.byteLength + 10]),
          frag1,
          frag2,
        ),
      );
      expect(hasValidGlobalMp4Sidx(shiftedPath)).toBe(false);

      // sidx with timescale=0 -> MUST be rejected!
      const zeroTsSidx = makeSidxBox([frag1.byteLength, frag2.byteLength]);
      new DataView(zeroTsSidx.buffer).setUint32(16, 0, false);
      const zeroTsPath = path.join(tmpDir, "zero-timescale.mp4");
      fs.writeFileSync(zeroTsPath, concatBytes(ftyp, moov, zeroTsSidx, frag1, frag2));
      expect(hasValidGlobalMp4Sidx(zeroTsPath)).toBe(false);

      // sidx with subsegment_duration=0 -> MUST be rejected!
      const zeroDurSidx = makeSidxBox([frag1.byteLength, frag2.byteLength]);
      new DataView(zeroDurSidx.buffer).setUint32(36, 0, false);
      const zeroDurPath = path.join(tmpDir, "zero-subdur.mp4");
      fs.writeFileSync(zeroDurPath, concatBytes(ftyp, moov, zeroDurSidx, frag1, frag2));
      expect(hasValidGlobalMp4Sidx(zeroDurPath)).toBe(false);

      // Fragment consisting solely of moof without mdat -> MUST be rejected!
      const emptyMoof = makeMp4Box("moof", 40);
      const noMdatPath = path.join(tmpDir, "no-mdat.mp4");
      fs.writeFileSync(
        noMdatPath,
        concatBytes(ftyp, moov, makeSidxBox([emptyMoof.byteLength]), emptyMoof),
      );
      expect(hasValidGlobalMp4Sidx(noMdatPath)).toBe(false);

      // Middle sidx reference covering only a `free` padding box (no media fragment) -> MUST be rejected!
      const freePad = makeMp4Box("free", 32);
      const freeRefPath = path.join(tmpDir, "free-ref.mp4");
      fs.writeFileSync(
        freeRefPath,
        concatBytes(
          ftyp,
          moov,
          makeSidxBox([frag1.byteLength, freePad.byteLength, frag2.byteLength]),
          frag1,
          freePad,
          frag2,
        ),
      );
      expect(hasValidGlobalMp4Sidx(freeRefPath)).toBe(false);

      // Real FFmpeg verification if ffmpeg is installed locally
      const ffmpegBin =
        Bun.which("ffmpeg") ||
        (fs.existsSync("/opt/homebrew/bin/ffmpeg") ? "/opt/homebrew/bin/ffmpeg" : null);
      if (ffmpegBin) {
        const srcMp4 = path.join(tmpDir, "src.mp4");
        const badRemux = path.join(tmpDir, "bad-remux.mp4");
        const goodRemux = path.join(tmpDir, "good-remux.mp4");

        const gen = Bun.spawnSync([
          ffmpegBin,
          "-y",
          "-f",
          "lavfi",
          "-i",
          "testsrc=duration=2.5:size=160x90:rate=10",
          "-g",
          "10",
          "-c:v",
          "libx264",
          "-pix_fmt",
          "yuv420p",
          srcMp4,
        ]);
        if (gen.exitCode === 0) {
          Bun.spawnSync([
            ffmpegBin,
            "-y",
            "-i",
            srcMp4,
            "-c",
            "copy",
            "-movflags",
            "+dash+frag_keyframe+empty_moov+default_base_moof",
            "-f",
            "mp4",
            badRemux,
          ]);
          Bun.spawnSync([
            ffmpegBin,
            "-y",
            "-i",
            srcMp4,
            "-c",
            "copy",
            "-movflags",
            "+dash+global_sidx+frag_keyframe+empty_moov+default_base_moof",
            "-f",
            "mp4",
            goodRemux,
          ]);
          expect(hasValidGlobalMp4Sidx(badRemux)).toBe(false);
          expect(hasValidGlobalMp4Sidx(goodRemux)).toBe(true);
          const probedRanges = probeLocalFileDashRanges(goodRemux, "video/mp4");
          expect(probedRanges).not.toBeNull();
          const probedMeta = probeMp4TrackMetadata(goodRemux);
          expect(probedMeta).not.toBeNull();
          expect(probedMeta!.codec).toMatch(/^avc1\./);
          expect(probedMeta!.width).toBe(160);
          expect(probedMeta!.height).toBe(90);
          expect(probedMeta!.durationSec).toBeGreaterThan(2);
          expect(probedMeta!.durationSec).toBeLessThan(3.5);
          // Verify SHA-256 range helper
          const fileBytes = fs.readFileSync(goodRemux);
          expect(computeFileRangeSha256(goodRemux, 0, probedRanges!.initEnd)).toBe(
            sha256Hex(fileBytes.subarray(0, probedRanges!.initEnd + 1)),
          );
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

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

  test("probeLocalFileDashRanges resolves late WebM Cues via knownCuesOffset when SeekHead is absent", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-webm-latecues-"));
    try {
      const ebml = makeEbmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array(12));
      const segHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
      const tracks = makeEbmlElement([0x16, 0x54, 0xae, 0x6b], new Uint8Array(24));
      // Large cluster pushes Cues past the 64 KiB header read window, and NO SeekHead is present!
      const cluster = makeEbmlElement([0x1f, 0x43, 0xb6, 0x75], new Uint8Array(70_000));
      const cues = makeEbmlElement([0x1c, 0x53, 0xbb, 0x6b], new Uint8Array(80));
      const full = concatBytes(ebml, segHeader, tracks, cluster, cues);

      const webmPath = path.join(tmpDir, "late-cues.webm");
      fs.writeFileSync(webmPath, full);

      const expectedInitEnd = ebml.byteLength + segHeader.byteLength + tracks.byteLength - 1;
      const expectedCuesStart = ebml.byteLength + segHeader.byteLength + tracks.byteLength + cluster.byteLength;
      const expectedCuesEnd = expectedCuesStart + cues.byteLength - 1;

      // Without knownCuesOffset (and no SeekHead), probing 64 KiB returns null
      expect(probeLocalFileDashRanges(webmPath, "video/webm", 65536)).toBeNull();
      // With knownCuesOffset, probing resolves exact init & index ranges cleanly
      const probed = probeLocalFileDashRanges(webmPath, "video/webm", 65536, expectedCuesStart);
      expect(probed).not.toBeNull();
      expect(probed!.init).toBe(`0-${expectedInitEnd}`);
      expect(probed!.index).toBe(`${expectedCuesStart}-${expectedCuesEnd}`);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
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

  test("probeMp4TrackMetadata parses real mp4a esds objectType/AOT and does not guess mp4a.40.2 without esds", () => {
    const makeAudioMp4 = (esdsBox?: Uint8Array): Uint8Array => {
      // AudioSampleEntry fixed body = 28 bytes (36 bytes including 8-byte box header)
      const mp4aBody = esdsBox ? concatBytes(new Uint8Array(28), esdsBox) : new Uint8Array(28);
      const mp4a = makeContainerBox("mp4a", mp4aBody);
      const stsdHdr = new Uint8Array(8);
      new DataView(stsdHdr.buffer).setUint32(4, 1, false); // entry_count = 1
      const stsd = makeContainerBox("stsd", stsdHdr, mp4a);
      const stbl = makeContainerBox("stbl", stsd);
      const minf = makeContainerBox("minf", stbl);
      const mdia = makeContainerBox("mdia", makeHdlr("soun"), minf);
      const trak = makeContainerBox("trak", mdia);
      const moov = makeContainerBox("moov", makeMvhd(1000, 12_500), trak);
      return concatBytes(makeMp4Box("ftyp", 16), moov);
    };

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-esds-"));
    try {
      // HE-AAC (objectTypeIndication=0x40, audioObjectType=5) -> mp4a.40.5
      const heAacPath = path.join(tmpDir, "he-aac.m4a");
      fs.writeFileSync(heAacPath, makeAudioMp4(makeEsds(0x40, 5)));
      const heMeta = probeMp4TrackMetadata(heAacPath);
      expect(heMeta).not.toBeNull();
      expect(heMeta!.isAudio).toBe(true);
      expect(heMeta!.codec).toBe("mp4a.40.5");
      expect(heMeta!.durationSec).toBe(12.5);

      // AAC-LC (objectTypeIndication=0x40, audioObjectType=2) -> mp4a.40.2
      const aacLcPath = path.join(tmpDir, "aac-lc.m4a");
      fs.writeFileSync(aacLcPath, makeAudioMp4(makeEsds(0x40, 2)));
      expect(probeMp4TrackMetadata(aacLcPath)!.codec).toBe("mp4a.40.2");

      // Missing esds -> codec MUST be undefined (never blindly guessed as mp4a.40.2)
      const noEsdsPath = path.join(tmpDir, "no-esds.m4a");
      fs.writeFileSync(noEsdsPath, makeAudioMp4());
      const noEsdsMeta = probeMp4TrackMetadata(noEsdsPath);
      expect(noEsdsMeta).not.toBeNull();
      expect(noEsdsMeta!.codec).toBeUndefined();
      expect(noEsdsMeta!.durationSec).toBe(12.5);

      // Round 6 #17: Zero-length 0x05 DecSpecificInfo followed by trailing bytes MUST NOT read past dsiEnd
      const zeroDsi = new Uint8Array([0x05, 0x00, 0x10, 0x00]); // dsiLen=0, trailing 0x10 (AOT=2) outside dsi!
      const dcZero = concatBytes(new Uint8Array([0x04, 13 + 2, 0x40]), new Uint8Array(12), zeroDsi);
      const esZero = concatBytes(new Uint8Array([0x03, 3 + dcZero.byteLength, 0x00, 0x01, 0x00]), dcZero);
      const zeroDsiPath = path.join(tmpDir, "zero-dsi.m4a");
      fs.writeFileSync(zeroDsiPath, makeAudioMp4(makeContainerBox("esds", new Uint8Array(4), esZero)));
      expect(probeMp4TrackMetadata(zeroDsiPath)!.codec).toBeUndefined();

      // Round 6 #17: Escape AOT=31 without extension byte MUST return undefined (NEVER mp4a.40.31!)
      const truncEscapeDsi = new Uint8Array([0x05, 0x01, 0xf8]); // 5 top bits = 31, only 1 byte in dsi
      const dcEsc = concatBytes(new Uint8Array([0x04, 13 + truncEscapeDsi.byteLength, 0x40]), new Uint8Array(12), truncEscapeDsi);
      const esEsc = concatBytes(new Uint8Array([0x03, 3 + dcEsc.byteLength, 0x00, 0x01, 0x00]), dcEsc);
      const truncEscPath = path.join(tmpDir, "trunc-esc.m4a");
      fs.writeFileSync(truncEscPath, makeAudioMp4(makeContainerBox("esds", new Uint8Array(4), esEsc)));
      expect(probeMp4TrackMetadata(truncEscPath)!.codec).toBeUndefined();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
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

// Pins how each MP4 box-header and sidx decoding site treats malformed input. Where two sites
// disagree on the same input, each keeps its own expectation, so changing either one shows up here.
describe("MP4 box headers and sidx on edge-case input", () => {
  let tmpDir: string;
  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-mp4-edges-"));
  });
  afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let fileCount = 0;
  const writeFile = (...parts: Uint8Array[]): string => {
    const filePath = path.join(tmpDir, `${fileCount++}.mp4`);
    fs.writeFileSync(filePath, concatBytes(...parts));
    return filePath;
  };
  const manyFreeBoxes = (count: number): Uint8Array => {
    const out = new Uint8Array(count * 8);
    const view = new DataView(out.buffer);
    for (let i = 0; i < count; i++) {
      view.setUint32(i * 8, 8, false);
      out.set([0x66, 0x72, 0x65, 0x65], i * 8 + 4); // "free"
    }
    return out;
  };

  const ftyp = makeMp4Box("ftyp", 16);
  // A fragmented file with one global sidx that hasValidGlobalMp4Sidx accepts: 7 top-level boxes.
  const moov = makeMp4Box("moov", 120);
  const moof = makeMp4Box("moof", 40);
  const mdat1 = makeMp4Box("mdat", 100);
  const mdat2 = makeMp4Box("mdat", 120);
  const frag1 = concatBytes(moof, mdat1);
  const refs = [frag1.byteLength, moof.byteLength + mdat2.byteLength];
  const head = concatBytes(ftyp, moov, makeSidxBox(refs));
  const valid = concatBytes(head, frag1, moof, mdat2);
  const isGlobalSidx = (...parts: Uint8Array[]) => hasValidGlobalMp4Sidx(writeFile(...parts));
  // The sidx minus its last byte, which belongs to the SAP word of the last reference: the
  // reference table then runs past the box although no field either reader uses is missing.
  const withTruncatedTable = (sidx: Uint8Array) => withDeclaredSize(sidx.subarray(0, -1), sidx.byteLength - 1);

  test("parseMp4DashRanges on 64-bit, size-0, truncated and overrunning box headers", () => {
    const moovBox = makeMp4Box("moov", 100); // 24..131 after ftyp
    const sidx = makeMp4Box("sidx", 40);
    const free = makeMp4Box("free", 8);

    expect(parseMp4DashRanges(concatBytes(ftyp, toLargesizeBox(moovBox), toLargesizeBox(sidx)))).toMatchObject({
      init: "0-139",
      index: "140-195",
    });
    // The high 32 bits of a largesize count: a sidx declared past 4 GiB keeps its full end.
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, toLargesizeBox(sidx, 2 ** 32 + 56)))).toMatchObject({
      index: `132-${132 + 2 ** 32 + 56 - 1}`,
      indexStart: 132,
      indexEnd: 132 + 2 ** 32 + 56 - 1,
    });
    // A declared size below the header length stops the walk.
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, toLargesizeBox(sidx, 15)))).toBeNull();
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, withDeclaredSize(sidx, 7)))).toBeNull();

    // Size 0 stops the walk: the box is neither extended to the end of the buffer nor skipped.
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, withDeclaredSize(sidx, 0)))).toBeNull();
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, withDeclaredSize(makeMp4Box("free", 0), 0), sidx))).toBeNull();

    // Only the sidx header is read: its version is not checked, and its body need not be in the buffer.
    const sidxV2 = makeSidxBox([100, 200], { version: 2 }); // 64 bytes
    const v2Ranges = { init: "0-131", index: "132-195", initStart: 0, initEnd: 131, indexStart: 132, indexEnd: 195 };
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, sidxV2))).toMatchObject(v2Ranges);
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, sidxV2.subarray(0, 8)))).toMatchObject(v2Ranges);

    // A header cut short, either under 8 bytes or a size-1 header without its full largesize.
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, sidx.subarray(0, 7)))).toBeNull();
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, toLargesizeBox(sidx).subarray(0, 15)))).toBeNull();

    // A box past the end of the buffer ends the walk, so a sidx after it is not found...
    expect(parseMp4DashRanges(concatBytes(ftyp, moovBox, withDeclaredSize(free, 1000), sidx))).toBeNull();
    // ...but a moov past the end still yields its declared end when the sidx came first.
    expect(parseMp4DashRanges(concatBytes(ftyp, sidx, withDeclaredSize(moovBox, 1000)))).toMatchObject({
      init: "0-1071",
      index: "24-71",
    });
  });

  test("hasValidGlobalMp4Sidx on 64-bit, size-0, truncated and overrunning box headers", () => {
    expect(isGlobalSidx(head, frag1, moof, mdat2)).toBe(true);

    // Every top-level box in the 64-bit form, sidx body included, in both sidx versions.
    const frag1Large = concatBytes(toLargesizeBox(moof), toLargesizeBox(mdat1));
    const frag2Large = concatBytes(toLargesizeBox(moof), toLargesizeBox(mdat2));
    for (const version of [0, 1]) {
      const sidx = toLargesizeBox(makeSidxBox([frag1Large.byteLength, frag2Large.byteLength], { version }));
      expect(isGlobalSidx(toLargesizeBox(ftyp), toLargesizeBox(moov), sidx, frag1Large, frag2Large)).toBe(true);
    }

    // A header-only box after the last fragment, which no sidx reference covers, is accepted
    // when well-formed, so each rejection below comes from the header check alone.
    const free = makeMp4Box("free", 0);
    expect(isGlobalSidx(valid, free)).toBe(true);
    expect(isGlobalSidx(valid, toLargesizeBox(free))).toBe(true);
    // The high 32 bits of a largesize count.
    expect(isGlobalSidx(valid, toLargesizeBox(free, 2 ** 32 + 16))).toBe(false);
    expect(isGlobalSidx(valid, toLargesizeBox(free, 15))).toBe(false);
    expect(isGlobalSidx(valid, withDeclaredSize(free, 7))).toBe(false);
    expect(isGlobalSidx(valid, withDeclaredSize(free, 9))).toBe(false);

    // Size 0 extends the box to the end of the file: fine on the last box, but on the first
    // mdat it swallows the second fragment and the sidx references no longer line up.
    expect(isGlobalSidx(head, frag1, moof, withDeclaredSize(mdat2, 0))).toBe(true);
    expect(isGlobalSidx(head, moof, withDeclaredSize(mdat1, 0), moof, mdat2)).toBe(false);

    // At the end of the file, fewer than 8 trailing bytes are ignored, while a size-1 header
    // cut before its largesize is rejected.
    expect(isGlobalSidx(head, frag1, moof, mdat2, new Uint8Array(7))).toBe(true);
    expect(isGlobalSidx(head, frag1, moof, mdat2, toLargesizeBox(makeMp4Box("free", 0)).subarray(0, 12))).toBe(false);
  });

  test("hasValidGlobalMp4Sidx sidx body across versions", () => {
    expect(isGlobalSidx(ftyp, moov, makeSidxBox(refs, { version: 0 }), frag1, moof, mdat2)).toBe(true);
    expect(isGlobalSidx(ftyp, moov, makeSidxBox(refs, { version: 1 }), frag1, moof, mdat2)).toBe(true);
    expect(isGlobalSidx(ftyp, moov, makeSidxBox(refs, { version: 2 }), frag1, moof, mdat2)).toBe(false);

    for (const version of [0, 1]) {
      const sidx = withTruncatedTable(makeSidxBox(refs, { version }));
      expect(isGlobalSidx(ftyp, moov, sidx, frag1, moof, mdat2)).toBe(false);
    }

    // first_offset skips a gap between the sidx and the first fragment; in version 1 it is 64-bit.
    const gap = makeMp4Box("free", 8);
    for (const version of [0, 1]) {
      const sidx = makeSidxBox(refs, { version, firstOffset: gap.byteLength });
      expect(isGlobalSidx(ftyp, moov, sidx, gap, frag1, moof, mdat2)).toBe(true);
    }
    const farOffset = makeSidxBox(refs, { version: 1, firstOffset: gap.byteLength });
    new DataView(farOffset.buffer).setUint32(28, 1, false); // high word of first_offset
    expect(isGlobalSidx(ftyp, moov, farOffset, gap, frag1, moof, mdat2)).toBe(false);
  });

  test("probeMp4TrackMetadata top level on 64-bit, size-0, truncated and overrunning box headers", () => {
    const moovBox = makeContainerBox("moov", makeMvhd(1000, 12_500));
    const probe = (...parts: Uint8Array[]) => probeMp4TrackMetadata(writeFile(...parts));
    const free = makeMp4Box("free", 8);

    expect(probe(ftyp, moovBox)).toEqual({ durationSec: 12.5 });
    expect(probe(ftyp, toLargesizeBox(moovBox))).toEqual({ durationSec: 12.5 });
    // The high 32 bits of a largesize count, so this moov runs past the end of the file.
    expect(probe(ftyp, toLargesizeBox(moovBox, 2 ** 32 + moovBox.byteLength + 8))).toBeNull();
    expect(probe(ftyp, toLargesizeBox(moovBox, 15))).toBeNull();
    // A largesize below 16 stops the walk. The low word of this largesize is the size field of
    // the real 12-byte box after it, so a walk that skipped 12 bytes would reach the moov.
    const shortLarge = toLargesizeBox(makeMp4Box("free", 0), 12).subarray(0, 12);
    expect(probe(ftyp, shortLarge, makeMp4Box("free", 4), moovBox)).toBeNull();

    // Size 0 extends the box to the end of the file: a size-0 moov is read whole, and a
    // size-0 box before the moov hides it.
    expect(probe(ftyp, withDeclaredSize(moovBox, 0))).toEqual({ durationSec: 12.5 });
    expect(probe(ftyp, withDeclaredSize(free, 0), moovBox)).toBeNull();

    expect(probe(ftyp, withDeclaredSize(moovBox, moovBox.byteLength + 1))).toBeNull();

    // A box past the end of the file or a size-1 header cut before its largesize, after the
    // moov, ends the walk but keeps the moov, where hasValidGlobalMp4Sidx rejects the whole file.
    expect(probe(ftyp, moovBox, withDeclaredSize(free, 1000))).toEqual({ durationSec: 12.5 });
    expect(probe(ftyp, moovBox, toLargesizeBox(makeMp4Box("free", 0)).subarray(0, 12))).toEqual({ durationSec: 12.5 });
    // Fewer than 8 trailing bytes are ignored, as in hasValidGlobalMp4Sidx.
    expect(probe(ftyp, moovBox, new Uint8Array(7))).toEqual({ durationSec: 12.5 });
  });

  test("probeMp4TrackMetadata child boxes on 64-bit, size-0, truncated and overrunning box headers", () => {
    const avcC = makeContainerBox("avcC", new Uint8Array([1, 0x64, 0x00, 0x1f])); // version, profile, compatibility, level
    // 78 bytes of VisualSampleEntry fields precede the child boxes.
    const makeAvc1 = (...children: Uint8Array[]) => makeContainerBox("avc1", new Uint8Array(78), ...children);
    const makeTrak = (sampleEntry: Uint8Array, handler = "vide", ...afterStsd: Uint8Array[]) => {
      const stsd = makeContainerBox("stsd", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), sampleEntry); // entry_count 1
      const stbl = makeContainerBox("stbl", stsd, ...afterStsd);
      return makeContainerBox("trak", makeContainerBox("mdia", makeHdlr(handler), makeContainerBox("minf", stbl)));
    };
    const mvhd = makeMvhd(1000, 12_500);
    // The trailing box leaves readable bytes after every parent box, so a child bounded by the
    // end of the moov instead of its own parent would read on.
    const probe = (...moovChildren: Uint8Array[]) =>
      probeMp4TrackMetadata(writeFile(ftyp, makeContainerBox("moov", ...moovChildren, makeMp4Box("free", 16))));
    const full = { durationSec: 12.5, isVideo: true, codec: "avc1.64001f" };
    const defaultCodec = { ...full, codec: "avc1.640028" };
    const noCodec = { durationSec: 12.5, isVideo: true };

    expect(probe(mvhd, makeTrak(makeAvc1(avcC)))).toEqual(full);

    expect(probe(toLargesizeBox(mvhd), toLargesizeBox(makeTrak(makeAvc1(toLargesizeBox(avcC)))))).toEqual(full);
    // The high 32 bits of a largesize count: this mvhd runs past the moov, which ends the
    // search before the trak as well.
    expect(probe(toLargesizeBox(mvhd, 2 ** 32 + mvhd.byteLength + 8), makeTrak(makeAvc1(avcC)))).toBeNull();
    // The sample entry's children are looked for at a fixed offset that assumes an 8-byte
    // header, so a 64-bit sample entry hides its avcC and the codec falls back to the default.
    expect(probe(mvhd, makeTrak(toLargesizeBox(makeAvc1(avcC))))).toEqual(defaultCodec);
    // Each codec has its own fixed offset: VP9 and AV1 fall back to their default codec, and
    // mp4a (28 bytes of AudioSampleEntry fields, or 44 for QuickTime version 1) loses it.
    const vpcC = makeContainerBox("vpcC", new Uint8Array([0, 0, 0, 0, 2, 31, 0xa0])); // profile 2, level 31, 10-bit
    const av1C = makeContainerBox("av1C", new Uint8Array([0x81, 0x48, 0x40])); // profile 2, level 8, main tier, 10-bit
    const sampleEntries: Array<[Uint8Array, string, string, string | undefined]> = [
      [makeContainerBox("vp09", new Uint8Array(78), vpcC), "vide", "vp09.02.31.10", "vp09.00.10.08"],
      [makeContainerBox("av01", new Uint8Array(78), av1C), "vide", "av01.2.08M.10", "av01.0.04M.08"],
      [makeContainerBox("mp4a", new Uint8Array(28), makeEsds(0x40, 5)), "soun", "mp4a.40.5", undefined],
      [makeContainerBox("mp4a", new Uint8Array(44), makeEsds(0x40, 5)), "soun", "mp4a.40.5", undefined],
    ];
    for (const [entry, handler, codec, extendedCodec] of sampleEntries) {
      expect(probe(mvhd, makeTrak(entry, handler))!.codec).toBe(codec);
      expect(probe(mvhd, makeTrak(toLargesizeBox(entry), handler))!.codec).toBe(extendedCodec);
    }

    // Size 0 extends a child to the end of its parent, which hides any later sibling.
    const sizeZeroChain = withDeclaredSize(makeTrak(withDeclaredSize(makeAvc1(withDeclaredSize(avcC, 0)), 0)), 0);
    expect(probe(mvhd, sizeZeroChain)).toEqual(full);
    expect(probe(withDeclaredSize(mvhd, 0), makeTrak(makeAvc1(avcC)))).toEqual({ durationSec: 12.5 });
    // A size-0 sample entry ends with its stsd: an avcC right after the stsd is not its child.
    expect(probe(mvhd, makeTrak(withDeclaredSize(makeAvc1(), 0), "vide", avcC))).toEqual(defaultCodec);

    // A child past the end of its parent ends the search.
    // The box after the sample entry inside its stsd makes the avcC overrun cross only the
    // sample-entry boundary.
    const overrunAvcC = makeAvc1(withDeclaredSize(avcC, avcC.byteLength + 1));
    expect(probe(mvhd, makeTrak(concatBytes(overrunAvcC, makeMp4Box("free", 8))))).toEqual(defaultCodec);
    const avc1 = makeAvc1(avcC);
    expect(probe(mvhd, makeTrak(withDeclaredSize(avc1, avc1.byteLength + 1)))).toEqual(noCodec);

    expect(probe(mvhd, makeTrak(makeAvc1(toLargesizeBox(avcC).subarray(0, 12))))).toEqual(defaultCodec);
    // Headers cut short at the very end of the moov end the search without reading past the
    // moov buffer, so what was already found is kept.
    const probeAtMoovEnd = (...moovChildren: Uint8Array[]) =>
      probeMp4TrackMetadata(writeFile(ftyp, makeContainerBox("moov", ...moovChildren)));
    const cutLargesize = toLargesizeBox(makeMp4Box("free", 0)).subarray(0, 12);
    expect(probeAtMoovEnd(mvhd, cutLargesize)).toEqual({ durationSec: 12.5 });
    expect(probeAtMoovEnd(mvhd, makeTrak(avc1.subarray(0, 3)))).toEqual(noCodec);
    expect(probe(mvhd, makeTrak(avc1.subarray(0, 7)))).toEqual(noCodec);

    // A sample entry declaring less than its header length is not decoded at all.
    expect(probe(mvhd, makeTrak(withDeclaredSize(avc1, 7)))).toEqual(noCodec);
    expect(probe(mvhd, makeTrak(toLargesizeBox(avc1, 15)))).toEqual(noCodec);
  });

  test("probeMp4TrackMetadata sidx duration fallback across sidx versions and box headers", () => {
    // An mvhd duration of 0, as with empty_moov, makes the probe sum the sidx subsegment durations.
    const moovBox = makeContainerBox("moov", makeMvhd(1000, 0));
    const probe = (sidx: Uint8Array) => probeMp4TrackMetadata(writeFile(ftyp, moovBox, sidx));
    const sidx = makeSidxBox([100, 200]);

    expect(probe(sidx)).toEqual({ durationSec: 2 });
    expect(probe(makeSidxBox([100, 200], { version: 1 }))).toEqual({ durationSec: 2 });
    // Versions other than 0 and 1 are rejected, as in hasValidGlobalMp4Sidx. Only the duration
    // is lost: the track's other metadata is still returned.
    const sidxV2 = makeSidxBox([100, 200], { version: 2 });
    expect(probe(sidxV2)).toBeNull();
    const tkhdBody = new Uint8Array(84); // version 0: width and height in 16.16 fixed point at 76 and 80
    new DataView(tkhdBody.buffer).setUint32(76, 640 * 65536, false);
    new DataView(tkhdBody.buffer).setUint32(80, 360 * 65536, false);
    const trak = makeContainerBox("trak", makeContainerBox("tkhd", tkhdBody));
    const moovWithTrack = makeContainerBox("moov", makeMvhd(1000, 0), trak);
    expect(probeMp4TrackMetadata(writeFile(ftyp, moovWithTrack, sidxV2))).toEqual({ width: 640, height: 360 });

    expect(probe(toLargesizeBox(sidx))).toEqual({ durationSec: 2 });
    expect(probe(withDeclaredSize(sidx, 0))).toEqual({ durationSec: 2 });
    expect(probe(withTruncatedTable(sidx))).toBeNull();
    expect(probe(withTruncatedTable(makeSidxBox([100, 200], { version: 1 })))).toBeNull();
    // A sidx past the end of the file ends the walk before the sidx is recorded.
    expect(probe(withDeclaredSize(sidx, sidx.byteLength + 1))).toBeNull();
  });

  test("sidx references that hasValidGlobalMp4Sidx rejects still give probeMp4TrackMetadata a duration", () => {
    // Timescale 400 against subsegment durations of 1000 keeps each expected duration apart
    // from the reference count and from a division by the mvhd timescale.
    const at400 = (sidx: Uint8Array) => {
      new DataView(sidx.buffer).setUint32(16, 400, false); // timescale
      return sidx;
    };
    const hierarchical = at400(makeSidxBox(refs, { referenceType: 1 }));
    const zeroSize = at400(makeSidxBox([...refs, 0]));
    const zeroDuration = at400(makeSidxBox(refs));
    new DataView(zeroDuration.buffer).setUint32(48, 0, false); // subsegment_duration of the second reference
    const moovBox = makeContainerBox("moov", makeMvhd(1000, 0));
    const cases: Array<[Uint8Array, number]> = [
      [hierarchical, 5],
      [zeroSize, 7.5],
      [zeroDuration, 2.5],
    ];
    for (const [sidx, durationSec] of cases) {
      const filePath = writeFile(ftyp, moovBox, sidx, frag1, moof, mdat2);
      expect(hasValidGlobalMp4Sidx(filePath)).toBe(false);
      expect(probeMp4TrackMetadata(filePath)).toEqual({ durationSec });
    }
  });

  test("a largesize of 0 is rejected rather than read as the size-0 form that runs to the end", () => {
    const largesizeZero = (box: Uint8Array) => toLargesizeBox(box, 0);
    const mvhd = makeMvhd(1000, 12_500);

    expect(parseMp4DashRanges(concatBytes(ftyp, makeMp4Box("moov", 100), largesizeZero(makeMp4Box("sidx", 40))))).toBeNull();
    expect(isGlobalSidx(valid, largesizeZero(makeMp4Box("free", 0)))).toBe(false);
    expect(probeMp4TrackMetadata(writeFile(ftyp, largesizeZero(makeContainerBox("moov", mvhd))))).toBeNull();
    expect(probeMp4TrackMetadata(writeFile(ftyp, makeContainerBox("moov", largesizeZero(mvhd))))).toBeNull();
  });

  test("both sidx readers ignore a sidx box over 2 MiB", () => {
    // The sidx with zero padding after its reference table, declared at `total` bytes.
    const padded = (sidx: Uint8Array, total: number) => {
      const out = new Uint8Array(total);
      out.set(sidx);
      new DataView(out.buffer).setUint32(0, total, false);
      return out;
    };
    const maxSidxBytes = 2 * 1024 * 1024;
    const moovBox = makeContainerBox("moov", makeMvhd(1000, 0));
    for (const [total, accepted] of [
      [maxSidxBytes, true],
      [maxSidxBytes + 1, false],
    ] as const) {
      const filePath = writeFile(ftyp, moovBox, padded(makeSidxBox(refs), total), frag1, moof, mdat2);
      expect(hasValidGlobalMp4Sidx(filePath)).toBe(accepted);
      expect(probeMp4TrackMetadata(filePath)).toEqual(accepted ? { durationSec: 2 } : null);
    }
  });

  test("both top-level walks stop after 250,000 boxes", () => {
    expect(isGlobalSidx(valid, manyFreeBoxes(250_000 - 7))).toBe(true);
    expect(isGlobalSidx(valid, manyFreeBoxes(250_000 - 6))).toBe(false);

    // probeMp4TrackMetadata stops walking and keeps what it found before the cap.
    const moovBox = makeContainerBox("moov", makeMvhd(1000, 12_500));
    const probe = (...parts: Uint8Array[]) => probeMp4TrackMetadata(writeFile(...parts));
    expect(probe(ftyp, manyFreeBoxes(250_000 - 2), moovBox)).toEqual({ durationSec: 12.5 });
    expect(probe(ftyp, manyFreeBoxes(250_000 - 1), moovBox)).toBeNull();
    const moovWithoutDuration = makeContainerBox("moov", makeMvhd(1000, 0));
    // The sidx is box 250,000 and the cap is reached at the box after it.
    const pastSidx = makeMp4Box("free", 0);
    expect(probe(ftyp, moovWithoutDuration, manyFreeBoxes(250_000 - 3), makeSidxBox([100, 200]), pastSidx)).toEqual({
      durationSec: 2,
    });
    expect(probe(ftyp, moovWithoutDuration, manyFreeBoxes(250_000 - 2), makeSidxBox([100, 200]))).toBeNull();
    expect(probe(ftyp, moovBox, manyFreeBoxes(250_000))).toEqual({ durationSec: 12.5 });
  });
});
