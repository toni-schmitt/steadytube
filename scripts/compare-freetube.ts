import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { loadConfig } from "../src/config.ts";
import { createLogger, noopLogger } from "../src/logger.ts";
import { withTimeoutNull } from "../src/media/with-timeout.ts";
import { APP_VERSION } from "../src/routes/stats.ts";
import { startServer } from "../src/server.ts";

const usage = `Usage: bun run compare [options] VIDEO_ID ...
  --app PATH         FreeTube executable (default: /Applications/FreeTube.app/Contents/MacOS/FreeTube)
  --seconds N        Continuous playback before seeking (default: 90)
  --quality N        Requested video height (default: 2160)
  --seek N           Seek position in seconds (default: halfway through each video)
  --channel UC...    Include a Videos tab RSS refresh (repeat for more channels)
  --rounds N         Repeat each pair, reversing the order (default: 1)
  --show-window      Show the muted FreeTube window (hidden by default)
  --diagnostics      Log player events and isolated daemon requests to stderr
  --interruption-limit N  Seconds of accumulated playback delay per phase (default: 45)
  --instance URL     Use an existing localhost SteadyTube, including its cache and auth settings
  --json             Print one JSON record per trial instead of a table`;

export function options(args: string[]) {
  const { values, positionals: videos } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      app: { type: "string", default: "/Applications/FreeTube.app/Contents/MacOS/FreeTube" },
      seconds: { type: "string", default: "90" },
      quality: { type: "string", default: "2160" },
      seek: { type: "string" },
      rounds: { type: "string", default: "1" },
      channel: { type: "string", multiple: true },
      "show-window": { type: "boolean", default: false },
      diagnostics: { type: "boolean", default: false },
      "interruption-limit": { type: "string", default: "45" },
      instance: { type: "string" },
      json: { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  const channels = [...new Set(values.channel)];
  if (values.help || (!videos.length && !channels.length)) return null;
  if (videos.some(id => !/^[\w-]{11}$/.test(id))) throw Error("Expected 11-character video IDs");
  if (channels.some(id => !/^UC[\w-]{22}$/.test(id))) throw Error("Expected UC… channel IDs");

  function positive(name: string, value: string) {
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(+value) || +value < 1) {
      throw Error("--" + name + " requires a positive integer");
    }
    return +value;
  }
  let instance: string | undefined;
  if (values.instance !== undefined) {
    const url = new URL(values.instance);
    if (!/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?\/?$/.test(values.instance)) {
      throw Error("--instance requires an HTTP loopback origin");
    }
    instance = url.origin;
  }
  return {
    app: values.app, channels, videos, instance, json: values.json, showWindow: values["show-window"],
    diagnostics: values.diagnostics,
    interruptionLimitSec: positive("interruption-limit", values["interruption-limit"]),
    seconds: positive("seconds", values.seconds),
    quality: positive("quality", values.quality),
    seek: values.seek === undefined ? undefined : positive("seek", values.seek),
    rounds: positive("rounds", values.rounds),
  };
}

type Options = NonNullable<ReturnType<typeof options>>;
export type Trial = Pick<Options,
  "app" | "quality" | "seek" | "seconds" | "channels" | "showWindow" | "diagnostics" | "interruptionLimitSec"
> & {
  backend: "local" | "invidious";
  video: string | null;
  profile: string;
  instance: string;
};

function isolatedServer(dir: string, diagnostics: boolean) {
  const config = loadConfig(join(dir, "config.json"));
  config.playback.authFallback.enabled = false;
  config.playback.enableBgutilPot = false;
  if (diagnostics) config.logLevel = "debug";
  return startServer({
    ...config, host: "127.0.0.1", port: 0, allowRemoteBind: false,
    cacheDir: join(dir, "cache"), cacheDirIsDefault: false, logDir: join(dir, "logs"),
  }, { logger: diagnostics ? createLogger({ level: "debug", consoleStream: process.stderr }) : noopLogger });
}

