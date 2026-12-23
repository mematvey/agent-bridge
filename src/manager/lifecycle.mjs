import path from "node:path";
import { existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import { readPidFile, isProcessAlive, writePidFile } from "./process-utils.mjs";
import {
  controlRequest,
  handshakeSupervisor,
  readControlFile,
  removeControlFile,
  removeLockFile
} from "./control.mjs";
import { listCodexProcesses, readCodexDaemonState } from "./codex-daemon.mjs";

export const SHUTDOWN_RESULT_FILE = "supervisor.shutdown.json";

export function shutdownResultPath(stateDir) {
  return path.join(path.resolve(stateDir), SHUTDOWN_RESULT_FILE);
}

export function readShutdownResult(stateDir) {
  const file = shutdownResultPath(stateDir);

  try {
    if (!existsSync(file)) return null;
    const value = JSON.parse(readFileSync(file, "utf8"));
    return value && typeof value === "object" ? value : null;
  } catch {
    return null;
  }
}

export function listSupervisorProcesses(stateDir) {
  const pidFile = path.join(stateDir, "supervisor.pid");
  const record = readPidFile(pidFile);
  if (!record?.pid) return { pidFile, record: null, processes: [] };

  return {
    pidFile,
    record,
    processes: [
      {
        role: "supervisor",
        pid: record.pid,
        alive: isProcessAlive(record.pid),
        executable: record.executable ?? null
      }
    ]
  };
}

function cleanupStale(stateDir, pidFile, options = {}) {
  if (options.clear === false) return;

  try {
    unlinkSync(pidFile);
  } catch {
  }

  removeControlFile(stateDir);
  removeLockFile(stateDir);

  try {
    unlinkSync(shutdownResultPath(stateDir));
  } catch {
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizedProcPid(proc) {
  return Number(proc?.ProcessId ?? proc?.pid ?? proc?.processId ?? NaN);
}

function procMatchesIdentity(proc, identity) {
  if (!proc || !identity || !identity.pid) return false;
  if (normalizedProcPid(proc) !== Number(identity.pid)) return false;

  const exe = String(proc.ExecutablePath ?? proc.executablePath ?? proc.path ?? "");
  if (identity.executablePath && exe) {
    const a = exe.trim().replace(/\//g, "\\").toLowerCase();
    const b = String(identity.executablePath).trim().replace(/\//g, "\\").toLowerCase();
    if (a !== b) return false;
  }

  const cmd = String(proc.CommandLine ?? proc.commandLine ?? proc.cmdline ?? "");
  if (identity.commandLine && cmd && cmd.trim() !== String(identity.commandLine).trim()) return false;

  const procBirth = Number.isFinite(proc.creationMs)
    ? proc.creationMs
    : proc.CreationDate ?? proc.creationDate
      ? Date.parse(proc.CreationDate ?? proc.creationDate)
      : NaN;
  const identityBirth = Date.parse(identity.birthTime ?? "");
  if (Number.isFinite(procBirth) && Number.isFinite(identityBirth)) {
    if (Math.abs(procBirth - identityBirth) > 1500) return false;
  }

  return true;
}

async function resolveDaemonLeftover(stateDir, options = {}) {
  const daemonState = readCodexDaemonState(stateDir);
  const owned = daemonState.owner === "auto" || daemonState.owner === "manual";
  const pending = Boolean(daemonState.pendingHelperCleanup);

  const result = {
    ok: true,
    checked: false,
    owned,
    pendingCleanup: pending,
    helpersLeft: Array.isArray(daemonState.pendingHelperCleanup?.helpers)
      ? daemonState.pendingHelperCleanup.helpers.length
      : 0,
    daemonAlive: false,
    daemonPid: owned ? daemonState.pid ?? daemonState.identity?.pid ?? null : null,
    error: null
  };
  if (!owned && !pending) return result;

  result.checked = true;
  if (result.daemonPid && options.isAlive && options.isAlive(result.daemonPid)) {
    result.daemonAlive = true;
    result.ok = false;
    result.error = `owned daemon process is still alive (pid=${result.daemonPid}, owner=${daemonState.owner})`;
    return result;
  }

  const listProcesses = options.listProcesses ?? (() => listCodexProcesses());
  let procs;
  try {
    const listed = await listProcesses();
    procs = Array.isArray(listed?.processes)
      ? listed.processes
      : Array.isArray(listed)
        ? listed
        : [];
  } catch (error) {
    result.ok = false;
    result.error = `process query failed while verifying shutdown: ${error instanceof Error ? error.message : String(error)}`;
    return result;
  }

  if (owned) {
    const identity = daemonState.identity;
    if (identity && identity.pid) {
      const live = procs.find((proc) => procMatchesIdentity(proc, identity));
      if (live) {
        result.daemonAlive = true;
        result.ok = false;
        result.error = `owned daemon process is still alive (pid=${identity.pid}, owner=${daemonState.owner})`;
      }
    } else if (daemonState.pid) {
      const live = procs.find((proc) => normalizedProcPid(proc) === Number(daemonState.pid));
      if (live) {
        result.daemonAlive = true;
        result.ok = false;
        result.error = `tracked daemon process is still alive (pid=${daemonState.pid}, owner=${daemonState.owner}); identity could not be re-verified`;
      }
    }
  }

  if (pending) {
    const pendingHelpers = Array.isArray(daemonState.pendingHelperCleanup?.helpers)
      ? daemonState.pendingHelperCleanup.helpers
      : [];
    const alivePids = [];
    for (const item of pendingHelpers) {
      const pid = Number(item?.pid ?? item?.identity?.pid ?? NaN);
      if (!Number.isInteger(pid)) continue;

      const live = procs.find((proc) => normalizedProcPid(proc) === pid);
      if (live && (!item.identity || procMatchesIdentity(live, item.identity))) {
        alivePids.push(pid);
      }
    }

    result.helpersAlive = alivePids;
    result.ok = false;
    result.error =
      alivePids.length > 0
        ? `leftover daemon helper(s) are still alive: ${alivePids.join(",")}; run agent-bridge daemon recover`
        : `pendingHelperCleanup state remains (${pendingHelpers.length} recorded helper(s)); run agent-bridge daemon recover to verify and clear`;
  }

  return result;
}

function manualRecoveryHint(stateDir) {
  return `agent-bridge daemon recover (verified helper cleanup); for a verified owned daemon use agent-bridge daemon stop; state dir: ${stateDir}`;
}

export async function stopManaged(stateDir, options = {}) {
  const pidFile = path.join(stateDir, "supervisor.pid");
  const state = listSupervisorProcesses(stateDir);
  const control = readControlFile(stateDir);
  const recordedResult = readShutdownResult(stateDir);
  const isAlive = options.isAlive ?? isProcessAlive;
  const expectedPid = control?.pid ?? state.record?.pid ?? null;
  const manualRecovery = manualRecoveryHint(stateDir);

  async function evaluate({ liveness, extra = {} }) {
    const daemon = await resolveDaemonLeftover(stateDir, options);
    const complete = Boolean(liveness) && daemon.ok;
    const result = {
      ok: complete,
      stopped: complete,
      complete,
      pid: expectedPid,
      reason: complete
        ? extra.reason ?? "control-stopped"
        : !liveness
          ? "supervisor-still-alive"
          : daemon.daemonAlive
            ? "daemon-still-running"
            : "daemon-state-unknown",
      pidFile,
      daemon,
      ...(extra.shutdownResult ? { shutdownResult: extra.shutdownResult } : {}),
      ...(complete
        ? {}
        : {
            manualRecovery,
            error: daemon.error ?? extra.error ?? "shutdown is incomplete"
          })
    };
    if (complete) cleanupStale(stateDir, pidFile, options);

    return result;
  }

  if (!expectedPid && !state.record?.pid && !control) {
    const daemon = await resolveDaemonLeftover(stateDir, options);
    const clean = daemon.ok && !daemon.owned;
    return {
      ok: clean,
      stopped: false,
      complete: clean,
      reason: "no-pid-file",
      pidFile,
      daemon,
      ...(clean
        ? {}
        : {
            manualRecovery,
            error: daemon.error ?? "owned daemon lifecycle state remains without a supervisor"
          })
    };
  }

  if (!expectedPid || !isAlive(expectedPid)) {
    const daemon = await resolveDaemonLeftover(stateDir, options);
    if (daemon.ok && !daemon.owned) {
      if (recordedResult && recordedResult.ok === false) {
        cleanupStale(stateDir, pidFile, options);
        return {
          ok: true,
          stopped: true,
          complete: true,
          recoveredAfterIncompleteShutdown: true,
          pid: expectedPid,
          reason: "recovered-clean",
          pidFile,
          shutdownResult: recordedResult
        };
      }
      cleanupStale(stateDir, pidFile, options);
      return { ok: true, stopped: true, complete: true, pid: expectedPid, reason: "not-running", pidFile };
    }
    return {
      ok: false,
      stopped: false,
      complete: false,
      pid: expectedPid,
      reason: recordedResult?.ok === false ? "shutdown-incomplete" : "not-running-incomplete",
      pidFile,
      daemon,
      ...(recordedResult?.ok === false ? { shutdownResult: recordedResult } : {}),
      error:
        daemon.error ??
        (recordedResult?.ok === false
          ? `previous supervisor shutdown was incomplete (${recordedResult.infra?.daemon?.reason ?? recordedResult.fatalError ?? "unknown"}); state files preserved`
          : "supervisor is gone but owned daemon state remains"),
      manualRecovery
    };
  }

  if (!control) {
    return {
      ok: false,
      stopped: false,
      complete: false,
      pid: expectedPid,
      reason: "unverified-pid",
      pidFile,
      error: "supervisor.pid points to a live process, but no authenticated control file exists; refusing to kill it"
    };
  }
  const handshake = await handshakeSupervisor(stateDir, { timeoutMs: options.handshakeTimeoutMs ?? 3000 });
  if (!handshake.ok || handshake.pid !== expectedPid || handshake.instanceId !== control.instanceId) {
    if (!isAlive(expectedPid)) {
      return evaluate({ liveness: true, extra: { reason: "control-stopped" } });
    }

    return {
      ok: false,
      stopped: false,
      complete: false,
      pid: expectedPid,
      reason: "ownership-unverified",
      pidFile,
      error: "control handshake failed; refusing to kill an unverified PID"
    };
  }
  try {
    await controlRequest(
      control,
      "POST",
      "/stop",
      { pid: expectedPid, instanceId: control.instanceId, reason: options.reason ?? "cli" },
      options.stopRequestTimeoutMs ?? 5000
    );
  } catch (error) {
    if (!isAlive(expectedPid)) {
      return evaluate({ liveness: true, extra: { reason: "control-stopped" } });
    }

    return {
      ok: false,
      stopped: false,
      complete: false,
      pid: expectedPid,
      reason: "stop-request-failed",
      pidFile,
      error: error instanceof Error ? error.message : String(error)
    };
  }

  // Budget covers watcher stop, standard daemon stop, readiness verification,
  // bounded helper cleanup and child service termination.
  const deadline = Date.now() + (options.timeoutMs ?? 120000);
  while (Date.now() < deadline) {
    if (!isAlive(expectedPid)) break;
    await sleep(100);
  }

  if (isAlive(expectedPid)) {
    return {
      ok: false,
      stopped: false,
      complete: false,
      pid: expectedPid,
      reason: "stop-timeout",
      pidFile,
      error: "supervisor acknowledged stop but did not exit before timeout; state/control preserved",
      manualRecovery
    };
  }
  const result = await evaluate({ liveness: true, extra: { reason: "control-stopped" } });
  return result;
}

export function cleanupLogs(stateDir, options = {}) {
  const logsDir = path.join(stateDir, "logs");
  if (!existsSync(logsDir)) return { removed: [] };

  const removed = [];
  const keep = Number.isFinite(options.keep) ? options.keep : 0;
  const files = readdirSync(logsDir).filter((name) => name.endsWith(".log"));
  const toRemove = keep > 0 ? files.slice(0, Math.max(0, files.length - keep)) : files;

  for (const name of toRemove) {
    try {
      unlinkSync(path.join(logsDir, name));
      removed.push(name);
    } catch {
    }
  }

  return { removed };
}

export function writeInstallManifest(stateDir, manifest) {
  const file = path.join(stateDir, "install.json");
  writePidFile(file, manifest);
  return file;
}
