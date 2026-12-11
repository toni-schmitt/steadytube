import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig } from "../src/config.ts";
import { Semaphore } from "../src/cache/memory-cache.ts";
import { createRequestHandler } from "../src/routes/router.ts";
import { makeTempDir, removeTempDirs, withEnv, writeConfigFile } from "./helpers/config-env.ts";

afterEach(removeTempDirs);

describe("config validation and loading", () => {
  test("rejects JSON null and non-object top-level values with config file path", () => {
    const dir = makeTempDir();
    for (const raw of ["null", "[]", '"hello"', "42", "true"]) {
      const cfgPath = writeConfigFile(dir, raw);
      let caught: unknown;
      withEnv({}, () => {
        try {
          loadConfig(cfgPath);
        } catch (err) {
          caught = err;
        }
      });
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(TypeError);
      expect((caught as Error).message).toContain(cfgPath);
    }
  });

  test("rejects non-object nested config sections naming setting and file", () => {
    const dir = makeTempDir();
    const cases: Array<[string, Record<string, unknown>]> = [
      ["binaries", { binaries: null }],
      ["playback", { playback: "fast" }],
      ["playback.authFallback", { playback: { authFallback: [] } }],
      ["playback.ephemeralBuffer", { playback: { ephemeralBuffer: null } }],
      ["rss", { rss: null }],
      ["thumbnails", { thumbnails: 123 }],
    ];
    for (const [setting, obj] of cases) {
      const cfgPath = writeConfigFile(dir, JSON.stringify(obj));
      withEnv({}, () => {
        expect(() => loadConfig(cfgPath)).toThrow(setting);
        expect(() => loadConfig(cfgPath)).toThrow(cfgPath);
      });
    }
  });

  test('rejects non-boolean allowRemoteBind (including string "false") in config file', () => {
    const dir = makeTempDir();
    for (const bad of ["false", "true", 1, 0, null]) {
      const cfgPath = writeConfigFile(dir, JSON.stringify({ allowRemoteBind: bad }));
      withEnv({}, () => {
        expect(() => loadConfig(cfgPath)).toThrow("allowRemoteBind");
        expect(() => loadConfig(cfgPath)).toThrow(cfgPath);
      });
    }
  });

  test('router enforces loopback Host header unless allowRemoteBind is strictly true', async () => {
    const stubDeps = {
      resolver: { getMetrics: () => ({}) } as never,
      ephemeralStore: { getStats: () => ({}) } as never,
      mediaProxy: {} as never,
      videoRoutes: {} as never,
      playbackRoute: {} as never,
      browseRoutes: {} as never,
      startedAtSec: 0,
      allowRemoteBind: "false" as unknown as boolean,
    };
    const handler = createRequestHandler(stubDeps);
    const res = await handler(
      new Request("http://127.0.0.1:8787/health", {
        headers: { Host: "evil.example.com" },
      }),
    );
    expect(res.status).toBe(403);
  });

  test('rejects non-boolean authFallback.enabled (including string "false") and other boolean flags', () => {
    const dir = makeTempDir();

    const authBadPath = writeConfigFile(
      dir,
      JSON.stringify({
        playback: {
          authFallback: {
            enabled: "false",
            firefoxProfile: "yt-fallback",
          },
        },
      }),
    );
    withEnv({}, () => {
      expect(() => loadConfig(authBadPath)).toThrow("playback.authFallback.enabled");
      expect(() => loadConfig(authBadPath)).toThrow(authBadPath);
    });

    const bgutilBadPath = writeConfigFile(
      dir,
      JSON.stringify({ playback: { enableBgutilPot: "false" } }),
    );
    withEnv({}, () => {
      expect(() => loadConfig(bgutilBadPath)).toThrow("playback.enableBgutilPot");
      expect(() => loadConfig(bgutilBadPath)).toThrow(bgutilBadPath);
    });

    const ephemBadPath = writeConfigFile(
      dir,
      JSON.stringify({ playback: { ephemeralBuffer: { enabled: "false" } } }),
    );
    withEnv({}, () => {
      expect(() => loadConfig(ephemBadPath)).toThrow("playback.ephemeralBuffer.enabled");
      expect(() => loadConfig(ephemBadPath)).toThrow(ephemBadPath);
    });

    // Valid boolean false still keeps auth fallback disabled even with firefoxProfile set
    const authValidFalse = writeConfigFile(
      dir,
      JSON.stringify({
        playback: {
          authFallback: {
            enabled: false,
            firefoxProfile: "yt-fallback",
          },
        },
      }),
    );
    withEnv({}, () => {
      const cfg = loadConfig(authValidFalse);
      expect(cfg.playback.authFallback.enabled).toBe(false);
    });
  });

  test("STEADYTUBE_ALLOW_REMOTE_BIND=0 or false overrides allowRemoteBind: true from file, and invalid values fail", () => {
    const dir = makeTempDir();
    const cfgPath = writeConfigFile(dir, JSON.stringify({ allowRemoteBind: true }));

    for (const falsy of ["0", "false", "FALSE"]) {
      withEnv({ STEADYTUBE_ALLOW_REMOTE_BIND: falsy }, () => {
        const cfg = loadConfig(cfgPath);
        expect(cfg.allowRemoteBind).toBe(false);
      });
    }

    // Overriding allowRemoteBind: true to false causes a non-loopback host in config to be refused
    // and tells the user to unset or change STEADYTUBE_ALLOW_REMOTE_BIND (not config.json)
    const remoteCfgPath = writeConfigFile(
      dir,
      JSON.stringify({ host: "0.0.0.0", allowRemoteBind: true }),
    );
    withEnv({ STEADYTUBE_ALLOW_REMOTE_BIND: "false" }, () => {
      let caught: Error | undefined;
      try {
        loadConfig(remoteCfgPath);
      } catch (err) {
        caught = err as Error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught!.message).toContain("0.0.0.0");
      expect(caught!.message).toContain("STEADYTUBE_ALLOW_REMOTE_BIND=1");
      expect(caught!.message).toContain("unset it");
    });

    // Env can also enable remote bind when file has false
    const localCfgPath = writeConfigFile(dir, JSON.stringify({ allowRemoteBind: false }));
    for (const truthy of ["1", "true", "TRUE"]) {
      withEnv({ STEADYTUBE_ALLOW_REMOTE_BIND: truthy }, () => {
        const cfg = loadConfig(localCfgPath);
        expect(cfg.allowRemoteBind).toBe(true);
      });
    }

    // Invalid env values fail with setting and variable name
    for (const bad of ["yes", "no", "2", "invalid", "   "]) {
      withEnv({ STEADYTUBE_ALLOW_REMOTE_BIND: bad }, () => {
        expect(() => loadConfig(localCfgPath)).toThrow("allowRemoteBind");
        expect(() => loadConfig(localCfgPath)).toThrow("STEADYTUBE_ALLOW_REMOTE_BIND");
      });
    }
  });

  test("validates port from config file and STEADYTUBE_PORT env variable", () => {
    const dir = makeTempDir();

    for (const badFilePort of [0, -1, 65536, 8787.5, "8787", null, true]) {
      const cfgPath = writeConfigFile(dir, JSON.stringify({ port: badFilePort }));
      withEnv({}, () => {
        expect(() => loadConfig(cfgPath)).toThrow("port");
        expect(() => loadConfig(cfgPath)).toThrow(cfgPath);
      });
    }

    const validCfgPath = writeConfigFile(dir, JSON.stringify({ port: 8787 }));

    for (const badEnvPort of ["0", "-1", "65536", "8787.5", "notaport", "80abc", "   ", "1e3"]) {
      withEnv({ STEADYTUBE_PORT: badEnvPort }, () => {
        expect(() => loadConfig(validCfgPath)).toThrow("port");
        expect(() => loadConfig(validCfgPath)).toThrow("STEADYTUBE_PORT");
      });
    }

    withEnv({ STEADYTUBE_PORT: "9090" }, () => {
      const cfg = loadConfig(validCfgPath);
      expect(cfg.port).toBe(9090);
    });

    // Valid env overrides succeed even when corresponding file values are invalid
    const invalidEnvBackedCfg = writeConfigFile(
      dir,
      JSON.stringify({
        host: 123,
        port: "8787",
        allowRemoteBind: "false",
        logLevel: "verbose",
        cacheDir: null,
        logDir: 42,
        playback: {
          authFallback: {
            firefoxProfile: 99,
          },
        },
      }),
    );
    withEnv(
      {
        STEADYTUBE_HOST: "127.0.0.1",
        STEADYTUBE_PORT: "9090",
        STEADYTUBE_ALLOW_REMOTE_BIND: "0",
        STEADYTUBE_LOG_LEVEL: "debug",
        STEADYTUBE_CACHE_DIR: path.join(dir, "cache"),
        STEADYTUBE_LOG_DIR: path.join(dir, "logs"),
        STEADYTUBE_FIREFOX_PROFILE: "yt-fallback",
      },
      () => {
        const cfg = loadConfig(invalidEnvBackedCfg);
        expect(cfg.host).toBe("127.0.0.1");
        expect(cfg.port).toBe(9090);
        expect(cfg.allowRemoteBind).toBe(false);
        expect(cfg.logLevel).toBe("debug");
        expect(cfg.cacheDir).toBe(path.join(dir, "cache"));
        expect(cfg.logDir).toBe(path.join(dir, "logs"));
        expect(cfg.playback.authFallback.firefoxProfile).toBe("yt-fallback");
        expect(cfg.playback.authFallback.enabled).toBe(true);
      },
    );
  });

  test("rejects out-of-range, fractional and numeric-string limits, naming the setting and the config file", () => {
    const dir = makeTempDir();

    const invalidNumericCases: Array<[string, Record<string, unknown>]> = [
      ["rss.maxConcurrentUpstream", { rss: { maxConcurrentUpstream: 0 } }],
      ["rss.maxConcurrentUpstream", { rss: { maxConcurrentUpstream: -4 } }],
      ["rss.maxConcurrentUpstream", { rss: { maxConcurrentUpstream: "32" } }],
      ["rss.maxConcurrentUpstream", { rss: { maxConcurrentUpstream: 2.5 } }],
      ["rss.cacheTtlSec", { rss: { cacheTtlSec: -1 } }],
      ["rss.cacheTtlSec", { rss: { cacheTtlSec: "300" } }],
      ["rss.negativeCacheTtlSec", { rss: { negativeCacheTtlSec: -1 } }],
      ["playback.videoCacheTtlSec", { playback: { videoCacheTtlSec: 0 } }],
      ["playback.ytDlpTimeoutMs", { playback: { ytDlpTimeoutMs: 0 } }],
      ["playback.ytDlpTimeoutMs", { playback: { ytDlpTimeoutMs: 2_147_483_648 } }],
      ["playback.streamStallTimeoutMs", { playback: { streamStallTimeoutMs: -10 } }],
      ["playback.streamStallTimeoutMs", { playback: { streamStallTimeoutMs: 2_147_483_648 } }],
      ["playback.ephemeralBuffer.maxCacheBytes", { playback: { ephemeralBuffer: { maxCacheBytes: 0 } } }],
      ["playback.ephemeralBuffer.ttlSeconds", { playback: { ephemeralBuffer: { ttlSeconds: 0 } } }],
      ["playback.ephemeralBuffer.maxFormatHeight", { playback: { ephemeralBuffer: { maxFormatHeight: 0 } } }],
      ["thumbnails.cacheTtlSec", { thumbnails: { cacheTtlSec: -5 } }],
      ["thumbnails.maxEntries", { thumbnails: { maxEntries: 0 } }],
      ["thumbnails.maxEntryBytes", { thumbnails: { maxEntryBytes: -1 } }],
    ];

    for (const [setting, obj] of invalidNumericCases) {
      const cfgPath = writeConfigFile(dir, JSON.stringify(obj));
      withEnv({}, () => {
        expect(() => loadConfig(cfgPath)).toThrow(setting);
        expect(() => loadConfig(cfgPath)).toThrow(cfgPath);
      });
    }
  });

  test("accepts the largest signed 32-bit value for both timeouts", () => {
    const dir = makeTempDir();

    // Max 32-bit signed int timeout is accepted
    const maxTimeoutPath = writeConfigFile(
      dir,
      JSON.stringify({
        playback: {
          ytDlpTimeoutMs: 2_147_483_647,
          streamStallTimeoutMs: 2_147_483_647,
        },
      }),
    );
    withEnv({}, () => {
      const cfg = loadConfig(maxTimeoutPath);
      expect(cfg.playback.ytDlpTimeoutMs).toBe(2_147_483_647);
      expect(cfg.playback.streamStallTimeoutMs).toBe(2_147_483_647);
    });
  });

  test("accepts zero TTLs for RSS and thumbnails and a zero thumbnail maxEntryBytes", () => {
    const dir = makeTempDir();

    // Valid 0 TTL for RSS & thumbnails and 0 thumbnail maxEntryBytes are accepted
    const zeroTtlPath = writeConfigFile(
      dir,
      JSON.stringify({
        rss: { cacheTtlSec: 0, negativeCacheTtlSec: 0 },
        thumbnails: { cacheTtlSec: 0, maxEntryBytes: 0 },
      }),
    );
    withEnv({}, () => {
      const cfg = loadConfig(zeroTtlPath);
      expect(cfg.rss.cacheTtlSec).toBe(0);
      expect(cfg.rss.negativeCacheTtlSec).toBe(0);
      expect(cfg.thumbnails.cacheTtlSec).toBe(0);
      expect(cfg.thumbnails.maxEntryBytes).toBe(0);
    });
  });

  test("rejects an invalid logLevel from the config file and from STEADYTUBE_LOG_LEVEL", () => {
    const dir = makeTempDir();

    // Invalid logLevel from file and env
    const badLogCfg = writeConfigFile(dir, JSON.stringify({ logLevel: "verbose" }));
    withEnv({}, () => {
      expect(() => loadConfig(badLogCfg)).toThrow("logLevel");
      expect(() => loadConfig(badLogCfg)).toThrow(badLogCfg);
    });
    const okCfg = writeConfigFile(dir, JSON.stringify({}));
    withEnv({ STEADYTUBE_LOG_LEVEL: "verbose" }, () => {
      expect(() => loadConfig(okCfg)).toThrow("logLevel");
      expect(() => loadConfig(okCfg)).toThrow("STEADYTUBE_LOG_LEVEL");
    });
  });

  test("rejects malformed bgutilPotUrl values and non-HTTP(S) URLs", () => {
    const dir = makeTempDir();

    // Invalid bgutilPotUrl (including forms that Python urlsplit parses without host)
    for (const badUrl of [
      "not-a-url",
      "http:127.0.0.1:4416",
      "http:///127.0.0.1:4416",
      "ftp://127.0.0.1:4416",
    ]) {
      const badUrlCfg = writeConfigFile(dir, JSON.stringify({ playback: { bgutilPotUrl: badUrl } }));
      withEnv({}, () => {
        expect(() => loadConfig(badUrlCfg)).toThrow("playback.bgutilPotUrl");
        expect(() => loadConfig(badUrlCfg)).toThrow(badUrlCfg);
      });
    }
  });

  test("rejects blank or non-string string settings from the config file and whitespace-only environment overrides", () => {
    const dir = makeTempDir();

    // Invalid string settings from file and env
    const invalidStringCases: Array<[string, Record<string, unknown>]> = [
      ["host", { host: "" }],
      ["host", { host: 123 }],
      ["cacheDir", { cacheDir: "   " }],
      ["logDir", { logDir: null }],
      ["playback.authFallback.firefoxProfile", { playback: { authFallback: { firefoxProfile: 42 } } }],
      ["playback.authFallback.cookiesFromBrowser", { playback: { authFallback: { cookiesFromBrowser: "" } } }],
    ];
    for (const [setting, obj] of invalidStringCases) {
      const cfgPath = writeConfigFile(dir, JSON.stringify(obj));
      withEnv({}, () => {
        expect(() => loadConfig(cfgPath)).toThrow(setting);
        expect(() => loadConfig(cfgPath)).toThrow(cfgPath);
      });
    }
    const emptyCfg = writeConfigFile(dir, JSON.stringify({}));
    for (const [envVar, setting] of [
      ["STEADYTUBE_HOST", "host"],
      ["STEADYTUBE_CACHE_DIR", "cacheDir"],
      ["STEADYTUBE_LOG_DIR", "logDir"],
    ] as const) {
      withEnv({ [envVar]: "   " }, () => {
        expect(() => loadConfig(emptyCfg)).toThrow(setting);
        expect(() => loadConfig(emptyCfg)).toThrow(envVar);
      });
    }
  });

  test("Semaphore rejects NaN, non-numeric, fractional, zero, negative and infinite limits", () => {
    // Semaphore rejects NaN, non-numeric, float, 0, negative, Infinity
    expect(() => new Semaphore(NaN)).toThrow();
    expect(() => new Semaphore(0)).toThrow();
    expect(() => new Semaphore(-1)).toThrow();
    expect(() => new Semaphore(1.5)).toThrow();
    expect(() => new Semaphore(Infinity)).toThrow();
    expect(() => new Semaphore("abc" as unknown as number)).toThrow();
  });

  test("CLI --help lists STEADYTUBE_ALLOW_REMOTE_BIND and invalid config stops startup cleanly", () => {
    const indexPath = path.resolve(import.meta.dir, "..", "src", "index.ts");
    const dir = makeTempDir();

    withEnv({}, () => {
      const helpProc = Bun.spawnSync([process.execPath, indexPath, "--help"], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env },
      });
      expect(helpProc.exitCode).toBe(0);
      const helpOut = helpProc.stdout.toString();
      expect(helpOut).toContain("STEADYTUBE_ALLOW_REMOTE_BIND");
      expect(helpOut).toContain("STEADYTUBE_HOST");
      expect(helpOut).toContain("STEADYTUBE_PORT");
      expect(helpOut).toContain("STEADYTUBE_CONFIG");
      expect(helpOut).toContain("STEADYTUBE_CACHE_DIR");
      expect(helpOut).toContain("STEADYTUBE_LOG_DIR");
      expect(helpOut).toContain("STEADYTUBE_LOG_LEVEL");
      expect(helpOut).toContain("STEADYTUBE_FIREFOX_PROFILE");
    });

    const badCfgPath = writeConfigFile(dir, JSON.stringify({ rss: { maxConcurrentUpstream: 0 } }));
    withEnv({ STEADYTUBE_CONFIG: badCfgPath }, () => {
      const errProc = Bun.spawnSync([process.execPath, indexPath], {
        cwd: dir,
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env },
      });
      expect(errProc.exitCode).toBe(1);
      const stderr = errProc.stderr.toString();
      expect(stderr).toContain("rss.maxConcurrentUpstream");
      expect(stderr).toContain(badCfgPath);
      // Clean error message, not an uncaught exception stack trace
      expect(stderr).not.toContain("at loadConfig");
    });
  });
});