export async function runWorker(command: string[], dir: string, idleMs: number, graceMs = 5_000) {
  // A descendant can hold a pipe open after the worker exits. Read the result from the trial directory.
  const output = Bun.file(join(dir, "result.json"));
  let appPid: number | undefined;
  const child = Bun.spawn(command, {
    stdout: output, stderr: "inherit", serialization: "json",
    ipc(message) {
      if (typeof message === "number" && message > 1) appPid = message;
      idle.refresh();
    },
  });
  const stop = Promise.withResolvers<void>();
  const idle = setTimeout(stop.resolve, idleMs);
  let interrupted = false;
  const cancel = (code: number) => {
    interrupted = true;
    process.exitCode = code;
    stop.resolve();
  };
  const interrupt = () => cancel(130);
  const terminate = () => cancel(143);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  try {
    const code = await Promise.race([child.exited, stop.promise]);
    if (code === undefined) {
      child.kill("SIGTERM");
      if (await withTimeoutNull(child.exited, graceMs) === null) {
        child.kill("SIGKILL");
        if (await withTimeoutNull(child.exited, graceMs) === null) child.unref();
      }
    }
    // Playwright launches Electron in a separate process group that can outlive a killed worker.
    if (code !== 0 && appPid) {
      try { process.kill(-appPid, "SIGKILL"); } catch { /* already closed */ }
    }
    if (interrupted) return null;
    if (code === undefined) return { status: "FreeTube driver timed out" };
    if (code !== 0) return { status: `FreeTube driver exited (${child.signalCode ?? code})` };
    const result = await output.json().catch(() => null);
    return result?.status ? result : { status: "FreeTube driver returned no result" };
  } finally {
    clearTimeout(idle);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

async function measure(opts: Options, backend: Trial["backend"], video: string | null) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "steadytube-compare-")));
  let server: ReturnType<typeof startServer> | undefined;
  try {
    if (backend === "invidious" && !opts.instance) server = isolatedServer(dir, opts.diagnostics);
    const trial: Trial = {
      backend, video, app: opts.app, showWindow: opts.showWindow,
      quality: opts.quality, seconds: opts.seconds, seek: opts.seek,
      diagnostics: opts.diagnostics, interruptionLimitSec: opts.interruptionLimitSec,
      channels: video ? [] : opts.channels, profile: join(dir, "profile"),
      // The Local API profile needs a placeholder, never the running daemon.
      instance: backend === "local" ? "http://127.0.0.1:9"
        : opts.instance ?? "http://127.0.0.1:" + server!.server.port,
    };

    // Playwright's Electron driver needs Node. Keep Bun's server alive for the entire trial.
    return await runWorker(["node", join(import.meta.dir, "measure-freetube.ts"), JSON.stringify(trial)],
      dir, video ? 45_000 : 135_000);
  } finally {
    server?.stop();
    await server?.awaitShutdown();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
}

async function compare(opts: Options) {
  let version = APP_VERSION;
  if (opts.instance) {
    const res = await fetch(opts.instance + "/api/v1/stats", {
      signal: AbortSignal.timeout(5000), redirect: "error",
    });
    const stats = res.ok
      ? await res.json().catch(() => null) as { software?: { name: string; version: string } } | null
      : null;
    if (stats?.software?.name !== "steadytube") throw Error("No SteadyTube at --instance");
    version = stats.software.version;
  }
  const cases: (string | null)[] = [...opts.videos];
  if (opts.channels.length) cases.push(null);
  const rows = [];
  for (let round = 1; round <= opts.rounds; round++) {
    for (const [i, video] of cases.entries()) {
      const pair: Trial["backend"][] = ["local", "invidious"];
      if ((round + i) % 2 === 0) pair.reverse();
      for (const backend of pair) {
        const name = backend === "local" ? "FreeTube" : "SteadyTube";
        const item = video ?? "RSS (" + opts.channels.length + ")";
        console.error("Round", round, item, name);
        const result = await measure(opts, backend, video);
        if (result === null) return;
        const row = { round, item, backend: name, ...result };
        if (opts.json) {
          console.log(JSON.stringify({ ...row, steadyVersion: version, isolated: !opts.instance,
            requestedHeight: opts.quality, requestedSeconds: opts.seconds, interruptionLimitSec: opts.interruptionLimitSec }));
        } else {
          const { timeline, ...summary } = row;
          rows.push(summary);
        }
        if (result.status !== "ok") process.exitCode = 1;
      }
    }
  }
  if (!opts.json) {
    console.log("SteadyTube", version, opts.instance ?? "(isolated)", "• requested", opts.quality + "p");
    console.table(rows);
  }
}

if (import.meta.main) {
  // Keep the user's daemon settings out of this CLI process and its workers.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("STEADYTUBE_")) delete process.env[key];
  }
  const opts = options(process.argv.slice(2));
  if (opts) await compare(opts);
  else console.log(usage);
}
