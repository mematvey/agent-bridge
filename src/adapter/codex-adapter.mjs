import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";

function readBody(res) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    res.on("data", (chunk) =>
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    );
    res.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    res.on("error", reject);
  });
}

function postToLocalEndpoint(endpoint, payload) {
  const url = new URL(endpoint);
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method: "POST",
        headers: { "Content-Type": "application/json", "Content-Length": body.length },
        agent: false
      },
      (res) => {
        readBody(res).then((text) => {
          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: 0, stdout: text, stderr: "" });
            return;
          }
          reject(new Error(`fake delivery endpoint returned HTTP ${res.statusCode}`));
        }, reject);
      }
    );
    req.on("error", reject);
    req.end(body);
  });
}

export function createFakeCodexRunner(options = {}) {
  const calls = [];
  const onRun = options.onRun ?? null;
  return {
    calls,
    async run(file, args) {
      calls.push({ file, args });
      if (onRun) {
        const outcome = await onRun({ file, args });
        if (outcome) return outcome;
      }
      const threadArg = Array.isArray(args)
        ? args[args.indexOf("--thread") + 1]
        : null;
      const queueId = options.queueId ?? "0f8fad5b-d9cb-469f-a165-70867728950e";
      if (!threadArg) return { status: 0, stdout: "", stderr: "" };
      return {
        status: 0,
        stdout: `Queued message ${queueId} for thread ${threadArg}.\n`,
        stderr: ""
      };
    }
  };
}

export function createHttpFakeCodexRunner(deliveryUrl) {
  const calls = [];
  return {
    calls,
    async run(file, args) {
      calls.push({ file, args });
      return postToLocalEndpoint(deliveryUrl, { file, args });
    }
  };
}

export function createRealCodexRunner() {
  const calls = [];
  return {
    calls,
    run(file, args, options = {}) {
      return new Promise((resolve, reject) => {
        calls.push({ file, args });
        let child;
        try {
          child = spawn(file, args, {
            shell: false,
            windowsHide: true,
            env: { ...process.env, ...(options.env ?? {}) }
          });
        } catch (error) {
          const wrapped = error instanceof Error ? error : new Error(String(error));
          wrapped.spawned = false;
          wrapped.definiteSpawnFailure = true;
          reject(wrapped);
          return;
        }

        let spawned = false;
        let stdout = "";
        let stderr = "";
        let settled = false;
        let timer = null;
        const timeoutMs =
          Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
            ? Math.floor(options.timeoutMs)
            : null;
        if (timeoutMs) {
          timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              child.kill();
            } catch {
            }
            const wrapped = new Error(
              `Codex queue timed out after ${timeoutMs} ms; delivery outcome is uncertain (message may have been queued)`
            );
            wrapped.code = "queue_timeout";
            wrapped.timedOut = true;
            wrapped.spawned = spawned;
            reject(wrapped);
          }, timeoutMs);
        }
        child.on("spawn", () => {
          spawned = true;
        });

        child.stdout.on("data", (chunk) => {
          stdout += chunk;
        });

        child.stderr.on("data", (chunk) => {
          stderr += chunk;
        });
        child.on("error", (error) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          const wrapped = error instanceof Error ? error : new Error(String(error));
          wrapped.spawned = spawned;
          if (!spawned) wrapped.definiteSpawnFailure = true;
          reject(wrapped);
        });
        child.on("close", (code) => {
          if (settled) return;
          settled = true;
          if (timer) clearTimeout(timer);
          resolve({ status: code ?? 1, stdout, stderr, spawned });
        });
      });
    }
  };
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const QUEUE_ID_PATTERN = /Queued message\s+([^\s]+)\s+for thread\s+([0-9a-f-]{36})/i;
const RESUME_WARNING_PATTERN =
  /Warning:\s*message was queued,\s*but could not resume thread\s+[^\s:]+:\s*([^\r\n]+)/i;

export function validateCodexTarget(target) {
  if (target === undefined || target === null || target === "") return null;
  if (typeof target !== "string" || !UUID_PATTERN.test(target)) {
    throw new Error("codex target must be a UUID thread id");
  }
  return target;
}

