import fs from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { loadConfig, resolveBinary } from "../src/config.ts";
import { makeTempDir, removeTempDirs, withEnv, writeConfigFile } from "./helpers/config-env.ts";

afterEach(removeTempDirs);

describe("config binary paths and cache directory defaults", () => {
  test("checks existence and executability for configured binary paths containing /", () => {
    const dir = makeTempDir();
    const missingPath = path.join(dir, "missing-bin");
    const nonExecFile = path.join(dir, "not-exec");
    fs.writeFileSync(nonExecFile, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
    const execFile = path.join(dir, "fake-bin");
    fs.writeFileSync(execFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const symlinkExec = path.join(dir, "fake-bin-link");
    fs.symlinkSync(execFile, symlinkExec);

    expect(resolveBinary("yt-dlp", missingPath)).toBeNull();
    expect(resolveBinary("yt-dlp", nonExecFile)).toBeNull();
    expect(resolveBinary("yt-dlp", dir)).toBeNull();
    expect(resolveBinary("yt-dlp", "~/nonexistent-steadytube-bin-xyz")).toBeNull();
    expect(resolveBinary("yt-dlp", execFile)).toBe(execFile);
    expect(resolveBinary("yt-dlp", symlinkExec)).toBe(symlinkExec);

    for (const key of ["ytDlp", "deno", "ffmpeg"] as const) {
      for (const badBin of [missingPath, nonExecFile, dir, "steadytube-nonexistent-binary-xyz"]) {
        const cfgPath = writeConfigFile(dir, JSON.stringify({ binaries: { [key]: badBin } }));
        withEnv({}, () => {
          expect(() => loadConfig(cfgPath)).toThrow(`binaries.${key}`);
          expect(() => loadConfig(cfgPath)).toThrow(cfgPath);
        });
      }
    }

    // Valid executable paths and explicit null for optional deno/ffmpeg succeed
    const validBinCfg = writeConfigFile(
      dir,
      JSON.stringify({
        binaries: {
          ytDlp: execFile,
          deno: symlinkExec,
          ffmpeg: null,
        },
      }),
    );
    withEnv({}, () => {
      const cfg = loadConfig(validBinCfg);
      expect(cfg.binaries.ytDlp).toBe(execFile);
      expect(cfg.binaries.deno).toBe(symlinkExec);
      expect(cfg.binaries.ffmpeg).toBeNull();
    });

    // ytDlp cannot be null
    const nullYtDlpCfg = writeConfigFile(dir, JSON.stringify({ binaries: { ytDlp: null } }));
    withEnv({}, () => {
      expect(() => loadConfig(nullYtDlpCfg)).toThrow("binaries.ytDlp");
      expect(() => loadConfig(nullYtDlpCfg)).toThrow(nullYtDlpCfg);
    });

    // Documented optional defaults ("deno", "ffmpeg") fall back to null if unavailable
    const defaultOptionalBinCfg = writeConfigFile(
      dir,
      JSON.stringify({ binaries: { deno: "deno", ffmpeg: "ffmpeg" } }),
    );
    const origWhich = Bun.which;
    const origAccessSync = fs.accessSync;
    try {
      Bun.which = (() => null) as typeof Bun.which;
      fs.accessSync = (() => {
        throw new Error("ENOENT");
      }) as typeof fs.accessSync;
      withEnv({}, () => {
        const cfg = loadConfig(defaultOptionalBinCfg);
        expect(cfg.binaries.deno).toBeNull();
        expect(cfg.binaries.ffmpeg).toBeNull();
      });
    } finally {
      Bun.which = origWhich;
      fs.accessSync = origAccessSync;
    }
  });

  test("loadConfig tracks cacheDirIsDefault for default, config.json, and STEADYTUBE_CACHE_DIR", () => {
    const dir = makeTempDir();
    const defaultCfgPath = path.join(dir, "default.json");
    const explicitDir = path.join(dir, "explicit-cache");
    const explicitCfgPath = path.join(dir, "explicit.json");
    fs.writeFileSync(defaultCfgPath, JSON.stringify({}), "utf8");
    fs.writeFileSync(explicitCfgPath, JSON.stringify({ cacheDir: explicitDir }), "utf8");

    withEnv({}, () => {
      expect(loadConfig(defaultCfgPath).cacheDirIsDefault).toBe(true);

      const loadedExplicitFile = loadConfig(explicitCfgPath);
      expect(loadedExplicitFile.cacheDir).toBe(explicitDir);
      expect(loadedExplicitFile.cacheDirIsDefault).toBe(false);
    });

    withEnv({ STEADYTUBE_CACHE_DIR: explicitDir }, () => {
      const loadedExplicitEnv = loadConfig(defaultCfgPath);
      expect(loadedExplicitEnv.cacheDir).toBe(explicitDir);
      expect(loadedExplicitEnv.cacheDirIsDefault).toBe(false);
    });
  });
});
