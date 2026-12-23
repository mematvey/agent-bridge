import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import net from "node:net";

import {
  createHiddenSpawner,
  isProcessAlive,
  logLine,
  readPidFile,
  removePidFile,
  writePidFile
} from "./process-utils.mjs";
import { buildServiceEnv } from "./codex-locator.mjs";
import {
  acquireSupervisorLock,
  createControlServer,
  createInstanceCredentials,
  removeControlFile,
  removeLockFile,
  writeControlFile
} from "./control.mjs";
import { ensureLocalToken } from "../shared/auth.mjs";
import { migrateLegacyState } from "../shared/state.mjs";
import { migratePaperclipLocalConfig } from "../shared/paperclip-config.mjs";
import { createCodexDaemonManager } from "./codex-daemon.mjs";
import { createDesktopWatcherController, createWatcherDisabledStatus } from "./desktop-watcher-controller.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function parsePort(value, fallback) {
  const parsed = Number.parseInt(String(value ?? ""), 10);

  return Number.isInteger(parsed) && parsed > 0 && parsed <= 65535 ? parsed : fallback;
}

export function serviceDefinitions(repoRoot = ROOT, options = {}) {
  const env = options.env ?? process.env;
  const servicePort = parsePort(env.AGENT_BRIDGE_PORT, 47821);
  const paperclipPort = parsePort(env.AGENT_BRIDGE_PAPERCLIP_PORT, 47822);

  return [
    {
      name: "service",
      title: "event-service",
      script: path.join(repoRoot, "src", "service", "event-service.mjs"),
      healthUrl: `http://127.0.0.1:${servicePort}/health`
    },
    {
      name: "paperclip",
      title: "paperclip-adapter",
      script: path.join(repoRoot, "src", "adapter", "paperclip-adapter.mjs"),
      healthUrl: `http://127.0.0.1:${paperclipPort}/health`
    }
  ];
}

