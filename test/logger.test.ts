import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createLogger } from "../src/logger.ts";

const MAX_LOG_FILE_BYTES = 10 * 1024 * 1024;

let tmpDir: string;
let consoleLines: string[];
const stdoutIsTty = process.stdout.isTTY;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "steadytube-logger-"));
  consoleLines = [];
  const capture = (chunk: unknown) => {
    consoleLines.push(String(chunk));
    return true;
  };
  spyOn(process.stdout, "write").mockImplementation(capture);
  spyOn(process.stderr, "write").mockImplementation(capture);
});

afterEach(() => {
  (process.stdout as { isTTY?: boolean }).isTTY = stdoutIsTty;
  mock.restore();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

const setStdoutIsTty = (isTty: boolean) => {
  (process.stdout as { isTTY?: boolean }).isTTY = isTty;
};

describe("createLogger", () => {
  test("writes only to the log file when stdout is not a terminal", () => {
    setStdoutIsTty(false);
    const logger = createLogger({ level: "info", logDir: tmpDir });

    logger.info("started");
    logger.warn("slow upstream");

    const file = fs.readFileSync(path.join(tmpDir, "daemon.log"), "utf8");
    expect(file).toContain("[INFO] started");
    expect(file).toContain("[WARN] slow upstream");
    expect(consoleLines).toEqual([]);
  });

  test("also writes to the console when stdout is a terminal", () => {
    setStdoutIsTty(true);
    const logger = createLogger({ level: "info", logDir: tmpDir });

    logger.info("started");

    expect(fs.readFileSync(path.join(tmpDir, "daemon.log"), "utf8")).toContain("[INFO] started");
    expect(consoleLines.join("")).toContain("[INFO] started");
  });

  test("writes to the console when no log file can be opened", () => {
    setStdoutIsTty(false);
    const notADirectory = path.join(tmpDir, "file");
    fs.writeFileSync(notADirectory, "");
    const logger = createLogger({ level: "info", logDir: path.join(notADirectory, "logs") });

    logger.info("started");

    expect(consoleLines.join("")).toContain("[INFO] started");
  });

  test("writes a line to the console when the log file cannot be written after start-up", () => {
    setStdoutIsTty(false);
    const logDir = path.join(tmpDir, "logs");
    const logger = createLogger({ level: "info", logDir });
    fs.rmSync(logDir, { recursive: true, force: true });

    logger.info("after the log directory was removed");

    expect(consoleLines.join("")).toContain("[INFO] after the log directory was removed");
  });

  test("keeps logging when a console write throws", () => {
    const logger = createLogger({ level: "info" });
    spyOn(process.stdout, "write").mockImplementationOnce(() => {
      throw new Error("broken pipe");
    });

    logger.info("dropped");
    logger.warn("still running");

    expect(consoleLines).toHaveLength(1);
    expect(consoleLines[0]).toContain("[WARN] still running");
  });

  test("handles stream errors reported after console writes return", () => {
    const logger = createLogger({ level: "info" });
    logger.info("to stdout");
    logger.warn("to stderr");

    expect(() => process.stdout.emit("error", new Error("broken pipe"))).not.toThrow();
    expect(() => process.stderr.emit("error", new Error("broken pipe"))).not.toThrow();
  });

  test("rotates at 10 MiB by a size it tracks itself, after one stat", () => {
    setStdoutIsTty(false);
    const logPath = path.join(tmpDir, "daemon.log");
    // A sparse file 5 bytes short of the limit.
    fs.writeFileSync(logPath, "");
    fs.truncateSync(logPath, MAX_LOG_FILE_BYTES - 5);
    const statSync = spyOn(fs, "statSync");
    const existsSync = spyOn(fs, "existsSync");
    const logger = createLogger({ level: "info", logDir: tmpDir });

    logger.info("fills the file past the limit");
    logger.info("goes to a new file");

    expect(statSync).toHaveBeenCalledTimes(1);
    expect(existsSync).not.toHaveBeenCalled();
    expect(fs.statSync(`${logPath}.1`).size).toBeGreaterThan(MAX_LOG_FILE_BYTES);
    const current = fs.readFileSync(logPath, "utf8");
    expect(current).toContain("goes to a new file");
    expect(current).not.toContain("fills the file past the limit");
  });
});
