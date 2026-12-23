import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  createCodexDaemonManager,
  formatDaemonStatus,
  resolveCodexCliPath
} from "../src/manager/codex-daemon.mjs";
import { createSupervisor } from "../src/manager/supervisor.mjs";
import { handshakeSupervisor, controlRequest } from "../src/manager/control.mjs";
import { isProcessAlive } from "../src/manager/process-utils.mjs";
import { runCommand } from "../src/cli/agent-bridge.mjs";
import { createEventService } from "../src/service/event-service.mjs";
import { registerRoute } from "../src/shared/routes.mjs";
import {
  classifyCodexProcess,
  createCodexAdapter,
  createCodexAvailabilityDetector,
  createFakeCodexRunner
} from "../src/adapter/codex-adapter.mjs";
import { TEST_TOKEN, createTempDir, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

function createFakeWorld(options = {}) {
  const root = createTempDir("ab014-world-");
  const stateDir = path.join(root, "state");
  const codexHome = path.join(root, "codex-home");
  const packageRoot = path.join(codexHome, "packages", "app-server-daemon");
  const managedExe = path.join(packageRoot, "current", "bin", "codex.exe");
  const socketPath = path.join(codexHome, "app-server-control", "app-server-control.sock");
  const cliPath = path.join(root, "fake-cli", "node_modules", ".bin", "codex.cmd");
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(path.dirname(socketPath), { recursive: true });

  let nextPid = 61000 + Math.floor(Math.random() * 1000);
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
    daemonBirthMs: null,
    helperPid: null,
    helperBirthMs: null,
    startCalls: [],
    stopCalls: [],
    versionCalls: [],
    killLog: [],
    startCount: 0,
    stopCount: 0,
    startFailuresRemaining: 0,
    leaveMainOnStop: false,
    stopDelayMs: 0,
    startDelayMs: 0,
    daemonAliveButVersionFails: false,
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
  world.addDaemon = ({ pid = nextPid++, birthMs = nextBirth(), external = false } = {}) => {
    const proc = world.makeProc({
      pid,
      birthMs,
      cmd: `"${managedExe}" app-server --listen unix:// --analytics-default-enabled --managed-daemon`
    });
    world.processes.push(proc);
    world.daemonPid = pid;
    world.daemonBirthMs = birthMs;

    world.writeSocket();
    if (external) world.external = true;

    return proc;
  };
  world.addHelper = ({ pid = nextPid++, birthMs = nextBirth(), exe = managedExe, cmd = null } = {}) => {
    const proc = world.makeProc({
      pid,
      exe,
      birthMs,
      cmd: cmd ?? `"${exe}" app-server daemon pid-update-loop`
    });
    world.processes.push(proc);

    if (!world.helperPid && !cmd) {
      world.helperPid = pid;
      world.helperBirthMs = birthMs;
    }

    return proc;
  };
  world.removeProc = (pid) => {
    world.processes = world.processes.filter((proc) => proc.pid !== pid);
    if (world.daemonPid === pid) world.daemonPid = null;
    if (world.helperPid === pid) world.helperPid = null;
  };
  world.startExternal = ({ withHelper = true } = {}) => {
    const daemon = world.addDaemon();
    const helper = withHelper ? world.addHelper() : null;

    return { daemon, helper };
  };
  world.addForeign = () => {
    const foreignHome = path.join(root, "other-codex-home");
    const otherExe = path.join(foreignHome, "packages", "app-server-daemon", "current", "bin", "codex.exe");
    const otherHelper = world.makeProc({
      pid: nextPid++,
      exe: otherExe,
      cmd: `"${otherExe}" app-server daemon pid-update-loop`
    });
    const oldHelper = world.makeProc({
      pid: nextPid++,
      exe: managedExe,
      birthMs: world.daemonBirthMs ? world.daemonBirthMs - 60000 : nextBirth(),
      cmd: `"${managedExe}" app-server daemon pid-update-loop`
    });
    const desktop = world.makeProc({
      pid: nextPid++,
      name: "ChatGPT.exe",
      exe: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\ChatGPT.exe",
      cmd: "\"C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\ChatGPT.exe\""
    });
    const foreignCodex = world.makeProc({
      pid: nextPid++,
      exe: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\resources\\codex.exe",
      cmd: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\resources\\codex.exe" app-server --analytics-default-enabled'
    });
    world.processes.push(otherHelper, oldHelper, desktop, foreignCodex);

    return { otherHelper, oldHelper, desktop, foreignCodex };
  };
  world.runCli = async (args, runOptions = {}) => {
    const joined = args.join(" ");
    if (joined === "app-server daemon version") {
      world.versionCalls.push({ args, runOptions });
      if (
        world.daemonPid &&
        world.hasProcess(world.daemonPid) &&
        existsSync(socketPath) &&
        !world.daemonAliveButVersionFails
      ) {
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
      if (world.startDelayMs > 0) await sleep(world.startDelayMs);

      if (world.startFailuresRemaining > 0) {
        world.startFailuresRemaining -= 1;

        return { exitCode: 1, stdout: "", stderr: "mock daemon start failure" };
      }

      if (!world.daemonPid || !world.hasProcess(world.daemonPid)) {
        const daemon = world.addDaemon();
        world.addHelper();

        return {
          exitCode: 0,
          stdout: JSON.stringify({
            status: "started",
            backend: "pid",
            pid: daemon.pid,
            managedCodexPath: managedExe,
            managedCodexVersion: "0.179.0",
            socketPath,
            cliVersion: world.version.cliVersion,
            appServerVersion: world.version.appServerVersion
          }),
          stderr: ""
        };
      }
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          status: "started",
          pid: world.daemonPid,
          managedCodexPath: managedExe,
          socketPath,
          cliVersion: world.version.cliVersion,
          appServerVersion: world.version.appServerVersion
        }),
        stderr: ""
      };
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
      retryBaseMs: 25,
      retryMaxMs: 50,
      helperSlackMs: 3000,
      ...overrides
    });
    return manager;
  };
  world.cleanup = () => {
    removeDir(root);
  };
  return world;
}

