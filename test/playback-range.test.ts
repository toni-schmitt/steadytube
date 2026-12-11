import { describe, expect, test } from "bun:test";
import { validateUpstreamSegmentResponse } from "../src/routes/playback-range.ts";

const rangeNotSatisfiable = (contentRange: string) =>
  new Response(null, { status: 416, headers: { "Content-Range": contentRange } });

describe("validateUpstreamSegmentResponse with a 416", () => {
  test.each([
    ["the known total", 100],
    ["the total from Content-Range", 0],
  ])("rejects a 416 for a range that %s can satisfy", (_name, expectedTotal) => {
    expect(validateUpstreamSegmentResponse("bytes=0-9", rangeNotSatisfiable("bytes */100"), expectedTotal)).toEqual({
      ok: false,
      reason: "recoverable_protocol",
    });
  });

  test("accepts a 416 for a range past the end", () => {
    expect(validateUpstreamSegmentResponse("bytes=100-", rangeNotSatisfiable("bytes */100"), 100)).toEqual({
      ok: true,
      expectedBodyBytes: 0,
    });
  });
});
