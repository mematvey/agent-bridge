import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createCodexDaemonManager,
  formatDaemonStatus,
  socketPathStatRequired
} from "../src/manager/codex-daemon.mjs";
import { createTempDir, removeDir, sleep } from "./helpers.mjs";

function createWorld(options = {}) {
  const root = createTempDir("ab015-");
  const stateDir = path.join(root, "state");
  const codexHome = path.join(root, "ch");
  const packageRoot = path.join(codexHome, "packages", "app-server-daemon");
  const managedExe = path.join(packageRoot, "current", "bin", "codex.exe");
  const socketPath = path.join(codexHome, "app-server-control", "app-server-control.sock");
  const cliPath = path.join(root, "fake-cli", "node_modules", ".bin", "codex.cmd");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(path.dirname(socketPath), { recursive: true });
  const writeLocalSocketFile = options.writeSocketFile === true;

  let nextPid = 81000 + Math.floor(Math.random() * 1000);
  let birthCounter = Date.now() - 60000;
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
    startCount: 0,
    stopCount: 0,
    killLog: [],
    version: { cliVersion: "0.179.0", appServerVersion: "0.179.0" },
    versionMode: "running"
  };
  world.hasProcess = (pid) => world.processes.some((proc) => proc.pid === pid);
  world.isAlive = (pid) => pid === process.pid || world.hasProcess(pid);

  world.makeProc = ({ pid, exe = managedExe, cmd, birthMs = nextBirth(), name = "codex.exe", parentPid = null }) => ({
    pid,
    parentPid,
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
    if (writeLocalSocketFile) {
      writeFileSync(socketPath, "", "utf8");
    }

    return proc;
  };
  world.addHelper = ({ pid = nextPid++, birthMs = nextBirth(), parentPid = null } = {}) => {
    const proc = world.makeProc({
      pid,
      birthMs,
      parentPid,
      cmd: `"${managedExe}" app-server daemon pid-update-loop`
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
  world.runCli = async (args) => {
    const joined = args.join(" ");
    if (joined === "app-server daemon version") {
      if (!world.daemonPid || !world.hasProcess(world.daemonPid)) {
        return { exitCode: 1, stdout: "", stderr: `Error: failed to connect to ${socketPath}` };
      }
      if (world.versionMode === "wrong-socket") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "running",
            socketPath: path.join(root, "other-codex-home", "app-server-control", "app-server-control.sock"),
            cliVersion: world.version.cliVersion,
            appServerVersion: world.version.appServerVersion
          }),
          stderr: ""
        };
      }
      if (world.versionMode === "incomplete") {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "running",
            socketPath,
            cliVersion: world.version.cliVersion
          }),
          stderr: ""
        };
      }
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
    if (joined === "app-server daemon start") {
      world.startCount += 1;
      let pid = world.daemonPid;
      if (!pid || !world.hasProcess(pid)) {
        const daemon = world.addDaemon();
        pid = daemon.pid;
      }
      if (!world.helperPid || !world.hasProcess(world.helperPid)) {
        world.addHelper();
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: "started",
          backend: "pid",
          pid,
          managedCodexPath: managedExe,
          socketPath,
          cliVersion: world.version.cliVersion,
          appServerVersion: world.version.appServerVersion
        }),
        stderr: ""
      };
    }
    if (joined === "app-server daemon stop") {
      world.stopCount += 1;
      if (world.daemonPid) world.removeProc(world.daemonPid);
      return { exitCode: 0, stdout: JSON.stringify({ status: "stopped" }), stderr: "" };
    }
    return { exitCode: 1, stdout: "", stderr: `unexpected fake CLI args: ${joined}` };
  };
    world.listProcesses = () => world.processes.map((proc) => ({ ...proc }));
    world.killProcess = (pid) => {
      world.killLog.push(pid);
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
      readyTimeoutMs: 80,
      stopReadyTimeoutMs: 60,
      versionTimeoutMs: 300,
      startTimeoutMs: 300,
      stopTimeoutMs: 300,
      helperVerifyTimeoutMs: 30,
      helperSlackMs: 3000,
      retryBaseMs: 60000,
      retryMaxMs: 120000,
      // On Windows the default must not stat AF_UNIX; on other platforms force
      // the same path so the regression is covered everywhere.
      ...(process.platform === "win32" ? {} : { requireSocketStat: false }),
      ...overrides
    });
    return manager;
  };
  world.stateFile = path.join(stateDir, "codex-daemon.json");
  world.readState = () => JSON.parse(readFileSync(world.stateFile, "utf8"));
  world.writeState = (state) => writeFileSync(world.stateFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");

  world.cleanup = () => {
    try {
      rmSync(socketPath, { force: true });
    } catch {
    }
    removeDir(root);
  };
  return world;
}

