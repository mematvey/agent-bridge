import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import path from "node:path";
import { createSupervisor } from "../src/manager/supervisor.mjs";
import { runCommand } from "../src/cli/agent-bridge.mjs";
import { createTempDir, removeDir, sleep, waitFor } from "./helpers.mjs";

function copyNodeExecutable(destination, cached) {
  mkdirSync(path.dirname(destination), { recursive: true });
  try {
    linkSync(cached, destination);
  } catch {
    copyFileSync(cached, destination);
  }
}

function createMockCodexEnvironment() {
  const base = createTempDir("ab014-e2e-");
  const stateDir = path.join(base, "bridge-state");
  const projectDir = path.join(base, "project");
  const codexHome = path.join(base, "codex-home");
  const scriptsDir = path.join(base, "scripts");
  const packageBin = path.join(codexHome, "packages", "app-server-daemon", "current", "bin");
  const desktopDir = path.join(base, "OpenAI.Codex_ab14_mock", "app");
  const cliDir = path.join(base, "fake-cli", "node_modules", ".bin");
  for (const dir of [stateDir, projectDir, codexHome, scriptsDir, packageBin, desktopDir, cliDir]) {
    mkdirSync(dir, { recursive: true });
  }

  const cached = path.join(base, "node-copy.exe");
  copyFileSync(process.execPath, cached);
  const desktopExe = path.join(desktopDir, "ChatGPT.exe");
  const codexExe = path.join(packageBin, "codex.exe");
  copyNodeExecutable(desktopExe, cached);
  copyNodeExecutable(codexExe, cached);

  const desktopScript = path.join(scriptsDir, "desktop-hold.js");
  writeFileSync(desktopScript, "setInterval(() => {}, 1000);\n", "utf8");

  const workerScript = path.join(scriptsDir, "app-server");
  writeFileSync(
    workerScript,
    [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      "const args = process.argv.slice(2);",
      'const codexHome = process.env.CODEX_HOME || "";',
      'if (args.includes("--managed-daemon")) {',
      '  const dir = path.join(codexHome, "app-server-control");',
      "  fs.mkdirSync(dir, { recursive: true });",
      '  fs.writeFileSync(path.join(dir, "app-server-control.sock"), "");',
      "  setInterval(() => {}, 1000);",
      '} else if (args.includes("pid-update-loop")) {',
      "  setInterval(() => {}, 1000);",
      "} else {",
      "  process.exit(2);",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  const fakeCli = path.join(scriptsDir, "fake-codex-cli.mjs");
  writeFileSync(
    fakeCli,
    [
      'import { spawn } from "node:child_process";',
      'import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";',
      'import path from "node:path";',
      'import { fileURLToPath } from "node:url";',
      "const scriptsDir = path.dirname(fileURLToPath(import.meta.url));",
      'const codexHome = process.env.CODEX_HOME || "";',
      'const stateFile = path.join(codexHome, "fake-daemon-state.json");',
      'const exePath = path.join(codexHome, "packages", "app-server-daemon", "current", "bin", "codex.exe");',
      'const socketPath = path.join(codexHome, "app-server-control", "app-server-control.sock");',
      "function readState() {",
      "  try {",
      "    return JSON.parse(readFileSync(stateFile, 'utf8'));",
      "  } catch {",
      "    return {};",
      "  }",
      "}",
      "function writeState(state) { writeFileSync(stateFile, JSON.stringify(state), 'utf8'); }",
      "function alive(pid) {",
      "  if (!Number.isInteger(pid) || pid <= 0) return false;",
      "  try { process.kill(pid, 0); return true; } catch { return false; }",
      "}",
      "function spawnWorker(extraArgs) {",
      "  const child = spawn(exePath, ['app-server', ...extraArgs], {",
      "    cwd: scriptsDir,",
      "    env: { ...process.env, CODEX_HOME: codexHome },",
      "    detached: true,",
      "    stdio: 'ignore',",
      "    windowsHide: true",
      "  });",
      "  child.unref();",
      "  return child.pid;",
      "}",
      "const args = process.argv.slice(2);",
      "const joined = args.join(' ');",
      "if (joined === 'app-server daemon version') {",
      "  const state = readState();",
      "  if (alive(state.pid) && existsSync(socketPath)) {",
      "    process.stdout.write(JSON.stringify({ status: 'running', socketPath, cliVersion: '0.179.0', appServerVersion: '0.179.0', managedCodexPath: exePath }) + '\\n');",
      "    process.exit(0);",
      "  }",
      "  process.stderr.write('Error: failed to connect to ' + socketPath + '\\n');",
      "  process.exit(1);",
      "} else if (joined === 'app-server daemon start') {",
      "  const state = readState();",
      "  if (alive(state.pid) && existsSync(socketPath)) {",
      "    process.stdout.write(JSON.stringify({ status: 'started', backend: 'pid', pid: state.pid, managedCodexPath: exePath, managedCodexVersion: '0.179.0', socketPath, cliVersion: '0.179.0', appServerVersion: '0.179.0' }) + '\\n');",
      "    process.exit(0);",
      "  }",
      "  mkdirSync(path.dirname(socketPath), { recursive: true });",
      "  const pid = spawnWorker(['--listen', 'unix://', '--analytics-default-enabled', '--managed-daemon']);",
      "  const helperPid = spawnWorker(['daemon', 'pid-update-loop']);",
      "  writeState({ pid, helperPid, managedCodexPath: exePath, socketPath, startedAt: new Date().toISOString() });",
      "  process.stdout.write(JSON.stringify({ status: 'started', backend: 'pid', pid, managedCodexPath: exePath, managedCodexVersion: '0.179.0', socketPath, cliVersion: '0.179.0', appServerVersion: '0.179.0' }) + '\\n');",
      "  process.exit(0);",
      "} else if (joined === 'app-server daemon stop') {",
      "  const state = readState();",
      "  if (alive(state.pid)) {",
      "    try { process.kill(state.pid); } catch {}",
      "    const deadline = Date.now() + 1500;",
      "    while (Date.now() < deadline && alive(state.pid)) { await new Promise((r) => setTimeout(r, 20)); }",
      "  }",
      "  try { rmSync(socketPath, { force: true }); } catch {}",
      "  writeState({ ...state, pid: null, socketPath, managedCodexPath: exePath });",
      "  process.stdout.write(JSON.stringify({ status: 'stopped' }) + '\\n');",
      "  process.exit(0);",
      "} else {",
      "  process.stderr.write('unexpected fake CLI args: ' + joined + '\\n');",
      "  process.exit(1);",
      "}",
      ""
    ].join("\n"),
    "utf8"
  );

  const cliPath = path.join(cliDir, "codex.cmd");
  writeFileSync(cliPath, `@echo off\r\n"${process.execPath}" "${fakeCli}" %*\r\n`, "utf8");

  const env = {
    ...process.env,
    AGENT_BRIDGE_STATE_DIR: stateDir,
    AGENT_BRIDGE_PROJECT_DIR: projectDir,
    AGENT_BRIDGE_LOCALAPPDATA: base,
    AGENT_BRIDGE_CODEX_CLI: cliPath,
    AGENT_BRIDGE_DESKTOP_WATCH: "1",
    AGENT_BRIDGE_DESKTOP_MATCH_ROOT: base,
    AGENT_BRIDGE_WATCH_SCAN_MS: "100",
    AGENT_BRIDGE_WATCH_SNAPSHOT_MS: "1000",
    CODEX_HOME: codexHome
  };
  const fakeStateFile = path.join(codexHome, "fake-daemon-state.json");
  const socketPath = path.join(codexHome, "app-server-control", "app-server-control.sock");
  const desktops = [];
  const fixture = {
    base,
    stateDir,
    projectDir,
    codexHome,
    env,
    cliPath,
    desktopExe,
    desktopScript,
    fakeStateFile,
    socketPath,
    spawnDesktop() {
      const child = spawn(desktopExe, [desktopScript], { cwd: base, stdio: "ignore", windowsHide: true });
      child.on("error", () => {});
      desktops.push(child);
      return child;
    },
    readFakeState() {
      try {
        return JSON.parse(readFileSync(fakeStateFile, "utf8"));
      } catch {
        return {};
      }
    },
    async cleanup() {
      for (const child of desktops) {
        try {
          child.kill();
        } catch {
        }
      }

      const state = fixture.readFakeState();
      for (const pid of [state.pid, state.helperPid]) {
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid);
          } catch {
          }
        }
      }

      await sleep(200);
      try {
        rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      } catch {
        removeDir(base);
      }
    }
  };
  return fixture;
}