function isPortOccupied(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;

    const done = (value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(value);
    };

    socket.setTimeout(600);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

async function assertPortsFree(services) {
  for (const def of services) {
    if (!def.healthUrl) continue;

    let url;
    try {
      url = new URL(def.healthUrl);
    } catch {
      continue;
    }

    const port = Number.parseInt(url.port, 10);
    if (!Number.isInteger(port) || port <= 0) continue;
    if (await isPortOccupied(url.hostname, port)) {
      throw new Error(`port ${port} is already in use (old agent-bridge or another process); stop it before starting`);
    }
  }
}

function readLogSlice(file, offset) {
  try {
    if (!existsSync(file)) return "";
    const stat = statSync(file);
    if (stat.size <= offset) return "";
    const content = readFileSync(file, "utf8");
    return content.slice(offset);
  } catch {
    return "";
  }
}

export function createSupervisor(options = {}) {
  const stateDir = path.resolve(options.stateDir);
  const logsDir = path.join(stateDir, "logs");
  const pidFile = path.join(stateDir, "supervisor.pid");
  const logFile = path.join(stateDir, "supervisor.log");

  const nodePath = options.nodePath ?? process.execPath;
  const repoRoot = options.repoRoot ?? ROOT;
  const baseEnv = options.env ?? process.env;
  const projectDir = path.resolve(
    options.projectDir ?? baseEnv.AGENT_BRIDGE_PROJECT_DIR ?? process.cwd()
  );
  const services = options.services ?? serviceDefinitions(repoRoot, { env: baseEnv });
  const spawnHidden = options.spawn ?? createHiddenSpawner({ logsDir });

  const manageExitCode = options.manageProcessExitCode === true;
  const restartDelayMs = Number.isFinite(options.restartDelayMs) ? options.restartDelayMs : 1500;
  const maxLogBytes = 5 * 1024 * 1024;
  const onEvent = options.onEvent ?? (() => {});

  const log = (message) => {
    try {
      logLine(logFile, message);
    } catch {
    }
    onEvent(message);
  };

  const children = new Map();
  const restartTimers = new Map();

  let stopping = false;
  let stoppingResolve = null;
  const stopped = new Promise((resolve) => {
    stoppingResolve = resolve;
  });

  let controlServer = null;
  let finishPromise = null;
  let locked = false;
  let fatalError = null;
  let daemon = options.daemonManager ?? null;
  let watcher = options.watcher ?? null;
  let watcherDisabledReason = null;
  let watcherEvents = 0;
  let shutdownInfraPromise = null;
  let shutdownOutcome = null;
  let shutdownRequestedReason = null;
  let stopPromise = null;

  const shutdownResultFile = path.join(stateDir, "supervisor.shutdown.json");
  const instance = createInstanceCredentials();

  function watcherStatus() {
    try {
      if (watcher && typeof watcher.getStatus === "function") return watcher.getStatus();
    } catch {
    }
    return createWatcherDisabledStatus(watcherDisabledReason ?? "disabled");
  }

  function recordWatcher(patch = {}) {
    const status = { ...watcherStatus(), ...patch };

    try {
      daemon?.recordWatcher?.(status);
    } catch {
    }
  }

  async function daemonStatusPayload() {
    let snapshot = {};
    try {
      snapshot = (await Promise.resolve(daemon?.getStatus?.())) ?? {};
    } catch (error) {
      snapshot = { error: error instanceof Error ? error.message : String(error) };
    }

    return { ...snapshot, watcher: watcherStatus() };
  }

  function handleWatcherEvent(event) {
    if (!event || typeof event !== "object") return;
    watcherEvents += 1;

    if (event.type === "snapshot" || event.type === "desktop-open" || event.type === "desktop-closed") {
      const open = event.type === "snapshot" ? event.open === true : event.type === "desktop-open";
      const pids = Array.isArray(event.pids) ? event.pids : [];
      recordWatcher({ state: "running", error: null, source: event.source ?? "native-handle-scan" });

      Promise.resolve()
        .then(() =>
          daemon?.handleDesktopSnapshot?.({
            open,
            pids,
            source: event.type === "snapshot" ? event.source ?? "snapshot" : event.type
          })
        )
        .catch((error) =>
          log(`daemon desktop transition error: ${error instanceof Error ? error.message : String(error)}`)
        );
      return;
    }

    if (event.type === "process-stop") {
      if (event.kind !== "codex") return;

      Promise.resolve()
        .then(() => daemon?.handleCodexProcessStop?.({ pid: event.pid, source: "process-stop" }))
        .catch((error) =>
          log(`daemon process-stop handling error: ${error instanceof Error ? error.message : String(error)}`)
        );
      return;
    }

    if (event.type === "watcher-exit" || event.type === "watcher-error") {
      const message = event.message ?? event.stderr ?? `codex watcher stopped (code=${event.code ?? "unknown"})`;
      recordWatcher({ state: "error", error: String(message).slice(-500) });
      log(`desktop watcher reported: ${String(message).slice(0, 300)}`);
    }
  }

  async function stopInfrastructure(reason) {
    const outcome = {
      ok: true,
      reason,
      watcher: { ok: true },
      daemon: null
    };

    if (watcher) {
      try {
        await Promise.resolve(watcher.stop?.());
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        outcome.watcher = { ok: false, error: message };
        outcome.ok = false;
        log(`watcher stop error: ${message}`);
      }
    }

    recordWatcher({ state: outcome.watcher.ok ? "stopped" : "error", error: outcome.watcher.error ?? null });

    if (daemon && typeof daemon.shutdown === "function") {
      // Wait for the daemon shutdown to settle; never abandon an in-flight
      // async shutdown just because a racing timer fired. All internal steps
      // (CLI stop, readiness check, helper cleanup) have their own bounds.
      try {
        const result = await Promise.resolve().then(() =>
          daemon.shutdown({ reason, source: "supervisor-shutdown" })
        );
        outcome.daemon = result && typeof result === "object"
          ? result
          : { ok: false, stopped: false, reason: "no-result" };
        if (!outcome.daemon.ok) {
          outcome.ok = false;
          log(`daemon shutdown issue: ${JSON.stringify(outcome.daemon)}`);
        } else {
          log(
            `daemon shutdown completed: stopped=${Boolean(outcome.daemon.stopped)} reason=${outcome.daemon.reason ?? "-"}${
              outcome.daemon.externalLeftRunning ? " (external daemon left running, not owned)" : ""
            }`
          );
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        outcome.daemon = { ok: false, stopped: false, reason: "shutdown-error", error: message };
        outcome.ok = false;
        log(`daemon shutdown error: ${message}`);
      }
    }

    shutdownOutcome = outcome;
    return outcome;
  }

  function ensureInfraStopped(reason) {
    if (!shutdownInfraPromise) shutdownInfraPromise = stopInfrastructure(reason);
    return shutdownInfraPromise;
  }

  function clearTimer(name) {
    const timer = restartTimers.get(name);
    if (timer) {
      clearTimeout(timer);
      restartTimers.delete(name);
    }
  }

  function clearAllTimers() {
    for (const name of [...restartTimers.keys()]) clearTimer(name);
  }

  function startChild(def) {
    if (stopping) return;
    clearTimer(def.name);

    const logFileForChild = path.join(logsDir, `${def.name}.log`);
    let logOffset = 0;
    try {
      logOffset = existsSync(logFileForChild) ? statSync(logFileForChild).size : 0;
    } catch {
      logOffset = 0;
    }

    const env = {
      ...buildServiceEnv(baseEnv, services),
      AGENT_BRIDGE_STATE_DIR: stateDir,
      AGENT_BRIDGE_PROJECT_DIR: projectDir
    };
    const child = spawnHidden(nodePath, [def.script], {
      cwd: repoRoot,
      env,
      logName: def.name
    });

    const entry = {
      def,
      child,
      pid: child.pid ?? null,
      startedAt: new Date().toISOString(),
      restarts: 0,
      logFile: logFileForChild,
      logOffset
    };
    children.set(def.name, entry);
    log(`started ${def.name}${entry.pid ? ` pid=${entry.pid}` : ""}`);

    child.once("error", (error) => {
      log(`child ${def.name} error: ${error?.message ?? String(error)}`);
    });

    child.once("exit", (code, signal) => {
      if (children.get(def.name) === entry) children.delete(def.name);
      log(`child ${def.name} exited code=${code ?? "null"} signal=${signal ?? "none"}`);

      if (stopping) {
        if (children.size === 0) void finish();
        return;
      }

      const tail = readLogSlice(entry.logFile, entry.logOffset);
      if (/EADDRINUSE|address already in use/i.test(tail)) {
        void failFatal(
          `port conflict in ${def.name}: ${tail.split(/\r?\n/).filter((line) => /EADDRINUSE|address already in use/i.test(line)).slice(-1)[0] ?? "address in use"}`
        );
        return;
      }

      const timer = setTimeout(() => {
        restartTimers.delete(def.name);
        entry.restarts += 1;
        startChild(def);
      }, restartDelayMs);
      restartTimers.set(def.name, timer);
    });
  }

  function killEntry(entry, signal = undefined) {
    if (!entry) return;
    try {
      if (signal) entry.child.kill(signal);
      else entry.child.kill();
    } catch {
      if (entry.pid) {
        try {
          process.kill(entry.pid, signal ?? "SIGTERM");
        } catch {
        }
      }
    }
  }

  async function failFatal(message) {
    if (stopping) return;
    fatalError = message;
    stopping = true;
    log(`fatal: ${message}`);
    clearAllTimers();
    ensureInfraStopped("fatal");

    if (children.size === 0) {
      await finish();
      return;
    }

    for (const entry of [...children.values()]) killEntry(entry);
    const forceTimer = setTimeout(() => {
      for (const entry of [...children.values()]) killEntry(entry, "SIGKILL");
    }, 5000);
    forceTimer.unref?.();
  }

  async function finish() {
    if (finishPromise) return finishPromise;
    finishPromise = (async () => {
      clearAllTimers();
      let infra = shutdownOutcome;
      if (shutdownInfraPromise) {
        try {
          infra = await shutdownInfraPromise;
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          infra = {
            ok: false,
            watcher: { ok: true },
            daemon: { ok: false, stopped: false, reason: "shutdown-error", error: message }
          };
          log(`infrastructure shutdown error: ${message}`);
        }
      }
      const infraOk = !infra || infra.ok !== false;

      try {
        await controlServer?.close();
      } catch {
      }

      const summary = {
        ok: infraOk && !fatalError,
        complete: infraOk,
        stopped: true,
        pid: process.pid,
        instanceId: instance.instanceId,
        reason: shutdownRequestedReason ?? (fatalError ? "fatal" : "shutdown"),
        finishedAt: new Date().toISOString(),
        infra: infra ?? null,
        fatalError: fatalError ?? null
      };

      try {
        writePidFile(shutdownResultFile, summary);
      } catch {
      }

      if (infraOk) {
        removeControlFile(stateDir);
        removeLockFile(stateDir);
        removePidFile(pidFile);
      } else {
        log("supervisor stop incomplete; preserving state/control files for recovery");
      }

      if (fatalError) {
        log(`supervisor stopped with fatal error: ${fatalError}`);
        if (manageExitCode) process.exitCode = 1;
      } else if (!infraOk) {
        log(
          `supervisor stopped with incomplete shutdown: ${JSON.stringify(infra?.daemon ?? infra)}`
        );
        if (manageExitCode) process.exitCode = 1;
      } else {
        log("supervisor stopped");
      }
      stoppingResolve?.(summary);
      return summary;
    })();
    return finishPromise;
  }

  async function start() {
    const lock = await acquireSupervisorLock(
      stateDir,
      { pid: process.pid, instanceId: instance.instanceId },
      { isAlive: options.isAlive ?? isProcessAlive, handshakeWaitMs: options.handshakeWaitMs }
    );

    if (!lock.acquired) {
      if (lock.reason === "already-running") {
        throw new Error(`supervisor already running pid=${lock.pid}`);
      }

      throw new Error(
        `state dir is locked by live pid=${lock.pid ?? "unknown"} but ownership handshake failed; refusing to touch it`
      );
    }

    locked = true;
    try {
      controlServer = createControlServer({
        stateDir,
        instanceId: instance.instanceId,
        token: instance.token,
        onStop: (reason) => {
          void stop(reason);
        },
        getDaemonStatus: async () => (await daemonStatusPayload()),
        onDaemonStart: async (info) => {
          if (!daemon || typeof daemon.manualStart !== "function") {
            return { ok: false, error: "daemon lifecycle is not configured" };
          }

          const result = await daemon.manualStart({ reason: info?.reason ?? "control", source: "control" });
          log(`manual daemon start via control: ok=${result?.ok}`);
          return result;
        },
        onDaemonStop: async (info) => {
          if (!daemon || typeof daemon.manualStop !== "function") {
            return { ok: false, error: "daemon lifecycle is not configured" };
          }

          const result = await daemon.manualStop({ reason: info?.reason ?? "control", source: "control" });
          log(`manual daemon stop via control: ok=${result?.ok}`);
          return result;
        },
        onDaemonRecover: async (info) => {
          if (!daemon || typeof daemon.recover !== "function") {
            return { ok: false, error: "daemon lifecycle is not configured" };
          }

          const result = await daemon.recover({ reason: info?.reason ?? "control-recover", source: "control" });
          log(`manual daemon recover via control: ok=${result?.ok}`);
          return result;
        }
      });

      const control = await controlServer.start();
      writeControlFile(stateDir, {
        version: 1,
        pid: process.pid,
        port: control.port,
        token: instance.token,
        instanceId: instance.instanceId,
        startedAt: new Date().toISOString(),
        stateDir
      });

      migrateLegacyState({ stateDir, projectDir });
      migratePaperclipLocalConfig({ stateDir, projectDir });
      ensureLocalToken({ stateDir });
      removePidFile(shutdownResultFile);
      if (options.checkPorts !== false) await assertPortsFree(services);

      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      const mainLog = path.join(logsDir, "supervisor.log");
      if (existsSync(mainLog)) {
        try {
          const size = statSync(mainLog).size;
          if (size > maxLogBytes) appendFileSync(mainLog, "[log-rotation] supervisor log exceeded limit\n", "utf8");
        } catch {
        }
      }

      writePidFile(pidFile, {
        pid: process.pid,
        state: "running",
        startedAt: new Date().toISOString(),
        services: services.map((item) => item.name)
      });
      log(`supervisor started pid=${process.pid} stateDir=${stateDir}`);

      if (!daemon) {
        daemon = createCodexDaemonManager({
          stateDir,
          env: baseEnv,
          resetOverrideOnInit: true,
          log: (message) => log(`[daemon] ${message}`),
          ...(options.daemonOptions ?? {})
        });
      }

      if (daemon?.ready && typeof daemon.ready.then === "function") {
        Promise.resolve(daemon.ready).catch((error) =>
          log(`[daemon] init error: ${error instanceof Error ? error.message : String(error)}`)
        );
      }

      const explicitlyDisabled =
        options.watchDesktop === false || String(baseEnv.AGENT_BRIDGE_DESKTOP_WATCH ?? "") === "0";
      if (!watcher && process.platform !== "win32") {
        watcherDisabledReason = "unsupported-platform";
      } else if (!watcher && explicitlyDisabled) {
        watcherDisabledReason = "disabled";
      }

      if (watcher || (!explicitlyDisabled && process.platform === "win32")) {
        if (!watcher) {
          watcher = createDesktopWatcherController({
            env: baseEnv,
            nodePath,
            log: (message) => log(`[watcher] ${message}`),
            scanIntervalMs: options.watchScanIntervalMs,
            snapshotIntervalMs: options.watchSnapshotIntervalMs,
            matchRoot: options.watchMatchRoot ?? baseEnv.AGENT_BRIDGE_DESKTOP_MATCH_ROOT,
            restartDelayMs: options.watcherRestartDelayMs
          });
        }

        try {
          recordWatcher({ state: "starting", source: "native-handle-scan", error: null });
          watcher.start(handleWatcherEvent);
          recordWatcher({ state: watcherStatus().state === "not-started" ? "starting" : watcherStatus().state });
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          watcherDisabledReason = `start-failed:${message}`;
          recordWatcher({ state: "error", error: message });
          log(`desktop watcher failed to start: ${message}`);
        }
      } else {
        recordWatcher({ state: watcherDisabledReason ?? "disabled" });
      }

      for (const def of services) startChild(def);

      return { stateDir, pid: process.pid, controlPort: control.port };
    } catch (error) {
      if (controlServer) {
        try {
          await controlServer.close();
        } catch {
        }
      }

      if (locked) {
        removeControlFile(stateDir);
        removeLockFile(stateDir);
        removePidFile(pidFile);
        locked = false;
      }

      throw error;
    }
  }

  function stop(reason = "requested") {
    if (stopPromise) return stopPromise;
    stopPromise = (async () => {
      stopping = true;
      shutdownRequestedReason = reason;
      log(`supervisor stopping (${reason})`);
      clearAllTimers();
      shutdownInfraPromise = ensureInfraStopped(reason);

      if (children.size === 0) {
        await finish();
        return stopped;
      }

      for (const entry of [...children.values()]) killEntry(entry);
      const forceTimer = setTimeout(() => {
        for (const entry of [...children.values()]) killEntry(entry, "SIGKILL");
      }, 5000);
      forceTimer.unref?.();
      await Promise.race([
        stopped,
        new Promise((resolve) => setTimeout(resolve, 9000))
      ]);
      clearTimeout(forceTimer);
      await finish();
      return stopped;
    })();
    return stopPromise;
  }

  function status() {
    const pidRecord = readPidFile(pidFile);
    let daemonSnapshot = null;
    try {
      daemonSnapshot = daemon?.getStatus?.() ?? null;
    } catch {
    }

    return {
      supervisor: {
        pid: pidRecord?.pid ?? null,
        alive: pidRecord?.pid ? isProcessAlive(pidRecord.pid) : false,
        state: pidRecord?.state ?? "unknown",
        stateDir
      },
      children: [...children.values()].map((entry) => ({
        name: entry.def.name,
        pid: entry.pid,
        alive: entry.pid ? isProcessAlive(entry.pid) : false,
        startedAt: entry.startedAt
      })),
      daemon: daemonSnapshot,
      watcher: watcherStatus()
    };
  }

  return {
    start,
    stop,
    status,
    pidFile,
    logsDir,
    logFile,
    get runtime() {
      return Object.fromEntries([...children.entries()].map(([name, entry]) => [name, entry.pid]));
    },
    get fatalError() {
      return fatalError;
    },
    get shutdownOutcome() {
      return shutdownOutcome;
    },
    shutdownResultFile
  };
}

function parseCliArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;

    const equals = arg.indexOf("=");
    if (equals !== -1) {
      args[arg.slice(2, equals)] = arg.slice(equals + 1);
    } else {
      args[arg.slice(2)] = argv[index + 1];
      index += 1;
    }
  }
  return args;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  const stateDir = args["state-dir"] ?? process.env.AGENT_BRIDGE_STATE_DIR;
  if (!stateDir) {
    console.error("supervisor requires --state-dir");
    process.exit(1);
  }

  const projectDir = args["project-dir"] ?? process.env.AGENT_BRIDGE_PROJECT_DIR ?? process.cwd();
  const supervisor = createSupervisor({ stateDir, projectDir, manageProcessExitCode: true });

  let shutdownRequested = false;
  const shutdown = async (reason) => {
    if (shutdownRequested) return;
    shutdownRequested = true;

    let result = null;
    try {
      result = await supervisor.stop(reason);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
      return;
    }

    const ok = Boolean(result?.ok !== false && result?.complete !== false);
    process.exit(ok ? 0 : 1);
  };

  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));
  process.once("SIGBREAK", () => void shutdown("SIGBREAK"));
  await supervisor.start();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
