import { describe, expect, test } from "bun:test";
import { options } from "../scripts/compare-freetube.ts";
import { mediaBackend, PlaybackWindow } from "../scripts/compare-metrics.ts";

describe("FreeTube comparison", () => {
  const id = "abc123XYZ99";
  const channel = "UC1234567890123456789012";

  test("player diagnostics are opt-in and can run alongside JSON output", () => {
    expect(options([id])?.diagnostics).toBe(false);
    expect(options(["--diagnostics", "--json", id])).toMatchObject({ diagnostics: true, json: true });
  });

  test("a diagnostic replay can keep recording through earlier stalls", () => {
    expect(options(["--diagnostics", id])?.interruptionLimitSec).toBe(45);
    expect(() => options(["--interruption-limit", "0", id])).toThrow();
    const opts = options(["--diagnostics", "--interruption-limit", "120", id])!;
    const timer = new PlaybackWindow(opts.interruptionLimitSec);
    timer.sample(100, 0);
    timer.sample(200, 0.1);
    expect(timer.sample(90_300, null).timedOut).toBe(false);
    expect(timer.sample(120_300, null).timedOut).toBe(true);
  });

  test("playback and RSS run in the background unless the window is explicitly requested", () => {
    expect(options([id])?.showWindow).toBe(false);
    expect(options(["--channel", channel])?.showWindow).toBe(false);
    expect(options(["--show-window", id])?.showWindow).toBe(true);
  });

  test("distinguishes SABR POSTs and local DASH GETs and ignores preflights", () => {
    const origin = "http://127.0.0.1:8787";
    const direct = new URL("https://r1.googlevideo.com/videoplayback?rn=1");
    const proxy = new URL("/videoplayback?v=" + id, origin);
    expect(mediaBackend(direct, "POST", origin)).toBe("local");
    expect(mediaBackend(proxy, "GET", origin)).toBe("invidious");
    expect(mediaBackend(proxy, "GET", "http://localhost:9000")).toBe("unknown");
    expect(mediaBackend(proxy, "OPTIONS", origin)).toBeNull();
    expect(mediaBackend(new URL("/api/v1/videos/" + id, origin), "GET", origin)).toBeNull();
  });

  test("defaults to a fresh server, requires explicit videos or channels and deduplicates feeds", () => {
    expect(options([])).toBeNull();
    expect(options([id])?.instance).toBeUndefined();
    const opts = options(["--channel", channel, "--channel", channel, "--rounds", "2"]);
    expect(opts?.channels).toEqual([channel]);
    expect(opts?.videos).toEqual([]);
    expect(opts?.rounds).toBe(2);
  });

  test("rejects malformed workloads and nonlocal or credential-bearing instance URLs", () => {
    for (const args of [
      ["not-an-id"], [id, "--channel", "invalid"], [id, "--seconds", "0"], [id, "--rounds", "-1"],
      [id, "--seek", "NaN"], [id, "--quality", "auto"], [id, "--instance", "http://127.0.0.1.example.org"],
      [id, "--instance", "http://other@localhost"], [id, "--instance", "http://localhost:8787/path"],
    ]) expect(() => options(args)).toThrow();
    expect(options([id, "--instance", "http://localhost:8787/"])?.instance).toBe("http://localhost:8787");
  });

  test("startup and intentional seeks need advancing media and do not count as stalls", () => {
    const timer = new PlaybackWindow();
    timer.sample(100, null);
    timer.sample(2010, 360);
    timer.sample(3010, 360);
    expect(timer.latencyMs).toBeNull();
    timer.sample(3110, 360.1);
    expect(timer.latencyMs).toBe(3110);
    expect(timer.stalls).toBe(0);
    expect(timer.played).toBeCloseTo(0.1);
  });

  test("counts one freeze across samples and a second through a player replacement", () => {
    const timer = new PlaybackWindow();
    timer.sample(100, 0);
    timer.sample(200, 0.1);
    timer.sample(1200, 0.1);
    expect(timer.sample(1700, 0.1).stalledMs).toBe(1500);
    timer.sample(1800, 0.2);
    expect(timer.stalls).toBe(1);
    timer.sample(1900, null);
    timer.sample(3200, 0.2);
    expect(timer.sample(3300, 0.3).stalledMs).toBe(2900);
    expect(timer.stalls).toBe(2);
    expect(timer.played).toBeCloseTo(0.3);
  });

  test("timestamps reloads and stalls separately from the first sign of playback", () => {
    const timer = new PlaybackWindow();
    timer.sample(3000, 0, 0, [1800]);
    timer.sample(3100, 0.1);
    timer.sample(3400, 0.4);
    timer.sample(3900, null, 0, [3450]);
    timer.sample(4500, null, 0, [4010]);
    timer.sample(5100, 0);
    timer.sample(5200, 0.1);
    timer.sample(5300, 0.2);
    expect(timer.timeline).toEqual({
      durationMs: 2200,
      stalls: [{ atMs: 300, durationMs: 1700 }],
      reloads: [{ atMs: 350, positionSec: 0.4 }, { atMs: 910, positionSec: 0.4 }],
    });
  });

  test("records the observed part of a final stall without inventing a reload", () => {
    const timer = new PlaybackWindow();
    timer.sample(100, 0);
    timer.sample(200, 0.1);
    timer.sample(1199, 0.1);
    expect(timer.timeline.stalls).toEqual([]);
    timer.sample(1200, 0.1);
    timer.sample(1300, 0.2);
    timer.sample(2400, null);
    const result = timer.sample(46_400, null);
    expect(result.timedOut).toBe(true);
    expect(timer.timeline).toEqual({
      durationMs: 46_200,
      stalls: [{ atMs: 0, durationMs: 1000 }, { atMs: 1100, durationMs: 45_100 }],
      reloads: [],
    });
    expect(result.stalledMs).toBe(46_100);
  });

  test("a late sample with continuous progress does not count as a freeze", () => {
    const timer = new PlaybackWindow();
    timer.sample(100, 0);
    timer.sample(200, 0.1, 6);
    expect(timer.sample(2200, 2.1, 126).stalledMs).toBe(0);
    expect(timer.fps).toBe(60);
    expect(timer.timeline.stalls).toEqual([]);
  });

  test("the sample that resumes playback cannot push a short pause over the stall threshold", () => {
    const timer = new PlaybackWindow();
    timer.sample(100, 0);
    timer.sample(200, 0.1);
    timer.sample(1100, 0.1);
    expect(timer.sample(1200, 0.2).stalledMs).toBe(0);
    expect(timer.stalls).toBe(0);
  });

  test("a jump in the media clock cannot satisfy a long playback window", () => {
    const timer = new PlaybackWindow();
    timer.sample(100, 0);
    timer.sample(200, 0.1);
    timer.sample(300, 600);
    expect(timer.played).toBeCloseTo(0.1);
  });

  test("loading and buffering do not make a seek or reload jump count as playback", () => {
    const timer = new PlaybackWindow();
    timer.sample(4000, 300);
    timer.sample(4100, 303.5);
    expect(timer.latencyMs).toBeNull();
    expect(timer.played).toBe(0);

    timer.sample(4200, 303.6);
    timer.sample(13_100, 303.6);
    timer.sample(13_200, 311.6);
    expect(timer.played).toBeCloseTo(0.1);
    expect(timer.sample(49_400, null).timedOut).toBe(true);
  });

  test("SABR reloads can rewind playback without invalidating the initial landing or frame rate", () => {
    const timer = new PlaybackWindow();
    timer.sample(100, 311.3, 10);
    for (let i = 0; i < 5; i++) {
      const time = i * 3000;
      timer.sample(time + 600, 311.8, 40);
      timer.sample(time + 700, null);
      timer.sample(time + 3100, 311.3, 10);
    }
    expect(timer.firstPosition).toBe(311.3);
    expect(timer.played).toBeCloseTo(2.5);
    expect(timer.fps).toBe(60);
    expect(timer.stalls).toBe(5);
  });

  test("times out both a missing player and a player that stops after startup", () => {
    expect(new PlaybackWindow().sample(60_000, null).timedOut).toBe(true);
    const late = new PlaybackWindow();
    late.sample(59_950, 0);
    expect(late.sample(60_050, 0.1).timedOut).toBe(true);
    expect(late.latencyMs).toBeNull();
    const timer = new PlaybackWindow();
    timer.sample(1000, 0);
    timer.sample(1100, 0.1);
    expect(timer.sample(46_200, null).timedOut).toBe(true);
  });

  test("brief progress between repeated reloads cannot postpone the interruption limit forever", () => {
    const timer = new PlaybackWindow();
    timer.sample(100, 0);
    timer.sample(200, 0.1);
    for (let i = 1; i <= 12; i++) {
      timer.sample(i * 4000, null);
      timer.sample(i * 4000 + 100, 0);
      const state = timer.sample(i * 4000 + 200, 0.1);
      expect(state.timedOut).toBe(i === 12);
    }
    expect(timer.stalls).toBe(12);
  });
});
