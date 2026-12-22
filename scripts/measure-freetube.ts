// Node worker for a single FreeTube launch. Only data from the disposable profile is measured.
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { _electron, errors, type ElectronApplication, type JSHandle, type Page } from "playwright-core";
import { killProcessGroupSync } from "../src/media/process-group.ts";
import { withTimeoutNull } from "../src/media/with-timeout.ts";
import type { Trial } from "./compare-freetube.ts";
import { mediaBackend, PlaybackWindow, type PlaybackTimeline } from "./compare-metrics.ts";

function seedProfile(trial: Trial) {
  mkdirSync(trial.profile, { mode: 0o700 });
  const settings = {
    backendPreference: trial.backend, backendFallback: false, defaultInvidiousInstance: trial.instance,
    landingPage: "about", defaultQuality: String(trial.quality), defaultVideoFormat: "dash",
    autoplayVideos: true, playNextVideo: false, rememberHistory: true, watchedProgressSavingMode: "auto",
    checkForUpdates: false, useSponsorBlock: false, defaultVolume: 0, useRssFeeds: true,
  };
  writeFileSync(join(trial.profile, "settings.db"), Object.entries(settings)
    .map(([_id, value]) => JSON.stringify({ _id, value }) + "\n").join(""));
  writeFileSync(join(trial.profile, "profiles.db"), JSON.stringify({
    _id: "allChannels", name: "Comparison", bgColor: "#000000", textColor: "#FFFFFF",
    subscriptions: trial.channels.map(id => ({ id, name: id, thumbnail: "" })),
  }) + "\n");
}

async function rss(page: Page, trial: Trial) {
  const feeds = new Set<string>();
  page.on("response", response => {
    const url = new URL(response.url());
    if (!response.ok()) return;
    const playlist = trial.backend === "local"
      ? url.origin === "https://www.youtube.com" && url.pathname === "/feeds/videos.xml" && url.searchParams.get("playlist_id")
      : url.origin === trial.instance && url.pathname.match(/^\/feed\/playlist\/(.+)$/)?.[1];
    if (playlist) feeds.add(playlist);
  });
  const start = performance.now();
  await page.evaluate(() => { location.hash = "/subscriptions"; });
  let refreshMs: number | null = null;
  try {
    await page.locator("#subscriptionsPanel .lastRefreshTimestamp").waitFor({ timeout: 90_000 });
    refreshMs = Math.round(performance.now() - start);
  } catch (error) {
    if (!(error instanceof errors.TimeoutError)) throw error;
  }
  const successful = trial.channels.filter(id => feeds.has("UULF" + id.slice(2))).length;
  if (refreshMs === null) return { status: "RSS timeout", refreshMs, successful };
  return { refreshMs, successful, status: successful === trial.channels.length ? "ok" : "incomplete RSS" };
}

