import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  hasValidGlobalMp4Sidx,
  parseMp4DashRanges,
  probeMp4TrackMetadata,
} from "../src/media/container-probe.ts";
import {
  concatBytes,
  makeContainerBox,
  makeEsds,
  makeHdlr,
  makeMp4Box,
  makeMvhd,
  makeSidxBox,
} from "./helpers/media-bytes.ts";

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

  test("hasValidGlobalMp4Sidx starts a fragment at the styp right before its moof", () => {
    const styp = makeMp4Box("styp", 12);
    const free = makeMp4Box("free", 8);
    // The free box keeps the second styp off the end of the first mdat, which is a fragment
    // boundary on its own: the first reference can only end there if that styp counts.
    const stypFrag1 = concatBytes(styp, moof, mdat1, free);
    const stypFrag2 = concatBytes(styp, moof, mdat2);
    const sidx = makeSidxBox([stypFrag1.byteLength, stypFrag2.byteLength]);
    expect(isGlobalSidx(ftyp, moov, sidx, stypFrag1, stypFrag2)).toBe(true);
    // The first reference may also start at the moof and leave the styp before it out.
    const fromFirstMoof = makeSidxBox([stypFrag1.byteLength - styp.byteLength, stypFrag2.byteLength], {
      firstOffset: styp.byteLength,
    });
    expect(isGlobalSidx(ftyp, moov, fromFirstMoof, stypFrag1, stypFrag2)).toBe(true);
    // A box between the styp and the moof moves the fragment start to the moof.
    const gapFrag1 = concatBytes(styp, free, moof, mdat1);
    const gapSidx = makeSidxBox([gapFrag1.byteLength, stypFrag2.byteLength]);
    expect(isGlobalSidx(ftyp, moov, gapSidx, gapFrag1, stypFrag2)).toBe(false);
  });
});
