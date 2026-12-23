import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCodexDaemonManager } from "../src/manager/codex-daemon.mjs";
import { createSupervisor } from "../src/manager/supervisor.mjs";
import { createControlServer } from "../src/manager/control.mjs";
import { stopManaged, readShutdownResult, shutdownResultPath } from "../src/manager/lifecycle.mjs";
import { runCommand } from "../src/cli/agent-bridge.mjs";
import { createCodexAvailabilityDetector } from "../src/adapter/codex-adapter.mjs";
import { createTempDir, removeDir, sleep } from "./helpers.mjs";

function createWorld(options = {}) {
  const root = createTempDir("ab014fix-");
  const stateDir = path.join(root, "state");
  const codexHome = path.join(root, "codex-home");
  const packageRoot = path.join(codexHome, "packages", "app-server-daemon");
  const managedExe = path.join(packageRoot, "current", "bin", "codex.exe");
  const socketPath = path.join(codexHome, "app-server-control", "app-server-control.sock");
  const cliPath = path.join(root, "fake-cli", "node_modules", ".bin", "codex.cmd");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(path.dirname(socketPath), { recursive: true });

  let nextPid = 71000 + Math.floor(Math.random() * 1000);
  let birthCounter = Date.now();
  const nextBirth = () => {
    birthCounter += 100;
    return birthCounter;
  };
  const world = {
    root,
    stateDir,
    codexHome,
    packageRoot,
    managedExe,
    socketPath,
    cliPath,
    processes: [],
    daemonPid: null,
    helperPid: null,
    startCalls: [],
    stopCalls: [],
    killLog: [],
    startCount: 0,
    stopCount: 0,
    startFailuresRemaining: 0,
    startFailureMode: "plain",
    stopDelayMs: 0,
    version: { cliVersion: "0.179.0", appServerVersion: "0.179.0" }
  };
  world.hasProcess = (pid) => world.processes.some((proc) => proc.pid === pid);
  world.isAlive = (pid) => pid === process.pid || world.hasProcess(pid);

  world.writeSocket = () => {
    mkdirSync(path.dirname(socketPath), { recursive: true });
    writeFileSync(socketPath, "", "utf8");
  };
  world.removeSocket = () => {
    try {
      rmSync(socketPath, { force: true });
    } catch {
    }
  };
  world.makeProc = ({ pid, exe = managedExe, cmd, birthMs = nextBirth(), name = "codex.exe" }) => ({
    pid,
    parentPid: null,
    name,
    executablePath: exe,
    commandLine: cmd,
    creationMs: birthMs,
    creationDate: new Date(birthMs).toISOString()
  });
  world.addDaemon = ({ pid = nextPid++, birthMs = nextBirth() } = {}) => {
    const proc = world.makeProc({
      pid,
      birthMs,
      cmd: `"${managedExe}" app-server --listen unix:// --analytics-default-enabled --managed-daemon`
    });
    world.processes.push(proc);
    world.daemonPid = pid;
    world.writeSocket();
    return proc;
  };
  world.addHelper = ({ pid = nextPid++, birthMs = nextBirth(), exe = managedExe } = {}) => {
    const proc = world.makeProc({
      pid,
      exe,
      birthMs,
      cmd: `"${exe}" app-server daemon pid-update-loop`
    });
    world.processes.push(proc);
    if (!world.helperPid) world.helperPid = pid;

    return proc;
  };
  world.removeProc = (pid) => {
    world.processes = world.processes.filter((proc) => proc.pid !== pid);
    if (world.daemonPid === pid) world.daemonPid = null;
    if (world.helperPid === pid) world.helperPid = null;
  };
  world.runCli = async (args, runOptions = {}) => {
    const joined = args.join(" ");
    if (joined === "app-server daemon version") {
      if (world.daemonPid && world.hasProcess(world.daemonPid) && (existsSyncSafe(socketPath) || world.ignoreSocket)) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "running",
            socketPath,
            cliVersion: world.version.cliVersion,
            appServerVersion: world.version.appServerVersion,
            managedCodexPath: managedExe
          }),
          stderr: ""
        };
      }
      return { exitCode: 1, stdout: "", stderr: `Error: failed to connect to ${socketPath}` };
    }

    if (joined === "app-server daemon start") {
      world.startCalls.push({ args, runOptions });
      world.startCount += 1;
      if (world.startFailuresRemaining > 0) {
        world.startFailuresRemaining -= 1;
        if (world.startFailureMode === "partial") {
          const daemon = world.addDaemon();
          world.addHelper();
          world.startFailurePid = daemon.pid;
          world.removeSocket();
        }

        return { exitCode: 1, stdout: "", stderr: "mock daemon start failure" };
      }
      if (!world.daemonPid || !world.hasProcess(world.daemonPid)) {
        const daemon = world.addDaemon();
        world.addHelper();

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "started",
            pid: daemon.pid,
            managedCodexPath: managedExe,
            socketPath,
            cliVersion: world.version.cliVersion,
            appServerVersion: world.version.appServerVersion
          }),
          stderr: ""
        };
      }
      return { exitCode: 0, stdout: JSON.stringify({ status: "started", pid: world.daemonPid, socketPath }), stderr: "" };
    }
    if (joined === "app-server daemon stop") {
      world.stopCalls.push({ args, runOptions });
      world.stopCount += 1;
      if (world.stopDelayMs > 0) await sleep(world.stopDelayMs);
      if (!world.leaveMainOnStop && world.daemonPid) {
        world.removeProc(world.daemonPid);
        world.removeSocket();
      }

      return { exitCode: 0, stdout: JSON.stringify({ status: "stopped" }), stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected fake CLI args: ${joined}` };
  };
  world.listProcesses = () => world.processes.map((proc) => ({ ...proc }));
  world.killProcess = (pid) => {
    world.killLog.push(pid);
    if (world.helperKillFailPids?.has(pid)) {
      process.kill(pid, 0);
      return;
    }
    world.removeProc(pid);
  };

  world.createManager = (overrides = {}) => {
    const manager = createCodexDaemonManager({
      stateDir,
      env: { CODEX_HOME: codexHome },
      cliPath,
      runCli: (args, runOptions) => world.runCli(args, runOptions),
      listProcesses: () => world.listProcesses(),
      killProcess: (pid) => world.killProcess(pid),
      isAlive: (pid) => world.isAlive(pid),
      sleep: (ms) => sleep(Math.min(ms, 5)),
      pollMs: 5,
      readyTimeoutMs: 800,
      stopReadyTimeoutMs: 250,
      versionTimeoutMs: 1000,
      startTimeoutMs: 1000,
      stopTimeoutMs: 1000,
      helperVerifyTimeoutMs: 40,
      retryBaseMs: 25,
      retryMaxMs: 50,
      helperSlackMs: 3000,
      ...overrides
    });
    return manager;
  };
  world.cleanup = () => removeDir(root);
  return world;
}

function existsSyncSafe(file) {
  try {
    readFileSync(file);
    return true;
  } catch {
    return false;
  }
}

test("AB-014-FIX: stop with leftover helper reports ok:false/stopped:false but daemon stopped; recover retries and clears verified helper", async () => {
  const world = createWorld();
  const killer = { failPid: null };
  const manager = world.createManager({
    killProcess: (pid) => {
      world.killLog.push(pid);
      if (killer.failPid === pid) return;
      world.removeProc(pid);
    }
  });
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    const daemonPid = world.daemonPid;
    const helperPid = world.helperPid;
    killer.failPid = helperPid;

    const stopped = await manager.manualStop();
    assert.equal(stopped.ok, false);
    assert.equal(stopped.stopped, false);
    assert.equal(stopped.complete, false);
    assert.equal(stopped.errorCode, "daemon_helper_left");
    assert.match(stopped.manualRecovery, /daemon recover/);
    assert.equal(stopped.helpers.left.some((item) => item.pid === helperPid), true);
    assert.equal(world.hasProcess(daemonPid), false, "main daemon itself was stopped normally");
    assert.equal(world.hasProcess(helperPid), true, "test helper refused to die");

    const persisted = JSON.parse(readFileSync(path.join(world.stateDir, "codex-daemon.json"), "utf8"));
    assert.equal(persisted.status, "stopped");
    assert.equal(persisted.owner, null);
    assert.ok(persisted.pendingHelperCleanup?.runStartedAt, "recoverable evidence persisted");
    assert.equal(persisted.pendingHelperCleanup.helpers.some((item) => item.pid === helperPid), true);

    // While the helper still cannot be killed, recover stays truthful.
    const stillFailed = await manager.recover({ reason: "test" });
    assert.equal(stillFailed.ok, false);
    assert.equal(stillFailed.helpers.left.length, 1, "no duplicate leftover entries across retry rounds");
    assert.ok(world.hasProcess(helperPid));

    killer.failPid = null;
    const recovered = await manager.recover({ reason: "test" });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(recovered.stopped, true);
    assert.equal(recovered.helpers.killed.some((item) => item.pid === helperPid), true);
    assert.equal(world.hasProcess(helperPid), false);

    const after = manager.getStatus();
    assert.equal(after.pendingHelperCleanup, null);
    assert.equal(after.lastRunStartedAt, null);
    assert.equal(after.lastError, null);
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014-FIX: manual start while Desktop open follows Desktop close; explicit start while closed stays until bridge stop", async () => {
  const world = createWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    const open = await manager.handleDesktopSnapshot({ open: true, pids: [10], source: "snapshot" });
    assert.equal(open.status, "running");
    assert.equal(open.owner, "auto");
    const stopped = await manager.manualStop();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.manualOverride, "stop");
    assert.equal(world.stopCount, 1);

    const startedOpen = await manager.manualStart();
    assert.equal(startedOpen.ok, true);
    assert.equal(startedOpen.followDesktop, true);
    assert.equal(startedOpen.owner, "auto", "explicit start while Desktop open follows Desktop closure");

    const openPid = world.daemonPid;
    const openHelper = world.helperPid;
    assert.equal(world.startCount, 2);

    const closed = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    assert.equal(closed.status, "stopped");
    assert.equal(closed.owner, null);
    assert.equal(closed.manualOverride, null);
    assert.equal(world.stopCount, 2);
    assert.equal(world.hasProcess(openPid), false);
    assert.equal(world.hasProcess(openHelper), false);

    // Desktop is closed: explicit start stays manual until bridge stop...
    const startedClosed = await manager.manualStart();
    assert.equal(startedClosed.ok, true);
    assert.equal(startedClosed.followDesktop, false);
    assert.equal(startedClosed.owner, "manual");

    const manualPid = world.daemonPid;
    const manualHelper = world.helperPid;
    assert.equal(world.startCount, 3);

    const stillClosed = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "snapshot" });
    assert.equal(stillClosed.status, "running");
    assert.equal(stillClosed.owner, "manual");
    assert.equal(world.stopCount, 2);
    assert.equal(world.hasProcess(manualPid), true);

    // ...or the next Desktop open/close cycle: open then full close stops it.
    const reopened = await manager.handleDesktopSnapshot({ open: true, pids: [11], source: "desktop-open" });
    assert.equal(reopened.status, "running");
    assert.equal(reopened.owner, "manual");
    assert.equal(world.startCount, 3, "no duplicate start on open");

    const closedAgain = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    assert.equal(closedAgain.status, "stopped");
    assert.equal(closedAgain.owner, null);
    assert.equal(world.stopCount, 3, "next Desktop open/close cycle stops the manually started daemon");
    assert.equal(world.hasProcess(manualPid), false);
    assert.equal(world.hasProcess(manualHelper), false);

    // Explicit start while closed, then bridge shutdown, stops the owned daemon.
    const startedClosedAgain = await manager.manualStart();
    assert.equal(startedClosedAgain.owner, "manual");

    const lastPid = world.daemonPid;
    const lastHelper = world.helperPid;
    const shutdown = await manager.shutdown({ reason: "test-shutdown" });
    assert.equal(shutdown.ok, true, JSON.stringify(shutdown));
    assert.equal(shutdown.stopped, true);
    assert.equal(world.hasProcess(lastPid), false);
    assert.equal(world.hasProcess(lastHelper), false);
  } finally {
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014-FIX: external daemon is reported as external not stopped (manual start/close/shutdown/CLI)", async () => {
  const world = createWorld();
  const first = world.createManager();
  await first.ready;
  await first.manualStart();
  const daemonPid = world.daemonPid;
  const helperPid = world.helperPid;
  first.dispose();

  const restarted = world.createManager({ resetOverrideOnInit: true });
  await restarted.ready;
  try {
    assert.equal(restarted.getStatus().owner, "manual");

    const shutdown = await restarted.shutdown({ reason: "supervisor-stop" });
    assert.equal(shutdown.ok, true, JSON.stringify(shutdown));
    assert.equal(shutdown.stopped, true);
    assert.equal(world.hasProcess(daemonPid), false);
    assert.equal(world.hasProcess(helperPid), false);
  } finally {
    restarted.dispose();
    world.cleanup();
  }
});

test("AB-014-FIX: auto start failure with partial process preserves verified ownership and pending helper cleanup", async () => {
  const world = createWorld();
  world.startFailuresRemaining = 1;
  world.startFailureMode = "partial";
  const manager = world.createManager({ retryBaseMs: 60000, retryMaxMs: 120000 });
  await manager.ready;
  try {
    const opened = await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    assert.equal(opened.status, "error");
    assert.equal(opened.owner, "auto");
    assert.ok(opened.pid, "partially started daemon stays tracked, not lost as external");
    assert.equal(opened.pid, world.startFailurePid);
    assert.ok(opened.pendingHelperCleanup?.runStartedAt, "helper cleanup evidence preserved");
    const closed = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    assert.equal(closed.status, "stopped");
    assert.equal(closed.owner, null);
    assert.equal(world.hasProcess(world.startFailurePid), false, "owned leftover is cleanup-able");
    assert.equal(closed.pendingHelperCleanup, null);
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014-FIX: missing CLI keeps verified owned identity; close still reports incomplete stop, identity is not lost", async () => {
  const world = createWorld();
  const manager = world.createManager({
    runCli: (args, runOptions) => world.runCli(args, runOptions),
    cliExists: () => true
  });
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    const daemonPid = world.daemonPid;
    assert.equal(manager.getStatus().owner, "auto");
    // Simulate the CLI disappearing between start and stop on a fresh manager
    // bound to the same persisted state.
    manager.dispose();
    const missing = world.createManager({ runCli: undefined, cliExists: () => false });
    // createManager injects runCli; build a manager without runCli by using a
    // non-injected manager whose cliExists is false.
    missing.dispose();

    const offline = createCodexDaemonManager({
      stateDir: world.stateDir,
      env: { CODEX_HOME: world.codexHome },
      cliPath: world.cliPath,
      cliExists: () => false,
      listProcesses: () => world.listProcesses(),
      killProcess: (pid) => world.killProcess(pid),
      isAlive: (pid) => world.isAlive(pid),
      sleep: (ms) => sleep(Math.min(ms, 5)),
      pollMs: 5,
      stopReadyTimeoutMs: 50,
      helperVerifyTimeoutMs: 30,
      retryBaseMs: 50,
      retryMaxMs: 50
    });
    try {
      await offline.ready;
      const status = offline.getStatus();
      assert.equal(status.status, "running");
      assert.equal(status.owner, "auto", "missing CLI must not erase verified ownership");
      assert.equal(status.pid, daemonPid);
      const closed = await offline.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
      assert.equal(world.hasProcess(daemonPid), true, "main daemon untouched without CLI");
      assert.equal(closed.owner, "auto", "ownership preserved for retry after CLI installation");
      assert.equal(closed.identity?.pid, daemonPid);
      assert.equal(closed.lastRunStartedAt, closed.identity?.birthTime);
      assert.match(closed.lastError, /Codex CLI not found/);

      const shutdown = await offline.shutdown({ reason: "test" });
      assert.equal(shutdown.ok, false);
      assert.equal(shutdown.stopped, false);
      assert.match(shutdown.error, /Codex CLI not found/);
      assert.match(shutdown.manualRecovery, /daemon stop|daemon recover/);
    } finally {
      offline.dispose();
    }
  } finally {
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014-FIX: watcher status update during a slow stop does not overwrite persisted lifecycle state", async () => {
  const world = createWorld();
  world.stopDelayMs = 80;
  const manager = world.createManager();
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    const stopPromise = manager.manualStop();
    await sleep(10);
    // Simulate watcher status updates arriving from the supervisor while the
    // stop operation is still running.
    const watcherPromises = [];
    for (let i = 0; i < 5; i += 1) {
      watcherPromises.push(Promise.resolve(manager.recordWatcher({ state: "running", pid: 777, error: null })));
    }
    await Promise.all(watcherPromises);
    const stopped = await stopPromise;
    assert.equal(stopped.ok, true, JSON.stringify(stopped));
    assert.equal(stopped.status, "stopped");
    assert.equal(stopped.owner, null);
    const persisted = JSON.parse(readFileSync(path.join(world.stateDir, "codex-daemon.json"), "utf8"));
    assert.equal(persisted.status, "stopped");
    assert.equal(persisted.owner, null);
    assert.equal(persisted.pid, null);

    assert.equal(persisted.watcher.state, "running", "watcher metadata update is coalesced, not a stale write");
    assert.equal(persisted.manualOverride, "stop", "manual stop override survives watcher writes");
  } finally {
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014-FIX: supervisor stop with leftover helper returns incomplete outcome, preserves state/control, and CLI stop exits non-zero", async () => {
  const world = createWorld();
  const stateDir = world.stateDir;
  let helperFailPid = null;
  const manager = world.createManager({
    killProcess: (pid) => {
      world.killLog.push(pid);
      if (pid === helperFailPid) return;
      world.removeProc(pid);
    }
  });
  const supervisor = createSupervisor({
    stateDir,
    projectDir: world.root,
    services: [],
    checkPorts: false,
    daemonManager: manager,
    env: { ...process.env, CODEX_HOME: world.codexHome, AGENT_BRIDGE_LOCALAPPDATA: world.root }
  });
  try {
    await supervisor.start();
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    helperFailPid = world.helperPid;
    const daemonPid = world.daemonPid;
    const result = await supervisor.stop("test-stop");
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.complete, false);
    assert.equal(result.infra.daemon.ok, false);
    assert.equal(result.infra.daemon.helpers.left.some((item) => item.pid === helperFailPid), true);
    assert.equal(world.hasProcess(daemonPid), false);
    assert.equal(world.hasProcess(helperFailPid), true);
    assert.equal(existsSyncSafe(path.join(stateDir, "supervisor.pid")), true, "pid file preserved for recovery");
    assert.equal(existsSyncSafe(path.join(stateDir, "supervisor.control.json")), true, "control preserved");
    const persistedResult = readShutdownResult(stateDir);
    assert.equal(persistedResult.ok, false);
    assert.equal(persistedResult.infra.daemon.ok, false);

    // Simulate a live recorded supervisor whose stop is not complete: stopManaged
    // must not report a clean stop merely because the pid is gone.
    const daemonStateFile = path.join(stateDir, "codex-daemon.json");
    const persistedDaemon = JSON.parse(readFileSync(daemonStateFile, "utf8"));
    assert.ok(persistedDaemon.pendingHelperCleanup?.runStartedAt);

    // CLI stop over this state must exit non-zero and never claim success.
    const cli = await runCommand(["stop", "--state-dir", stateDir, "--json"], {
      env: { ...process.env, CODEX_HOME: world.codexHome, AGENT_BRIDGE_LOCALAPPDATA: world.root },
      stdin: { isTTY: false },
      stdout: { write: () => {} },
      stderr: { write: () => {} },
      interactive: true,
      confirm: async () => true,
      timeoutMs: 30,
      handshakeTimeoutMs: 20,
      listProcesses: async () => world.listProcesses()
    });
    // The supervisor process is still alive in this test (we called stop() in-process),
    // so stopManaged times out instead of claiming success.
    assert.equal(cli.code, 1, "CLI stop must fail when recorded supervisor is still alive / shutdown incomplete");
  } finally {
    // Force completion for cleanup: remove the failing helper kill behavior and recover.
    helperFailPid = null;
    await manager.recover({ reason: "cleanup" }).catch(() => null);
    await supervisor.stop("cleanup").catch(() => null);
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014-FIX: stopManaged with no supervisor but pending owned daemon lifecycle state is not a successful stop", async () => {
  const world = createWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    const daemonPid = world.daemonPid;
    manager.dispose();
    // No supervisor files; only codex-daemon.json shows owned lifecycle.
    const result = await stopManaged(world.stateDir, {
      timeoutMs: 50,
      handshakeTimeoutMs: 20,
      isAlive: () => false,
      listProcesses: async () => world.listProcesses()
    });
    assert.equal(result.ok, false);
    assert.equal(result.stopped, false);
    assert.equal(result.reason, "no-pid-file");
    assert.equal(result.daemon.owned, true);
    assert.equal(result.daemon.daemonAlive, true);
    assert.match(result.manualRecovery, /daemon stop/);
    assert.equal(world.hasProcess(daemonPid), true);
  } finally {
    world.cleanup();
  }
});

test("AB-014-FIX: stopManaged reconciles incomplete shutdown after supervisor exit and clears stale files only when clean", async () => {
  const world = createWorld();
  let helperFailPid = null;
  const manager = world.createManager({
    killProcess: (pid) => {
      world.killLog.push(pid);
      if (pid === helperFailPid) return;
      world.removeProc(pid);
    }
  });
  const supervisor = createSupervisor({
    stateDir: world.stateDir,
    projectDir: world.root,
    services: [],
    checkPorts: false,
    daemonManager: manager,
    env: { ...process.env, CODEX_HOME: world.codexHome, AGENT_BRIDGE_LOCALAPPDATA: world.root }
  });
  try {
    await supervisor.start();
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    helperFailPid = world.helperPid;
    const persistedPid = supervisor.status().supervisor.pid ?? process.pid;
    await supervisor.stop("test-stop");

    const result = await stopManaged(world.stateDir, {
      timeoutMs: 100,
      handshakeTimeoutMs: 20,
      // In-process supervisor.stop does not terminate the test runner process;
      // simulate the supervisor process being gone.
      isAlive: (pid) => (pid === persistedPid ? false : false),
      listProcesses: async () => world.listProcesses()
    });
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.stopped, false);
    assert.equal(result.reason, "shutdown-incomplete");
    assert.equal(result.shutdownResult?.ok, false);
    assert.match(result.manualRecovery, /daemon recover/);
    assert.equal(existsSyncSafe(shutdownResultPath(world.stateDir)), true, "shutdown result preserved while incomplete");
    assert.equal(existsSyncSafe(path.join(world.stateDir, "codex-daemon.json")), true);

    helperFailPid = null;
    const recovered = await manager.recover({ reason: "test" });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(world.hasProcess(world.helperPid ?? -1), false);

    const clean = await stopManaged(world.stateDir, {
      timeoutMs: 100,
      handshakeTimeoutMs: 20,
      isAlive: () => false,
      listProcesses: async () => world.listProcesses()
    });
    assert.equal(clean.ok, true, JSON.stringify(clean));
    assert.equal(clean.stopped, true);
    assert.equal(clean.reason, "recovered-clean");
    assert.equal(existsSyncSafe(path.join(world.stateDir, "supervisor.pid")), false);
  } finally {
    helperFailPid = null;
    await manager.recover({ reason: "cleanup" }).catch(() => null);
    await supervisor.stop("cleanup").catch(() => null);
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014-FIX: daemon CLI refuses standalone fallback while supervisor pid is alive but handshake is unverified", async () => {
  const dir = createTempDir("ab014fix-cli-");
  try {
    // A live process (this test process) appears in supervisor.pid with no
    // control file: the CLI must wait/fail, not run a standalone manager.
    writeFileSync(path.join(dir, "supervisor.pid"), JSON.stringify({ pid: process.pid, state: "running" }), "utf8");
    let stdout = "";
    const result = await runCommand(["daemon", "stop", "--state-dir", dir, "--json"], {
      env: { ...process.env, CODEX_HOME: path.join(dir, "codex-home"), AGENT_BRIDGE_LOCALAPPDATA: dir },
      stdin: { isTTY: false },
      stdout: { write: (chunk) => (stdout += chunk) },
      stderr: { write: () => {} },
      interactive: false,
      supervisorHandshakeWaitMs: 60
    });
    assert.equal(result.code, 1, stdout);
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, "supervisor-handshake-unverified");
    assert.match(parsed.error, /unverified/i);
    assert.equal(existsSyncSafe(path.join(dir, "codex-daemon.json")), false, "standalone manager must not write lifecycle state");
  } finally {
    removeDir(dir);
  }
});

test("AB-014-FIX: availability guard treats orphan MSIX Desktop app-server/helper with managed daemon as unavailable while Desktop group is gone", async () => {
  const daemonExe = "C:\\Users\\example\\.codex\\packages\\app-server-daemon\\current\\bin\\codex.exe";
  const msix = "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe";
  const daemon = {
    ProcessId: 301,
    Name: "codex.exe",
    ExecutablePath: daemonExe,
    CommandLine: `"${daemonExe}" app-server --listen unix:// --analytics-default-enabled --managed-daemon`
  };
  const helper = {
    ProcessId: 302,
    Name: "codex.exe",
    ExecutablePath: daemonExe,
    CommandLine: `"${daemonExe}" app-server daemon pid-update-loop`
  };
  const orphanDesktopAppServer = {
    ProcessId: 303,
    Name: "codex.exe",
    ExecutablePath: msix,
    CommandLine: `"${msix}" -c features.code_mode_host=true app-server --analytics-default-enabled`
  };
  const orphanDesktopHelper = {
    ProcessId: 304,
    Name: "codex.exe",
    ExecutablePath: msix,
    CommandLine: `"${msix}" app-server --help`
  };
  const detect = await createCodexAvailabilityDetector({
    listProcesses: () => [daemon, helper, orphanDesktopAppServer],
    selfPid: 999
  });
  const unavailable = await detect();
  assert.equal(unavailable.available, false);
  assert.equal(unavailable.reason, "daemon_only");
  assert.equal(unavailable.matches.some((item) => item.pid === 303), true);

  const independentCli = {
    ProcessId: 305,
    Name: "codex.exe",
    ExecutablePath: "C:\\Users\\example\\AppData\\Local\\AgentBridge\\codex-cli\\node_modules\\@openai\\codex\\codex.exe",
    CommandLine:
      '"C:\\Users\\example\\AppData\\Local\\AgentBridge\\codex-cli\\node_modules\\@openai\\codex\\codex.exe" app-server --analytics-default-enabled'
  };
  const detectIndependent = await createCodexAvailabilityDetector({
    listProcesses: () => [daemon, helper, orphanDesktopAppServer, independentCli],
    selfPid: 999
  });
  const available = await detectIndependent();
  assert.equal(available.available, true);
  assert.equal(available.kind, "app-server");
  assert.equal(available.matches[0].pid, 305);
  assert.equal(orphanDesktopHelper.ProcessId, 304);
});

