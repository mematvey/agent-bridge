import { spawn as nodeSpawn } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";

export function readPidFile(file) {
  if (!existsSync(file)) return null;

  try {
    const value = JSON.parse(readFileSync(file, "utf8"));
    return Number.isInteger(value?.pid) && value.pid > 0 ? value : null;
  } catch {
    return null;
  }
}

export function writePidFile(file, record) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
}

export function removePidFile(file) {
  try {
    unlinkSync(file);
  } catch {
  }
}

export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;

  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

export function createHiddenSpawner(options = {}) {
  const spawnImpl = options.spawn ?? nodeSpawn;
  const logsDir = options.logsDir;

  return function spawnHidden(command, args, spawnOptions = {}) {
    if (logsDir) mkdirSync(logsDir, { recursive: true, mode: 0o700 });
    let outFd = "ignore";
    let outFile = null;
    if (logsDir) {
      outFile = path.join(logsDir, `${spawnOptions.logName ?? "child"}.log`);
      outFd = openSync(outFile, "a", 0o600);
    }

    try {
      return spawnImpl(command, args, {
        shell: false,
        windowsHide: true,
        stdio: ["ignore", outFd, outFd],
        ...spawnOptions
      });
    } finally {
      if (typeof outFd === "number") {
        try {
          closeSync(outFd);
        } catch {
        }
      }
    }
  };
}

export function logLine(file, message) {
  const dir = path.dirname(file);

  mkdirSync(dir, { recursive: true, mode: 0o700 });
  appendFileSync(file, `[${new Date().toISOString()}] ${message}\n`, "utf8");
}