async function playback(page: Page, trial: Trial, progress: () => void, signal: AbortSignal) {
  const metrics = {
    startMs: null as number | null, seekMs: null as number | null, resumeMs: null as number | null,
    height: 0, fps: null as number | null, playedSec: 0, positionSec: 0,
    stalls: 0, stallMs: 0, sabrReloads: 0, media403s: 0,
    timeline: null as PlaybackTimeline | null,
  };
  let served = false;
  let wrongBackend = false;
  page.on("response", response => {
    const source = mediaBackend(new URL(response.url()), response.request().method(), trial.instance);
    if (!source) return;
    if (source !== trial.backend) wrongBackend = true;
    if (response.status() === 403) metrics.media403s++;
    if (response.ok() && source === trial.backend) served = true;
  });

  // Count each SABR toast once, even when the video element itself gets replaced.
  const pending = await page.evaluateHandle((diagnostics) => {
    const seen = new WeakSet<Element>();
    const times: number[] = [];
    new MutationObserver(() => {
      document.querySelectorAll(".toast .message").forEach(el => {
        if (!seen.has(el) && el.textContent?.includes("Reloading player according to SABR request")) {
          seen.add(el);
          times.push(Math.round(performance.now()));
        }
      });
    }).observe(document.querySelector(".toast-holder") ?? document.body, { childList: true, subtree: true });
    const events: { time: string; event: string; [key: string]: unknown }[] = [];
    if (diagnostics) {
      // Only in this disposable renderer. The daemon can't see a segment rejected
      // after a full transfer, or a retry from the player's own memory.
      function record(event: string, buffer?: SourceBuffer, bytes?: number) {
        try {
          const video = document.querySelector<HTMLVideoElement>("video.player");
          if (!video || events.length >= 50) return;
          let bufferedSec: number[][] | undefined;
          try {
            const ranges = (buffer ?? video).buffered;
            bufferedSec = Array.from({ length: Math.min(5, ranges.length) }, (_, i) => [ranges.start(i), ranges.end(i)]);
          } catch {
            // A detached SourceBuffer can reject both the append and the range read.
          }
          events.push({
            time: new Date().toISOString(), event, bytes,
            positionSec: video.currentTime, height: video.videoHeight, readyState: video.readyState,
            mediaError: video.error?.code, bufferedSec,
          });
        } catch {
          // A diagnostic failure must never replace the player's original exception.
        }
      }
      for (const name of ["waiting", "playing", "error"]) {
        document.addEventListener(name, e => {
          if (e.target instanceof HTMLVideoElement) record(name);
        }, true);
      }
      const append = SourceBuffer.prototype.appendBuffer;
      SourceBuffer.prototype.appendBuffer = function (data) {
        try {
          return append.call(this, data);
        } catch (error) {
          record(error instanceof DOMException ? error.name : "append failed", this, data?.byteLength);
          throw error;
        }
      };
    }
    return { times, events };
  }, trial.diagnostics);

  let target = 0;
  for (const phase of ["start", "seek", "resume"] as const) {
    signal.throwIfAborted();
    if (phase === "resume") {
      // Leaving Watch saves history. Reopen without a timestamp to exercise FreeTube's own resume.
      await page.evaluate(() => { location.hash = "/about"; });
      await page.locator(".brand .version").waitFor();
      progress();
    }
    const timer = new PlaybackWindow(trial.interruptionLimitSec);
    if (phase === "start") metrics.timeline = timer.timeline;
    // Use the renderer clock for actions, reload notifications and media samples.
    const start = await page.evaluate(({ phase, target, video }) => {
      const time = Math.round(performance.now());
      if (phase === "seek") {
        const player = document.querySelector<HTMLVideoElement>("video.player");
        if (!player) return null;
        player.currentTime = target;
      } else {
        location.hash = "/watch/" + video;
      }
      return time;
    }, { phase, target, video: trial.video });
    if (start === null) return { ...metrics, status: "seek: missing player" };

    const priorStalls = metrics.stalls;
    const priorStallMs = metrics.stallMs;
    for (;;) {
      await sleep(100, undefined, { signal });
      const sample = await page.evaluate(({ times, events }) => {
        const video = document.querySelector<HTMLVideoElement>("video.player");
        const message = document.querySelector(".videoPlayer .errorMessage")?.textContent?.trim();
        return {
          position: video && !video.paused && !video.seeking && video.readyState >= 2 && video.videoHeight
            ? video.currentTime : null,
          height: video?.videoHeight ?? 0, duration: video?.duration ?? 0, ended: video?.ended,
          frames: video?.getVideoPlaybackQuality().totalVideoFrames,
          time: Math.round(performance.now()), reloads: times.splice(0),
          events: events.splice(0),
          error: message ? (message.match(/\b(403|429)\b/)?.[0] ?? "player error") : video?.error ? "media error" : null,
        };
      }, pending);
      progress();
      for (const { time, event, ...detail } of sample.events) {
        console.error(time, "[PLAYER]", event, JSON.stringify(detail));
      }
      const state = timer.sample(sample.time - start, sample.position, sample.frames,
        sample.reloads.map(time => time - start));
      metrics[`${phase}Ms`] = timer.latencyMs;
      metrics.stalls = priorStalls + timer.stalls;
      metrics.stallMs = priorStallMs + state.stalledMs;
      metrics.sabrReloads += sample.reloads.length;
      if (phase === "start") {
        metrics.playedSec = Math.round(timer.played * 10) / 10;
        metrics.fps = timer.fps;
        if (sample.position !== null) metrics.positionSec = Math.round(sample.position * 10) / 10;
        if (sample.height) metrics.height = sample.height;
      }
      const fail = (reason: string) => ({ ...metrics, status: phase + ": " + reason });
      if (wrongBackend) return fail("unexpected media origin");
      if (sample.error) return fail(sample.error);
      if (sample.ended) return fail("video ended early");
      if (state.timedOut) {
        return fail(timer.latencyMs === null ? "no playback within 60s" : trial.interruptionLimitSec + "s interruption limit");
      }
      if (sample.position === null || timer.firstPosition === null) continue;
      // Check the landing point once per action. FreeTube rounds down to whole seconds
      // on each SABR reload, so later playback can legitimately trail the time played.
      if (Math.abs(timer.firstPosition - target) > 2) return fail("wrong position");
      if (timer.played < (phase === "start" ? trial.seconds : 3)) continue;
      if (!served) return fail("unverified media origin");
      if (phase === "start") {
        const halfway = Math.floor(sample.duration / 2);
        target = trial.seek ?? (Math.abs(halfway - sample.position) < 3 ? Math.floor(halfway / 2) : halfway);
        if (!Number.isFinite(target) || target < 1 || target > sample.duration - 10 ||
            Math.abs(target - sample.position) < 2) return fail("choose a different --seek");
      } else {
        target = sample.position;
      }
      break;
    }
  }
  const interrupted = metrics.stalls || metrics.sabrReloads || metrics.media403s;
  return { ...metrics, status: interrupted ? "interrupted" : "ok" };
}