export function parseQueueOutput(result = {}) {
  const stdout = String(result?.stdout ?? "");
  const stderr = String(result?.stderr ?? "");
  const combined = `${stdout}\n${stderr}`;
  const queueMatch = QUEUE_ID_PATTERN.exec(stdout) ?? QUEUE_ID_PATTERN.exec(combined);
  let resumeWarning = null;
  let resumeError = null;
  const warningMatch = RESUME_WARNING_PATTERN.exec(combined);
  if (warningMatch) {
    resumeWarning = warningMatch[0].trim();
    resumeError = warningMatch[1].trim();
  } else if (/could not resume thread/i.test(combined)) {
    const line = combined
      .split(/\r?\n/)
      .map((item) => item.trim())
      .find((item) => /could not resume thread/i.test(item));
    if (line) {
      resumeWarning = line;
      const colon = line.lastIndexOf(":");
      resumeError =
        (colon !== -1 ? line.slice(colon + 1) : line).trim() || "could not resume thread";
    }
  }

  return {
    queueId: queueMatch ? queueMatch[1] : null,
    thread: queueMatch ? queueMatch[2] : null,
    resumeWarning,
    resumeError
  };
}

function processField(proc, ...names) {
  for (const name of names) {
    if (proc && proc[name] !== undefined && proc[name] !== null) return proc[name];
  }
  return "";
}

function isOpenAiCodexDesktopScopedPath(exe) {
  return /[\\/]openai\.codex_[^\\/]*[\\/]/i.test(String(exe ?? ""));
}

export function classifyCodexProcess(proc, options = {}) {
  if (!proc || typeof proc !== "object") return null;
  const selfPid = Number(options.selfPid ?? process.pid);
  const pid = Number(processField(proc, "ProcessId", "pid", "processId"));
  if (Number.isFinite(pid) && pid === selfPid) return null;
  const name = String(processField(proc, "Name", "name", "comm")).toLowerCase();
  const exe = String(processField(proc, "ExecutablePath", "executablePath", "path", "Executable"));
  const cmd = String(processField(proc, "CommandLine", "commandLine", "args", "cmdline"));
  const base = path.basename(exe || name).toLowerCase();
  if (
    (base === "chatgpt.exe" || name === "chatgpt.exe") &&
    /openai\.codex_/i.test(exe) &&
    /[\\/]app[\\/]chatgpt\.exe$/i.test(exe)
  ) {
    return {
      kind: "desktop",
      pid: Number.isFinite(pid) ? pid : null,
      name: base || name,
      path: exe
    };
  }
  if (
    (base === "codex.exe" || base === "codex" || name === "codex.exe" || name === "codex") &&
    /(^|\s)app-server(\s|$)/i.test(cmd)
  ) {
    const desktopScoped = isOpenAiCodexDesktopScopedPath(exe);
    // The standalone managed daemon (AB-012) and its pid-update-loop helper
    // are background infrastructure: they must never count as an available
    // interactive Codex and must not clear deferred notifications.
    if (/--managed-daemon\b/i.test(cmd)) {
      return {
        kind: "managed-daemon",
        pid: Number.isFinite(pid) ? pid : null,
        name: base || name,
        path: exe,
        desktopScoped
      };
    }
    if (/\bpid-update-loop\b/i.test(cmd)) {
      return {
        kind: "daemon-helper",
        pid: Number.isFinite(pid) ? pid : null,
        name: base || name,
        path: exe,
        desktopScoped
      };
    }
    if (/--help\b/i.test(cmd)) return null;
    const nextToken = /\bapp-server\s+(\S+)/i.exec(cmd);
    if (nextToken && !nextToken[1].startsWith("-")) return null;
    return {
      kind: "app-server",
      pid: Number.isFinite(pid) ? pid : null,
      name: base || name,
      path: exe,
      desktopScoped
    };
  }
  return null;
}

