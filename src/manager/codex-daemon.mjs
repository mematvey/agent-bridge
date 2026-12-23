import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { isProcessAlive } from "./process-utils.mjs";

export const DAEMON_STATE_FILE = "codex-daemon.json";
export const DAEMON_LOCK_FILE = "codex-daemon.lock";
export const CLI_PACKAGE_VERSION = "0.179.0";

export class CodexDaemonError extends Error {
  constructor(message, code = "codex_daemon_error", details = {}) {
    super(message);
    this.name = "CodexDaemonError";
    this.code = code;
    this.details = details;
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function stripLongPathPrefix(value) {
  if (typeof value !== "string") return value;

  if (/^\\\\\?\\/i.test(value)) return value.slice(4);

  return value;
}

export function normalizeWinPath(value) {
  if (typeof value !== "string") return "";

  let normalized = stripLongPathPrefix(value.trim());
  normalized = normalized.replace(/\//g, "\\");

  while (normalized.length > 3 && normalized.endsWith("\\")) normalized = normalized.slice(0, -1);

  return normalized.toLowerCase();
}

export function sameWinPath(left, right) {
  const a = normalizeWinPath(left);
  const b = normalizeWinPath(right);

  return Boolean(a && b && a === b);
}

export function isPathInside(parent, candidate) {
  const root = normalizeWinPath(parent);
  const child = normalizeWinPath(candidate);

  if (!root || !child) return false;
  if (child === root) return true;

  return child.startsWith(root.endsWith("\\") ? root : `${root}\\`);
}

export function resolveCodexHome(options = {}) {
  const env = options.env ?? process.env;
  const explicit = options.codexHome ?? env.CODEX_HOME;

  if (typeof explicit === "string" && explicit.trim()) {
    return path.resolve(stripLongPathPrefix(explicit.trim()));
  }

  const profile = env.USERPROFILE || os.homedir();

  return path.resolve(path.join(profile, ".codex"));
}

export function resolveCodexCliPath(options = {}) {
  const env = options.env ?? process.env;
  const explicit = options.cliPath ?? env.AGENT_BRIDGE_CODEX_CLI ?? env.AGENT_BRIDGE_CODEX_CLI_PATH;

  if (typeof explicit === "string" && explicit.trim()) {
    return path.resolve(stripLongPathPrefix(explicit.trim()));
  }

  const base =
    (typeof env.AGENT_BRIDGE_LOCALAPPDATA === "string" && env.AGENT_BRIDGE_LOCALAPPDATA.trim()) ||
    (typeof env.LOCALAPPDATA === "string" && env.LOCALAPPDATA.trim()) ||
    path.join(os.homedir(), "AppData", "Local");
  const binName = process.platform === "win32" ? "codex.cmd" : "codex";
  const primary = path.join(path.resolve(base), "AgentBridge", "codex-cli", "node_modules", ".bin", binName);

  if (existsSync(primary) || !options.stateDir) return primary;

  const alternate = path.join(path.resolve(options.stateDir), "codex-cli", "node_modules", ".bin", binName);

  return existsSync(alternate) ? alternate : primary;
}

export function codexCliInstallCommand(cliPath) {
  const normalized = stripLongPathPrefix(String(cliPath ?? ""));
  const parts = normalized.split(/[\\/]/);
  let prefix = null;

  if (
    parts.length >= 4 &&
    parts[parts.length - 1].toLowerCase() === "codex.cmd" &&
    parts[parts.length - 2].toLowerCase() === ".bin"
  ) {
    prefix = path.resolve(normalized, "..", "..", "..");
  } else if (parts.length >= 3) {
    prefix = path.resolve(path.dirname(normalized), "..");
  }

  return `npm install --prefix "${prefix ?? "<codex-cli-dir>"}" @openai/codex@${CLI_PACKAGE_VERSION}`;
}

export function missingCliError(cliPath) {
  return new CodexDaemonError(
    `Codex CLI not found at ${cliPath}. Install the full Codex CLI ${CLI_PACKAGE_VERSION} manually (the bridge never downloads it and never uses the MSIX codex.exe for daemon): ${codexCliInstallCommand(cliPath)}`,
    "codex_cli_missing",
    { cliPath }
  );
}

function fileExists(file) {
  try {
    return existsSync(file) && statSync(file).isFile();
  } catch {
    return false;
  }
}

export function parseJsonOutput(text) {
  const cleaned = String(text ?? "")
    .replace(/^\uFEFF/, "")
    .replace(/\u001b\[[0-9;]*m/g, "")
    .trim();

  if (!cleaned) return null;

  const tryParse = (value) => {
    try {
      const parsed = JSON.parse(value);

      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(cleaned);

  if (direct) return direct;

  const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const parsed = tryParse(lines[index]);

    if (parsed) return parsed;
  }

  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");

  if (first !== -1 && last > first) return tryParse(cleaned.slice(first, last + 1));

  return null;
}

function quoteCmdArgument(arg) {
  const value = String(arg);

  if (/[\s"&|<>^]/.test(value)) return `"${value.replace(/"/g, '\\"')}"`;

  return value;
}

export function runCodexCli(cliPath, args, options = {}) {
  if (!fileExists(cliPath)) return Promise.reject(missingCliError(cliPath));

  const env = {
    ...(options.env ?? process.env),
    CODEX_HOME: options.codexHome ?? resolveCodexHome({ env: options.env })
  };
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000;
  const spawnImpl = options.spawn ?? spawn;

  return new Promise((resolve, reject) => {
    let command;
    let commandArgs;
    let spawnOptions;

    if (process.platform === "win32") {
      command = env.ComSpec || env.COMSPEC || "cmd.exe";

      const inner = `"${cliPath}" ${args.map(quoteCmdArgument).join(" ")}`;

      commandArgs = ["/d", "/s", "/c", `"${inner}"`];
      spawnOptions = {
        env,
        cwd: options.cwd ?? path.dirname(cliPath),
        windowsHide: true,
        windowsVerbatimArguments: true,
        stdio: ["ignore", "pipe", "pipe"]
      };
    } else {
      command = cliPath;
      commandArgs = args;
      spawnOptions = {
        env,
        cwd: options.cwd ?? path.dirname(cliPath),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      };
    }

    let child;

    try {
      child = spawnImpl(command, commandArgs, spawnOptions);
    } catch (error) {
      reject(
        new CodexDaemonError(
          `failed to launch Codex CLI: ${error instanceof Error ? error.message : String(error)}`,
          "cli_spawn_failed",
          { cliPath, args }
        )
      );

      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    const maxOutput = 512 * 1024;

    const append = (current, chunk) => {
      if (current.length >= maxOutput) return current;

      return (current + chunk).slice(0, maxOutput);
    };

    const timer = setTimeout(() => {
      timedOut = true;

      try {
        child.kill();
      } catch {
      }
    }, timeoutMs);

    timer.unref?.();

    const finish = (fn, value) => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    child.stdout?.on("data", (chunk) => {
      stdout = append(stdout, String(chunk));
    });
    child.stderr?.on("data", (chunk) => {
      stderr = append(stderr, String(chunk));
    });
    child.once("error", (error) => {
      finish(
        reject,
        new CodexDaemonError(
          `failed to launch Codex CLI: ${error instanceof Error ? error.message : String(error)}`,
          "cli_spawn_failed",
          { cliPath, args }
        )
      );
    });
    child.once("close", (code) => {
      if (timedOut) {
        finish(
          reject,
          new CodexDaemonError(
            `Codex CLI timed out after ${timeoutMs} ms: ${args.join(" ")}`,
            "cli_timeout",
            { cliPath, args, stdout, stderr }
          )
        );

        return;
      }

      finish(resolve, { exitCode: code ?? 1, stdout, stderr, timedOut: false });
    });
  });
}

const PROCESS_QUERY_SCRIPT =
  "$ErrorActionPreference='SilentlyContinue'; " +
  "$items = @(Get-CimInstance Win32_Process -Filter \"Name='codex.exe' OR Name='ChatGPT.exe'\" | " +
  "Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine," +
  "@{n='CreationDate';e={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}}}); " +
  "if ($items.Count -gt 0) { [Console]::Out.Write(($items | ConvertTo-Json -Compress)) }";

export function listCodexProcesses(options = {}) {
  if (typeof options.listProcesses === "function") {
    return Promise.resolve()
      .then(() => options.listProcesses())
      .then((listed) => normalizeProcessList(listed));
  }

  if (process.platform !== "win32") return Promise.resolve([]);

  return new Promise((resolve, reject) => {
    let child;

    try {
      child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PROCESS_QUERY_SCRIPT], {
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      reject(new CodexDaemonError(`process query failed: ${error instanceof Error ? error.message : String(error)}`, "process_query_failed"));

      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
      }

      if (!settled) {
        settled = true;
        reject(new CodexDaemonError("process query timed out", "process_query_timeout"));
      }
    }, 10000);

    timer.unref?.();

    child.stdout.on("data", (chunk) => {
      stdout += chunk;

      if (stdout.length > 4 * 1024 * 1024) stdout = stdout.slice(-4 * 1024 * 1024);
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.once("error", (error) => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);
      reject(new CodexDaemonError(`process query failed: ${error.message}`, "process_query_failed"));
    });
    child.once("close", () => {
      if (settled) return;

      settled = true;
      clearTimeout(timer);

      const text = stdout.replace(/^\uFEFF/, "").trim();

      if (!text) {
        resolve([]);

        return;
      }

      try {
        const parsed = JSON.parse(text);
        resolve(normalizeProcessList(parsed));
      } catch (error) {
        reject(new CodexDaemonError(`process query parse failed: ${error.message}${stderr ? ` (${stderr.trim().slice(-200)})` : ""}`, "process_query_parse_failed"));
      }
    });
  });
}

export function normalizeProcessList(listed) {
  const raw = Array.isArray(listed?.processes) ? listed.processes : listed;
  const items = Array.isArray(raw) ? raw : raw ? [raw] : [];

  return items
    .map((proc) => {
      if (!proc || typeof proc !== "object") return null;

      const pid = Number(proc.ProcessId ?? proc.pid ?? proc.processId);
      const name = String(proc.Name ?? proc.name ?? "");
      const executablePath = String(stripLongPathPrefix(proc.ExecutablePath ?? proc.executablePath ?? proc.path ?? ""));
      const commandLine = String(proc.CommandLine ?? proc.commandLine ?? proc.cmdline ?? "");
      const creationRaw = proc.CreationDate ?? proc.creationDate ?? proc.birthTime ?? null;
      const creationMs = Number.isFinite(proc.creationMs) ? proc.creationMs : parseCreationDate(creationRaw);

      return {
        pid: Number.isInteger(pid) && pid > 0 ? pid : null,
        parentPid: Number(proc.ParentProcessId ?? proc.parentPid ?? 0) || null,
        name,
        executablePath,
        commandLine,
        creationMs,
        creationDate: creationMs === null ? null : new Date(creationMs).toISOString(),
        raw: proc
      };
    })
    .filter((proc) => proc && proc.pid);
}

export function parseCreationDate(value) {
  if (value === null || value === undefined || value === "") return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;

  if (typeof value === "number") {
    if (!Number.isFinite(value)) return null;
    if (value > 1e14) return Number((value - 116444736000000000n) / 10000n);

    return value;
  }

  const text = String(value).trim();

  if (/^\d{15,}$/.test(text)) {
    try {
      return Number((BigInt(text) - 116444736000000000n) / 10000n);
    } catch {
      return null;
    }
  }

  if (/^\/Date\((-?\d+)\)\/$/.test(text)) {
    const ms = Number(text.slice(6, -2));

    return Number.isFinite(ms) ? ms : null;
  }

  const parsed = Date.parse(text);

  return Number.isFinite(parsed) ? parsed : null;
}

export function isManagedDaemonProcess(proc) {
  if (!proc) return false;

  const base = path.basename(String(proc.executablePath || proc.name || "")).toLowerCase();
  const cmd = String(proc.commandLine ?? "");

  if (base !== "codex.exe" && base !== "codex") return false;
  if (!/(^|\s)app-server(\s|$)/i.test(cmd)) return false;

  return /(^|\s)--managed-daemon(\s|$)/i.test(cmd);
}

export function isDaemonHelperProcess(proc) {
  if (!proc) return false;

  const base = path.basename(String(proc.executablePath || proc.name || "")).toLowerCase();
  const cmd = String(proc.commandLine ?? "");

  if (base !== "codex.exe" && base !== "codex") return false;

  return /\bapp-server\s+daemon\s+pid-update-loop(\s|$)/i.test(cmd);
}

export function codexPackageRoot(codexHome) {
  return path.join(codexHome, "packages", "app-server-daemon");
}

export function isProcessForCodexHome(proc, codexHome) {
  if (!proc || !codexHome) return false;

  const exe = proc.executablePath ?? "";

  if (!exe) return false;

  return isPathInside(codexPackageRoot(codexHome), exe);
}

export function buildProcessIdentity(proc) {
  if (!proc || !proc.pid) return null;

  const creationMs = Number.isFinite(proc.creationMs) ? proc.creationMs : parseCreationDate(proc.creationDate);

  if (!Number.isFinite(creationMs)) return null;

  return {
    pid: proc.pid,
    name: proc.name || path.basename(proc.executablePath || ""),
    executablePath: proc.executablePath || "",
    commandLine: proc.commandLine || "",
    birthTime: new Date(creationMs).toISOString()
  };
}

export function verifyProcessIdentity(proc, identity, options = {}) {
  if (!proc || !identity) return false;

  const toleranceMs = Number.isFinite(options.toleranceMs) ? options.toleranceMs : 1500;

  if (Number(proc.pid) !== Number(identity.pid)) return false;
  if (!sameWinPath(proc.executablePath, identity.executablePath)) return false;
  if (String(proc.commandLine ?? "").trim() !== String(identity.commandLine ?? "").trim()) return false;

  const procMs = Number.isFinite(proc.creationMs) ? proc.creationMs : parseCreationDate(proc.creationDate);
  const identityMs = parseCreationDate(identity.birthTime);

  if (!Number.isFinite(procMs) || !Number.isFinite(identityMs)) return false;

  return Math.abs(procMs - identityMs) <= toleranceMs;
}

function defaultState(codexHome = null) {
  return {
    version: 1,
    codexHome,
    status: "unknown",
    owner: null,
    pid: null,
    identity: null,
    managedCodexPath: null,
    socketPath: null,
    cliVersion: null,
    appServerVersion: null,
    startedAt: null,
    stoppedAt: null,
    lastRunStartedAt: null,
    pendingHelperCleanup: null,
    manualOverride: null,
    overrideAt: null,
    manualBoundDesktopCycle: null,
    lastVerifiedOwner: null,
    lastVerifiedAt: null,
    startFailure: null,
    lastError: null,
    lastAction: null,
    lastActionAt: null,
    desktop: { open: null, pids: [], source: null, updatedAt: null },
    watcher: { state: "not-started", error: null, updatedAt: null },
    updatedAt: null
  };
}

function mergeState(base, stored) {
  if (!stored || typeof stored !== "object") return base;

  const merged = { ...base, ...stored };

  merged.desktop = { ...base.desktop, ...(stored.desktop && typeof stored.desktop === "object" ? stored.desktop : {}) };
  merged.watcher = { ...base.watcher, ...(stored.watcher && typeof stored.watcher === "object" ? stored.watcher : {}) };

  if (stored.identity && typeof stored.identity === "object") merged.identity = stored.identity;
  else merged.identity = null;

  return merged;
}

export function daemonStatePath(stateDir) {
  return path.join(path.resolve(stateDir), DAEMON_STATE_FILE);
}

export function readCodexDaemonState(stateDir) {
  const file = daemonStatePath(stateDir);

  if (!existsSync(file)) return defaultState(null);

  try {
    return mergeState(defaultState(null), JSON.parse(readFileSync(file, "utf8")));
  } catch {
    return defaultState(null);
  }
}

function writeStateAtomic(file, state) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

  const payload = { ...state, updatedAt: new Date().toISOString() };
  const temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;

  writeFileSync(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withFileLock(stateDir, fn, options = {}) {
  mkdirSync(path.resolve(stateDir), { recursive: true, mode: 0o700 });

  const file = path.join(path.resolve(stateDir), DAEMON_LOCK_FILE);
  const isAlive = options.isAlive ?? isProcessAlive;
  const deadline = Date.now() + (Number.isFinite(options.lockTimeoutMs) ? options.lockTimeoutMs : 8000);
  const payload = JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() });

  let acquired = false;

  while (!acquired) {
    try {
      writeFileSync(file, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
      acquired = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;

      let holder = null;

      try {
        holder = JSON.parse(readFileSync(file, "utf8"));
      } catch {
      }

      const holderPid = Number(holder?.pid);
      const holderAge = holder?.createdAt ? Date.now() - Date.parse(holder.createdAt) : Infinity;

      if (!Number.isInteger(holderPid) || !isAlive(holderPid) || holderAge > 180000) {
        try {
          unlinkSync(file);
        } catch {
        }

        continue;
      }

      if (Date.now() >= deadline) {
        throw new CodexDaemonError(`another Codex daemon operation is in progress (pid=${holderPid})`, "daemon_lock_timeout");
      }

      await sleep(50);
    }
  }

  try {
    return await fn();
  } finally {
    if (acquired) {
      try {
        unlinkSync(file);
      } catch {
      }
    }
  }
}

function helperSlackMs(options) {
  return Number.isFinite(options.helperSlackMs) ? options.helperSlackMs : 3000;
}

function pickDaemonProcess(procs, codexHome, trackedIdentity = null) {
  const daemons = procs.filter((proc) => isManagedDaemonProcess(proc) && isProcessForCodexHome(proc, codexHome));

  if (trackedIdentity) {
    const matched = daemons.find((proc) => verifyProcessIdentity(proc, trackedIdentity));

    if (matched) return matched;
  }

  if (daemons.length === 0) return null;

  return daemons.sort((a, b) => (a.creationMs ?? 0) - (b.creationMs ?? 0))[0];
}

function findHelperCandidates(procs, codexHome, runStartedAtMs, options = {}) {
  const slack = helperSlackMs(options);
  const packageRoot = codexPackageRoot(codexHome);
  const results = [];

  for (const proc of procs) {
    if (!isDaemonHelperProcess(proc)) continue;
    if (!isPathInside(packageRoot, proc.executablePath)) continue;
    if (!Number.isFinite(runStartedAtMs)) continue;
    if (!Number.isFinite(proc.creationMs)) continue;
    if (proc.creationMs < runStartedAtMs - slack) continue;

    results.push(proc);
  }

  return results;
}

function findLiveDaemonProcesses(procs, codexHome) {
  return procs.filter((proc) => isManagedDaemonProcess(proc) && isProcessForCodexHome(proc, codexHome));
}

function isHelperProtectedByLiveDaemon(helper, liveDaemons, slack) {
  if (!Array.isArray(liveDaemons) || liveDaemons.length === 0) return false;

  for (const daemon of liveDaemons) {
    if (!daemon) continue;

    if (helper.parentPid && Number(helper.parentPid) === Number(daemon.pid)) return true;

    if (
      Number.isFinite(helper.creationMs) &&
      Number.isFinite(daemon.creationMs) &&
      helper.creationMs >= daemon.creationMs - slack
    ) {
      return true;
    }
  }

  return false;
}

function summarizeHelpers(helpers, { cleanupFailed = false, unknown = false, error = null, manualHint = null } = {}) {
  const killed = Array.isArray(helpers?.killed) ? helpers.killed : [];
  const left = Array.isArray(helpers?.left) ? helpers.left : [];
  const skipped = Array.isArray(helpers?.skipped) ? helpers.skipped : [];

  const isUnknown = Boolean(unknown) && left.length === 0;
  const ok = left.length === 0 && !cleanupFailed && !isUnknown;

  return {
    ok,
    complete: ok,
    unknown: isUnknown,
    label: ok ? "clean" : left.length > 0 ? "left" : isUnknown ? "unknown" : "failed",
    killed,
    left,
    skipped,
    ...(error ? { error: errorMessage(error) } : {}),
    ...(ok
      ? {}
      : {
          manualRecovery:
            manualHint ??
            "agent-bridge daemon recover (verified helper cleanup only; use agent-bridge daemon stop for a verified daemon stop)"
        })
  };
}

function makeStopOutcome({
  ok = true,
  stopped = false,
  alreadyStopped = false,
  reason,
  daemon = null,
  staleOwnedState = undefined,
  helpers = null,
  cleanupFailed = false,
  unknown = false,
  error = null,
  manualHint = null,
  extra = {}
} = {}) {
    const summary = summarizeHelpers(helpers ?? { killed: [], left: [], skipped: [] }, {
    cleanupFailed,
    unknown: unknown || helpers?.unknown === true,
    error,
    manualHint
  });
  const complete = ok === true && summary.ok === true;
  const externalLeftRunning =
    extra.externalLeftRunning === true || (complete && reason === "external-daemon-left-running");

  return {
    ok: complete,
    stopped: complete && stopped === true,
    complete,
    alreadyStopped: complete && alreadyStopped === true,
    reason,
    daemon,
    ...(staleOwnedState !== undefined ? { staleOwnedState } : {}),
    helpers: summary,
    ...(externalLeftRunning ? { externalLeftRunning: true } : {}),
    ...(error ? { error: errorMessage(error) } : {}),
    ...(summary.manualRecovery ? { manualRecovery: summary.manualRecovery } : {}),
    ...extra
  };
}

export function socketPathStatRequired(platform = process.platform) {
  // Node/libuv on Windows cannot stat a real AF_UNIX socket path (existsSync is
  // false, statSync throws EACCES), while the daemon RPC itself is authoritative.
  return platform !== "win32";
}

export function formatDaemonStatus(status) {
  if (!status || typeof status !== "object") return "daemon: unknown";

  const daemon = status.daemon && typeof status.daemon === "object" ? status.daemon : status;
  const desktop = daemon.desktop ?? {};
  const watcher = status.watcher ?? daemon.watcher ?? {};
  const lines = [];
  const owner = daemon.owner ?? "none";

  lines.push(
    `daemon: ${daemon.status ?? "unknown"} owner=${owner} pid=${daemon.pid ?? "-"} home=${daemon.codexHome ?? "-"}`
  );

  if (daemon.socketPath) {
    const ready =
      daemon.status === "running" &&
      (!socketPathStatRequired() || existsSync(daemon.socketPath));

    lines.push(`socket: ${daemon.socketPath} (${ready ? "ready" : "not-ready"})`);
  }

  if (daemon.cliVersion || daemon.appServerVersion) {
    lines.push(`version: cli=${daemon.cliVersion ?? "-"} app-server=${daemon.appServerVersion ?? "-"}`);
  }

  const desktopOpen = desktop.open === true ? "open" : desktop.open === false ? "closed" : "unknown";
  const pids = Array.isArray(desktop.pids) && desktop.pids.length ? ` pids=${desktop.pids.join(",")}` : "";

  lines.push(`desktop: ${desktopOpen}${pids}`);

  if (watcher.state) {
    lines.push(`watcher: ${watcher.state}${watcher.error ? ` (${watcher.error})` : ""}`);
  }

  lines.push(`manualOverride: ${daemon.manualOverride ?? "none"}`);

  if (daemon.pendingHelperCleanup) {
    const pendingCount = Array.isArray(daemon.pendingHelperCleanup.helpers)
      ? daemon.pendingHelperCleanup.helpers.length
      : 0;

    lines.push(
      `pendingHelperCleanup: runStartedAt=${daemon.pendingHelperCleanup.runStartedAt ?? "-"} helpers=${pendingCount} (run: agent-bridge daemon recover)`
    );
  }

  if (daemon.lastError) lines.push(`error: ${daemon.lastError}`);

  return lines.join("\n");
}

export function createCodexDaemonManager(options = {}) {
  const stateDir = path.resolve(options.stateDir);
  const env = options.env ?? process.env;
  const stateFile = daemonStatePath(stateDir);
  const codexHome = resolveCodexHome({ env, codexHome: options.codexHome });
  const cliPath = resolveCodexCliPath({ env, cliPath: options.cliPath, stateDir });
  const socketPathDefault = path.join(codexHome, "app-server-control", "app-server-control.sock");
  const log = options.log ?? (() => {});
  const sleepImpl = options.sleep ?? sleep;
  const nowMs = options.now ?? (() => Date.now());
  const isAlive = options.isAlive ?? isProcessAlive;
  const listProcesses =
    options.listProcesses ??
    (() => listCodexProcesses({ env }));
  const runCli =
    options.runCli ??
    ((args, runOptions = {}) => runCodexCli(cliPath, args, { env, codexHome, ...runOptions }));
  const cliCheck = options.cliExists ?? (() => fileExists(cliPath));
  const killProcess = options.killProcess ?? ((pid) => process.kill(pid));

  const versionTimeoutMs = Number.isFinite(options.versionTimeoutMs) ? options.versionTimeoutMs : 6000;
  const startTimeoutMs = Number.isFinite(options.startTimeoutMs) ? options.startTimeoutMs : 20000;
  const stopTimeoutMs = Number.isFinite(options.stopTimeoutMs) ? options.stopTimeoutMs : 15000;
  const readyTimeoutMs = Number.isFinite(options.readyTimeoutMs) ? options.readyTimeoutMs : 8000;
  const stopReadyTimeoutMs = Number.isFinite(options.stopReadyTimeoutMs) ? options.stopReadyTimeoutMs : 8000;
  const retryBaseMs = Number.isFinite(options.retryBaseMs) ? options.retryBaseMs : 2000;
  const retryMaxMs = Number.isFinite(options.retryMaxMs) ? options.retryMaxMs : 30000;
  const pollMs = Number.isFinite(options.pollMs) ? options.pollMs : 150;
  const requireSocketStat =
    typeof options.requireSocketStat === "boolean" ? options.requireSocketStat : socketPathStatRequired();

  let state = readCodexDaemonState(stateDir);

  if (state.codexHome && !sameWinPath(state.codexHome, codexHome)) {
    state = { ...defaultState(codexHome), desktop: state.desktop, watcher: state.watcher };
  }

  state.codexHome = codexHome;

  let desktopOpen = state.desktop?.open === true ? true : state.desktop?.open === false ? false : null;
  let operationChain = Promise.resolve();
  let busy = 0;
  let autoRetryTimer = null;
  let autoRetryAttempt = 0;
  let stopped = false;
  let lastCliStartAttemptAt = null;

  function iso() {
    return new Date(nowMs()).toISOString();
  }

  function assertCliAvailable() {
    if (options.runCli) return;
    if (!cliCheck()) throw missingCliError(cliPath);
  }

  function reloadState() {
    const loaded = readCodexDaemonState(stateDir);

    if (loaded.codexHome && !sameWinPath(loaded.codexHome, codexHome)) {
      state = { ...defaultState(codexHome), desktop: loaded.desktop, watcher: loaded.watcher };
      state.codexHome = codexHome;
      desktopOpen = null;
    } else {
      state = mergeState(state, loaded);
      state.codexHome = codexHome;
    }
  }

  function saveState() {
    state.codexHome = codexHome;

    try {
      writeStateAtomic(stateFile, state);
    } catch (error) {
      log(`failed to persist daemon state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function enqueue(fn) {
    const next = operationChain.then(async () => {
      busy += 1;

      try {
        return await fn();
      } finally {
        busy -= 1;
      }
    });

    operationChain = next.catch(() => {});

    return next;
  }

  function runOperation(fn) {
    return enqueue(() =>
      withFileLock(stateDir, async () => {
        reloadState();

        return fn();
      }, { isAlive, lockTimeoutMs: options.lockTimeoutMs ?? 8000 })
    );
  }

  function clearAutoRetry() {
    if (autoRetryTimer) {
      clearTimeout(autoRetryTimer);
      autoRetryTimer = null;
    }
  }

  function scheduleAutoRetry(reason) {
    if (stopped || desktopOpen !== true || state.manualOverride === "stop") return;
    if (autoRetryTimer) return;

    autoRetryAttempt += 1;

    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** Math.max(0, autoRetryAttempt - 1));

    autoRetryTimer = setTimeout(() => {
      autoRetryTimer = null;

      if (stopped || desktopOpen !== true || state.manualOverride === "stop") return;

      void runOperation(async () => {
        if (stopped || desktopOpen !== true || state.manualOverride === "stop") return;

        try {
          await ensureRunningInternal({ ownerHint: "auto", reason: `retry:${reason}` });
          autoRetryAttempt = 0;
          state.lastError = null;
          saveState();
        } catch (error) {
          state.lastError = errorMessage(error);
          state.status = state.owner ? state.status : "error";
          saveState();
          log(`auto daemon retry failed: ${state.lastError}`);
          scheduleAutoRetry(reason);
        }
      }).catch(() => {});
    }, delay);

    autoRetryTimer.unref?.();

    log(`scheduling daemon auto retry #${autoRetryAttempt} in ${delay} ms (${reason})`);
  }

  function snapshot() {
    return {
      ...state,
      identity: state.identity ? { ...state.identity } : null,
      desktop: { ...state.desktop, pids: [...(state.desktop?.pids ?? [])] },
      watcher: { ...state.watcher },
      cliPath,
      codexHome,
      busy: busy > 0
    };
  }

  async function listProcessesSafe() {
    try {
      return normalizeProcessList(await listProcesses());
    } catch (error) {
      throw new CodexDaemonError(`failed to list processes: ${errorMessage(error)}`, "process_query_failed");
    }
  }

  async function queryVersion() {
    assertCliAvailable();

    const result = await runCli(["app-server", "daemon", "version"], { timeoutMs: versionTimeoutMs });
    const json = parseJsonOutput(result.stdout);

    if (result.exitCode !== 0) {
      return {
        ready: false,
        reason: json?.status ? `status:${json.status}` : "not-running",
        exitCode: result.exitCode,
        json,
        stdout: result.stdout,
        stderr: result.stderr
      };
    }

    if (!json || String(json.status ?? "").toLowerCase() !== "running") {
      return { ready: false, reason: "status-not-running", exitCode: result.exitCode, json, stdout: result.stdout, stderr: result.stderr };
    }

    let socketPath = socketPathDefault;

    if (typeof json.socketPath === "string" && json.socketPath.trim()) {
      socketPath = stripLongPathPrefix(json.socketPath.trim());

      if (!sameWinPath(socketPath, socketPathDefault)) {
        return {
          ready: false,
          reason: "socket-path-mismatch",
          error: `daemon socket ${socketPath} does not belong to CODEX_HOME ${codexHome}`,
          json
        };
      }
    }

    const cliVersion = typeof json.cliVersion === "string" && json.cliVersion ? json.cliVersion : null;
    const appServerVersion = typeof json.appServerVersion === "string" && json.appServerVersion ? json.appServerVersion : null;

    if (!cliVersion || !appServerVersion) {
      return { ready: false, reason: "version-incomplete", socketPath, json };
    }

    // A successful `app-server daemon version` RPC for the expected socket path
    // with both versions is authoritative. On Windows Node cannot stat a real
    // AF_UNIX socket (existsSync=false, statSync=EACCES), so never gate
    // readiness on fs.stat/existsSync there.
    if (requireSocketStat && !existsSync(socketPath)) {
      return { ready: false, reason: "socket-missing", socketPath, json };
    }

    return {
      ready: true,
      reason: "running",
      socketPath,
      cliVersion,
      appServerVersion,
      json,
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr
    };
  }

  async function queryVersionSafe() {
    try {
      return await queryVersion();
    } catch (error) {
      if (error?.code === "codex_cli_missing") throw error;

      return { ready: false, reason: "query-failed", error: errorMessage(error) };
    }
  }

  async function applyRunningState({ ready, proc, owner }) {
    const identity = proc ? buildProcessIdentity(proc) : null;

    if (proc && !identity) {
      throw new CodexDaemonError("daemon process identity incomplete (no birth time)", "daemon_identity_incomplete");
    }

    const liveBirthMs = parseCreationDate(identity?.birthTime);
    const pendingRunMs = state.pendingHelperCleanup?.runStartedAt
      ? parseCreationDate(state.pendingHelperCleanup.runStartedAt)
      : null;

    state.status = "running";
    state.owner = owner ?? "external";
    state.identity = identity;
    state.pid = identity?.pid ?? null;
    state.socketPath = ready.socketPath;
    state.cliVersion = ready.cliVersion;
    state.appServerVersion = ready.appServerVersion;

    if (identity?.birthTime) {
      state.lastRunStartedAt = identity.birthTime;

      if (!state.startedAt || state.owner === "external") state.startedAt = identity.birthTime;
    }

    if (state.owner === "auto" || state.owner === "manual") rememberVerifiedOwner(state.owner);

    // A pending cleanup that belongs to the currently running daemon is stale
    // error state, not a leftover: the helper of the live daemon must remain.
    if (
      Number.isFinite(liveBirthMs) &&
      Number.isFinite(pendingRunMs) &&
      pendingRunMs >= liveBirthMs - helperSlackMs(options)
    ) {
      state.pendingHelperCleanup = null;
    }

    state.startFailure = null;
    state.stoppedAt = null;
    state.lastError = null;
    saveState();
  }

  async function reconcileRunningDaemon({ ownerHint = null, reason = "reconcile", claimOwnership = false } = {}) {
    const ready = await queryVersionSafe();

    if (!ready.ready) return null;

    let procs = await listProcessesSafe();
    let proc = pickDaemonProcess(procs, codexHome, state.identity);

    if (!proc) {
      await sleepImpl(pollMs);
      procs = await listProcessesSafe();
      proc = pickDaemonProcess(procs, codexHome, state.identity);
    }

    if (!proc) {
      state.status = "running";
      state.pid = null;
      state.socketPath = ready.socketPath;
      state.cliVersion = ready.cliVersion;
      state.appServerVersion = ready.appServerVersion;

      if (state.owner === "auto" || state.owner === "manual") {
        // Do not relabel known owned leftovers as external just because the
        // process list could not confirm them on this poll.
        state.lastError = "daemon is running (socket/version ready) but its process identity is not visible; ownership not relabeled as external";
        saveState();
        throw new CodexDaemonError(state.lastError, "daemon_process_unverified");
      }

      state.owner = "external";
      state.identity = null;
      state.lastError = "daemon is running (socket/version ready) but its process identity is not visible";
      saveState();
      throw new CodexDaemonError(state.lastError, "daemon_process_unverified");
    }

    const trackedMatches = Boolean(state.identity && verifyProcessIdentity(proc, state.identity));

    let owner;

    if (trackedMatches) {
      const verifiedOwner =
        state.owner === "auto" || state.owner === "manual"
          ? state.owner
          : state.lastVerifiedOwner === "auto" || state.lastVerifiedOwner === "manual"
            ? state.lastVerifiedOwner
            : null;

      owner = state.owner ?? verifiedOwner ?? ownerHint ?? "external";
    } else if (state.owner === "auto" || state.owner === "manual") {
      // A verified owned daemon existed, but this process does not match its
      // recorded identity. Preserve the ownership evidence rather than
      // silently adopting an unverified process as external.
      const message = `daemon process for this CODEX_HOME does not match the tracked owned identity (pid=${proc.pid}); refusing automatic ownership transfer`;

      state.status = "error";
      state.lastError = message;
      saveState();
      throw new CodexDaemonError(message, "daemon_identity_changed");
    } else if (claimOwnership && (ownerHint === "auto" || ownerHint === "manual")) {
      // Called right after our own start attempt: the process evidence says
      // this daemon belongs to the attempt that just succeeded/raced.
      owner = ownerHint;
    } else {
      owner = "external";
    }

    await applyRunningState({ ready, proc, owner });
    log(`daemon running owner=${owner} pid=${proc.pid} (${reason})`);

    return { ready, proc, owner };
  }

  function rememberVerifiedOwner(owner) {
    if (owner === "auto" || owner === "manual") {
      state.lastVerifiedOwner = owner;
      state.lastVerifiedAt = iso();
    }
  }

  function resetStoppedFields() {
    state.status = "stopped";
    state.owner = null;
    state.pid = null;
    state.identity = null;
    state.managedCodexPath = null;
    state.socketPath = null;
    state.cliVersion = null;
    state.appServerVersion = null;
    state.startedAt = null;
    state.stoppedAt = iso();
  }

  async function cleanupVerifiedHelpers({ runStartedAtMs, reason }) {
    const result = {
      killed: [],
      left: [],
      skipped: [],
      unknown: false,
      unknownReasons: [],
      runStartedAt: Number.isFinite(runStartedAtMs) ? new Date(runStartedAtMs).toISOString() : null
    };

    if (!Number.isFinite(runStartedAtMs)) {
      result.skipped.push("no-run-start");

      return result;
    }

    const packageRoot = codexPackageRoot(codexHome);
    const slack = helperSlackMs(options);
    const protectedHelperPids = new Set();
    const recordProtectedHelper = (proc) => {
      protectedHelperPids.add(proc.pid);

      const tag = `helper-${proc.pid}-current-daemon`;

      if (!result.skipped.includes(tag)) result.skipped.push(tag);
    };

    let lastProcs = null;

    for (let round = 0; round < 3; round += 1) {
      let procs;

      try {
        procs = await listProcessesSafe();
      } catch (error) {
        result.skipped.push(`process-query-failed:${errorMessage(error)}`);
        result.unknown = true;
        result.unknownReasons.push("process-query-failed");
        lastProcs = null;
        break;
      }

      lastProcs = procs;

      const candidates = findHelperCandidates(procs, codexHome, runStartedAtMs, options).filter(
        (proc) => !result.killed.some((item) => item.pid === proc.pid) && !protectedHelperPids.has(proc.pid)
      );

      if (candidates.length === 0) break;

      let fresh = procs;

      if (round > 0) {
        try {
          fresh = await listProcessesSafe();
          lastProcs = fresh;
        } catch {
          result.skipped.push("fresh-query-failed");
          result.unknown = true;
          result.unknownReasons.push("fresh-query-failed");
          break;
        }
      }

      let verifiedAny = false;

      for (const candidate of candidates) {
        const identity = buildProcessIdentity(candidate);

        if (!identity) {
          result.skipped.push(`helper-${candidate.pid}-no-identity`);
          result.unknown = true;
          result.unknownReasons.push(`helper-${candidate.pid}-no-identity`);
          continue;
        }

        const current = fresh.find((proc) => proc.pid === candidate.pid);

        if (!current) continue;

        const liveDaemons = findLiveDaemonProcesses(fresh, codexHome);

        if (isHelperProtectedByLiveDaemon(current, liveDaemons, slack)) {
          // Never kill the helper of the currently running daemon for this
          // CODEX_HOME, even when stale pendingHelperCleanup state says so.
          recordProtectedHelper(current);
          continue;
        }

        const ok =
          verifyProcessIdentity(current, identity) &&
          isDaemonHelperProcess(current) &&
          isPathInside(packageRoot, current.executablePath) &&
          Number.isFinite(current.creationMs) &&
          current.creationMs >= runStartedAtMs - slack;

        if (!ok) {
          result.skipped.push(`helper-${candidate.pid}-identity-changed`);
          result.unknown = true;
          result.unknownReasons.push(`helper-${candidate.pid}-identity-changed`);
          continue;
        }

        verifiedAny = true;

        try {
          killProcess(candidate.pid);
        } catch (error) {
          if (isAlive(candidate.pid)) {
            result.left.push({ pid: candidate.pid, error: errorMessage(error), identity });
            continue;
          }
        }

        let gone = false;
        const deadline = Date.now() + (Number.isFinite(options.helperVerifyTimeoutMs) ? options.helperVerifyTimeoutMs : 2500);

        while (Date.now() < deadline) {
          if (!isAlive(candidate.pid)) {
            gone = true;
            break;
          }

          await sleepImpl(50);
        }

        if (!gone) {
          try {
            const freshAfter = await listProcessesSafe();
            const still = freshAfter.find((proc) => proc.pid === candidate.pid);

            gone = !still || !verifyProcessIdentity(still, identity);
          } catch {
            gone = false;
          }
        }

        if (gone) {
          result.killed.push({ pid: candidate.pid, executablePath: identity.executablePath, birthTime: identity.birthTime });
          log(`cleaned up verified daemon helper pid=${candidate.pid} (${reason})`);
        } else if (!result.left.some((item) => item.pid === candidate.pid)) {
          result.left.push({ pid: candidate.pid, identity });
        }
      }

      if (!verifiedAny) break;
    }

    if (lastProcs) {
      const liveDaemons = findLiveDaemonProcesses(lastProcs, codexHome);

      for (const proc of lastProcs) {
        if (isDaemonHelperProcess(proc) && isPathInside(packageRoot, proc.executablePath) && Number.isFinite(proc.creationMs) && proc.creationMs >= runStartedAtMs - slack) {
          if (protectedHelperPids.has(proc.pid)) continue;

          if (isHelperProtectedByLiveDaemon(proc, liveDaemons, slack)) {
            recordProtectedHelper(proc);
            continue;
          }

          if (!result.killed.some((item) => item.pid === proc.pid) && !result.left.some((item) => item.pid === proc.pid)) {
            result.left.push({ pid: proc.pid, identity: buildProcessIdentity(proc) });
          }
        }
      }
    }

    return result;
  }

  async function stopDaemonInternal({ manual = false, reason = "manual", allowedOwners = null } = {}) {
    const runStartedFromState =
      typeof state.lastRunStartedAt === "string" ? parseCreationDate(state.lastRunStartedAt) : null;
    const stateOwner = state.owner;
    const hasOwnedState = stateOwner === "auto" || stateOwner === "manual";
    const pendingRunStart =
      state.pendingHelperCleanup?.runStartedAt
        ? parseCreationDate(state.pendingHelperCleanup.runStartedAt)
        : runStartedFromState;
    const effect = manual ? "manual" : "auto";

    if (!manual && !hasOwnedState && !state.pendingHelperCleanup && !pendingRunStart) {
      const outcome = makeStopOutcome({
        ok: true,
        stopped: false,
        reason: stateOwner === "external" ? "external-daemon-left-running" : "no-owned-daemon",
        owner: stateOwner,
        externalLeftRunning: stateOwner === "external",
        helpers: { killed: [], left: [], skipped: ["not-owned"] }
      });

      return outcome;
    }

    if (!manual && Array.isArray(allowedOwners) && stateOwner && !allowedOwners.includes(stateOwner)) {
      return makeStopOutcome({
        ok: true,
        stopped: false,
        reason: "owner-not-allowed",
        owner: stateOwner,
        helpers: { killed: [], left: [], skipped: ["owner-not-allowed"] }
      });
    }

    let procs;

    try {
      procs = await listProcessesSafe();
    } catch (error) {
      state.lastError = errorMessage(error);
      saveState();

      return makeStopOutcome({
        ok: false,
        stopped: false,
        reason: "process-query-failed",
        owner: stateOwner,
        error: errorMessage(error),
        cleanupFailed: true,
        helpers: { killed: [], left: [], skipped: ["process-query-failed"] }
      });
    }

    let target = pickDaemonProcess(procs, codexHome, state.identity ?? null);
    let targetOwner = null;

    if (target) {
      const matchedTracked = state.identity && verifyProcessIdentity(target, state.identity);

      if (matchedTracked && state.owner) targetOwner = state.owner;
      else if (matchedTracked && manual) targetOwner = state.owner ?? "external";
      else targetOwner = "external";
    } else {
      const version = await queryVersionSafe();

      if (version.ready) {
        const message =
          "daemon socket/version is running for this CODEX_HOME, but its process identity could not be verified; refusing to stop an unverified daemon";

        state.lastError = message;
        saveState();

        return makeStopOutcome({
          ok: false,
          stopped: false,
          reason: "daemon_process_unverified",
          owner: stateOwner,
          error: message,
          cleanupFailed: true,
          helpers: { killed: [], left: [], skipped: ["daemon-process-unverified"] }
        });
      }
    }

    if (!manual && Array.isArray(allowedOwners) && targetOwner && !allowedOwners.includes(targetOwner)) {
      return makeStopOutcome({
        ok: true,
        stopped: false,
        reason: "owner-not-allowed",
        owner: targetOwner,
        helpers: { killed: [], left: [], skipped: ["owner-not-allowed"] }
      });
    }

    if (target) {
      const targetIdentity = buildProcessIdentity(target);

      if (!targetIdentity) {
        const message = "daemon process identity incomplete (no birth time); refusing to stop";

        state.lastError = message;
        saveState();

        return makeStopOutcome({
          ok: false,
          stopped: false,
          reason: "daemon_identity_incomplete",
          owner: targetOwner,
          error: message,
          cleanupFailed: true,
          helpers: { killed: [], left: [], skipped: ["daemon-identity-incomplete"] }
        });
      }

      const beforeProcs = await listProcessesSafe();
      const currentTarget = beforeProcs.find((proc) => proc.pid === target.pid);

      if (!currentTarget || !verifyProcessIdentity(currentTarget, targetIdentity)) {
        const message = "daemon process identity changed before stop; refusing to stop";

        state.lastError = message;
        saveState();

        return makeStopOutcome({
          ok: false,
          stopped: false,
          reason: "daemon_identity_changed",
          owner: targetOwner,
          error: message,
          cleanupFailed: true,
          helpers: { killed: [], left: [], skipped: ["daemon-identity-changed"] }
        });
      }

      const runStartedAtMs = parseCreationDate(targetIdentity.birthTime);
      const preHelpers = findHelperCandidates(beforeProcs, codexHome, runStartedAtMs, options);

      state.status = "stopping";
      state.lastAction = `${effect}-stop`;
      state.lastActionAt = iso();
      state.lastError = null;
      saveState();
      log(`stopping daemon owner=${targetOwner} pid=${target.pid} (${reason})`);

      // The verified owned daemon must remain tracked until it is proven gone.
      // Persist the identity and lastRunStartedAt now so a crash or missing CLI
      // cannot lose ownership evidence.
      state.identity = targetIdentity;
      state.pid = target.pid;
      state.owner = targetOwner;
      state.lastRunStartedAt = targetIdentity.birthTime;
      saveState();

      try {
        assertCliAvailable();
      } catch (error) {
        // Without the CLI the verified daemon cannot be stopped safely, but
        // evidence-verified helper cleanup is still possible.
        const helpers = await cleanupVerifiedHelpers({ runStartedAtMs: runStartedAtMs, reason: "stop-missing-cli" });
        const cleanupOk = !helpers.unknown && helpers.left.length === 0;

        state.status = "error";

        if (cleanupOk) {
          state.pendingHelperCleanup = null;
          state.lastError = `${errorMessage(error)}; verified owned daemon pid=${target.pid} (owner=${targetOwner}) is still running; install CLI and run agent-bridge daemon stop`;
        } else {
          state.pendingHelperCleanup = helperCleanupRecord(targetIdentity.birthTime, helpers, { source: "stop-missing-cli" });
          state.lastError = `${errorMessage(error)}; verified owned daemon pid=${target.pid} (owner=${targetOwner}) is still running and helper cleanup is incomplete; install CLI then run agent-bridge daemon stop / agent-bridge daemon recover`;
        }

        saveState();

        return makeStopOutcome({
          ok: false,
          stopped: false,
          reason: "codex_cli_missing",
          owner: targetOwner,
          daemon: { pid: target.pid, owner: targetOwner, identity: targetIdentity },
          error: state.lastError,
          cleanupFailed: !cleanupOk,
          unknown: helpers.unknown === true,
          helpers,
          extra: {
            errorCode: "codex_cli_missing",
            stopMethod: "standard-cli",
            daemonStillRunning: true,
            manualRecovery: `install Codex CLI (${codexCliInstallCommand(cliPath)}) then run agent-bridge daemon stop; then agent-bridge daemon recover if helpers remain`
          }
        });
      }

      let standardResult;

      try {
        standardResult = await runCli(["app-server", "daemon", "stop"], { timeoutMs: stopTimeoutMs });
      } catch (error) {
        state.lastError = `standard daemon stop failed: ${errorMessage(error)}`;
        saveState();

        return makeStopOutcome({
          ok: false,
          stopped: false,
          reason: "daemon_stop_failed",
          owner: targetOwner,
          daemon: { pid: target.pid, owner: targetOwner, identity: targetIdentity },
          error: state.lastError,
          cleanupFailed: true,
          helpers: { killed: [], left: [], skipped: ["standard-stop-failed"] },
          extra: { errorCode: "daemon_stop_failed", stopMethod: "standard-cli" }
        });
      }

      const deadline = Date.now() + stopReadyTimeoutMs;

      let stillProcess = true;
      let versionStillReady = true;

      while (Date.now() < deadline) {
        const version = await queryVersionSafe();

        versionStillReady = Boolean(version.ready);

        if (versionStillReady) {
          stillProcess = true;
          await sleepImpl(pollMs);
          continue;
        }

        const fresh = await listProcessesSafe().catch(() => null);

        if (!fresh) {
          stillProcess = true;
          await sleepImpl(pollMs);
          continue;
        }

        const current = fresh.find((proc) => proc.pid === target.pid);

        stillProcess = Boolean(current && verifyProcessIdentity(current, targetIdentity));

        if (!stillProcess) break;
        await sleepImpl(pollMs);
      }

      if (versionStillReady || stillProcess) {
        state.status = stillProcess ? "running" : "error";
        state.lastError = `standard daemon stop did not finish (versionReady=${versionStillReady}, processAlive=${stillProcess}); refusing targeted kill of daemon; retry: agent-bridge daemon stop`;
        saveState();

        return makeStopOutcome({
          ok: false,
          stopped: false,
          reason: stillProcess ? "daemon_stop_timeout" : "daemon_stop_unknown",
          owner: targetOwner,
          daemon: { pid: target.pid, owner: targetOwner, identity: targetIdentity },
          error: state.lastError,
          cleanupFailed: true,
          helpers: { killed: [], left: [], skipped: ["daemon-still-running"], note: "daemon is still alive; helpers are not cleaned up until the daemon stops" },
          extra: {
            errorCode: stillProcess ? "daemon_stop_timeout" : "daemon_stop_unknown",
            stopMethod: "standard-cli",
            daemonStillRunning: Boolean(stillProcess),
            versionStillReady: Boolean(versionStillReady)
          }
        });
      }

      const helpers = await cleanupVerifiedHelpers({ runStartedAtMs, reason });

      if (preHelpers.length > 0) {
        for (const proc of preHelpers) {
          if (!helpers.killed.some((item) => item.pid === proc.pid) && !helpers.left.some((item) => item.pid === proc.pid)) {
            helpers.skipped.push(`pre-helper-${proc.pid}-gone`);
          }
        }
      }

      resetStoppedFields();
      state.lastAction = `${effect}-stop`;
      state.lastActionAt = iso();

      const helperClean = !helpers.unknown && helpers.left.length === 0;

      state.lastRunStartedAt = !helperClean ? targetIdentity.birthTime : null;
      state.pendingHelperCleanup = !helperClean
        ? helperCleanupRecord(targetIdentity.birthTime, helpers, { source: `${effect}-stop` })
        : null;

      if (!helperClean) {
        state.lastError = helpers.unknown
          ? `daemon stopped but helper cleanup could not be verified (${helpers.error ?? helpers.unknownReasons?.join(",") ?? "unknown"}); retry: agent-bridge daemon recover`
          : `leftover daemon helper(s) not cleaned: ${helpers.left.map((item) => item.pid ?? item.identity?.pid ?? item).join(",")}; retry: agent-bridge daemon recover`;
      } else {
        state.lastError = null;
      }

      saveState();
      log(`daemon stop verified pid=${target.pid} helpersKilled=${helpers.killed.length} helpersLeft=${helpers.left.length} helpersUnknown=${Boolean(helpers.unknown)} (${reason})`);

      return makeStopOutcome({
        ok: true,
        stopped: true,
        alreadyStopped: false,
        reason,
        owner: targetOwner,
        daemon: { pid: target.pid, owner: targetOwner, identity: targetIdentity },
        standardStop: {
          exitCode: standardResult.exitCode,
          stdout: String(standardResult.stdout ?? "").trim().slice(-1000),
          stderr: String(standardResult.stderr ?? "").trim().slice(-1000)
        },
        helpers,
        cleanupFailed: helpers.left.length > 0,
        unknown: helpers.unknown === true,
        error: helperClean ? null : state.lastError,
        extra: {
          errorCode: !helperClean ? (helpers.unknown ? "helper_cleanup_unknown" : "daemon_helper_left") : undefined,
          stopMethod: "standard-cli",
          daemonStillRunning: false
        }
      });
    }

    let cliAvailable = true;

    if (manual) {
      try {
        assertCliAvailable();
      } catch (error) {
        cliAvailable = false;
        state.lastError = errorMessage(error);
      }
    }

    const helpers = await cleanupVerifiedHelpers({ runStartedAtMs: pendingRunStart, reason });

    const staleOwned = hasOwnedState || Boolean(pendingRunStart);
    const priorOwner = stateOwner;

    resetStoppedFields();
    state.lastAction = `${effect}-stop`;
    state.lastActionAt = iso();

    const helperClean = !helpers.unknown && helpers.left.length === 0;

    if (!helperClean) {
      state.pendingHelperCleanup = helperCleanupRecord(
        Number.isFinite(pendingRunStart) ? new Date(pendingRunStart).toISOString() : null,
        helpers,
        { source: `${effect}-stop` }
      );
      state.lastRunStartedAt = state.pendingHelperCleanup.runStartedAt;
      state.lastError = helpers.unknown
        ? `pending helper cleanup could not be verified (${helpers.error ?? helpers.unknownReasons?.join(",") ?? "unknown"}); retry: agent-bridge daemon recover`
        : `leftover daemon helper(s) not cleaned: ${helpers.left.map((item) => item.pid ?? item.identity?.pid ?? item).join(",")}; retry: agent-bridge daemon recover`;
    } else {
      state.lastRunStartedAt = null;
      state.pendingHelperCleanup = null;

      if (cliAvailable) state.lastError = null;
    }

    saveState();

    if (!cliAvailable) {
      // Manual stop without CLI: report the missing CLI clearly; helper cleanup
      // was still attempted and its persisted/verified result is included.
      return makeStopOutcome({
        ok: false,
        stopped: false,
        reason: "codex_cli_missing",
        owner: priorOwner,
        daemon: null,
        staleOwnedState: staleOwned,
        helpers,
        cleanupFailed: !helperClean,
        unknown: helpers.unknown === true,
        error: state.lastError,
        extra: { errorCode: "codex_cli_missing", stopMethod: "helper-cleanup-only", daemonStillRunning: false }
      });
    }

    return makeStopOutcome({
      ok: true,
      stopped: true,
      alreadyStopped: true,
      reason,
      owner: priorOwner,
      daemon: null,
      staleOwnedState: staleOwned,
      helpers,
      cleanupFailed: !helperClean,
      unknown: helpers.unknown === true,
      error: helperClean ? null : state.lastError,
      extra: {
        errorCode: !helperClean ? (helpers.unknown ? "helper_cleanup_unknown" : "daemon_helper_left") : undefined,
        stopMethod: "helper-cleanup-only",
        daemonStillRunning: false
      }
    });
  }

  function helperCleanupRecord(runStartedAt, helpers, extra = {}) {
    const left = Array.isArray(helpers?.left) ? helpers.left : [];
    const unknown = Boolean(helpers?.unknown);

    return {
      runStartedAt: runStartedAt ?? null,
      codexHome,
      helpers: left,
      lastAttemptAt: iso(),
      cleanupFailed: left.length === 0 && unknown,
      ...extra,
      updatedAt: iso()
    };
  }

  async function reclaimPendingForStart(runStartedAtMs) {
    if (!Number.isFinite(runStartedAtMs)) {
      state.pendingHelperCleanup = null;
      state.lastRunStartedAt = null;
      saveState();

      return { ok: true, cleared: true };
    }

    const helpers = await cleanupVerifiedHelpers({ runStartedAtMs, reason: "pre-start-cleanup" }).catch((error) => ({
      killed: [],
      left: [],
      skipped: [],
      unknown: true,
      error: errorMessage(error)
    }));

    const clean = !helpers.unknown && helpers.left.length === 0;

    if (clean) {
      state.pendingHelperCleanup = null;
      state.lastRunStartedAt = null;
      state.lastError = null;
      saveState();

      return { ok: true, cleared: true };
    }

    state.pendingHelperCleanup = helperCleanupRecord(
      new Date(runStartedAtMs).toISOString(),
      helpers,
      { source: "pre-start-cleanup" }
    );
    state.lastRunStartedAt = state.pendingHelperCleanup.runStartedAt;
    state.lastError = helpers.unknown
      ? `pending helper cleanup could not be verified: ${helpers.error ?? "process query failed"}; retry: agent-bridge daemon recover`
      : `leftover daemon helper(s) not cleaned: ${helpers.left.map((item) => item.pid ?? item.identity?.pid ?? item).join(",")}; retry: agent-bridge daemon recover`;

    saveState();

    return {
      ok: false,
      error: new CodexDaemonError(state.lastError, helpers.unknown ? "helper_cleanup_failed" : "daemon_helper_left"),
      helpers
    };
  }

  async function ensureRunningInternal({ ownerHint = "auto", reason = "desktop-open" } = {}) {
    if (stopped) return snapshot();

    const reconciled = await reconcileRunningDaemon({ ownerHint, reason });

    if (reconciled) return snapshot();

    // No ready daemon. Check whether a tracked process is still alive but not ready.
    if (state.identity && state.pid) {
      const procs = await listProcessesSafe();
      const tracked = procs.find((proc) => proc.pid === state.pid);

      if (tracked && verifyProcessIdentity(tracked, state.identity)) {
        const deadline = Date.now() + Math.min(2500, readyTimeoutMs);

        while (Date.now() < deadline) {
          await sleepImpl(pollMs);

          const version = await queryVersionSafe();

          if (version.ready) {
            await applyRunningState({ ready: version, proc: tracked, owner: state.owner ?? ownerHint });

            return snapshot();
          }
        }

        state.status = "error";
        state.lastError = "tracked daemon process is alive but socket/version is not ready; refusing to start a duplicate";
        saveState();
        throw new CodexDaemonError(state.lastError, "daemon_not_ready");
      }

      // tracked process gone: clear stale state, keep lastRun for helper cleanup/recovery
      const staleRun = state.lastRunStartedAt;

      state.status = "stopped";
      state.owner = null;
      state.pid = null;
      state.identity = null;

      if (staleRun) state.pendingHelperCleanup = { runStartedAt: staleRun, codexHome, helpers: [], updatedAt: iso() };

      saveState();
    }

    return startDaemonInternal({ owner: ownerHint, reason });
  }

  async function startDaemonInternal({ owner = "auto", reason = "desktop-open" } = {}) {
    const pendingRunStart = state.pendingHelperCleanup?.runStartedAt
      ? parseCreationDate(state.pendingHelperCleanup.runStartedAt)
      : null;

    if (state.pendingHelperCleanup?.runStartedAt) {
      const reclaimed = await reclaimPendingForStart(pendingRunStart);

      if (!reclaimed.ok) throw reclaimed.error;
    }

    assertCliAvailable();

    const attemptStartedAt = nowMs();

    lastCliStartAttemptAt = attemptStartedAt;

    const previousSession = {
      status: state.status,
      owner: state.owner,
      pid: state.pid,
      identity: state.identity,
      managedCodexPath: state.managedCodexPath,
      socketPath: state.socketPath,
      cliVersion: state.cliVersion,
      appServerVersion: state.appServerVersion,
      startedAt: state.startedAt,
      lastError: state.lastError,
      pendingRunStart: state.pendingHelperCleanup?.runStartedAt ?? state.lastRunStartedAt ?? null
    };

    state.status = "starting";
    state.lastAction = `start:${reason}`;
    state.lastActionAt = iso();
    state.lastError = null;
    saveState();
    log(`starting daemon owner=${owner} home=${codexHome} (${reason})`);

    let cliStarted = false;

    try {
      const startResult = await runCli(["app-server", "daemon", "start"], { timeoutMs: startTimeoutMs });

      cliStarted = true;

      const startJson = parseJsonOutput(startResult.stdout);

      if (startResult.exitCode !== 0) {
        const raced = await queryVersionSafe().catch(() => ({ ready: false }));

        if (raced.ready) {
          const adopted = await reconcileRunningDaemon({ ownerHint: owner, reason: `${reason}:raced`, claimOwnership: true });

          if (adopted) return snapshot();
        }

        throw new CodexDaemonError(
          `Codex daemon start failed (exit ${startResult.exitCode}): ${(startResult.stderr || startResult.stdout || "").trim().slice(-500)}`,
          "daemon_start_failed"
        );
      }

      cliStarted = true;

      let ready = null;
      const deadline = Date.now() + readyTimeoutMs;

      while (Date.now() < deadline) {
        const version = await queryVersionSafe();

        if (version.ready) {
          ready = version;
          break;
        }

        await sleepImpl(pollMs);
      }

      if (!ready) {
        throw new CodexDaemonError("Codex daemon did not become ready (socket/version verification failed)", "daemon_not_ready");
      }

      let procs = await listProcessesSafe();
      const expectedPid = Number(startJson?.pid);
      let proc = Number.isInteger(expectedPid) ? procs.find((item) => item.pid === expectedPid) : null;

      if (!proc) proc = pickDaemonProcess(procs, codexHome, null);

      if (!proc) {
        await sleepImpl(pollMs);
        procs = await listProcessesSafe();
        proc = (Number.isInteger(expectedPid) ? procs.find((item) => item.pid === expectedPid) : null) ?? pickDaemonProcess(procs, codexHome, null);
      }

      if (!proc) {
        throw new CodexDaemonError("Codex daemon process was not found after start", "daemon_process_missing");
      }

      if (!isManagedDaemonProcess(proc) || !isProcessForCodexHome(proc, codexHome)) {
        throw new CodexDaemonError(
          `Codex daemon process verification failed (pid=${proc.pid}, path=${proc.executablePath}); not claiming ownership`,
          "daemon_ownership_unverified"
        );
      }

      const identity = buildProcessIdentity(proc);

      if (!identity) {
        throw new CodexDaemonError("Codex daemon process birth time unavailable; not claiming ownership", "daemon_identity_incomplete");
      }

      state.status = "running";
      state.owner = owner;
      state.identity = identity;
      state.pid = identity.pid;
      state.managedCodexPath = typeof startJson?.managedCodexPath === "string" ? startJson.managedCodexPath : null;
      state.socketPath = ready.socketPath;
      state.cliVersion = ready.cliVersion;
      state.appServerVersion = ready.appServerVersion;
      state.startedAt = iso();
      state.stoppedAt = null;
      state.lastRunStartedAt = identity.birthTime;
      state.pendingHelperCleanup = null;
      state.lastError = null;
      state.startFailure = null;
      saveState();
      log(`daemon started owner=${owner} pid=${identity.pid} versions=${ready.cliVersion}/${ready.appServerVersion} (${reason})`);

      return snapshot();
    } catch (error) {
      const message = errorMessage(error);

      log(`daemon start failed: ${message}`);

      const recovered = await reconcileStartFailure({
        error,
        attemptStartedAt,
        cliStarted,
        owner,
        reason,
        previousSession
      });

      throw recovered ?? (error instanceof CodexDaemonError ? error : new CodexDaemonError(message, "daemon_start_failed"));
    }
  }

  async function reconcileStartFailure({ error, attemptStartedAt, cliStarted, owner, reason, previousSession }) {
    const message = errorMessage(error);
    const ranDaemonStart =
      cliStarted || (error?.code !== "codex_cli_missing" && error?.code !== "daemon_lock_timeout");

    let observedDaemon = null;
    let procs = [];
    let queryOk = true;

    try {
      procs = await listProcessesSafe();
    } catch {
      queryOk = false;
    }

    if (queryOk) {
      const tracked = previousSession.identity
        ? procs.find((proc) => verifyProcessIdentity(proc, previousSession.identity))
        : null;

      if (tracked && previousSession.owner) {
        observedDaemon = { proc: tracked, owner: previousSession.owner, previouslyOwned: true };
      } else if (ranDaemonStart) {
        // During a failed start the CLI may have left a verified daemon of
        // this CODEX_HOME even though the command reported failure. That
        // daemon was started by the bridge attempt and must stay tracked;
        // a pre-existing process that is not ours is not claimed.
        const candidate = pickDaemonProcess(procs, codexHome, null);

        if (candidate) {
          const candidateCreation = parseCreationDate(candidate.creationMs);
          const createdByAttempt =
            !Number.isFinite(candidateCreation) || candidateCreation >= attemptStartedAt - helperSlackMs(options);
          const pendingRunStartMs = previousSession.pendingRunStart ? parseCreationDate(previousSession.pendingRunStart) : null;

          let ownedByPreviousBridgeRun = false;

          if (pendingRunStartMs !== null) {
            if (Number.isFinite(candidateCreation)) {
              ownedByPreviousBridgeRun = candidateCreation >= pendingRunStartMs - helperSlackMs(options);
            } else {
              ownedByPreviousBridgeRun = true;
            }
          }

          if (createdByAttempt || ownedByPreviousBridgeRun) {
            observedDaemon = {
              proc: candidate,
              owner,
              previouslyOwned: false,
              runStartedAt: ownedByPreviousBridgeRun && pendingRunStartMs !== null
                ? previousSession.pendingRunStart
                : null
            };
          }
        }
      }
    }

    let observedHelpers = [];

    if (queryOk) {
      observedHelpers = findHelperCandidates(procs, codexHome, attemptStartedAt, options);
    }

    const observedRunStartedMs = observedDaemon
      ? parseCreationDate(observedDaemon.proc.creationMs)
      : null;
    const runStartedMs = Number.isFinite(observedRunStartedMs) ? observedRunStartedMs : attemptStartedAt;
    const runStartedIso = Number.isFinite(runStartedMs) ? new Date(runStartedMs).toISOString() : null;

    if (observedDaemon) {
      const identity = buildProcessIdentity(observedDaemon.proc);

      if (identity) {
        if (observedDaemon.previouslyOwned) {
          state.status = "running";
          state.owner = observedDaemon.owner;
          state.identity = identity;
          state.pid = identity.pid;
          state.startedAt = previousSession.startedAt ?? iso();
          state.stoppedAt = null;
          state.lastRunStartedAt = identity.birthTime;
          state.lastError = `${message} (ownership preserved for verification/cleanup)`;
          saveState();
          log(`daemon start failure reconciled: observed owned candidate pid=${identity.pid} owner=${observedDaemon.owner}`);

          return new CodexDaemonError(
            `${message}; verified daemon process is still present (pid=${identity.pid}, owner=${observedDaemon.owner}); refusing to forget ownership`,
            error?.code ?? "daemon_start_failed"
          );
        }

        const runStartedAtIso = observedDaemon.runStartedAt ?? identity.birthTime;

        state.status = "error";
        state.owner = observedDaemon.owner;
        state.identity = identity;
        state.pid = identity.pid;
        state.startedAt = identity.birthTime;
        state.stoppedAt = null;
        state.lastRunStartedAt = runStartedAtIso;

        const observedHelpersForRun = findHelperCandidates(procs, codexHome, parseCreationDate(runStartedAtIso), options);

        state.pendingHelperCleanup = observedHelpersForRun.length > 0
          ? helperCleanupRecord(runStartedAtIso, { killed: [], left: observedHelpersForRun, skipped: [], unknown: false }, { source: "failed-start-observed" })
          : null;

        state.lastError = `${message} (partially started daemon ownership preserved: pid=${identity.pid}, owner=${observedDaemon.owner})`;
        state.startFailure = { at: iso(), reason, error: message, cliStarted, ranDaemonStart: true, observedDaemonPid: identity.pid };
        saveState();
        log(`daemon start failure reconciled: observed partially started daemon pid=${identity.pid} owner=${observedDaemon.owner}`);

        return new CodexDaemonError(
          `${message}; partially started daemon is still present (pid=${identity.pid}, owner=${observedDaemon.owner}); ownership preserved for cleanup`,
          error?.code ?? "daemon_start_failed"
        );
      }
    }

    if (!queryOk) {
      state.status = "error";
      state.lastError = `${message} (process query failed; existing ownership evidence preserved)`;

      if (previousSession.identity && previousSession.owner) {
        state.owner = previousSession.owner;
        state.identity = previousSession.identity;
        state.pid = previousSession.identity.pid;
        state.lastRunStartedAt = previousSession.identity.birthTime;
      }

      state.startFailure = { at: iso(), reason, error: state.lastError, cliStarted, ranDaemonStart: true };
      saveState();

      return error instanceof CodexDaemonError
        ? error
        : new CodexDaemonError(message, "daemon_start_failed");
    }

    if (ranDaemonStart || observedHelpers.length > 0) {
      if (ranDaemonStart) {
        try {
          await runCli(["app-server", "daemon", "stop"], { timeoutMs: stopTimeoutMs }).catch(() => null);
        } catch {
        }
      }

      const helpers = await cleanupVerifiedHelpers({ runStartedAtMs: runStartedMs, reason: "failed-start-cleanup" }).catch(
        (cleanupError) => ({ killed: [], left: [], skipped: [], unknown: true, error: errorMessage(cleanupError) })
      );

      const clean = !helpers.unknown && helpers.left.length === 0;

      resetStoppedFields();
      state.status = "error";

      if (clean) {
        state.lastRunStartedAt = null;
        state.pendingHelperCleanup = null;
        state.lastError = message;
      } else {
        state.lastRunStartedAt = runStartedIso;
        state.pendingHelperCleanup = helperCleanupRecord(runStartedIso, helpers, { source: "failed-start-cleanup" });
        state.lastError = helpers.unknown
          ? `${message}; failed-start helper cleanup could not be verified (${helpers.error ?? "process query failed"}); retry: agent-bridge daemon recover`
          : `${message}; leftover daemon helper(s) not cleaned: ${helpers.left.map((item) => item.pid ?? item.identity?.pid ?? item).join(",")}; retry: agent-bridge daemon recover`;
      }

      state.startFailure = { at: iso(), reason, error: message, cliStarted, ranDaemonStart: true };
      saveState();

      return state.lastError === message
        ? error instanceof CodexDaemonError
          ? error
          : new CodexDaemonError(message, "daemon_start_failed")
        : new CodexDaemonError(state.lastError, clean ? error?.code ?? "daemon_start_failed" : helpers.unknown ? "helper_cleanup_failed" : "daemon_helper_left");
    }

    // CLI never started (for example missing CLI) and the process query did not
    // see any new daemon/helper: keep the previous session/recovery evidence.
    if (previousSession.identity && previousSession.owner) {
      state.status = previousSession.status;
      state.owner = previousSession.owner;
      state.pid = previousSession.pid;
      state.identity = previousSession.identity;
      state.startedAt = previousSession.startedAt;

      if (state.pendingHelperCleanup) {
        state.lastRunStartedAt = state.pendingHelperCleanup.runStartedAt;
      }
    } else {
      state.status = "error";
      state.owner = null;
      state.pid = null;
      state.identity = null;

      if (state.pendingHelperCleanup) {
        state.lastRunStartedAt = state.pendingHelperCleanup.runStartedAt;
      }
    }

    state.lastError = message;
    state.startFailure = { at: iso(), reason, error: message, cliStarted: false, ranDaemonStart: false };
    saveState();

    return error instanceof CodexDaemonError ? error : new CodexDaemonError(message, "daemon_start_failed");
  }

  async function handleDesktopSnapshotInternal(input = {}) {
    const open = input.open === true;
    const previous = desktopOpen;
    const transitionOpen = previous === false && open === true;
    const transitionClose = previous === true && open === false;

    desktopOpen = open;

    const pids = Array.isArray(input.pids) ? input.pids.filter((pid) => Number.isInteger(Number(pid))).map(Number) : [];

    state.desktop = {
      open,
      pids,
      source: typeof input.source === "string" ? input.source : null,
      updatedAt: iso()
    };

    if (transitionOpen || transitionClose) {
      if (state.manualOverride) {
        log(`desktop transition (${transitionClose ? "closed" : "open"}) cleared manual stop override`);
      }

      state.manualOverride = null;
      state.overrideAt = null;
      autoRetryAttempt = 0;
      clearAutoRetry();
    }

    saveState();

    if (open) {
      if (state.manualOverride === "stop") {
        log("desktop open: automatic daemon start suppressed by manual stop override");

        return snapshot();
      }

      try {
        await ensureRunningInternal({ ownerHint: "auto", reason: input.source ?? "desktop-open" });
        autoRetryAttempt = 0;
      } catch (error) {
        state.lastError = errorMessage(error);

        if (state.status !== "running") state.status = "error";

        saveState();
        log(`auto daemon start failed while desktop open: ${state.lastError}`);
        scheduleAutoRetry("desktop-open");
      }

      return snapshot();
    }

    clearAutoRetry();
    autoRetryAttempt = 0;

    const stopAllowed = transitionClose ? ["auto", "manual"] : ["auto"];

    if (state.owner === "auto" || (state.owner === "manual" && transitionClose)) {
      try {
        const outcome = await stopDaemonInternal({ manual: false, reason: input.source ?? "desktop-closed", allowedOwners: stopAllowed });

        if (!outcome.ok) {
          state.lastError = outcome.error ?? state.lastError;
          saveState();
          log(`daemon stop after desktop close is incomplete: ${state.lastError}`);
        }
      } catch (error) {
        state.lastError = errorMessage(error);
        saveState();
        log(`daemon stop failed after desktop close: ${state.lastError}`);
      }

      return snapshot();
    }

    if (state.owner === "manual" || state.owner === "external") {
      log(`desktop closed: leaving ${state.owner} daemon running (policy)`);
    }

    if (state.pendingHelperCleanup?.runStartedAt) {
      try {
        const runStartedAtMs = parseCreationDate(state.pendingHelperCleanup.runStartedAt);
        const helpers = await cleanupVerifiedHelpers({ runStartedAtMs, reason: "pending-cleanup" });

        if (!helpers.unknown && helpers.left.length === 0) {
          state.pendingHelperCleanup = null;
          state.lastRunStartedAt = null;
          state.lastError = null;
        } else {
          state.pendingHelperCleanup = helperCleanupRecord(
            state.pendingHelperCleanup.runStartedAt,
            helpers,
            { source: "pending-cleanup" }
          );
          state.lastError = helpers.unknown
            ? `pending helper cleanup could not be verified: ${helpers.error ?? "process query failed"}; retry: agent-bridge daemon recover`
            : `leftover daemon helper(s) not cleaned: ${helpers.left.map((item) => item.pid ?? item.identity?.pid ?? item).join(",")}; retry: agent-bridge daemon recover`;
        }

        saveState();
      } catch (error) {
        log(`pending helper cleanup failed: ${errorMessage(error)}`);
      }
    }

    return snapshot();
  }

  const manager = {
    ready: null,
    get codexHome() {
      return codexHome;
    },
    get cliPath() {
      return cliPath;
    },
    snapshot,
    getStatus() {
      return snapshot();
    },
    async refreshStatus() {
      return runOperation(async () => {
        try {
          const ready = await queryVersionSafe();

          if (ready.ready) {
            await reconcileRunningDaemon({ reason: "status" });
          } else if (state.status === "running" || state.status === "starting" || state.status === "stopping") {
            const procs = await listProcessesSafe().catch(() => []);
            const tracked = state.identity ? procs.find((proc) => verifyProcessIdentity(proc, state.identity)) : null;

            if (!tracked) {
              const runStart = state.lastRunStartedAt;

              resetStoppedFields();

              if (runStart) state.lastRunStartedAt = runStart;

              saveState();
            }
          }
        } catch (error) {
          state.lastError = errorMessage(error);
          saveState();
        }

        return snapshot();
      });
    },
    handleDesktopSnapshot(input) {
      return runOperation(() => handleDesktopSnapshotInternal(input));
    },
    handleCodexProcessStop(input = {}) {
      const pid = Number(input.pid);

      return runOperation(async () => {
        if (!Number.isInteger(pid) || state.status === "stopping") return snapshot();
        if (!state.identity || state.identity.pid !== pid) return snapshot();
        if (state.status !== "running" && state.status !== "starting") return snapshot();

        const owner = state.owner;
        const runStart = state.lastRunStartedAt;

        resetStoppedFields();
        state.lastAction = "daemon-exited";
        state.lastActionAt = iso();

        if (runStart) {
          state.lastRunStartedAt = runStart;
          state.pendingHelperCleanup = { runStartedAt: runStart, codexHome, helpers: [], updatedAt: iso() };
        }

        state.desktop.updatedAt = iso();
        saveState();
        log(`daemon process exited unexpectedly pid=${pid} owner=${owner}`);

        if (!stopped && desktopOpen === true && state.manualOverride !== "stop") {
          try {
            await ensureRunningInternal({ ownerHint: "auto", reason: "daemon-exited" });
            autoRetryAttempt = 0;
            state.lastError = null;
            saveState();
          } catch (error) {
            state.lastError = errorMessage(error);

            if (state.status !== "running") state.status = "error";

            saveState();
            log(`daemon restart after unexpected exit failed: ${state.lastError}`);
            scheduleAutoRetry("daemon-exited");
          }
        } else if (runStart) {
          try {
            const helpers = await cleanupVerifiedHelpers({ runStartedAtMs: parseCreationDate(runStart), reason: "daemon-exited" });

            if (helpers.left.length === 0) {
              state.pendingHelperCleanup = null;
              state.lastRunStartedAt = null;
              state.lastError = null;
            }

            saveState();
          } catch (error) {
            log(`helper cleanup after daemon exit failed: ${errorMessage(error)}`);
          }
        }

        return snapshot();
      });
    },
    manualStart() {
      return runOperation(async () => {
        clearAutoRetry();
        autoRetryAttempt = 0;

        const hadOverride = state.manualOverride;

        state.manualOverride = null;
        state.overrideAt = null;
        state.lastAction = "manual-start";
        state.lastActionAt = iso();
        saveState();

        if (hadOverride) log("manual daemon start cleared stop override");

        // While Desktop is open the daemon must follow the Desktop lifecycle:
        // it is owned as auto so that a full Desktop close stops it.
        // While Desktop is closed an explicit manual start stays manual until
        // bridge stop or the next Desktop open/close cycle.
        const followDesktop = desktopOpen === true;
        const ownerHint = followDesktop ? "auto" : "manual";

        try {
          const result = await ensureRunningInternal({ ownerHint, reason: "manual-start" });
          const effectiveOwner = result.owner ?? state.owner ?? "external";

          if (followDesktop && effectiveOwner === "external") {
            // An externally started daemon stays external; report it explicitly.
            return {
              ok: true,
              action: "start",
              followDesktop,
              manualBoundToDesktop: false,
              externalLeftRunning: true,
              reason: "external-daemon-left-running",
              ...snapshot()
            };
          }

          return {
            ok: true,
            action: "start",
            followDesktop,
            manualBoundToDesktop: followDesktop,
            ...snapshot()
          };
        } catch (error) {
          const message = errorMessage(error);

          state.lastError = message;
          saveState();

          return { ok: false, action: "start", error: message, errorCode: error?.code ?? "daemon_start_failed", ...snapshot() };
        }
      });
    },
    manualStop() {
      return runOperation(async () => {
        clearAutoRetry();
        autoRetryAttempt = 0;

        state.manualOverride = "stop";
        state.overrideAt = iso();
        state.lastAction = "manual-stop";
        state.lastActionAt = iso();
        saveState();

        try {
          const result = await stopDaemonInternal({ manual: true, reason: "manual-stop" });

          return { ...result, action: "stop", ...snapshot(), result };
        } catch (error) {
          const message = errorMessage(error);

          state.lastError = message;
          saveState();

          return { ok: false, action: "stop", error: message, errorCode: error?.code ?? "daemon_stop_failed", ...snapshot() };
        }
      });
    },
    async shutdown({ reason = "supervisor-stop" } = {}) {
      clearAutoRetry();
      stopped = true;

      return runOperation(async () => {
        const owned = state.owner === "auto" || state.owner === "manual";

        if (!owned) {
          const pendingStart = state.pendingHelperCleanup?.runStartedAt
            ? parseCreationDate(state.pendingHelperCleanup.runStartedAt)
            : typeof state.lastRunStartedAt === "string"
              ? parseCreationDate(state.lastRunStartedAt)
              : null;

          if (state.pendingHelperCleanup || state.lastRunStartedAt) {
            let helpers;

            try {
              helpers = await cleanupVerifiedHelpers({ runStartedAtMs: pendingStart, reason });
            } catch (error) {
              helpers = { killed: [], left: [], skipped: [], unknown: true, unknownReasons: ["cleanup-error"], error: errorMessage(error) };
            }

            const clean = !helpers.unknown && helpers.left.length === 0;

            if (clean) {
              state.pendingHelperCleanup = null;
              state.lastRunStartedAt = null;
              state.lastError = null;
            } else {
              state.pendingHelperCleanup = helperCleanupRecord(
                state.pendingHelperCleanup?.runStartedAt ?? state.lastRunStartedAt,
                helpers,
                { source: "shutdown" }
              );
              state.lastRunStartedAt = state.pendingHelperCleanup.runStartedAt;
              state.lastError = helpers.unknown
                ? `pending helper cleanup could not be verified during shutdown: ${helpers.error ?? "process query failed"}; retry: agent-bridge daemon recover`
                : `leftover daemon helper(s) not cleaned during shutdown: ${helpers.left.map((item) => item.pid ?? item.identity?.pid ?? item).join(",")}; retry: agent-bridge daemon recover`;
            }

            saveState();

            if (!clean) {
              log(`supervisor shutdown pending helper cleanup incomplete: ${state.lastError}`);

              return makeStopOutcome({
                ok: false,
                stopped: false,
                reason: helpers.unknown ? "pending-cleanup-failed" : "daemon_helper_left",
                owner: state.owner,
                helpers,
                cleanupFailed: helpers.left.length > 0,
                unknown: helpers.unknown,
                error: state.lastError
              });
            }
          }

          const owner = state.owner;

          log(`supervisor shutdown: leaving ${owner ?? "no"} daemon untouched`);

          return makeStopOutcome({
            ok: true,
            stopped: false,
            reason: owner === "external" ? "external-daemon-left-running" : "no-owned-daemon",
            owner,
            externalLeftRunning: owner === "external",
            helpers: { killed: [], left: [], skipped: ["not-owned"] },
            extra: { externalLeftRunning: owner === "external" }
          });
        }

        try {
          return await stopDaemonInternal({ manual: false, reason, allowedOwners: ["auto", "manual"] });
        } catch (error) {
          const message = errorMessage(error);

          log(`supervisor shutdown daemon stop failed: ${message}`);

          // Attempt bounded, evidence-verified helper cleanup even if the
          // daemon itself cannot be stopped without the CLI.
          let helpers = { killed: [], left: [], skipped: [], unknown: true, unknownReasons: ["stop-failed"] };
          const runStart = state.lastRunStartedAt ? parseCreationDate(state.lastRunStartedAt) : null;

          if (Number.isFinite(runStart)) {
            try {
              helpers = await cleanupVerifiedHelpers({ runStartedAtMs: runStart, reason: "shutdown-after-stop-failure" });
            } catch (cleanupError) {
              helpers = { killed: [], left: [], skipped: [], unknown: true, unknownReasons: ["cleanup-error"], error: errorMessage(cleanupError) };
            }
          }

          if (!helpers.unknown && helpers.left.length === 0 && Number.isFinite(runStart)) {
            // Daemon is still tracked/owned; helper cleanup alone does not make shutdown complete.
            state.lastError = `${message}; owned daemon is still tracked; retry: agent-bridge daemon stop or agent-bridge daemon recover`;
          } else if (helpers.left.length > 0 || helpers.unknown) {
            state.pendingHelperCleanup = helperCleanupRecord(state.lastRunStartedAt, helpers, { source: "shutdown" });
            state.lastRunStartedAt = state.pendingHelperCleanup.runStartedAt;
            state.lastError = helpers.unknown
              ? `${message}; helper cleanup could not be verified; retry: agent-bridge daemon recover`
              : `${message}; leftover helper(s): ${helpers.left.map((item) => item.pid ?? item.identity?.pid ?? item).join(",")}; retry: agent-bridge daemon recover`;
          } else {
            state.lastError = message;
          }

          saveState();

          return makeStopOutcome({
            ok: false,
            stopped: false,
            reason: error?.code ?? "stop-failed",
            owner: state.owner,
            error: state.lastError,
            cleanupFailed: helpers.left.length > 0 || helpers.unknown,
            unknown: helpers.unknown,
            helpers
          });
        }
      });
    },
    recover({ reason = "manual-recovery" } = {}) {
      return runOperation(async () => {
        clearAutoRetry();
        autoRetryAttempt = 0;
        state.lastAction = "recover";
        state.lastActionAt = iso();
        saveState();

        let outcome;

        try {
          outcome = await stopDaemonInternal({ manual: false, reason, allowedOwners: ["auto", "manual"] });
        } catch (error) {
          const message = errorMessage(error);

          let helpers = { killed: [], left: [], skipped: [], unknown: true, unknownReasons: ["stop-failed"] };
          const runStart = state.lastRunStartedAt ? parseCreationDate(state.lastRunStartedAt) : null;

          if (Number.isFinite(runStart)) {
            try {
              helpers = await cleanupVerifiedHelpers({ runStartedAtMs: runStart, reason: "recover-helper-cleanup" });
            } catch (cleanupError) {
              helpers = { killed: [], left: [], skipped: [], unknown: true, unknownReasons: ["cleanup-error"], error: errorMessage(cleanupError) };
            }
          }

          const clean = !helpers.unknown && helpers.left.length === 0;

          if (clean && Number.isFinite(runStart)) {
            const stillOwned = state.owner === "auto" || state.owner === "manual";

            if (!stillOwned) {
              state.pendingHelperCleanup = null;
              state.lastRunStartedAt = null;
              state.lastError = message;
            } else {
              state.lastError = `${message}; owned daemon is still tracked; retry: agent-bridge daemon stop or agent-bridge daemon recover`;
            }
          } else if (!clean) {
            state.pendingHelperCleanup = helperCleanupRecord(
              state.pendingHelperCleanup?.runStartedAt ?? state.lastRunStartedAt,
              helpers,
              { source: "recover" }
            );
            state.lastRunStartedAt = state.pendingHelperCleanup.runStartedAt;
            state.lastError = helpers.unknown
              ? `${message}; helper cleanup could not be verified; retry: agent-bridge daemon recover`
              : `${message}; leftover helper(s): ${helpers.left.map((item) => item.pid ?? item.identity?.pid ?? item).join(",")}; retry: agent-bridge daemon recover`;
          } else {
            state.lastError = message;
          }

          saveState();

          return {
            ...makeStopOutcome({
              ok: false,
              stopped: false,
              reason: error?.code ?? "recover-failed",
              owner: state.owner,
              error: state.lastError,
              cleanupFailed: helpers.left.length > 0 || helpers.unknown,
              unknown: helpers.unknown,
              helpers
            }),
            action: "recover",
            ...snapshot()
          };
        }

        const result = { ...outcome, action: "recover", ...snapshot(), result: outcome };

        return result;
      });
    },
    recordWatcher(status = {}) {
      return runOperation(async () => {
        state.watcher = {
          state: typeof status.state === "string" ? status.state : "unknown",
          error: status.error ?? null,
          source: status.source ?? state.watcher?.source ?? null,
          pid: status.pid ?? state.watcher?.pid ?? null,
          updatedAt: iso()
        };
        saveState();

        return snapshot();
      }).catch((error) => {
        log(`recordWatcher failed: ${errorMessage(error)}`);

        return snapshot();
      });
    },
    resetManualOverride(reason = "supervisor-start") {
      return runOperation(async () => {
        if (state.manualOverride) {
          state.manualOverride = null;
          state.overrideAt = null;
          saveState();
          log(`manual stop override reset (${reason})`);
        }

        return snapshot();
      });
    },
    dispose() {
      clearAutoRetry();
    }
  };

  manager.ready = runOperation(async () => {
    if (options.resetOverrideOnInit && state.manualOverride) {
      state.manualOverride = null;
      state.overrideAt = null;
      log("manual stop override reset on supervisor start");
    }

    const activeStatus =
      state.status === "running" || state.status === "starting" || state.status === "stopping";
    const persistedVerifiedOwner =
      state.owner === "auto" || state.owner === "manual"
        ? state.owner
        : state.lastVerifiedOwner === "auto" || state.lastVerifiedOwner === "manual"
          ? state.lastVerifiedOwner
          : null;

    // A false socket-missing error may have rewritten a verified owned running
    // daemon into status=error. Reconcile that persisted state on startup and
    // restore running/owner without restarting or killing the live daemon.
    const recoverableOwnedError = state.status === "error" && Boolean(state.identity) && Boolean(persistedVerifiedOwner);

    if (activeStatus || recoverableOwnedError) {
      let ready = null;
      let queryOk = false;

      try {
        ready = await queryVersionSafe();
        queryOk = true;
      } catch (error) {
        state.lastError = errorMessage(error);
        queryOk = false;
      }

      let procs = null;

      try {
        procs = await listProcessesSafe();
      } catch (error) {
        state.lastError = errorMessage(error);
      }

      if (procs) {
        const tracked = state.identity ? procs.find((proc) => verifyProcessIdentity(proc, state.identity)) : null;

        if (tracked) {
          if (ready?.ready) {
            const owner =
              state.owner === "auto" || state.owner === "manual"
                ? state.owner
                : persistedVerifiedOwner ?? state.owner ?? "external";

            await applyRunningState({ ready, proc: tracked, owner });

            if (recoverableOwnedError) {
              log(`daemon init recovered verified owner=${owner} pid=${tracked.pid} from persisted error state`);
            }
          } else {
            // Owned daemon is still alive: preserve identity/ownership even if
            // the socket/version could not be confirmed (for example no CLI).
            const aliveButNotReady = queryOk && !ready?.ready;

            if (aliveButNotReady) {
              if (activeStatus) state.status = "running";

              state.lastError = "tracked daemon process is alive but socket/version is not ready";
            }

            saveState();
          }
        } else if (ready?.ready) {
          try {
            await reconcileRunningDaemon({ reason: "init" });
          } catch (error) {
            log(`daemon init reconcile error: ${errorMessage(error)}`);
          }
        } else if (queryOk && activeStatus) {
          const matchingDaemon = procs.find((proc) => proc.pid === state.pid && isManagedDaemonProcess(proc) && isProcessForCodexHome(proc, codexHome));

          if (matchingDaemon && state.identity) {
            const identity = buildProcessIdentity(matchingDaemon);

            if (identity && verifyProcessIdentity(matchingDaemon, state.identity)) {
              state.status = "running";
              state.lastError = "tracked daemon process is alive but socket/version is not ready";
              saveState();

              return snapshot();
            }
          }

          if (pickDaemonProcess(procs, codexHome, state.identity)) {
            try {
              await reconcileRunningDaemon({ reason: "init:unverified-version" });
            } catch (error) {
              log(`daemon init tracked reconcile error: ${errorMessage(error)}`);
            }
          } else {
            const runStart = state.lastRunStartedAt;

            resetStoppedFields();

            if (runStart) {
              state.lastRunStartedAt = runStart;
              state.pendingHelperCleanup = { runStartedAt: runStart, codexHome, helpers: [], updatedAt: iso() };
            }

            saveState();
          }
        } else {
          // Process list is available but version query failed: keep persisted
          // ownership, reconcile against actual process evidence if possible.
          if (pickDaemonProcess(procs, codexHome, state.identity)) {
            state.lastError = state.lastError ?? "daemon version verification failed";
          }

          saveState();
        }
      }
    } else {
      saveState();
    }

    return snapshot();
  });
  manager.ready.catch(() => {});

  return manager;
}
