import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { copyFileSync, existsSync, linkSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTempDir, removeDir, sleep, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WATCHER = path.join(ROOT, "src", "manager", "desktop-watcher.mjs");

function createFakeDesktopFixture() {
  const base = createTempDir("ab014-watch-");
  const appDir = path.join(base, "OpenAI.Codex_ab14_test", "app");
  mkdirSync(appDir, { recursive: true });
  const exe = path.join(appDir, "ChatGPT.exe");
  const cached = path.join(base, "node-copy.exe");
  copyFileSync(process.execPath, cached);

  try {
    linkSync(cached, exe);
  } catch {
    copyFileSync(cached, exe);
  }

  const hold = path.join(base, "hold.js");
  writeFileSync(hold, "setInterval(() => {}, 1000);\n", "utf8");

  const children = [];
  const spawnDesktop = () => {
    const child = spawn(exe, [hold], { cwd: base, stdio: "ignore", windowsHide: true });
    child.on("error", () => {});
    children.push(child);
    return child;
  };
  const cleanup = async () => {
    for (const child of children) {
      try {
        child.kill();
      } catch {
      }
    }
    await sleep(150);
    removeDir(base);
  };

  return { base, exe, hold, spawnDesktop, children, cleanup };
}

function startWatcher(base, options = {}) {
  const child = spawn(
    process.execPath,
    [
      WATCHER,
      "--parent-pid",
      String(options.parentPid ?? process.pid),
      "--scan-interval-ms",
      String(options.scanIntervalMs ?? 80),
      "--snapshot-interval-ms",
      String(options.snapshotIntervalMs ?? 1000),
      "--match-root",
      base
    ],
    { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }
  );
  const events = [];
  let buffer = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;

    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;

      try {
        events.push(JSON.parse(line));
      } catch {
      }
    }
  });
  child.stderr.on("data", (chunk) => (stderr += chunk));

  const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));

  return { child, events, exited, stderr: () => stderr };
}

test("AB-014 watcher: tracks the whole OpenAI.Codex ChatGPT.exe group, ignores other ChatGPT, detects Task Manager kill and reopen", async () => {
  const fixture = createFakeDesktopFixture();
  const first = fixture.spawnDesktop();
  const second = fixture.spawnDesktop();
  const otherDir = path.join(fixture.base, "OtherChatGPT", "app");
  mkdirSync(otherDir, { recursive: true });
  const otherExe = path.join(otherDir, "ChatGPT.exe");
  try {
    linkSync(path.join(fixture.base, "node-copy.exe"), otherExe);
  } catch {
    copyFileSync(path.join(fixture.base, "node-copy.exe"), otherExe);
  }
  const other = spawn(otherExe, [fixture.hold], { cwd: fixture.base, stdio: "ignore", windowsHide: true });
  const watcher = startWatcher(fixture.base, { snapshotIntervalMs: 1000 });

  try {
    await waitFor(
      () =>
        watcher.events.some(
          (event) =>
            event.type === "snapshot" &&
            event.open === true &&
            Array.isArray(event.pids) &&
            event.pids.includes(first.pid) &&
            event.pids.includes(second.pid) &&
            !event.pids.includes(other.pid)
        ),
      { timeout: 5000, interval: 50 }
    );

    process.kill(first.pid);
    await waitFor(
      () => watcher.events.some((event) => event.type === "process-stop" && event.kind === "desktop" && event.pid === first.pid),
      {
        timeout: 3000,
        interval: 50
      }
    );
    await sleep(300);

    const closedWhileOneAlive = watcher.events.some((event) => event.type === "desktop-closed");
    assert.equal(closedWhileOneAlive, false, "desktop stays open while any group process is alive");

    process.kill(second.pid);
    await waitFor(() => watcher.events.some((event) => event.type === "desktop-closed"), { timeout: 3000, interval: 50 });

    const reopened = fixture.spawnDesktop();
    await waitFor(
      () => watcher.events.some((event) => event.type === "desktop-open" && Array.isArray(event.pids) && event.pids.includes(reopened.pid)),
      { timeout: 3000, interval: 50 }
    );
    process.kill(reopened.pid);
    await waitFor(
      () => watcher.events.filter((event) => event.type === "desktop-closed").length >= 2,
      { timeout: 3000, interval: 50 }
    );
    try {
      other.kill();
    } catch {
    }
    assert.equal(existsSync(fixture.exe), true);
  } finally {
    try {
      watcher.child.stdin.end();
    } catch {
    }
    try {
      watcher.child.kill();
    } catch {
    }
    await Promise.race([watcher.exited, sleep(1000)]);

    try {
      other.kill();
    } catch {
    }

    await fixture.cleanup();
  }
});

test("AB-014 watcher: exits when supervisor-side pipe closes and leaves no watcher process behind", async () => {
  const fixture = createFakeDesktopFixture();
  const watcher = startWatcher(fixture.base, { scanIntervalMs: 100 });
  try {
    await waitFor(() => watcher.events.some((event) => event.type === "snapshot"), { timeout: 5000, interval: 50 });

    const pid = watcher.child.pid;
    watcher.child.stdin.end();

    const result = await Promise.race([watcher.exited, sleep(3000).then(() => null)]);
    assert.ok(result, "watcher must exit after parent closes stdin");
    assert.equal(result.code, 0);

    await waitFor(
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 2000, interval: 50 }
    );
  } finally {
    try {
      watcher.child.kill();
    } catch {
    }
    await fixture.cleanup();
  }
});
