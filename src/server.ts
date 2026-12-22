import type { AppConfig } from "./config.ts";
import { createLogger, type Logger } from "./logger.ts";
import { EphemeralStore } from "./cache/ephemeral-store.ts";
import { AnonymousInnertubeProvider } from "./innertube/client.ts";
import { createYtDlpRunner, type YtDlpRunner } from "./media/ytdlp.ts";
import { VideoResolver } from "./media/video-resolver.ts";
import { ipv4Fetch, ipv4FetchRaw, type FetchLike } from "./net/ipv4-fetch.ts";
import { BrowseRoutes } from "./routes/browse.ts";
import { MediaProxyRoutes, type MediaProxyOptions } from "./routes/media-proxy.ts";
import { createRequestHandler } from "./routes/router.ts";
import { APP_VERSION } from "./routes/stats.ts";
import { VideoRoutes } from "./routes/video.ts";
import { VideoPlaybackRoute } from "./routes/videoplayback.ts";
import { createSignInAlert } from "./setup/sign-in-alert.ts";

export interface AppOverrides {
  logger?: Logger;
  ytDlp?: YtDlpRunner;
  innertube?: AnonymousInnertubeProvider;
  fetchFn?: FetchLike;
  fetchRawFn?: FetchLike;
  deferCacheScan?: boolean;
  mediaProxyOptions?: MediaProxyOptions;
}

export interface RunningApp {
  config: AppConfig;
  logger: Logger;
  ephemeralStore: EphemeralStore;
  ytDlp: YtDlpRunner;
  resolver: VideoResolver;
  fetch: (req: Request) => Promise<Response>;
  stop(): void;
  awaitShutdown(timeoutMs?: number): Promise<void>;
}

export function createApp(config: AppConfig, overrides: AppOverrides = {}): RunningApp {
  const logger =
    overrides.logger ??
    createLogger({
      level: config.logLevel,
      logDir: config.logDir,
    });

  const fetchFn = overrides.fetchFn ?? ipv4Fetch;
  const fetchRawFn = overrides.fetchRawFn ?? ipv4FetchRaw;

  const ephemeralStore = new EphemeralStore(
    config.cacheDir,
    config.playback.ephemeralBuffer.maxCacheBytes,
    config.playback.ephemeralBuffer.ttlSeconds * 1000,
    logger,
    {
      deferScan: overrides.deferCacheScan,
      adoptUnmarked: config.cacheDirIsDefault,
    },
  );

  const innertube = overrides.innertube ?? new AnonymousInnertubeProvider(logger);
  const ytDlp = overrides.ytDlp ?? createYtDlpRunner(config, logger, createSignInAlert(config, logger));
  const resolver = new VideoResolver(config, ytDlp, innertube, ephemeralStore, fetchRawFn, logger);

  const mediaProxy = new MediaProxyRoutes(
    config,
    fetchFn,
    fetchRawFn,
    logger,
    overrides.mediaProxyOptions,
  );
  const videoRoutes = new VideoRoutes(resolver, fetchFn, logger);
  const playbackRoute = new VideoPlaybackRoute(config, resolver, ephemeralStore, fetchRawFn, logger);
  const browseRoutes = new BrowseRoutes(innertube, logger);

  const startedAtSec = Math.floor(Date.now() / 1000);
  const handler = createRequestHandler({
    resolver,
    ephemeralStore,
    mediaProxy,
    videoRoutes,
    playbackRoute,
    browseRoutes,
    startedAtSec,
    allowRemoteBind: config.allowRemoteBind,
    logger,
  });

  return {
    config,
    logger,
    ephemeralStore,
    ytDlp,
    resolver,
    fetch: handler,
    ...createShutdown(mediaProxy, resolver, ephemeralStore),
  };
}

/**
 * Builds `stop` and `awaitShutdown`. Both share one memoised drain promise, which closes the
 * store once all disk work has settled.
 */
