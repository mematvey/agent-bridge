import { operations, deletionRule } from "../shared/management.mjs";
import { readLocalToken } from "../shared/auth.mjs";
import { isLoopbackUrl, postJson } from "../shared/http.mjs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { resolveStateDir } from "../shared/state.mjs";
import { requestUserConfirmation, decideConfirmation } from "../manager/confirmation.mjs";
import { listSupervisorProcesses, stopManaged, cleanupLogs, readShutdownResult } from "../manager/lifecycle.mjs";
import { isProcessAlive, createHiddenSpawner, readPidFile } from "../manager/process-utils.mjs";
import { handshakeSupervisor, controlRequest } from "../manager/control.mjs";
import {
  createCodexDaemonManager,
  readCodexDaemonState,
  formatDaemonStatus
} from "../manager/codex-daemon.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SUPERVISOR_PATH = path.join(ROOT, "src", "manager", "supervisor.mjs");

function parseArgs(argv) {
  const args = { _: [] };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }

    if (!arg.startsWith("--")) {
      args._.push(arg);
      continue;
    }

    const equals = arg.indexOf("=");

    if (equals !== -1) {
      args[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }

    const next = argv[index + 1];

    if (next !== undefined && !next.startsWith("--")) {
      args[arg.slice(2)] = next;
      index += 1;
    } else {
      args[arg.slice(2)] = true;
    }
  }

  return args;
}

function printHelp() {
  console.log(`Usage: agent-bridge <command> [options]

Manual-only commands (no Windows autostart):
  start              Confirm as physical user, spawn detached hidden supervisor
  status             Show supervisor/child/daemon lifecycle status and health
  stop               Confirm as physical user, stop own supervisor and owned daemon cooperatively
  daemon start       Start Codex daemon (Desktop open: follows Desktop close; Desktop closed: manual until bridge stop or next Desktop open/close)
  daemon stop        Stop verified Codex daemon for this CODEX_HOME + helper cleanup
  daemon recover     Retry verified helper cleanup from persisted pending cleanup state
  daemon status      Show Codex daemon lifecycle status (human or --json)
  register           Register project/session/thread route
  register-project   Register project-only route (project + codex-thread, no session yet)
  list | routes      List routes (no secrets)
  credentials        Manage per-agent Paperclip credentials (set/list/remove, redacted)
  submit-result      Submit task result (alias: submit) from any cwd
  submit-task        Submit a new task to MultiTool (--new-session creates a fresh session first)
  create-session     Create a new empty MultiTool chat in a registered project
  session-access     Get/set/clear the persistent default confirmation mode for future new sessions
  retry-notification Retry Codex result delivery for completed task with failed/deferred notification
  ${Object.keys(operations).map(name => name.replaceAll("_", "-")).join("\n  ")}
  help               Show this help

Session management uses --project <path> and --session <id> or --task <id>.
stop-session requires --run-id. Previews and confirm-delete use --ids <id,id>.
confirm-delete requires --token <preview token> --confirmed.
${deletionRule}

Options:
  --state-dir <path>  default %LOCALAPPDATA%/AgentBridge
  --json              machine-readable output
  --non-interactive   force deny for confirm-required actions (even on TTY)`);
}