test("AB-014: missing Codex CLI produces a clear error and never downloads anything", async () => {
  const stateDir = createTempDir("ab014-missing-cli-");
  const codexHome = path.join(stateDir, "codex-home");
  const missingCli = path.join(stateDir, "codex-cli", "node_modules", ".bin", "codex.cmd");
  const env = { CODEX_HOME: codexHome, AGENT_BRIDGE_CODEX_CLI: missingCli, LOCALAPPDATA: stateDir };

  try {
    assert.equal(resolveCodexCliPath({ env }), path.resolve(missingCli));

    const manager = createCodexDaemonManager({
      stateDir: path.join(stateDir, "state"),
      env,
      log: () => {}
    });
    await manager.ready;

    const started = await manager.manualStart();
    assert.equal(started.ok, false);
    assert.match(started.error, /Codex CLI not found/);
    assert.match(started.error, /npm install --prefix/);
    assert.match(started.error, /@openai\/codex@0\.179\.0/);
    assert.equal(existsSync(missingCli), false, "bridge must not download or create the CLI");

    manager.dispose();
  } finally {
    removeDir(stateDir);
  }
});

test("AB-014: auto lifecycle starts on Desktop open, stops owned daemon + helper on close, restarts on reopen", async () => {
  const world = createFakeWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    const opened = await manager.handleDesktopSnapshot({ open: true, pids: [101], source: "snapshot" });
    assert.equal(opened.status, "running");
    assert.equal(opened.owner, "auto");
    assert.equal(world.startCount, 1);

    const firstPid = world.daemonPid;
    const firstHelper = world.helperPid;
    assert.ok(firstPid);
    assert.ok(firstHelper);
    assert.ok(existsSync(world.socketPath));

    await manager.handleDesktopSnapshot({ open: true, pids: [101], source: "snapshot" });
    assert.equal(world.startCount, 1, "repeat open snapshot must not start a duplicate daemon");

    const closed = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    assert.equal(closed.status, "stopped");
    assert.equal(closed.owner, null);
    assert.equal(world.stopCount, 1);
    assert.equal(
      world.killLog.includes(firstPid),
      false,
      "main daemon must be stopped by standard CLI, not by PID kill"
    );
    assert.equal(
      world.killLog.includes(firstHelper),
      true,
      "verified helper must be cleaned up"
    );
    assert.equal(world.hasProcess(firstPid), false);
    assert.equal(world.hasProcess(firstHelper), false);
    assert.equal(existsSync(world.socketPath), false);

    const reopened = await manager.handleDesktopSnapshot({ open: true, pids: [102], source: "desktop-open" });
    assert.equal(reopened.status, "running");
    assert.equal(reopened.owner, "auto");
    assert.equal(world.startCount, 2);
    assert.notEqual(world.daemonPid, firstPid);
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: helper cleanup only kills verified helper of this CODEX_HOME/run; foreign processes stay alive", async () => {
  const world = createFakeWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    const foreign = world.addForeign();

    const verifiedHelper = world.helperPid;
    assert.ok(verifiedHelper);

    const result = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    assert.equal(result.status, "stopped");
    assert.equal(world.hasProcess(verifiedHelper), false);
    assert.equal(world.killLog.includes(verifiedHelper), true);
    assert.equal(world.hasProcess(foreign.otherHelper.pid), true, "helper of another CODEX_HOME must stay");
    assert.equal(world.hasProcess(foreign.oldHelper.pid), true, "helper older than this run must stay");
    assert.equal(world.hasProcess(foreign.desktop.pid), true, "GUI process must stay");
    assert.equal(world.hasProcess(foreign.foreignCodex.pid), true, "foreign codex process must stay");

    for (const proc of [foreign.otherHelper, foreign.oldHelper, foreign.desktop, foreign.foreignCodex]) {
      assert.equal(world.killLog.includes(proc.pid), false);
    }
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: manual stop while Desktop open suppresses auto restart until close/open; manual start clears override", async () => {
  const world = createFakeWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    assert.equal(world.startCount, 1);
    const stopped = await manager.manualStop();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.manualOverride, "stop");
    assert.equal(stopped.status, "stopped");
    assert.equal(world.stopCount, 1);
    assert.equal(world.hasProcess(world.helperPid ?? -1), false);

    const stillOpen = await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    assert.equal(stillOpen.manualOverride, "stop");
    assert.equal(stillOpen.status, "stopped");
    assert.equal(world.startCount, 1, "manual stop override must block immediate auto restart");

    await sleep(60);
    assert.equal(world.startCount, 1, "auto retry must not bypass manual stop override");

    const closed = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    assert.equal(closed.manualOverride, null);

    const reopened = await manager.handleDesktopSnapshot({ open: true, pids: [2], source: "desktop-open" });
    assert.equal(reopened.status, "running");
    assert.equal(reopened.manualOverride, null);
    assert.equal(world.startCount, 2);

    const stoppedAgain = await manager.manualStop();
    assert.equal(stoppedAgain.ok, true);
    assert.equal(stoppedAgain.manualOverride, "stop");

    const started = await manager.manualStart();
    assert.equal(started.ok, true);
    assert.equal(started.manualOverride, null);
    assert.equal(started.status, "running");
    assert.equal(world.startCount, 3);
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: manual start while Desktop closed stays manual (survives close) and stops on bridge shutdown", async () => {
  const world = createFakeWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: false, pids: [], source: "snapshot" });
    const started = await manager.manualStart();
    assert.equal(started.ok, true);
    assert.equal(started.status, "running");
    assert.equal(started.owner, "manual");
    assert.equal(world.startCount, 1);

    const helper = world.helperPid;

    const closed = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "snapshot" });
    assert.equal(closed.status, "running");
    assert.equal(closed.owner, "manual");
    assert.equal(world.stopCount, 0, "manual daemon must not be auto-stopped on Desktop close");

    const shutdown = await manager.shutdown({ reason: "supervisor-stop" });
    assert.equal(shutdown.ok, true);
    assert.equal(shutdown.stopped, true);
    assert.equal(world.stopCount, 1);
    assert.equal(world.hasProcess(helper), false);
    assert.equal(manager.getStatus().status, "stopped");
  } finally {
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: external daemon is detected, left on close/shutdown, and can be stopped by explicit manual stop", async () => {
  const world = createFakeWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    const { daemon, helper } = world.startExternal();
    const opened = await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    assert.equal(opened.status, "running");
    assert.equal(opened.owner, "external");
    assert.equal(world.startCount, 0, "must not start duplicate when daemon already runs");
    assert.equal(opened.pid, daemon.pid);

    const closed = await manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    assert.equal(closed.status, "running");
    assert.equal(closed.owner, "external");
    assert.equal(world.stopCount, 0, "must not auto-stop external daemon");

    const manual = await manager.manualStart();
    assert.equal(manual.ok, true);
    assert.equal(manual.owner, "external", "manual start must not claim an already-running external daemon");
    assert.equal(world.startCount, 0);

    const shutdown = await manager.shutdown({ reason: "supervisor-stop" });
    assert.equal(shutdown.stopped, false);
    assert.equal(shutdown.reason, "external-daemon-left-running");
    assert.equal(world.stopCount, 0);
    assert.equal(world.hasProcess(daemon.pid), true);

    const stopped = await manager.manualStop();
    assert.equal(stopped.ok, true);
    assert.equal(stopped.stopped, true);
    assert.equal(world.stopCount, 1);
    assert.equal(world.hasProcess(daemon.pid), false);
    assert.equal(world.hasProcess(helper.pid), false, "verified external daemon helper cleaned after standard stop");
    assert.equal(world.killLog.includes(daemon.pid), false);
  } finally {
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: auto start failure retries with backoff and succeeds while Desktop stays open", async () => {
  const world = createFakeWorld();
  world.startFailuresRemaining = 1;
  const manager = world.createManager({ retryBaseMs: 15, retryMaxMs: 30 });
  await manager.ready;
  try {
    const opened = await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    assert.equal(opened.status, "error");
    assert.match(opened.lastError, /mock daemon start failure/);
    assert.equal(world.startCount, 1);

    await waitFor(() => manager.getStatus().status === "running" && manager.getStatus().owner === "auto", { timeout: 2000 });
    assert.equal(world.startCount, 2);
    assert.ok(world.daemonPid);
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: close then reopen race during slow stop ends with a fresh running daemon", async () => {
  const world = createFakeWorld();
  world.stopDelayMs = 60;
  const manager = world.createManager();
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    const firstPid = world.daemonPid;
    assert.equal(world.startCount, 1);

    const closePromise = manager.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
    const reopenPromise = manager.handleDesktopSnapshot({ open: true, pids: [2], source: "desktop-open" });
    const [closed, reopened] = await Promise.all([closePromise, reopenPromise]);
    assert.equal(closed.desktop.open, false);
    assert.equal(closed.status, "stopped");
    assert.equal(reopened.desktop.open, true);
    assert.equal(reopened.status, "running");
    assert.equal(reopened.owner, "auto");
    assert.equal(world.stopCount, 1);
    assert.equal(world.startCount, 2);
    assert.notEqual(world.daemonPid, firstPid);
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: daemon process exit while Desktop open triggers verified restart; manual stop never targeted-kills main daemon", async () => {
  const world = createFakeWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    const firstPid = world.daemonPid;
    world.removeProc(firstPid);
    world.removeSocket();

    const restarted = await manager.handleCodexProcessStop({ pid: firstPid, source: "process-stop" });
    assert.equal(restarted.status, "running");
    assert.equal(restarted.owner, "auto");
    assert.equal(world.startCount, 2);
    assert.notEqual(world.daemonPid, firstPid);

    world.leaveMainOnStop = true;
    const stopAttempt = await manager.manualStop();
    assert.equal(stopAttempt.ok, false);
    assert.match(stopAttempt.error, /refusing targeted kill|did not finish/i);
    assert.equal(world.killLog.includes(world.daemonPid), false, "must never targeted-kill the main daemon");
    assert.equal(world.hasProcess(world.daemonPid), true);
  } finally {
    world.leaveMainOnStop = false;
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: restarted supervisor manager adopts verified auto daemon from persisted state and stops it on close", async () => {
  const world = createFakeWorld();
  const first = world.createManager();
  await first.ready;
  try {
    await first.handleDesktopSnapshot({ open: true, pids: [1], source: "snapshot" });
    const pid = world.daemonPid;
    const helper = world.helperPid;
    assert.equal(first.getStatus().owner, "auto");
    first.dispose();

    const restarted = world.createManager({ resetOverrideOnInit: true });
    await restarted.ready;
    try {
      const status = restarted.getStatus();
      assert.equal(status.status, "running");
      assert.equal(status.owner, "auto");
      assert.equal(status.pid, pid);
      assert.equal(world.startCount, 1, "restart must adopt, not start a duplicate");

      const closed = await restarted.handleDesktopSnapshot({ open: false, pids: [], source: "desktop-closed" });
      assert.equal(closed.status, "stopped");
      assert.equal(world.stopCount, 1);
      assert.equal(world.hasProcess(pid), false);
      assert.equal(world.hasProcess(helper), false);
    } finally {
      restarted.dispose();
    }
  } finally {
    world.cleanup();
  }
});