test("AB-015: readiness uses authoritative daemon version RPC, not Node stat on Windows AF_UNIX", async () => {
  assert.equal(socketPathStatRequired("win32"), false);
  assert.equal(socketPathStatRequired("linux"), true);

  const world = createWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    const opened = await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    assert.equal(opened.status, "running", JSON.stringify(opened));
    assert.equal(opened.owner, "auto");
    assert.equal(opened.lastError, null);
    assert.equal(opened.pendingHelperCleanup, null);
    assert.equal(opened.socketPath, world.socketPath);
    assert.equal(opened.cliVersion, "0.179.0");
    assert.equal(opened.appServerVersion, "0.179.0");
    assert.equal(world.startCount, 1, "daemon must start once");
    assert.equal(existsSync(world.socketPath), false, "no filesystem socket entry was created (simulates AF_UNIX EACCES)");

    if (process.platform === "win32") {
      const text = formatDaemonStatus(manager.getStatus());
      assert.match(text, /daemon: running owner=auto/);
      assert.match(text, /socket: .*\(ready\)/);
      assert.doesNotMatch(text, /not-ready/);
    } else {
      writeFileSync(world.socketPath, "", "utf8");
      const text = formatDaemonStatus(manager.getStatus());
      assert.match(text, /socket: .*\(ready\)/);
    }

    // A repeated refresh must keep the running daemon and never restart it.
    const refreshed = await manager.refreshStatus();
    assert.equal(refreshed.status, "running");
    assert.equal(refreshed.owner, "auto");
    assert.equal(world.startCount, 1);
    assert.equal(world.killLog.length, 0);
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-015: daemon version RPC with mismatched socketPath or incomplete versions is not ready", async () => {
  for (const mode of ["wrong-socket", "incomplete"]) {
    const world = createWorld();
    world.versionMode = mode;
    const daemon = world.addDaemon();
    world.addHelper();
    const birthMs = daemon.creationMs;
    world.writeState({
      version: 1,
      codexHome: world.codexHome,
      status: "error",
      owner: "auto",
      pid: daemon.pid,
      identity: {
        pid: daemon.pid,
        name: "codex.exe",
        executablePath: world.managedExe,
        commandLine: daemon.commandLine,
        birthTime: new Date(birthMs).toISOString()
      },
      socketPath: world.socketPath,
      lastRunStartedAt: new Date(birthMs).toISOString(),
      lastVerifiedOwner: "auto",
      descriptor: { open: true, pids: [1], source: "snapshot", updatedAt: new Date().toISOString() },
      desktop: { open: true, pids: [1], source: "snapshot", updatedAt: new Date().toISOString() }
    });
    const manager = world.createManager();
    await manager.ready;
    try {
      assert.notEqual(manager.getStatus().status, "running", `mode=${mode}: must not accept unverified daemon`);
      assert.equal(world.startCount, 0, `mode=${mode}: must not start a duplicate/claim`);
      assert.equal(world.killLog.length, 0, `mode=${mode}: must not kill unknown daemon`);
    } finally {
      manager.dispose();
      world.cleanup();
    }
  }
});