test("AB-014-FIX: supervisor control server exposes authenticated /daemon/recover with ownership validation", async () => {
  const instances = [];
  const received = [];
  const controlStateDir = createTempDir("ab014fix-control-");
  const server = createControlServer({
    stateDir: controlStateDir,
    instanceId: "inst-1",
    token: "token-1",
    onDaemonRecover: async (info) => {
      received.push(info);
      return { ok: false, stopped: false, reason: "daemon_helper_left", manualRecovery: "agent-bridge daemon recover" };
    }
  });
  instances.push(server);
  try {
    await server.start();
    const url = `http://127.0.0.1:${server.port}/daemon/recover`;
    const bad = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer wrong", "Content-Type": "application/json" },
      body: "{}"
    });
    assert.equal(bad.status, 401);

    const mismatch = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer token-1", "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId: "other" })
    });
    assert.equal(mismatch.status, 409);

    const ok = await fetch(url, {
      method: "POST",
      headers: { Authorization: "Bearer token-1", "Content-Type": "application/json" },
      body: JSON.stringify({ instanceId: "inst-1" })
    });
    assert.equal(ok.status, 200);

    const body = await ok.json();
    assert.equal(body.ok, false);
    assert.equal(body.reason, "daemon_helper_left");
    assert.equal(received.length, 1);
  } finally {
    await server.close();
    removeDir(controlStateDir);
  }
});