function createShutdown(
  mediaProxy: MediaProxyRoutes,
  resolver: VideoResolver,
  ephemeralStore: EphemeralStore,
): Pick<RunningApp, "stop" | "awaitShutdown"> {
  let drainClosePromise: Promise<void> | null = null;
  const scheduleDrainClose = (): Promise<void> => {
    if (!drainClosePromise) {
      drainClosePromise = resolver.waitForAllDiskWorkSettled().finally(() => {
        ephemeralStore.close();
      });
    }
    return drainClosePromise;
  };

  return {
    stop() {
      // Flushes feed families first, while this instance still owns the cache directory.
      mediaProxy.stop();
      resolver.stop();
      if (resolver.hasActiveDiskWork()) {
        // Keep the cache lock held until ALL active disk jobs actually settle,
        // while immediately blocking all new lock acquisitions, reservations, and registrations.
        ephemeralStore.beginShutdown();
        void scheduleDrainClose();
      } else {
        ephemeralStore.close();
      }
    },
    async awaitShutdown(timeoutMs = 1000): Promise<void> {
      if (!resolver.hasActiveDiskWork()) {
        await resolver.awaitShutdown(timeoutMs);
        if (!resolver.hasActiveDiskWork()) {
          ephemeralStore.close();
        } else {
          void scheduleDrainClose();
        }
        return;
      }
      const drain = scheduleDrainClose();
      let timer: ReturnType<typeof setTimeout> | null = null;
      await Promise.race([
        drain,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
      // Do NOT close ephemeralStore on timeout — `drain.finally` releases the lock
      // strictly after all active disk work has settled.
    },
  };
}

// A restarted daemon can start while the old one still holds the cache lock: shutdown waits up to
// 1.5 s for disk jobs after the port is freed.
const CACHE_LOCK_WAIT_MS = 5_000;

// A cold video, manifest or playback request can wait on two yt-dlp downloads and a remux before
// its first byte, longer than the idle timeout, which would close the connection while the work
// still succeeds on the server. Matched with any trailing slashes, as the router matches them.
// shortcut: the lifted timeout stays on the keep-alive connection after the response; restore it
// per response if idle loopback connections ever pile up.
const NO_IDLE_TIMEOUT_ROUTE = /^\/(?:api\/v1\/videos\/[^/]+|api\/manifest\/dash\/id\/[^/]+|videoplayback)\/*$/;

export function startServer(config: AppConfig, overrides: AppOverrides = {}) {
  // The start-up scan deletes expired and orphaned files; it waits for the port, so an instance that
  // cannot bind leaves the cache as it found it.
  const app = createApp(config, { ...overrides, deferCacheScan: true });

  let server: ReturnType<typeof Bun.serve>;
  try {
    // Locked before the port is bound, so an instance refused the cache directory never serves.
    app.ephemeralStore.acquireLock(CACHE_LOCK_WAIT_MS);
    server = Bun.serve({
      hostname: config.host,
      port: config.port,
      idleTimeout: 120,
      fetch(req, server) {
        if (NO_IDLE_TIMEOUT_ROUTE.test(new URL(req.url).pathname)) server.timeout(req, 0);
        return app.fetch(req);
      },
    });
  } catch (err) {
    app.stop();
    throw err;
  }

  app.ephemeralStore.initialize();
  app.ephemeralStore.startPeriodicCleanup();

  app.logger.info("steadytube listening", {
    version: APP_VERSION,
    bun: Bun.version,
    pid: process.pid,
    logLevel: config.logLevel,
    url: `http://${server.hostname}:${server.port}`,
    streamStallTimeoutMs: config.playback.streamStallTimeoutMs,
    ytDlpTimeoutMs: config.playback.ytDlpTimeoutMs,
    tier2AuthConfigured: config.playback.authFallback.enabled,
    tier3BufferEnabled: config.playback.ephemeralBuffer.enabled,
  });
  app.logger.debug("Daemon paths", {
    configPath: config.configPath,
    cacheDir: config.cacheDir,
    logDir: config.logDir,
    ytDlp: config.binaries.ytDlp,
    deno: config.binaries.deno,
    ffmpeg: config.binaries.ffmpeg,
  });

  return {
    server,
    app,
    stop() {
      app.stop();
      server.stop(true);
    },
    async awaitShutdown(timeoutMs = 1000): Promise<void> {
      await app.awaitShutdown(timeoutMs);
    },
  };
}
