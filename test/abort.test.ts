import { describe, expect, test } from "bun:test";
import { getAbortError } from "../src/net/abort.ts";

describe("getAbortError", () => {
  test("returns an Error reason itself", () => {
    const reason = new DOMException("Signal timed out.", "TimeoutError");
    const ctrl = new AbortController();
    ctrl.abort(reason);
    expect(getAbortError(ctrl.signal)).toBe(reason);
  });

  test("gives a fresh AbortError for a reason that is no Error and for a missing signal", () => {
    const ctrl = new AbortController();
    ctrl.abort("client gone");
    for (const signal of [ctrl.signal, undefined, null]) {
      const err = getAbortError(signal);
      expect(err).toBeInstanceOf(DOMException);
      expect(err.name).toBe("AbortError");
      expect(err.message).toBe("The operation was aborted.");
      expect(getAbortError(signal)).not.toBe(err);
    }
  });
});
