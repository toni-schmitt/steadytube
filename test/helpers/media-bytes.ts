// Builders of synthetic MP4 boxes, WebM EBML elements and whole media streams for tests.

export function makeMp4Box(type: string, payloadSize: number): Uint8Array {
  const total = 8 + payloadSize;
  const buf = new Uint8Array(total);
  const view = new DataView(buf.buffer);
  view.setUint32(0, total, false);
  for (let i = 0; i < 4; i++) {
    buf[4 + i] = type.charCodeAt(i);
  }
  return buf;
}

export function concatBytes(...arrays: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const len = arrays.reduce((sum, a) => sum + a.byteLength, 0);
  const out = new Uint8Array(len);
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.byteLength;
  }
  return out;
}

export function makeContainerBox(type: string, ...children: Uint8Array[]): Uint8Array {
  const payload = concatBytes(...children);
  const out = new Uint8Array(8 + payload.byteLength);
  new DataView(out.buffer).setUint32(0, out.byteLength, false);
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i);
  out.set(payload, 8);
  return out;
}

// Each reference gets subsegment_duration 1000 at timescale 1000 (one second). Any version
// other than 0 is written in the version 1 layout (64-bit earliest_presentation_time and first_offset).
export function makeSidxBox(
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

export function makeMvhd(timescale: number, duration: number): Uint8Array {
  const body = new Uint8Array(100);
  const v = new DataView(body.buffer);
  v.setUint32(12, timescale, false);
  v.setUint32(16, duration, false);
  return makeContainerBox("mvhd", body);
}

export function makeHdlr(handler: string): Uint8Array {
  const body = new Uint8Array(24);
  for (let i = 0; i < 4; i++) body[8 + i] = handler.charCodeAt(i);
  return makeContainerBox("hdlr", body);
}

export function makeEsds(objectTypeIndication: number, audioObjectType: number): Uint8Array {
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

export function makeEbmlElement(idBytes: number[], payload: Uint8Array): Uint8Array {
  return concatBytes(new Uint8Array(idBytes), encodeEbmlSize(payload.byteLength), payload);
}

export function makeMp4StreamBytes(payloadLen = 700): Uint8Array<ArrayBuffer> {
  const makeBox = (type: string, len: number, fillByte: number) => {
    const b = new Uint8Array(8 + len);
    new DataView(b.buffer).setUint32(0, b.byteLength, false);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.fill(fillByte, 8);
    return b;
  };
  const ftyp = makeBox("ftyp", 16, 1); // 24 bytes (0..23)
  const moov = makeBox("moov", 200, 2); // 208 bytes (24..231)
  const sidx = makeBox("sidx", 64, 3); // 72 bytes (232..303)
  const mdat = makeBox("mdat", payloadLen, 4);
  const out = new Uint8Array(ftyp.byteLength + moov.byteLength + sidx.byteLength + mdat.byteLength);
  let off = 0;
  for (const part of [ftyp, moov, sidx, mdat]) {
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}

export function makeGlobalSidxMp4Bytes(payloadLen = 200): Uint8Array<ArrayBuffer> {
  const makeBox = (type: string, len: number, fillByte: number) => {
    const b = new Uint8Array(8 + len);
    new DataView(b.buffer).setUint32(0, b.byteLength, false);
    for (let i = 0; i < 4; i++) b[4 + i] = type.charCodeAt(i);
    b.fill(fillByte, 8);
    return b;
  };
  const ftyp = makeBox("ftyp", 16, 1);
  const moov = makeBox("moov", 120, 2);
  const moof = makeBox("moof", 40, 5);
  const mdat = makeBox("mdat", payloadLen, 4);
  const fragSize = moof.byteLength + mdat.byteLength;

  // Version 0 sidx with 1 reference covering moof+mdat
  const sidx = new Uint8Array(8 + 24 + 12);
  const sv = new DataView(sidx.buffer);
  sv.setUint32(0, sidx.byteLength, false);
  sidx.set([0x73, 0x69, 0x64, 0x78], 4);
  sidx[8] = 0; // version 0
  sv.setUint32(12, 1, false); // reference_ID
  sv.setUint32(16, 1000, false); // timescale
  sv.setUint32(20, 0, false); // earliest_presentation_time
  sv.setUint32(24, 0, false); // first_offset
  sv.setUint16(30, 1, false); // reference_count
  sv.setUint32(32, fragSize & 0x7fffffff, false); // referenced_size
  sv.setUint32(36, 1000, false); // subsegment_duration

  const out = new Uint8Array(ftyp.byteLength + moov.byteLength + sidx.byteLength + fragSize);
  let off = 0;
  for (const part of [ftyp, moov, sidx, moof, mdat]) {
    out.set(part, off);
    off += part.byteLength;
  }
  return out;
}

export function makeWebmStreamBytes(clusterPayloadLen = 300): {
  bytes: Uint8Array<ArrayBuffer>;
  initStart: number;
  initEnd: number;
  indexStart: number;
  indexEnd: number;
} {
  const encodeSize = (size: number): Uint8Array => {
    if (size < 0x7f) return new Uint8Array([0x80 | size]);
    if (size < 0x3fff) return new Uint8Array([0x40 | (size >> 8), size & 0xff]);
    return new Uint8Array([0x20 | (size >> 16), (size >> 8) & 0xff, size & 0xff]);
  };
  const makeElem = (id: number[], payloadLen: number, fillByte: number): Uint8Array => {
    const idBuf = new Uint8Array(id);
    const szBuf = encodeSize(payloadLen);
    const body = new Uint8Array(payloadLen).fill(fillByte);
    const out = new Uint8Array(idBuf.byteLength + szBuf.byteLength + body.byteLength);
    out.set(idBuf, 0);
    out.set(szBuf, idBuf.byteLength);
    out.set(body, idBuf.byteLength + szBuf.byteLength);
    return out;
  };
  const ebml = makeElem([0x1a, 0x45, 0xdf, 0xa3], 20, 1);
  const segHeader = new Uint8Array([0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]);
  const info = makeElem([0x15, 0x49, 0xa9, 0x66], 24, 2);
  const tracks = makeElem([0x16, 0x54, 0xae, 0x6b], 40, 3);
  const cues = makeElem([0x1c, 0x53, 0xbb, 0x6b], 60, 4);
  const cluster = makeElem([0x1f, 0x43, 0xb6, 0x75], clusterPayloadLen, 5);
  const initEnd = ebml.byteLength + segHeader.byteLength + info.byteLength + tracks.byteLength - 1;
  const indexStart = initEnd + 1;
  const indexEnd = indexStart + cues.byteLength - 1;
  const totalLen =
    ebml.byteLength +
    segHeader.byteLength +
    info.byteLength +
    tracks.byteLength +
    cues.byteLength +
    cluster.byteLength;
  const bytes = new Uint8Array(totalLen);
  let off = 0;
  for (const part of [ebml, segHeader, info, tracks, cues, cluster]) {
    bytes.set(part, off);
    off += part.byteLength;
  }
  return { bytes, initStart: 0, initEnd, indexStart, indexEnd };
}
