import { describe, expect, test } from "bun:test";
import { parseByteRangeSpec, parsePartialContentRange } from "../src/cache/http-range.ts";

describe("parseByteRangeSpec", () => {
  test.each([
    ["bytes=0-99", { rawStart: "0", rawEnd: "99" }],
    ["bytes=500-", { rawStart: "500", rawEnd: "" }],
    ["bytes=-500", { rawStart: "", rawEnd: "500" }],
    ["  BYTES=007-0010 ", { rawStart: "007", rawEnd: "0010" }],
  ])("%j is one range spec", (header, expected) => {
    expect(parseByteRangeSpec(header)).toEqual(expected);
  });

  test.each(["", " ", "bytes=-", "bytes=", "items=0-9", "bytes=0-1,5-9", "bytes=abc", "bytes = 0-9", "bytes=0-1-2"])(
    "%j is ignored",
    (header) => {
      expect(parseByteRangeSpec(header)).toBeNull();
    },
  );
});

describe("parsePartialContentRange", () => {
  test.each([
    ["bytes 0-9/100", { start: 0, end: 9, total: 100 }],
    ["bytes 90-99/100", { start: 90, end: 99, total: 100 }],
    [" BYTES 5-5/*", { start: 5, end: 5, total: null }],
  ])("%j parses", (header, expected) => {
    expect(parsePartialContentRange(header)).toEqual(expected);
  });

  test.each([null, "", "bytes */100", "bytes 9-0/100", "bytes 0-100/100", "bytes 0-9", "items 0-9/100", "bytes 0-9/abc"])(
    "%j is rejected",
    (header) => {
      expect(parsePartialContentRange(header)).toBeNull();
    },
  );
});