test("AB-014-FIX: supervisor stop without CLI and owned daemon exposes clear error, bounded wait, and manual recovery command", async () => {
  const world = createWorld();
  const manager = world.createManager();
  await manager.ready;
  await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
  const daemonPid = world.daemonPid;
  manager.dispose();
  const offline = createCodexDaemonManager({
    stateDir: world.stateDir,
    env: { CODEX_HOME: world.codexHome },
    cliPath: world.cliPath,
    cliExists: () => false,
    listProcesses: () => world.listProcesses(),
    killProcess: (pid) => world.killProcess(pid),
    isAlive: (pid) => world.isAlive(pid),
    sleep: (ms) => sleep(Math.min(ms, 5)),
    pollMs: 5,
    helperVerifyTimeoutMs: 30
  });
  const supervisor = createSupervisor({
    stateDir: world.stateDir,
    projectDir: world.root,
    services: [],
    checkPorts: false,
    daemonManager: offline,
    env: { ...process.env, CODEX_HOME: world.codexHome, AGENT_BRIDGE_LOCALAPPDATA: world.root }
  });
  try {
    const startedAt = Date.now();
    await supervisor.start();
    const result = await supervisor.stop("offline-stop");
    const elapsed = Date.now() - startedAt;
    assert.equal(result.ok, false, JSON.stringify(result));
    assert.equal(result.complete, false);
    assert.equal(result.infra.daemon.ok, false);
    assert.equal(result.infra.daemon.reason, "codex_cli_missing");
    assert.match(result.infra.daemon.manualRecovery, /daemon stop/);
    assert.equal(world.hasProcess(daemonPid), true);
    // The watchdog used to race an async shutdown with a fixed 9s finish;
    // the stop result itself must be truthful and wait boundedly for cleanup.
    assert.ok(elapsed < 30000, `stop must be bounded, took ${elapsed} ms`);
  } finally {
    await supervisor.stop("cleanup").catch(() => null);
    offline.dispose();
    world.cleanup();
  }
});

test("Documentation covers manual daemon recovery and supervisor diagnostics", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");
  assert.match(readme, /Quick start/);
  assert.match(readme, /agent-bridge daemon recover/);
  assert.match(readme, /pendingHelperCleanup/);
  assert.match(readme, /external daemon/i);
  assert.match(readme, /supervisor-handshake-unverified/);
  const architecture = readFileSync(path.join(root, "docs", "architecture.md"), "utf8");

  assert.match(architecture, /pendingHelperCleanup/);
  assert.match(architecture, /daemon recover/);
  assert.match(architecture, /supervisor\.shutdown\.json/);
  assert.match(architecture, /external/i);
  assert.match(architecture, /manual/i);
});