function commandResult(code, message, extra = {}) {
  return { code, message, ...extra };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tailFile(file, maxChars = 2000) {
  try {
    if (!existsSync(file)) return "";

    const text = readFileSync(file, "utf8");

    return text.slice(-maxChars);
  } catch {
    return "";
  }
}

export async function runCommand(argv, options = {}) {
  const args = parseArgs(argv);
  const command = args._[0] ?? (args.help ? "help" : "");
  const stateDir = path.resolve(args["state-dir"] ?? options.stateDir ?? resolveStateDir());
  const io = {
    stdin: options.stdin ?? process.stdin,
    stdout: options.stdout ?? process.stdout,
    stderr: options.stderr ?? process.stderr,
    confirm: options.confirm,
    env: options.env ?? process.env
  };
  const json = Boolean(args.json);
  const emit = (result) => {
    if (json) io.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    else if (result.message) io.stdout.write(`${result.message}\n`);

    return result;
  };
  const delegated = {
    register: path.join(ROOT, "src", "cli", "registry.mjs"),
    list: path.join(ROOT, "src", "cli", "registry.mjs"),
    routes: path.join(ROOT, "src", "cli", "registry.mjs"),
    credentials: path.join(ROOT, "src", "cli", "credentials.mjs"),
    credential: path.join(ROOT, "src", "cli", "credentials.mjs"),
    "submit-result": path.join(ROOT, "src", "cli", "submit-result.mjs"),
    submit: path.join(ROOT, "src", "cli", "submit-result.mjs"),
    "submit-task": path.join(ROOT, "src", "cli", "submit-task.mjs"),
    "create-session": path.join(ROOT, "src", "cli", "create-session.mjs"),
    "session-access": path.join(ROOT, "src", "cli", "session-access.mjs"),
    "register-project": path.join(ROOT, "src", "cli", "register-project.mjs"),
    "retry-notification": path.join(ROOT, "src", "cli", "retry-notification.mjs")
  };

  if (command === "help" || args.help) {
    printHelp();
    return commandResult(0, "");
  }

  const operation = command.replaceAll("-", "_");
  if (Object.hasOwn(operations, operation)) {
    try {
      const url = new URL(args.url ?? process.env.AGENT_BRIDGE_URL ?? "http://127.0.0.1:47821");
      if (!isLoopbackUrl(url)) throw new Error("Loopback service required");
      const token = readLocalToken({ stateDir, tokenFile: args["token-file"] });
      const body = {
        operation, project: args.project, task_id: args.task, session_id: args.session,
        run_id: args["run-id"], ids: args.ids?.split(","), token: args.token,
        confirmed: args.confirmed === true || args.confirmed === "true"
      };
      const response = await postJson(new URL("/management", url), body, {
        headers: { Authorization: "Bearer " + token }, timeoutMs: 40000
      });
      const result = response.json;
      io.stdout.write(JSON.stringify(result, null, 2) + "\n");
      return commandResult(result.status === "cancelling" || result.remaining?.length ? 1 : 0, "");
    } catch (error) {
      const message = error.body?.error ?? error.message;
      io.stderr.write((json ? JSON.stringify({ error: message }) : message) + "\n");
      return commandResult(1, "");
    }
  }

  if (!["start", "status", "stop", "daemon", ...Object.keys(delegated)].includes(command)) {
    io.stderr.write(`Unknown command: ${command}\n`);
    return commandResult(1, "", { error: "unknown-command" });
  }

  if (delegated[command]) {
    let argsForChild = argv.slice(1);
    if (command === "routes") argsForChild = ["list", ...argv.slice(1)];
    if (command === "credential") argsForChild = ["list", ...argv.slice(1)];
    if ((command === "list" || command === "register") && !argsForChild.some((arg) => arg === "list" || arg === "register")) {
      argsForChild = [command, ...argsForChild];
    }
    const childEnv = { ...io.env, AGENT_BRIDGE_STATE_DIR: stateDir };
    const status = await runNodeCli(delegated[command], argsForChild, io, childEnv);
    if (status.stdout) io.stdout.write(status.stdout);
    if (status.stderr) io.stderr.write(status.stderr);

    return commandResult(status.code, "", { stdout: status.stdout });
  }

  if (command === "status") {
    const supervisor = listSupervisorProcesses(stateDir);
    const handshake = await handshakeSupervisor(stateDir, { timeoutMs: 1000 });
    const pid = supervisor.record?.pid ?? handshake.pid ?? null;
    const alive = Boolean(pid && isProcessAlive(pid));
    const owned = Boolean(handshake.ok && (!supervisor.record?.pid || handshake.pid === supervisor.record.pid));

    const servicePort = process.env.AGENT_BRIDGE_PORT ?? io.env.AGENT_BRIDGE_PORT ?? "47821";
    const paperclipPort = process.env.AGENT_BRIDGE_PAPERCLIP_PORT ?? io.env.AGENT_BRIDGE_PAPERCLIP_PORT ?? "47822";

    const health = {};

    for (const [name, url] of [
      ["service", `http://127.0.0.1:${servicePort}/health`],
      ["paperclip", `http://127.0.0.1:${paperclipPort}/health`]
    ]) {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(1500) });
        health[name] = response.ok ? await response.json() : { ok: false, status: response.status };
      } catch (error) {
        health[name] = { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    let daemonStatus = null;

    if (owned && handshake.record) {
      try {
        const response = await controlRequest(handshake.record, "GET", "/daemon/status", null, 2000);
        daemonStatus = response.json ?? null;
      } catch {
        daemonStatus = null;
      }
    }

    if (!daemonStatus) {
      const persisted = readCodexDaemonState(stateDir);
      daemonStatus = { ...persisted, watcher: persisted.watcher ?? { state: "not-running" } };
    }

    const result = {
      stateDir,
      supervisor: {
        pid,
        alive,
        owned,
        state: supervisor.record?.state ?? (handshake.ok ? "running" : "unknown")
      },
      health,
      daemon: daemonStatus
    };
    const daemonLine = daemonStatus
      ? `daemon=${daemonStatus.status ?? "unknown"} owner=${daemonStatus.owner ?? "none"} desktop=${
          daemonStatus.desktop?.open === true ? "open" : daemonStatus.desktop?.open === false ? "closed" : "unknown"
        } watcher=${daemonStatus.watcher?.state ?? "unknown"}${
          daemonStatus.pendingHelperCleanup
            ? ` pendingHelperCleanup=${daemonStatus.pendingHelperCleanup.helpers?.length ?? 0} (run: agent-bridge daemon recover)`
            : ""
        }`
      : "daemon=unknown";

    const shutdownResult = readShutdownResult(stateDir);
    result.shutdown = shutdownResult;

    const shutdownLine =
      shutdownResult && shutdownResult.ok === false
        ? `shutdown=incomplete reason=${shutdownResult.infra?.daemon?.reason ?? shutdownResult.fatalError ?? "unknown"} (run: agent-bridge stop; manual: agent-bridge daemon recover)`
        : null;

    emit({
      ...result,
      message: `supervisor pid=${result.supervisor.pid ?? "-"} alive=${result.supervisor.alive} owned=${result.supervisor.owned}\nservice=${health.service?.ok ?? false} paperclip=${health.paperclip?.ok ?? false}\n${daemonLine}${shutdownLine ? `\n${shutdownLine}` : ""}`
    });

    return commandResult(0, "", result);
  }

  if (command === "daemon") {
    const subcommand = args._[1];

    if (!["start", "stop", "status", "recover"].includes(subcommand)) {
      const message = "Usage: agent-bridge daemon <start|stop|recover|status> [--json]";
      io.stderr.write(`${message}\n`);
      return commandResult(1, "", { error: "unknown-daemon-command" });
    }

    const handshake = await handshakeSupervisor(stateDir, { timeoutMs: 1500 });
    let result;
    let viaSupervisor = false;

    if (handshake.ok && handshake.record) {
      viaSupervisor = true;

      try {
        if (subcommand === "status") {
          const response = await controlRequest(handshake.record, "GET", "/daemon/status", null, 10000);
          result = response.json ?? { ok: true };
        } else {
          const response = await controlRequest(
            handshake.record,
            "POST",
            `/daemon/${subcommand}`,
            { pid: handshake.pid, instanceId: handshake.instanceId, reason: "cli" },
            90000
          );
          result = response.json ?? { ok: true };
        }
      } catch (error) {
        const message = `daemon control request failed: ${error instanceof Error ? error.message : String(error)}`;
        emit({ ok: false, error: message, message: `Error: ${message}` });
        return commandResult(1, "", { ok: false, error: "control-request-failed" });
      }
    } else {
      // A live but unverified supervisor (pid/lock without a valid handshake)
      // must not be bypassed by a standalone manager running against the same
      // state: wait/retry and fail clearly if the supervisor stays unverified.
      const liveRecord = readPidFile(path.join(stateDir, "supervisor.pid"));

      if (liveRecord?.pid && isProcessAlive(liveRecord.pid)) {
        const deadline = Date.now() + (Number.isFinite(options.supervisorHandshakeWaitMs) ? options.supervisorHandshakeWaitMs : 8000);
        let verified = null;

        while (Date.now() < deadline) {
          await sleep(250);

          const retry = await handshakeSupervisor(stateDir, { timeoutMs: 1500 });

          if (retry.ok && retry.record) {
            verified = retry;
            break;
          }

          if (!isProcessAlive(liveRecord.pid)) break;
        }

        if (verified) {
          viaSupervisor = true;

          try {
            if (subcommand === "status") {
              const response = await controlRequest(verified.record, "GET", "/daemon/status", null, 10000);
              result = response.json ?? { ok: true };
            } else {
              const response = await controlRequest(
                verified.record,
                "POST",
                `/daemon/${subcommand}`,
                { pid: verified.pid, instanceId: verified.instanceId, reason: "cli" },
                90000
              );
              result = response.json ?? { ok: true };
            }
          } catch (error) {
            const message = `daemon control request failed: ${error instanceof Error ? error.message : String(error)}`;
            emit({ ok: false, error: message, message: `Error: ${message}` });
            return commandResult(1, "", { ok: false, error: "control-request-failed" });
          }
        } else if (isProcessAlive(liveRecord.pid)) {
          const message = `supervisor pid=${liveRecord.pid} is alive but its control handshake could not be verified; refusing standalone daemon ${subcommand} against a live unverified supervisor (check agent-bridge status / stop the bridge or retry)`;
          if (json) emit({ ok: false, error: message, reason: "supervisor-handshake-unverified" });
          else io.stderr.write(`Error: ${message}\n`);

          return commandResult(1, "", { ok: false, error: "supervisor-handshake-unverified", pid: liveRecord.pid });
        }
      }

      if (!viaSupervisor) {
        const manager = createCodexDaemonManager({
          stateDir,
          env: io.env,
          log: () => {}
        });

        try {
          await manager.ready;
          if (subcommand === "status") {
            result = await manager.refreshStatus();
          } else if (subcommand === "start") {
            result = await manager.manualStart();
          } else if (subcommand === "recover") {
            result = await manager.recover({ reason: "cli" });
          } else {
            result = await manager.manualStop();
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          result = { ok: false, error: message, status: "error" };
        } finally {
          manager.dispose();
        }
      }
    }

    const action = result?.action ?? subcommand;
    result = { ...(result ?? {}), viaSupervisor, action };
    const ok = result.ok !== false;

    // Keep explicit external-policy outcomes truthful: external is never stopped by bridge.
    if (ok && result.externalLeftRunning === true) result.stopped = false;

    if (result.manualRecovery && ok === false) {
      const detail = result.error ?? result.lastError ?? "unknown error";
      result = { ...result, error: detail };
    }

    if (json) {
      emit(result);
    } else if (subcommand === "status") {
      io.stdout.write(`${formatDaemonStatus(result)}\n`);
    } else if (!ok) {
      io.stdout.write(`Daemon ${subcommand} failed: ${result.error ?? "unknown error"}\n`);
      io.stdout.write(`${formatDaemonStatus(result)}\n`);
      if (result.manualRecovery) io.stdout.write(`Recovery: ${result.manualRecovery}\n`);
    } else if (result.reason === "external-daemon-left-running" || result.externalLeftRunning || result.owner === "external") {
      io.stdout.write(`Daemon ${subcommand}: external daemon left running (not stopped by bridge)\n`);
      io.stdout.write(`${formatDaemonStatus(result)}\n`);
    } else if (subcommand === "stop" && result.stopped === false) {
      io.stdout.write(`Daemon ${subcommand} did not stop a daemon (${result.reason ?? "no-owned-daemon"})\n`);
      io.stdout.write(`${formatDaemonStatus(result)}\n`);
    } else {
      const already = result.alreadyStopped ? " (already stopped)" : result.alreadyRunning ? " (already running)" : "";
      const owner = result.owner ?? result.result?.owner ?? "none";
      io.stdout.write(`Daemon ${subcommand} ok${already} owner=${owner}\n`);
      io.stdout.write(`${formatDaemonStatus(result)}\n`);
    }

    return commandResult(ok ? 0 : 1, "", result);
  }

  if (args.yes === true) {
    emit({
      ok: false,
      denied: true,
      reason: "yes-flag-not-supported",
      message: `--yes is not supported: operation "${command}" requires physical confirmation in an interactive console.`
    });

    return commandResult(2, "", { denied: true, reason: "yes-flag-not-supported" });
  }

  const decision = decideConfirmation(command, {
    stdin: io.stdin,
    interactive: options.interactive,
    yes: false,
    nonInteractive: args["non-interactive"] === true
  });

  if (!decision.allowed) {
    emit({
      ok: false,
      denied: true,
      reason: decision.reason,
      message: `Operation "${command}" requires explicit confirmation by the physical user in an interactive console. Denied by default in headless/non-interactive mode.`
    });

    return commandResult(2, "", { denied: true, reason: decision.reason });
  }

  const confirmed = await requestUserConfirmation(command, {
    stdin: io.stdin,
    stdout: io.stdout,
    confirm: io.confirm
  });

  if (!confirmed) {
    emit({ ok: false, denied: true, message: `Operation "${command}" was not confirmed.` });
    return commandResult(2, "", { denied: true });
  }

  if (command === "stop") {
    const stopped = await stopManaged(stateDir, options);
    const ok = stopped.ok === true && stopped.stopped === true && stopped.complete !== false;
    const cleaned = ok ? cleanupLogs(stateDir, { keep: 2 }) : { removed: [] };

    emit({
      ok,
      ...stopped,
      logsRemoved: cleaned.removed.length,
      message: ok
        ? `Stopped own supervisor pid=${stopped.pid ?? "-"} (${stopped.reason})`
        : `Could not completely stop supervisor: ${stopped.error ?? stopped.reason}${
            stopped.manualRecovery ? `\nRecovery: ${stopped.manualRecovery}` : ""
          }`
    });

    return commandResult(ok ? 0 : 1, "", stopped);
  }

  const existing = await handshakeSupervisor(stateDir, { timeoutMs: 700 });

  if (existing.ok) {
    emit({ ok: true, alreadyRunning: true, pid: existing.pid, message: `Supervisor already running pid=${existing.pid}` });
    return commandResult(0, "", { alreadyRunning: true, pid: existing.pid });
  }

  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  const spawner = options.spawn ?? createHiddenSpawner({ logsDir: path.join(stateDir, "logs") });
  const child = spawner(process.execPath, [SUPERVISOR_PATH, "--state-dir", stateDir, "--project-dir", io.env.AGENT_BRIDGE_PROJECT_DIR ?? ROOT], {
    cwd: ROOT,
    env: { ...io.env, AGENT_BRIDGE_STATE_DIR: stateDir },
    detached: true,
    logName: "supervisor"
  });

  child.unref?.();

  const timeoutMs = Number.isFinite(options.startTimeoutMs) ? options.startTimeoutMs : 5000;
  const deadline = Date.now() + timeoutMs;
  let started = null;

  while (Date.now() < deadline) {
    await sleep(100);

    const handshake = await handshakeSupervisor(stateDir, { timeoutMs: 500 });

    if (handshake.ok && handshake.pid === child.pid) {
      started = handshake;
      break;
    }

    if (child.exitCode !== null && child.exitCode !== undefined) break;
  }

  if (!started) {
    const tail = tailFile(path.join(stateDir, "logs", "supervisor.log"));
    const message = `Supervisor failed to start${tail ? `: ${tail.trim().split(/\r?\n/).slice(-1)[0]}` : ""}`;
    emit({ ok: false, started: false, pid: child.pid ?? null, stateDir, error: "start-failed", message });
    return commandResult(1, "", { started: false, error: "start-failed" });
  }

  emit({ ok: true, started: true, pid: started.pid, controlPort: started.port, stateDir, message: `Supervisor started hidden pid=${started.pid} stateDir=${stateDir}` });

  return commandResult(0, "", { started: true, pid: started.pid });
}

function runNodeCli(script, argv, io, env = io.env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, ...argv], {
      cwd: ROOT,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", () => resolve({ code: 1, stdout, stderr }));
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
}

async function main() {
  const result = await runCommand(process.argv.slice(2));
  process.exitCode = result.code;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