export async function measureWindow(app: Pick<ElectronApplication, "firstWindow">, trial: Trial,
  background: JSHandle<() => boolean> | null) {
  let page: Page | undefined;
  const crashed = { status: "renderer crashed", hidden: null };
  const closed = { status: "window closed", hidden: null };
  const controller = new AbortController();
  const failure = Promise.withResolvers<typeof closed>();
  const crash = () => failure.resolve(crashed);
  const close = () => failure.resolve(closed);
  const timer = setTimeout(() => failure.resolve({ status: "renderer unresponsive", hidden: null }),
    trial.video ? 20_000 : 110_000);
  // A responding player can be stalled. Only PlaybackWindow measures playback delay.
  const progress = () => {
    controller.signal.throwIfAborted();
    timer.refresh();
    process.send?.("progress");
  };
  async function measure() {
    page = await app.firstWindow({ timeout: 15_000 });
    if (page.isClosed()) return closed;
    progress();
    page.once("crash", crash);
    page.once("close", close);
    page.setDefaultTimeout(15_000);
    await page.locator(".brand .version").waitFor();
    const correct = await page.evaluate(({ backend, instance, quality }) => {
      const getters = (document.querySelector("#app") as any).__vue_app__.config.globalProperties.$store.getters;
      return getters.getBackendPreference === backend && getters.getBackendFallback === false &&
        getters.getCurrentInvidiousInstanceUrl === instance && getters.getDefaultQuality === String(quality) &&
        getters.getUseRssFeeds === true;
    }, trial);
    if (!correct) throw Error("FreeTube did not load the comparison settings");
    progress();
    const result = await (trial.video ? playback(page, trial, progress, controller.signal) : rss(page, trial));
    const hidden = background ? await background.evaluate(check => check()) : false;
    return { hidden, ...result };
  }
  try {
    return await Promise.race([failure.promise, measure()]);
  } catch (error) {
    // Playwright can reject a command before delivering the corresponding page event.
    const message = error instanceof Error ? error.message : "";
    if (/\b(Target|Page) crashed\b/.test(message)) return crashed;
    if (page?.isClosed() || message.includes("Target page, context or browser has been closed")) return closed;
    if (error instanceof errors.TimeoutError) return { status: "window not ready within 15s", hidden: null };
    throw error;
  } finally {
    controller.abort();
    clearTimeout(timer);
    page?.off("crash", crash);
    page?.off("close", close);
  }
}

async function run(trial: Trial) {
  seedProfile(trial);
  delete process.env.ELECTRON_RUN_AS_NODE;
  const app = await _electron.launch({
    executablePath: trial.app,
    args: ["--user-data-dir=" + trial.profile, "--mute-audio"],
    timeout: 20_000,
  });
  try {
    process.send?.(app.process().pid);
    // FreeTube creates its main window hidden, then calls show() and focus() on ready-to-show.
    // Install this in the disposable process immediately, before waiting for the first page.
    const background = trial.showWindow ? null : await app.evaluateHandle(({ app, BrowserWindow }) => {
      if (process.platform === "darwin") app.setActivationPolicy("accessory");
      let surfaced = false;
      const keepHidden = (win: InstanceType<typeof BrowserWindow>) => {
        win.show = win.focus = () => {};
        win.setFocusable(false);
        win.webContents.setBackgroundThrottling(false);
        const hide = () => {
          surfaced = true;
          win.hide();
        };
        win.on("show", hide);
        win.on("focus", hide);
        if (win.isVisible() || win.isFocused()) hide();
      };
      app.on("browser-window-created", (_: unknown, win: InstanceType<typeof BrowserWindow>) => keepHidden(win));
      BrowserWindow.getAllWindows().forEach(keepHidden);
      return () => !surfaced && BrowserWindow.getAllWindows().every(
        (win: InstanceType<typeof BrowserWindow>) => !win.isVisible() && !win.isFocused(),
      );
    });
    const { dir, version } = await app.evaluate(({ app }) => ({
      dir: app.getPath("userData"), version: app.getVersion(),
    }));
    if (realpathSync(dir) !== trial.profile) throw Error("FreeTube ignored the isolated profile");
    return { version, ...await measureWindow(app, trial, background) };
  } finally {
    if (await withTimeoutNull(app.close().catch(() => null), 3_000) === null) {
      killProcessGroupSync(app.process());
    }
  }
}

if (import.meta.main) console.log(JSON.stringify(await run(JSON.parse(process.argv[2]!))));