test("AB-014: daemon status is human-readable and JSON-serializable", async () => {
  const world = createFakeWorld();
  const manager = world.createManager();
  await manager.ready;
  try {
    await manager.handleDesktopSnapshot({ open: true, pids: [42], source: "snapshot" });
    const status = manager.getStatus();
    const text = formatDaemonStatus(status);
    assert.match(text, /daemon: running owner=auto/);
    assert.match(text, /desktop: open pids=42/);
    assert.match(text, /manualOverride: none/);

    const parsed = JSON.parse(JSON.stringify(status));
    assert.equal(parsed.owner, "auto");
    assert.equal(parsed.desktop.open, true);
    assert.equal(parsed.pids ?? parsed.pid, parsed.pid ?? parsed.pids);
  } finally {
    await manager.shutdown({ reason: "test" });
    manager.dispose();
    world.cleanup();
  }
});

test("AB-014: deferred gate AB-013 holds while daemon stop is in progress and does not auto-send after Desktop reopens", async () => {
  const dataDir = createTempDir("ab014-deferred-");
  const thread = "11111111-2222-4333-8444-555555555555";
  const queueId = "01a29e09-06df-7f63-bbbf-a6c7d22ec6ad";
  const project = "C:\\work\\ab-014-deferred";
  const daemonExe = "C:\\work\\codex-home\\packages\\app-server-daemon\\current\\bin\\codex.exe";
  const daemon = {
    ProcessId: 700,
    Name: "codex.exe",
    ExecutablePath: daemonExe,
    CommandLine: `"${daemonExe}" app-server --listen unix:// --analytics-default-enabled --managed-daemon`
  };
  const helper = {
    ProcessId: 701,
    Name: "codex.exe",
    ExecutablePath: daemonExe,
    CommandLine: `"${daemonExe}" app-server daemon pid-update-loop`
  };
  const desktop = {
    ProcessId: 702,
    Name: "ChatGPT.exe",
    ExecutablePath: "C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\ChatGPT.exe",
    CommandLine: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_test\\app\\ChatGPT.exe"'
  };
  let processes = [daemon, helper];
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: `Queued message ${queueId} for thread ${thread}.\n`, stderr: "" })
  });
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: thread,
    runner,
    availability: createCodexAvailabilityDetector({ listProcesses: () => processes, selfPid: 999 })
  });
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN,
    codexAdapter: adapter
  });
  await service.listen(0);
  try {
    registerRoute({ project, session: "ses_ab014", codexThread: thread }, { stateDir: dataDir, add: true });
    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_ab014", project, prompt: "AB-014 deferred during stop" }
    });
    assert.equal(created.status, 202, created.text);

    const taskId = created.json.taskId;
    const receipt = created.json.resultReceipt;
    const submitted = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": receipt },
      body: { status: "completed", result: "saved result" }
    });
    assert.equal(submitted.status, 201);
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${taskId}`);
      return task.json.notificationStatus === "deferred";
    });

    let task = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(task.json.notificationStatus, "deferred");
    assert.equal(task.json.notificationReason, "codex_offline");
    assert.match(task.json.notificationError, /daemon_only/);
    assert.equal(runner.calls.length, 0, "daemon stop in progress must not allow automatic codex delivery");

    processes = [daemon, helper, desktop];
    await sleep(250);
    task = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(task.json.notificationStatus, "deferred", "reopening Desktop must not auto-send a deferred result");
    assert.equal(runner.calls.length, 0);
    assert.equal(classifyCodexProcess(desktop, { selfPid: 999 }).kind, "desktop");
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("AB-014: standalone CLI daemon start reports missing CLI clearly without starting a supervisor", async () => {
  const dir = createTempDir("ab014-cli-missing-");
  const missingCli = path.join(dir, "codex-cli", "node_modules", ".bin", "codex.cmd");
  const env = {
    ...process.env,
    AGENT_BRIDGE_STATE_DIR: dir,
    AGENT_BRIDGE_CODEX_CLI: missingCli,
    AGENT_BRIDGE_LOCALAPPDATA: dir,
    CODEX_HOME: path.join(dir, "codex-home")
  };
  try {
    let stdout = "";
    let stderr = "";
    const result = await runCommand(["daemon", "start", "--state-dir", dir, "--json"], {
      env,
      stdin: { isTTY: false },
      stdout: { write: (chunk) => (stdout += chunk) },
      stderr: { write: (chunk) => (stderr += chunk) },
      interactive: false
    });
    assert.equal(result.code, 1);

    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.viaSupervisor, false);
    assert.match(parsed.error, /Codex CLI not found/);
    assert.match(parsed.error, /npm install --prefix/);
    assert.equal(existsSync(missingCli), false);
    assert.equal(existsSync(path.join(dir, "supervisor.pid")), false);
    assert.equal(existsSync(path.join(dir, "supervisor.control.json")), false);
  } finally {
    removeDir(dir);
  }
});

test("AB-014: supervisor serializes daemon control via authenticated control server and cleans up on stop", async () => {
  const world = createFakeWorld();
  const stateDir = path.join(world.root, "supervisor-state");
  const projectDir = path.join(world.root, "project");
  mkdirSync(projectDir, { recursive: true });
  const manager = world.createManager({ stateDir });
  let watcherHandler = null;
  let watcherStopped = false;
  let watcherStatus = { state: "not-started", pid: null, error: null, restarts: 0, source: "fake" };
  const watcher = {
    start(handler) {
      watcherHandler = handler;
      watcherStatus = { state: "running", pid: 7777, error: null, restarts: 0, source: "fake" };
    },
    async stop() {
      watcherStopped = true;
      watcherStatus = { state: "stopped", pid: null, error: null, restarts: 0, source: "fake" };
    },
    getStatus() {
      return { ...watcherStatus };
    }
  };
  const supervisor = createSupervisor({
    stateDir,
    projectDir,
    services: [],
    checkPorts: false,
    daemonManager: manager,
    watcher,
    env: { ...process.env, CODEX_HOME: world.codexHome, AGENT_BRIDGE_LOCALAPPDATA: world.root }
  });
  try {
    await supervisor.start();
    assert.equal(typeof watcherHandler, "function");
    watcherHandler({ type: "snapshot", open: true, pids: [101], source: "fake" });
    await waitFor(
      () => manager.getStatus().status === "running" && manager.getStatus().owner === "auto",
      { timeout: 2000 }
    );

    const handshake = await handshakeSupervisor(stateDir, { timeoutMs: 1000 });
    assert.equal(handshake.ok, true);

    const statusResponse = await controlRequest(handshake.record, "GET", "/daemon/status", null, 2000);
    assert.equal(statusResponse.json.ok, true);
    assert.equal(statusResponse.json.status, "running");
    assert.equal(statusResponse.json.owner, "auto");
    assert.equal(statusResponse.json.watcher.state, "running");

    const unauthorized = await fetch(`http://127.0.0.1:${handshake.port}/daemon/status`, {
      headers: { Authorization: "Bearer wrong-token" }
    });
    assert.equal(unauthorized.status, 401);

    let mismatch = null;
    try {
      await controlRequest(handshake.record, "POST", "/daemon/stop", { pid: 999, instanceId: "wrong" }, 2000);
    } catch (error) {
      mismatch = error;
    }
    assert.equal(mismatch?.status, 409);

    const stopResponse = await controlRequest(
      handshake.record,
      "POST",
      "/daemon/stop",
      { pid: handshake.pid, instanceId: handshake.instanceId, reason: "test" },
      3000
    );
    assert.equal(stopResponse.json.ok, true);
    assert.equal(stopResponse.json.manualOverride, "stop");
    assert.equal(world.stopCount, 1);

    watcherHandler({ type: "snapshot", open: true, pids: [101], source: "fake" });
    await sleep(60);
    assert.equal(world.startCount, 1, "control manual stop override must suppress auto restart");

    watcherHandler({ type: "desktop-closed", pids: [], source: "fake" });
    await sleep(30);
    watcherHandler({ type: "desktop-open", pids: [102], source: "fake" });
    await waitFor(
      () => manager.getStatus().status === "running" && manager.getStatus().owner === "auto",
      { timeout: 2000 }
    );
    assert.equal(world.startCount, 2);

    const startResponse = await controlRequest(
      handshake.record,
      "POST",
      "/daemon/start",
      { pid: handshake.pid, instanceId: handshake.instanceId, reason: "test" },
      3000
    );
    assert.equal(startResponse.json.ok, true);
    assert.equal(startResponse.json.manualOverride, null);

    const stoppedSupervisor = supervisor.stop("test");
    await waitFor(() => watcherStopped, { timeout: 2000 });
    await stoppedSupervisor;
    assert.equal(world.hasProcess(world.daemonPid ?? -1), false);
    assert.equal(world.helperPid, null);
    assert.equal(existsSync(path.join(stateDir, "supervisor.pid")), false);
    assert.equal(existsSync(path.join(stateDir, "supervisor.control.json")), false);
    assert.equal(isProcessAlive(process.pid), true);
  } finally {
    await supervisor.stop("cleanup").catch(() => {});
    manager.dispose();
    world.cleanup();
  }
});
