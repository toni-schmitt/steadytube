import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { probeMp4TrackMetadata } from "../src/media/container-probe.ts";
import {
  concatBytes,
  makeContainerBox,
  makeEsds,
  makeHdlr,
  makeMp4Box,
  makeMvhd,
  makeSidxBox,
} from "./helpers/media-bytes.ts";

describe("probeMp4TrackMetadata codec strings, duration fallbacks and tkhd versions", () => {
  let tmpDir: string;
  beforeAll(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fast-tube-track-metadata-"));
  });
  afterAll(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  let fileCount = 0;
  // Writes the boxes after an ftyp and probes the file.
  const probe = (...topLevel: Uint8Array[]) => {
    const filePath = path.join(tmpDir, `${fileCount++}.mp4`);
    fs.writeFileSync(filePath, concatBytes(makeMp4Box("ftyp", 16), ...topLevel));
    return probeMp4TrackMetadata(filePath);
  };

  const makeTrak = (sampleEntry: Uint8Array, handler: string) => {
    const stsd = makeContainerBox("stsd", new Uint8Array([0, 0, 0, 0, 0, 0, 0, 1]), sampleEntry); // entry_count 1
    const stbl = makeContainerBox("stbl", stsd);
    return makeContainerBox("trak", makeContainerBox("mdia", makeHdlr(handler), makeContainerBox("minf", stbl)));
  };
  const codecOf = (sampleEntry: Uint8Array, handler: string) =>
    probe(makeContainerBox("moov", makeMvhd(1000, 1000), makeTrak(sampleEntry, handler)))!.codec;
  // A video sample entry has 78 bytes of fields before its child boxes, an audio one 28.
  const videoEntry = (type: string, ...children: Uint8Array[]) =>
    makeContainerBox(type, new Uint8Array(78), ...children);
  const audioEntry = (type: string, ...children: Uint8Array[]) =>
    makeContainerBox(type, new Uint8Array(28), ...children);

  test("codec strings of video sample entries", () => {
    const avcC = makeContainerBox("avcC", new Uint8Array([1, 0x4d, 0x40, 0x1e])); // Main profile, level 3.0
    expect(codecOf(videoEntry("avc1", avcC), "vide")).toBe("avc1.4d401e");
    expect(codecOf(videoEntry("avc3", avcC), "vide")).toBe("avc3.4d401e");

    // vpcC: version and flags, profile, level, then the bit depth in the high nibble. A bit
    // depth of 0 is reported as 8.
    const vpcC = makeContainerBox("vpcC", new Uint8Array([1, 0, 0, 0, 0, 41, 0x00]));
    expect(codecOf(videoEntry("vp09", vpcC), "vide")).toBe("vp09.00.41.08");

    // av1C byte 1: seq_profile (3 bits) and seq_level_idx_0 (5 bits); byte 2: seq_tier_0,
    // high_bitdepth and twelve_bit in its top three bits.
    const av1C = (byte1: number, byte2: number) => makeContainerBox("av1C", new Uint8Array([0x81, byte1, byte2]));
    expect(codecOf(videoEntry("av01", av1C(0x0d, 0x80)), "vide")).toBe("av01.0.13H.08");
    expect(codecOf(videoEntry("av01", av1C(0x53, 0x60)), "vide")).toBe("av01.2.19M.12");

    // HEVC is reported by its fourcc alone; an unknown sample entry has no codec.
    expect(codecOf(videoEntry("hev1"), "vide")).toBe("hev1");
    expect(codecOf(videoEntry("hvc1"), "vide")).toBe("hvc1");
    expect(codecOf(videoEntry("mp4v"), "vide")).toBeUndefined();
  });

  test("codec strings of audio sample entries", () => {
    expect(codecOf(audioEntry("Opus"), "soun")).toBe("opus");
    expect(codecOf(audioEntry("ac-3"), "soun")).toBe("ac-3");
    expect(codecOf(audioEntry("ec-3"), "soun")).toBe("ec-3");

    // An object type other than MPEG-4 audio (0x40) is reported in hex; 0x6b is MPEG-1 audio.
    // Object type 0 gives no codec.
    expect(codecOf(audioEntry("mp4a", makeEsds(0x6b, 0)), "soun")).toBe("mp4a.6b");
    expect(codecOf(audioEntry("mp4a", makeEsds(0x00, 2)), "soun")).toBeUndefined();

    // An esds whose ES_Descriptor carries `esFlags` and the optional fields they announce,
    // followed by a DecoderConfigDescriptor for MPEG-4 audio with `decoderSpecificInfo`.
    const makeMpeg4AudioEsds = (decoderSpecificInfo: number[], esFlags = 0, optionalFields: number[] = []) => {
      const dsi = [0x05, decoderSpecificInfo.length, ...decoderSpecificInfo];
      const decoderConfig = [0x04, 13 + dsi.length, 0x40, ...new Array<number>(12).fill(0), ...dsi];
      const esBody = [0x00, 0x01, esFlags, ...optionalFields, ...decoderConfig]; // ES_ID 1
      return makeContainerBox("esds", new Uint8Array(4), new Uint8Array([0x03, esBody.length, ...esBody]));
    };
    // Audio object type 31 escapes to 32 plus the next 6 bits: 0xf9 0x40 gives 32 + 10 = 42.
    expect(codecOf(audioEntry("mp4a", makeMpeg4AudioEsds([0xf9, 0x40])), "soun")).toBe("mp4a.40.42");
    // The optional fields each flag announces are skipped to reach the DecoderConfigDescriptor:
    // a URL (flag 0x40, length byte and URL), and the dependsOn_ES_ID (0x80) and OCR_ES_Id (0x20)
    // of ISO/IEC 14496-1, which MP4 files leave out, of 2 bytes each. With all three, they come
    // in the order dependsOn_ES_ID, URL, OCR_ES_Id.
    const aacLc = [0x10, 0x00]; // audio object type 2
    const flagCases: Array<[number, number[]]> = [
      [0x40, [3, 0x61, 0x62, 0x63]],
      [0x80, [0x00, 0x07]],
      [0x20, [0x00, 0x09]],
      [0xe0, [0x00, 0x07, 3, 0x61, 0x62, 0x63, 0x00, 0x09]],
    ];
    for (const [esFlags, optionalFields] of flagCases) {
      const esds = makeMpeg4AudioEsds(aacLc, esFlags, optionalFields);
      expect({ esFlags, codec: codecOf(audioEntry("mp4a", esds), "soun") }).toEqual({ esFlags, codec: "mp4a.40.2" });
    }
  });

  test("movie duration from mvhd version 1, then mehd, then the sidx", () => {
    // mvhd version 1 has 64-bit times: the timescale is at body offset 20, the duration at 24.
    const mvhdV1 = (timescale: number, duration: bigint) => {
      const body = new Uint8Array(112);
      body[0] = 1;
      new DataView(body.buffer).setUint32(20, timescale, false);
      new DataView(body.buffer).setBigUint64(24, duration, false);
      return makeContainerBox("mvhd", body);
    };
    // mvex/mehd: version and flags, then fragment_duration in 32 bits (version 0) or 64 (version 1).
    const mvexMehd = (version: 0 | 1, duration: bigint) => {
      const body = new Uint8Array(version === 1 ? 12 : 8);
      body[0] = version;
      if (version === 1) new DataView(body.buffer).setBigUint64(4, duration, false);
      else new DataView(body.buffer).setUint32(4, Number(duration), false);
      return makeContainerBox("mvex", makeContainerBox("mehd", body));
    };
    const moov = (...children: Uint8Array[]) => makeContainerBox("moov", ...children);
    const over32Bits = 2n ** 32n + 500n;

    expect(probe(moov(mvhdV1(48_000, 600_000n)))).toEqual({ durationSec: 12.5 });
    expect(probe(moov(mvhdV1(1000, over32Bits)))).toEqual({ durationSec: 4_294_967.796 });

    // An mvhd duration of 0, as written with an empty moov, falls back to mehd at the mvhd
    // timescale; without an mvhd timescale, mehd is not read.
    expect(probe(moov(makeMvhd(1000, 0), mvexMehd(0, 7_500n)))).toEqual({ durationSec: 7.5 });
    expect(probe(moov(makeMvhd(1000, 0), mvexMehd(1, over32Bits)))).toEqual({ durationSec: 4_294_967.796 });
    expect(probe(moov(mvhdV1(90_000, 0n), mvexMehd(0, 675_000n)))).toEqual({ durationSec: 7.5 });
    expect(probe(moov(makeMvhd(0, 0), mvexMehd(0, 7_500n)))).toBeNull();

    // Each source is used only when the ones before it give no duration. The sidx has two
    // references of one second each.
    const sidx = makeSidxBox([100, 200]);
    expect(probe(moov(makeMvhd(1000, 12_500), mvexMehd(0, 7_500n)), sidx)).toEqual({ durationSec: 12.5 });
    expect(probe(moov(makeMvhd(1000, 0), mvexMehd(0, 7_500n)), sidx)).toEqual({ durationSec: 7.5 });
    expect(probe(moov(makeMvhd(1000, 0), mvexMehd(0, 0n)), sidx)).toEqual({ durationSec: 2 });
  });

  test("frame size from a version 1 tkhd, rounded to whole pixels", () => {
    // Version 1 has 64-bit times, which moves width and height (16.16 fixed point) to body
    // offsets 88 and 92. They are rounded to whole pixels.
    const body = new Uint8Array(96);
    body[0] = 1;
    new DataView(body.buffer).setUint32(88, 1919.75 * 65536, false);
    new DataView(body.buffer).setUint32(92, 1080.25 * 65536, false);
    const trak = makeContainerBox("trak", makeContainerBox("tkhd", body));
    expect(probe(makeContainerBox("moov", makeMvhd(1000, 1000), trak))).toEqual({
      durationSec: 1,
      width: 1920,
      height: 1080,
    });
  });
});