test("AB-015: verified owner=auto running is recovered from persisted error state without restart or kill", async () => {
  const world = createWorld();
  const first = world.createManager();
  await first.ready;
  const opened = await first.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
  assert.equal(opened.status, "running");

  const daemonPid = world.daemonPid;
  const helperPid = world.helperPid;
  const helperProc = world.processes.find((proc) => proc.pid === helperPid);
  assert.ok(daemonPid && helperPid);
  assert.equal(world.startCount, 1);

  first.dispose();

  // Reproduce the erroneous persisted state produced by the socket-missing bug.
  const persisted = world.readState();
  assert.equal(persisted.owner, "auto");
  const broken = {
    ...persisted,
    status: "error",
    lastError: "daemon socket/version verification failed (socket-missing)",
    startFailure: { at: new Date().toISOString(), reason: "desktop-open", error: "socket-missing" },
    pendingHelperCleanup: {
      runStartedAt: persisted.identity.birthTime,
      codexHome: world.codexHome,
      helpers: [{ pid: helperPid, identity: { pid: helperPid, birthTime: helperProc.creationDate } }],
      lastAttemptAt: new Date().toISOString(),
      cleanupFailed: false,
      source: "failed-start-cleanup",
      updatedAt: new Date().toISOString()
    }
  };
  world.writeState(broken);

  const recovered = world.createManager();
  await recovered.ready;
  try {
    const status = recovered.getStatus();
    assert.equal(status.status, "running", JSON.stringify(status));
    assert.equal(status.owner, "auto");
    assert.equal(status.pid, daemonPid);
    assert.equal(status.identity?.pid, daemonPid);
    assert.equal(status.socketPath, world.socketPath);
    assert.equal(status.cliVersion, "0.179.0");
    assert.equal(status.appServerVersion, "0.179.0");
    assert.equal(status.lastError, null);
    assert.equal(status.startFailure, null);
    assert.equal(status.pendingHelperCleanup, null, "stale pending cleanup of the live run is cleared");
    assert.equal(status.lastRunStartedAt, persisted.identity.birthTime);
    assert.equal(world.startCount, 1, "recovery must not restart the daemon");
    assert.equal(world.stopCount, 0, "recovery must not stop the daemon");
    assert.equal(world.killLog.length, 0, "recovery must not kill daemon or helper");
    assert.equal(world.hasProcess(daemonPid), true);
    assert.equal(world.hasProcess(helperPid), true);

    const saved = world.readState();
    assert.equal(saved.status, "running");
    assert.equal(saved.owner, "auto");
    assert.equal(saved.pendingHelperCleanup, null);
  } finally {
    await recovered.shutdown({ reason: "test" });
    recovered.dispose();
    world.cleanup();
  }
});

test("AB-015: pending helper cleanup never kills the helper of the current live daemon", async () => {
  const world = createWorld();
  const first = world.createManager();
  await first.ready;
  await first.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });

  const daemonPid = world.daemonPid;
  const currentHelperPid = world.helperPid;
  assert.ok(daemonPid && currentHelperPid);

  const daemonProc = world.processes.find((proc) => proc.pid === daemonPid);
  first.dispose();

  const oldRunStart = daemonProc.creationMs - 60000;
  const oldHelper = world.addHelper({ birthMs: oldRunStart + 100 });
  const persisted = world.readState();
  world.writeState({
    ...persisted,
    status: "error",
    owner: "external",
    pid: null,
    identity: null,
    socketPath: world.socketPath,
    lastVerifiedOwner: null,
    lastError: "stale pending cleanup",
    pendingHelperCleanup: {
      runStartedAt: new Date(oldRunStart).toISOString(),
      codexHome: world.codexHome,
      helpers: [
        { pid: oldHelper.pid, identity: { pid: oldHelper.pid, birthTime: oldHelper.creationDate } },
        { pid: currentHelperPid, identity: { pid: currentHelperPid, birthTime: new Date(daemonProc.creationMs).toISOString() } }
      ],
      cleanupFailed: false,
      source: "failed-start-cleanup",
      updatedAt: new Date().toISOString()
    },
    desktop: { open: true, pids: [1], source: "snapshot", updatedAt: new Date().toISOString() }
  });

  const manager = world.createManager();
  await manager.ready;
  try {
    assert.equal(manager.getStatus().status, "error", "external error state is not auto-claimed");
    const closed = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    assert.equal(world.hasProcess(currentHelperPid), true, "helper of the live daemon must stay alive");
    assert.equal(world.killLog.includes(currentHelperPid), false, "live daemon helper must never be killed");
    assert.equal(world.killLog.includes(oldHelper.pid), true, "verified stale helper of an old run is still cleaned");
    assert.equal(world.hasProcess(oldHelper.pid), false);
    assert.equal(world.hasProcess(daemonPid), true, "live daemon must stay alive");
    assert.equal(closed.pendingHelperCleanup, null);
    assert.equal(closed.status, "error");
  } finally {
    manager.dispose();
    world.cleanup();
  }
});