const WINDOWS_CODEX_PROCESS_QUERY = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
$result = [ordered]@{ ok = $true; source = 'windows-targeted-process-query'; desktop = @(); codex = @(); codexChecked = $false; errors = @() }
$errors = @()
try {
  $desktop = @()
  $chatgpt = @(Get-Process -Name 'ChatGPT' -ErrorAction SilentlyContinue)
  $unverifiedDesktopPaths = @()
  foreach ($proc in $chatgpt) {
    $path = $null
    try { $path = $proc.Path } catch { $path = $null }
    if (-not $path) {
      $unverifiedDesktopPaths += 'desktop_path_unavailable_pid_' + $proc.Id
    } elseif ($path -match 'OpenAI[.]Codex_[^\\\\/]+[\\\\/]app[\\\\/]ChatGPT[.]exe$') {
      $desktop += [pscustomobject]@{ ProcessId = $proc.Id; Name = 'ChatGPT.exe'; ExecutablePath = $path }
    }
  }
  if (@($desktop).Count -eq 0 -and @($unverifiedDesktopPaths).Count -gt 0) {
    $result.ok = $false
    $errors += $unverifiedDesktopPaths
  }
  $result.desktop = @($desktop)
} catch {
  $result.ok = $false
  $errors += 'desktop_query_failed'
}
if ($result.ok -and @($result.desktop).Count -eq 0) {
  $result.codexChecked = $true
  try {
    $result.codex = @(Get-CimInstance Win32_Process -Filter "Name='codex.exe'" | Select-Object ProcessId,Name,ExecutablePath,CommandLine)
  } catch {
    $result.ok = $false
    $errors += 'codex_cim_query_failed'
  }
}
$result.errors = @($errors)
[Console]::Out.Write(($result | ConvertTo-Json -Compress -Depth 5))
`;

const AVAILABILITY_QUERY_DEFAULT_TIMEOUT_MS = 4000;
const AVAILABILITY_QUERY_MAX_OUTPUT_CHARS = 256 * 1024;

function availabilityQueryError(code, detail = "") {
  const error = new Error(detail || code || "availability query failed");
  error.code = typeof code === "string" && code ? code : "availability_query_failed";
  return error;
}

function clampTimeoutMs(value, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.max(25, Math.min(Math.floor(parsed), 30000));
}

function sanitizeErrorCode(value, fallback = "availability_query_failed") {
  if (typeof value !== "string") return fallback;
  const trimmed = value.trim();
  if (!/^[a-z0-9_.:-]{1,80}$/i.test(trimmed)) return fallback;
  return trimmed;
}

export function createWindowsCodexProcessQuery(options = {}) {
  const spawnImpl = options.spawnImpl ?? spawn;
  const timeoutMs = clampTimeoutMs(
    options.processQueryTimeoutMs ?? options.availabilityTimeoutMs ?? options.timeoutMs,
    AVAILABILITY_QUERY_DEFAULT_TIMEOUT_MS
  );
  return function queryWindowsCodexProcesses() {
    return new Promise((resolve, reject) => {
      let child;
      try {
        child = spawnImpl(
          "powershell.exe",
          ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", WINDOWS_CODEX_PROCESS_QUERY],
          { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] }
        );
      } catch {
        reject(availabilityQueryError("availability_query_spawn_failed"));
        return;
      }

      let settled = false;
      let stdout = "";
      let stderr = "";
      let timer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(value);
      };

      timer = setTimeout(() => {
        try {
          child.kill();
        } catch {
        }
        finish(
          reject,
          availabilityQueryError(
            "availability_query_timeout",
            `process query timed out after ${timeoutMs} ms`
          )
        );
      }, timeoutMs);
      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", (chunk) => {
        stdout += chunk;
        if (stdout.length > AVAILABILITY_QUERY_MAX_OUTPUT_CHARS) {
          stdout = stdout.slice(-AVAILABILITY_QUERY_MAX_OUTPUT_CHARS);
        }
      });
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", (chunk) => {
        stderr += chunk;
        if (stderr.length > 4000) stderr = stderr.slice(-4000);
      });
      child.once("error", () => {
        finish(reject, availabilityQueryError("availability_query_spawn_failed"));
      });
      child.once("close", (code) => {
        if (settled) return;
        if (code !== 0) {
          finish(
            reject,
            availabilityQueryError(
              "availability_query_exit_nonzero",
              `process query exited with code ${code ?? "null"}`
            )
          );
          return;
        }
        const text = stdout.replace(/^\uFEFF/, "").trim();
        if (!text) {
          finish(reject, availabilityQueryError("availability_query_empty_output"));
          return;
        }
        let parsed;
        try {
          parsed = JSON.parse(text);
        } catch {
          finish(reject, availabilityQueryError("availability_query_invalid_json"));
          return;
        }
        if (!parsed || typeof parsed !== "object" || parsed.ok !== true) {
          const errors = Array.isArray(parsed?.errors)
            ? parsed.errors.filter((item) => typeof item === "string").slice(0, 4)
            : [];
          const codeValue = sanitizeErrorCode(errors[0], "availability_query_failed");
          finish(
            reject,
            availabilityQueryError(
              codeValue,
              `process query failed (${errors.join(",") || "unknown"})`
            )
          );
          return;
        }
        const desktop = Array.isArray(parsed.desktop)
          ? parsed.desktop
          : parsed.desktop
            ? [parsed.desktop]
            : [];
        const codex = Array.isArray(parsed.codex)
          ? parsed.codex
          : parsed.codex
            ? [parsed.codex]
            : [];
        finish(resolve, {
          processes: [...desktop, ...codex],
          desktopCount: desktop.length,
          codexChecked: parsed.codexChecked === true,
          source: typeof parsed.source === "string" ? parsed.source : "windows-targeted-process-query"
        });
      });
    });
  };
}

export async function listWindowsProcesses(options = {}) {
  const query = options.queryImpl ?? createWindowsCodexProcessQuery(options);
  const result = await query();
  if (Array.isArray(result)) return result;
  if (result && Array.isArray(result.processes)) return result.processes;
  throw availabilityQueryError(
    "availability_query_invalid_result",
    "process query returned an invalid result"
  );
}

function persistedAvailabilityFailure(error, options = {}) {
  const code = sanitizeErrorCode(error?.code, "availability_query_failed");
  const attempts =
    Number.isInteger(options.attempts) && options.attempts > 0
      ? options.attempts
      : 1;
  const timeoutMs = options.timeoutMs ?? null;
  const source = options.source ?? null;
  const diagnostics = {
    errorCode: code,
    attempts,
    ...(Number.isFinite(timeoutMs) ? { timeoutMs } : {}),
    ...(source ? { source } : {})
  };

  return {
    available: false,
    kind: null,
    reason: "availability_unverified",
    error: `${code} (attempts=${attempts})`,
    diagnostics
  };
}

export function createCodexAvailabilityDetector(options = {}) {
  const isWindows = process.platform === "win32";
  const listProcesses =
    options.listProcesses ??
    (() => (isWindows ? listWindowsProcesses(options) : []));
  const selfPid = options.selfPid ?? process.pid;
  const maxAttempts =
    Number.isInteger(options.queryAttempts) && options.queryAttempts >= 1
      ? Math.min(options.queryAttempts, 3)
      : 2;
  const retryDelayMs =
    Number.isFinite(options.retryDelayMs) && options.retryDelayMs >= 0
      ? Math.min(Math.floor(options.retryDelayMs), 1000)
      : 100;
  const timeoutMs = clampTimeoutMs(
    options.processQueryTimeoutMs ?? options.availabilityTimeoutMs ?? options.timeoutMs,
    AVAILABILITY_QUERY_DEFAULT_TIMEOUT_MS
  );
  const source = options.listProcesses
    ? "injected-process-list"
    : isWindows
      ? "windows-targeted-process-query"
      : "non-windows-no-processes";

  function classifyProcessList(processes) {
    const matches = [];
    const daemonMatches = [];
    const desktopScopedLeftovers = [];
    let desktopOpen = false;

    for (const proc of processes) {
      const classified = classifyCodexProcess(proc, { selfPid });
      if (!classified) continue;
      if (classified.kind === "desktop") {
        desktopOpen = true;
        matches.push(classified);
        continue;
      }
      if (classified.kind === "managed-daemon" || classified.kind === "daemon-helper") {
        daemonMatches.push(classified);
        if (classified.desktopScoped) desktopScopedLeftovers.push(classified);
        continue;
      }
      matches.push(classified);
    }

    if (!desktopOpen) {
      // A leftover app-server from the MSIX Desktop package (path under
      // OpenAI.Codex_*) must not make Codex look interactive once every
      // CHATGPT.EXE process of the group is gone: it is orphan Desktop
      // infrastructure, not an explicitly launched CLI/app-server.
      for (let index = matches.length - 1; index >= 0; index -= 1) {
        if (matches[index].kind === "app-server" && matches[index].desktopScoped) {
          desktopScopedLeftovers.push(matches[index]);
          matches.splice(index, 1);
        }
      }
    }

    if (matches.length === 0) {
      if (daemonMatches.length > 0 || desktopScopedLeftovers.length > 0) {
        // AB-013: a leftover standalone managed daemon (or its pid-update-loop)
        // is not an interactive Codex and must keep notifications deferred.
        // AB-014-FIX: an orphan MSIX Desktop app-server/helper with no live
        // Desktop is treated the same way; explicit independent CLI/app-server
        // processes (other paths) still count as available.
        return {
          available: false,
          kind: null,
          reason: "daemon_only",
          matches: [...daemonMatches, ...desktopScopedLeftovers].slice(0, 5).map((item) => ({
            kind: item.kind,
            pid: item.pid
          }))
        };
      }
      return { available: false, kind: null, reason: "codex_not_running" };
    }
    return {
      available: true,
      kind: matches[0].kind,
      reason: "running",
      matches: matches.slice(0, 5).map((item) => ({ kind: item.kind, pid: item.pid }))
    };
  }

  return async function detectCodexAvailability() {
    let lastError = null;
    let attempts = 0;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      attempts = attempt;
      try {
        const listed = await Promise.resolve().then(() => listProcesses());
        const processes = Array.isArray(listed?.processes) ? listed.processes : listed;
        if (!Array.isArray(processes)) {
          const invalid = availabilityQueryError("invalid_process_list");
          throw invalid;
        }
        return classifyProcessList(processes);
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
      }
    }
    return persistedAvailabilityFailure(lastError, { attempts, timeoutMs, source });
  };
}

function compactDiagnostics(value) {
  if (!value || typeof value !== "object") return null;
  const diagnostics = {};
  if (
    typeof value.errorCode === "string" &&
    /^[a-z0-9_.:-]{1,80}$/i.test(value.errorCode)
  ) {
    diagnostics.errorCode = value.errorCode;
  }
  if (Number.isInteger(value.attempts) && value.attempts > 0) diagnostics.attempts = value.attempts;
  if (Number.isFinite(value.timeoutMs)) diagnostics.timeoutMs = Math.floor(value.timeoutMs);
  if (
    typeof value.source === "string" &&
    /^[a-z0-9_.:-]{1,80}$/i.test(value.source)
  ) {
    diagnostics.source = value.source;
  }

  return Object.keys(diagnostics).length > 0 ? diagnostics : null;
}

function normalizeAvailability(value) {
  if (typeof value === "boolean") {
    return { available: value, kind: null, reason: value ? "running" : "codex_not_running" };
  }
  if (!value || typeof value !== "object") {
    return { available: false, kind: null, reason: "invalid_availability_result" };
  }

  const available = Boolean(value.available);
  const diagnostics = compactDiagnostics(value.diagnostics);

  return {
    available,
    kind: value.kind ?? null,
    reason:
      typeof value.reason === "string" && value.reason
        ? value.reason
        : available
          ? "running"
          : "codex_not_running",
    ...(value.error ? { error: String(value.error) } : {}),
    ...(diagnostics ? { diagnostics } : {}),
    ...(Array.isArray(value.matches) ? { matches: value.matches } : {})
  };
}

function formatAvailabilityDiagnostics(availability) {
  const diagnostics = availability?.diagnostics ?? null;
  const parts = [];
  const code =
    diagnostics?.errorCode ??
    (typeof availability?.error === "string" && /^[a-z0-9_.:-]{1,80}$/i.test(availability.error)
      ? availability.error
      : null);
  if (code) parts.push(`code=${code}`);
  if (Number.isInteger(diagnostics?.attempts)) parts.push(`attempts=${diagnostics.attempts}`);
  if (Number.isFinite(diagnostics?.timeoutMs)) parts.push(`timeoutMs=${diagnostics.timeoutMs}`);
  if (diagnostics?.source) parts.push(`source=${diagnostics.source}`);
  return parts.length > 0 ? parts.join(", ") : `reason=${availability?.reason ?? "unknown"}`;
}

export function createCodexAdapter(options = {}) {
  const codexPath =
    options.codexPath ??
    (options.codex && options.codex.path) ??
    process.env.AGENT_BRIDGE_CODEX_PATH ??
    null;
  const target = validateCodexTarget(
    options.codexTarget ??
      (options.codex && options.codex.target) ??
      process.env.AGENT_BRIDGE_CODEX_TARGET ??
      null
  );
  const enabled = Boolean(options.enabled ?? Boolean(codexPath));
  const runner = options.runner ?? (enabled ? createRealCodexRunner() : null);
  const availabilityOption = options.availability ?? null;
  const externalAvailability = typeof availabilityOption === "function";

  let detectAvailability;
  if (typeof availabilityOption === "function") detectAvailability = availabilityOption;
  else if (availabilityOption && typeof availabilityOption === "object") detectAvailability = () => availabilityOption;
  else if (options.runner) detectAvailability = () => ({ available: true, kind: "injected", reason: "runner_injected" });
  else detectAvailability = createCodexAvailabilityDetector(options);

  const deliveries = [];
  const handledStatus = new Map();
  const inflight = new Map();
  const queueTimeoutMs = Number.isFinite(options.queueTimeoutMs)
    ? Math.max(10, Math.min(Math.floor(options.queueTimeoutMs), 120000))
    : 20000;
  const availabilityRetryDelayMs = Number.isFinite(options.availabilityRetryDelayMs)
    ? Math.max(0, Math.min(Math.floor(options.availabilityRetryDelayMs), 1000))
    : 100;

  function runQueueWithTimeout(fn, timeoutMs) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const error = new Error(
          `Codex queue timed out after ${timeoutMs} ms; delivery outcome is uncertain (message may have been queued)`
        );
        error.code = "queue_timeout";
        error.timedOut = true;
        error.spawned = true;
        reject(error);
      }, timeoutMs);

      Promise.resolve()
        .then(fn)
        .then(
          (value) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve(value);
          },
          (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
          }
        );
    });
  }

  async function checkAvailability() {
    const attemptLimit = externalAvailability ? 2 : 1;
    let lastFailure = null;

    for (let attempt = 1; attempt <= attemptLimit; attempt += 1) {
      try {
        return normalizeAvailability(await detectAvailability());
      } catch (error) {
        const code =
          typeof error?.code === "string" && /^[a-z0-9_.:-]{1,80}$/i.test(error.code)
            ? error.code
            : "availability_check_failed";
        lastFailure = {
          available: false,
          kind: null,
          reason: "availability_unverified",
          error: code,
          diagnostics: {
            errorCode: code,
            attempts: attemptLimit,
            source: "availability-check"
          }
        };
        if (attempt < attemptLimit) {
          await new Promise((resolve) => setTimeout(resolve, availabilityRetryDelayMs));
        }
      }
    }

    return (
      lastFailure ?? {
        available: false,
        kind: null,
        reason: "availability_unverified",
        error: "availability_check_failed",
        diagnostics: {
          errorCode: "availability_check_failed",
          attempts: attemptLimit,
          source: "availability-check"
        }
      }
    );
  }

  let closed = false;
  async function deliverInternal(payload, key = null, deliverOptions = {}) {
    const deliverTarget = validateCodexTarget(deliverOptions.thread ?? target);
    if (!deliverTarget) return null;
    if (key && handledStatus.has(key)) return null;

    const message = JSON.stringify(payload);
    const args = ["queue", "--thread", deliverTarget, "--message", message, "--resume"];
    const record = {
      id: `cdx_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`,
      thread: deliverTarget,
      createdAt: new Date().toISOString(),
      status: "delivering",
      queueId: null,
      resumed: null
    };
    deliveries.push(record);

    const availability = await checkAvailability();
    if (closed) {
      record.status = "aborted";
      record.resumed = false;
      record.finishedAt = new Date().toISOString();
      return null;
    }
    if (!availability.available) {
      record.status = "deferred";
      record.resumed = false;
      record.availability = availability;
      if (availability.reason === "availability_unverified") {
        record.reason = "availability_unverified";
        record.error = `Codex availability could not be verified (${formatAvailabilityDiagnostics(availability)}); no queue call was made, result saved, notification deferred until explicit retry-notification`;
      } else {
        record.reason = "codex_offline";
        record.error =
          availability.reason === "daemon_only"
            ? `Codex is not running (daemon_only: only the background managed daemon/helper is up, ${availability.matches?.length ?? 1} process); result saved, notification deferred until explicit retry-notification after Codex Desktop or an interactive app-server is opened`
            : `Codex is not running (${availability.reason}); result saved, notification deferred until explicit retry-notification`;
      }
      record.finishedAt = new Date().toISOString();
      return record;
    }

    try {
      const result = await runQueueWithTimeout(
        () => closed ? null : runner.run(codexPath, args, { timeoutMs: queueTimeoutMs }),
        queueTimeoutMs
      );
      if (closed) {
        record.status = "aborted";
        record.resumed = false;
        record.finishedAt = new Date().toISOString();
        return null;
      }
      record.exitCode = Number.isInteger(result?.status) ? result.status : 0;
      if (result?.stdout) record.stdout = String(result.stdout).slice(0, 2000);
      if (result?.stderr) record.stderr = String(result.stderr).slice(0, 2000);
      const parsed = parseQueueOutput(result);
      const queueId =
        typeof parsed.queueId === "string" && UUID_PATTERN.test(parsed.queueId)
          ? parsed.queueId
          : null;
      const threadMatches =
        typeof parsed.thread === "string" && parsed.thread.toLowerCase() === deliverTarget.toLowerCase();

      record.queueId = queueId;
      if (queueId && !threadMatches) {
        record.status = "uncertain";
        record.resumed = false;
        record.reason = "queue_output_thread_mismatch";
        record.error = `Codex queue output did not confirm target thread ${deliverTarget} (reported thread: ${parsed.thread ?? "none"})`;
        if (parsed.resumeWarning) {
          record.resumeError = parsed.resumeError;
        }
      } else if (queueId && threadMatches) {
        if (record.exitCode !== 0) {
          record.status = "queued";
          record.resumed = false;
          record.reason = parsed.resumeWarning ? "resume_failed" : "queue_nonzero_exit";
          record.error =
            parsed.resumeWarning ||
            record.stderr ||
            `Codex queue exited with code ${record.exitCode} after queueing; message is already queued, retry refused to avoid duplicate`;
          if (parsed.resumeWarning) record.resumeError = parsed.resumeError;
        } else if (parsed.resumeWarning) {
          record.status = "queued";
          record.resumed = false;
          record.reason = "resume_failed";
          record.error = parsed.resumeWarning;
          record.resumeError = parsed.resumeError;
        } else {
          record.status = "delivered";
          record.resumed = true;
          delete record.error;
        }
      } else if (parsed.resumeWarning) {
        record.status = "uncertain";
        record.resumed = false;
        record.reason = "queue_id_unparsed";
        record.error = `Codex reported a queued message but queue id/thread could not be confirmed: ${parsed.resumeWarning}`;
        record.resumeError = parsed.resumeError;
      } else if (record.exitCode !== 0) {
        record.status = "failed";
        record.resumed = false;
        record.reason = "queue_exit_nonzero";
        record.error = record.stderr || `Codex queue exited with code ${record.exitCode}`;
      } else {
        record.status = "uncertain";
        record.resumed = false;
        record.reason = "queue_unconfirmed";
        record.error =
          "Codex queue exited 0 but stdout did not confirm a valid queue id and thread; delivery is uncertain, manual inspection required";
      }
      if (key && (record.status === "delivered" || record.status === "queued")) handledStatus.set(key, record.status);
    } catch (error) {
      const timedOut = Boolean(
        error &&
          typeof error === "object" &&
          (error.code === "queue_timeout" || error.timedOut === true)
      );
      const definiteSpawnFailure = Boolean(
        error && typeof error === "object" && error.definiteSpawnFailure === true
      );
      const spawned = Boolean(
        error && typeof error === "object" && error.spawned === true
      );

      record.resumed = false;
      record.error = error instanceof Error ? error.message : String(error);
      if (timedOut) {
        record.status = "uncertain";
        record.reason = "queue_timeout";
      } else if (definiteSpawnFailure && !spawned) {
        record.status = "failed";
        record.reason = "spawn_failed";
      } else {
        record.status = "uncertain";
        record.reason = "runner_error_after_launch";
      }
    }

    record.finishedAt = new Date().toISOString();
    return record;
  }

  function deliver(payload, key = null, deliverOptions = {}) {
    if (!enabled || closed) return Promise.resolve(null);
    if (key && handledStatus.has(key)) return Promise.resolve(null);
    if (key && inflight.has(key)) return inflight.get(key);

    const promise = deliverInternal(payload, key, deliverOptions);
    if (key) {
      inflight.set(key, promise);
      promise
        .finally(() => {
          if (inflight.get(key) === promise) inflight.delete(key);
        })
        .catch(() => {});
    }
    return promise;
  }

  return {
    enabled,
    codexPath,
    target,
    runner,
    deliveries,
    close() { closed = true; },
    deliver,
    checkAvailability,
    isDelivered: (key) => handledStatus.get(key) === "delivered",
    isQueued: (key) => handledStatus.get(key) === "queued",
    isHandled: (key) => handledStatus.has(key)
  };
}