async function runCli(args, env, stateDir) {
  let stdout = "";
  let stderr = "";
  const result = await runCommand([...args, "--state-dir", stateDir, "--json"], {
    env,
    stdin: { isTTY: false },
    stdout: { write: (chunk) => (stdout += chunk) },
    stderr: { write: (chunk) => (stderr += chunk) },
    interactive: false
  });
  let json = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = null;
  }

  return { result, json, stdout, stderr };
}

test("AB-014 isolated E2E (mock Desktop + mock daemon/CLI): auto lifecycle, group close, override, helper cleanup, standalone CLI", async () => {
  const fixture = createMockCodexEnvironment();
  const options = {
    watchDesktop: true,
    watchScanIntervalMs: 100,
    watchSnapshotIntervalMs: 1000,
    watchMatchRoot: fixture.base,
    watcherRestartDelayMs: 150,
    daemonOptions: {
      pollMs: 50,
      readyTimeoutMs: 5000,
      stopReadyTimeoutMs: 5000,
      versionTimeoutMs: 5000,
      startTimeoutMs: 8000,
      stopTimeoutMs: 8000,
      retryBaseMs: 200,
      retryMaxMs: 500,
      lockTimeoutMs: 4000
    }
  };
  let supervisor = createSupervisor({
    stateDir: fixture.stateDir,
    projectDir: fixture.projectDir,
    services: [],
    checkPorts: false,
    env: fixture.env,
    ...options
  });
  try {
    const desktop0 = fixture.spawnDesktop();
    await supervisor.start();
    await waitFor(
      () => {
        const status = supervisor.status().daemon;
        return status?.watcher?.state === "running" && status?.desktop?.open === true && status?.status === "running" && status?.owner === "auto";
      },
      { timeout: 15000, interval: 100 }
    );
    const initialState = fixture.readFakeState();
    assert.ok(Number.isInteger(initialState.pid));
    assert.equal(existsSync(fixture.socketPath), true);

    const statusCli = await runCli(
      ["status"],
      { ...fixture.env, AGENT_BRIDGE_PORT: "1", AGENT_BRIDGE_PAPERCLIP_PORT: "2" },
      fixture.stateDir
    );
    assert.equal(statusCli.result.code, 0, statusCli.stdout + statusCli.stderr);
    assert.equal(statusCli.json.daemon.status, "running");
    assert.equal(statusCli.json.daemon.owner, "auto");
    assert.equal(statusCli.json.daemon.watcher.state, "running");
    assert.equal(statusCli.json.supervisor.owned, true);

    try {
      desktop0.kill();
    } catch {
    }
    await waitFor(() => supervisor.status().daemon.status === "stopped" && supervisor.status().daemon.owner === null, {
      timeout: 10000,
      interval: 100
    });
    await waitFor(
      () => {
        try {
          process.kill(initialState.pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );
    await waitFor(
      () => {
        try {
          process.kill(initialState.helperPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );

    const desktop1 = fixture.spawnDesktop();
    await waitFor(
      () => supervisor.status().daemon?.status === "running" && supervisor.status().daemon?.owner === "auto",
      {
        timeout: 15000,
        interval: 100
      }
    );
    const firstState = fixture.readFakeState();
    assert.ok(Number.isInteger(firstState.pid));
    assert.ok(Number.isInteger(firstState.helperPid));
    assert.equal(existsSync(fixture.socketPath), true);
    const firstDaemonPid = firstState.pid;
    const firstHelperPid = firstState.helperPid;

    const desktop2 = fixture.spawnDesktop();
    await sleep(700);
    try {
      desktop1.kill();
    } catch {
    }
    await sleep(500);
    assert.equal(supervisor.status().daemon.status, "running", "desktop group still open with second process");
    assert.equal(supervisor.status().daemon.owner, "auto");
    assert.equal(existsSync(fixture.socketPath), true);

    try {
      desktop2.kill();
    } catch {
    }
    await waitFor(() => supervisor.status().daemon.status === "stopped" && supervisor.status().daemon.owner === null, {
      timeout: 10000,
      interval: 100
    });
    await waitFor(
      () => {
        try {
          process.kill(firstDaemonPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );
    await waitFor(
      () => {
        try {
          process.kill(firstHelperPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );
    assert.equal(existsSync(fixture.socketPath), false);

    const desktop3 = fixture.spawnDesktop();
    await waitFor(
      () => {
        const status = supervisor.status().daemon;
        return status?.status === "running" && status?.owner === "auto" && status?.pid && status.pid !== firstDaemonPid;
      },
      { timeout: 15000, interval: 100 }
    );

    const stoppedViaCli = await runCli(["daemon", "stop"], fixture.env, fixture.stateDir);
    assert.equal(stoppedViaCli.result.code, 0, stoppedViaCli.stdout + stoppedViaCli.stderr);
    assert.equal(stoppedViaCli.json.ok, true);
    assert.equal(stoppedViaCli.json.viaSupervisor, true);
    assert.equal(stoppedViaCli.json.manualOverride, "stop");
    await sleep(700);
    assert.equal(supervisor.status().daemon.status, "stopped", "manual stop override suppresses auto restart");
    assert.equal(supervisor.status().daemon.manualOverride, "stop");
    assert.equal(fixture.readFakeState().pid, null);

    const startedViaCli = await runCli(["daemon", "start"], fixture.env, fixture.stateDir);
    assert.equal(startedViaCli.result.code, 0, startedViaCli.stdout + startedViaCli.stderr);
    assert.equal(startedViaCli.json.ok, true);
    assert.equal(startedViaCli.json.viaSupervisor, true);
    assert.equal(startedViaCli.json.manualOverride, null);
    assert.equal(startedViaCli.json.status, "running");
    // Desktop is open: an explicit start follows Desktop closure (owner=auto).
    assert.equal(startedViaCli.json.owner, "auto");
    assert.ok(Number.isInteger(fixture.readFakeState().helperPid));

    const stoppedAgain = await runCli(["daemon", "stop"], fixture.env, fixture.stateDir);
    assert.equal(stoppedAgain.result.code, 0, stoppedAgain.stdout + stoppedAgain.stderr);
    assert.equal(stoppedAgain.json.ok, true);
    assert.equal(stoppedAgain.json.manualOverride, "stop");
    await sleep(600);
    assert.equal(supervisor.status().daemon.status, "stopped");

    try {
      desktop3.kill();
    } catch {
    }
    await waitFor(() => supervisor.status().daemon.desktop?.open === false, { timeout: 5000, interval: 100 });
    const desktop4 = fixture.spawnDesktop();
    await waitFor(
      () => {
        const status = supervisor.status().daemon;
        return status?.status === "running" && status?.owner === "auto" && status?.manualOverride === null;
      },
      { timeout: 15000, interval: 100 }
    );
    const reopenState = fixture.readFakeState();
    try {
      desktop4.kill();
    } catch {
    }
    await waitFor(() => supervisor.status().daemon.status === "stopped", { timeout: 10000, interval: 100 });
    await waitFor(
      () => {
        try {
          process.kill(reopenState.pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );
    await waitFor(
      () => {
        try {
          process.kill(reopenState.helperPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );

    const manualClosed = await runCli(["daemon", "start"], fixture.env, fixture.stateDir);
    assert.equal(manualClosed.result.code, 0, manualClosed.stdout + manualClosed.stderr);
    assert.equal(manualClosed.json.status, "running");
    assert.equal(manualClosed.json.owner, "manual");

    const manualState = fixture.readFakeState();
    const watcherPid = supervisor.status().watcher?.pid ?? supervisor.status().daemon?.watcher?.pid ?? null;

    await supervisor.stop("e2e-stop");
    await waitFor(
      () => {
        try {
          process.kill(manualState.pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );
    await waitFor(
      () => {
        try {
          process.kill(manualState.helperPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );
    if (Number.isInteger(watcherPid) && watcherPid > 0) {
      await waitFor(
        () => {
          try {
            process.kill(watcherPid, 0);
            return false;
          } catch {
            return true;
          }
        },
        { timeout: 3000, interval: 50 }
      );
    }
    assert.equal(existsSync(path.join(fixture.stateDir, "supervisor.pid")), false);
    assert.equal(existsSync(path.join(fixture.stateDir, "supervisor.control.json")), false);

    const standaloneStatus = await runCli(["daemon", "status"], fixture.env, fixture.stateDir);
    assert.equal(standaloneStatus.result.code, 0, standaloneStatus.stdout + standaloneStatus.stderr);
    assert.equal(standaloneStatus.json.viaSupervisor, false);
    assert.equal(standaloneStatus.json.status, "stopped");

    const standaloneStart = await runCli(["daemon", "start"], fixture.env, fixture.stateDir);
    assert.equal(standaloneStart.result.code, 0, standaloneStart.stdout + standaloneStart.stderr);
    assert.equal(standaloneStart.json.viaSupervisor, false);
    assert.equal(standaloneStart.json.ok, true);
    assert.equal(standaloneStart.json.status, "running");
    assert.equal(standaloneStart.json.owner, "manual");
    const standaloneState = fixture.readFakeState();
    assert.ok(Number.isInteger(standaloneState.pid));
    assert.equal(existsSync(fixture.socketPath), true);
    assert.equal(existsSync(path.join(fixture.stateDir, "supervisor.pid")), false);
    assert.equal(existsSync(path.join(fixture.stateDir, "supervisor.control.json")), false);

    const standaloneStop = await runCli(["daemon", "stop"], fixture.env, fixture.stateDir);
    assert.equal(standaloneStop.result.code, 0, standaloneStop.stdout + standaloneStop.stderr);
    assert.equal(standaloneStop.json.viaSupervisor, false);
    assert.equal(standaloneStop.json.ok, true);
    assert.equal(standaloneStop.json.stopped, true);
    await waitFor(
      () => {
        try {
          process.kill(standaloneState.pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );
    await waitFor(
      () => {
        try {
          process.kill(standaloneState.helperPid, 0);
          return false;
        } catch {
          return true;
        }
      },
      { timeout: 5000, interval: 50 }
    );
    assert.equal(existsSync(fixture.socketPath), false);
    assert.equal(existsSync(path.join(fixture.stateDir, "supervisor.pid")), false);
  } finally {
    await supervisor.stop("e2e-cleanup").catch(() => {});
    await fixture.cleanup();
    removeDir(fixture.base);
  }
});
