// src/cli/help-reference.mjs
// Shared help-reference generator for the agent-bridge CLI (`agent-bridge help`)
// and the MCP `bridge_help` tool. One generator so the two cannot drift.
//
// Values that already live in real modules are IMPORTED (operations, deletion
// rule, ACCESS_MODES, EFFORTS, regexes, defaults, caps). Static command/tool
// metadata (descriptions, per-tool parameter docs) is hand-maintained here and
// points at the canonical sources (src/mcp/server.mjs, src/cli/*.mjs) for the
// schemas — do not copy runtime values into the text without importing them.
//
// Never returns tokens, receipts, keys or file contents that contain them, and
// never prints UUID-shaped or session-id-shaped example values.

import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  operations,
  deletionRule,
  managementCapability
} from "../shared/management.mjs";
import {
  ACCESS_MODES,
  DEFAULT_ACCESS_MODE,
  ALLOW_ALL_CHAT_SECURITY_LEVEL,
  SESSION_ACCESS_CAPABILITY,
  accessModeToChatSecurityLevel,
  readSessionAccessSetting,
  resolveSessionAccessDir,
  readMandatoryAllowAll
} from "../shared/session-access.mjs";
import {
  EFFORTS,
  DEFAULT_EFFORT,
  MAX_MODEL_LENGTH,
  MAX_TASK_PROMPT,
  MAX_RESULT_TEXT
} from "../shared/task-contract.mjs";
import * as sharedSessionAccess from "../shared/session-access.mjs";

// Kept in sync with src/mcp/server.mjs (which imports these) and with the
// validators in src/shared/routes.mjs / src/shared/task-contract.mjs.
export const TASK_ID_RE = /^task_[A-Za-z0-9_-]+$/;
export const SESSION_ID_RE = /^ses_[A-Za-z0-9_-]+$/;
export const MAX_WAIT_MS = 60000;
export const MAX_RESULT_CHARS = 4000;
export const DEFAULT_SERVICE_URL = "http://127.0.0.1:47821";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function readPackageInfo() {
  const info = { name: null, version: null };

  try {
    const pkg = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));
    if (pkg && typeof pkg === "object") {
      if (typeof pkg.name === "string") info.name = pkg.name;
      if (typeof pkg.version === "string") info.version = pkg.version;
    }
  } catch {
    // keep nulls; the reference still renders without a version line
  }

  return info;
}

// ---------------------------------------------------------------------------
// Repository of per-tool parameter documentation. This is documentation metadata:
// concrete schemas live in src/mcp/server.mjs (MCP) and src/cli/*.mjs (CLI).
// Values that already exist in shared modules are interpolated from them.
// ---------------------------------------------------------------------------

const MAX_MODEL_PROVIDER_CHARS = 64; // providerID length cap from MODEL_PATTERN (see src/shared/task-contract.mjs)
const MAX_MODEL_MODEL_ID_CHARS = 128; // modelID length cap from MODEL_PATTERN

function cliCommands() {
  const opsRows = Object.entries(operations).map(([name, description]) => ({
    name: name.replaceAll("_", "-"),
    description,
    derived: true
  }));

  return [
    { name: "start", description: "Confirm as physical user, spawn detached hidden supervisor", params: "--state-dir <path> · --json", requiresConfirmation: true },
    { name: "status", description: "Show supervisor/child/daemon lifecycle status and health", params: "--json" },
    { name: "stop", description: "Confirm as physical user, stop own supervisor and owned daemon cooperatively", params: "--state-dir <path> · --json", requiresConfirmation: true },
    { name: "daemon start", description: "Start Codex daemon (Desktop open: follows Desktop close; Desktop closed: manual)", params: "--json" },
    { name: "daemon stop", description: "Stop verified Codex daemon for this CODEX_HOME + helper cleanup", params: "--json" },
    { name: "daemon recover", description: "Retry verified helper cleanup from persisted pending cleanup state", params: "--json" },
    { name: "daemon status", description: "Show Codex daemon lifecycle status (human or --json)", params: "--json" },
    { name: "register", description: "Register project/session/thread route (--add keeps existing routes)", params: "--project <path> · --session <ses_...> · --codex-thread <uuid> · --agent-id <id> · --company-id <id> · --paperclip-project <id> · --label <text> · --add · --state-dir <path> · --json" },
    { name: "register-project", description: "Register project-only route (project + codex-thread, no session yet)", params: "--project <path> · --codex-thread <uuid> · --label <text> · --state-dir <path> · --json" },
    { name: "list | routes", description: "List routes (no secrets)", params: "--json · --state-dir <path>" },
    { name: "credentials", description: "Manage per-agent Paperclip credentials (set/list/remove, redacted)", params: "--agent-id <id> · --api-key <key> · --webhook-token <token> · --company-id <id> · --paperclip-project <id> · --session <ses_...> · --project <path> · --codex-thread <uuid> · --json" },
    { name: "submit-result", description: "Submit task result (alias: submit) from any cwd", params: "--task <task_...> · --status completed|failed|uncertain · --result <text> · --error <text> · --receipt <receipt> (NEVER print) · --delivery-id <id> · --notify-wait-ms <ms> · --url <url> · --project <dir> · --json" },
    { name: "submit-task", description: "Submit a new task to MultiTool (--new-session creates a fresh session first)", params: "--session <ses_...> · --project <path> · --prompt <text> · --new-session · --allow-parallel · --title <text> · --effort <level> · --access-mode <mode> · --model <provider/model> · --codex-thread <uuid> · --idempotency-key <key> · --source <name> · --json" },
    { name: "create-session", description: "Create a new empty MultiTool chat in a registered project", params: "--project <path> · --title <text> · --access-mode <mode> · --url <url> · --wait-ms <ms> · --idempotency-key <key> · --json" },
    { name: "session-access", description: "Get/set/clear the persistent default confirmation mode for future new sessions", params: "get | status · set <normal|allow-all> · clear | reset | cancel · mandatory on|off|status · --json · --state-dir <path>" },
    { name: "retry-notification", description: "Retry Codex result delivery for a completed task with failed/deferred notification", params: "--task <task_...> · --receipt <receipt> (NEVER print) · --url <url> · --json" },
    ...opsRows,
    { name: "help", description: "Show this help", params: "--state-dir <path> · --json" }
  ];
}

function mcpToolRows() {
  const managementTools = Object.entries(operations).map(([name, description]) => {
    const params = ["project (required, registered)"];
    if (name === "cancel_task") params.push("task_id (required, task_...)");
    else if (name === "get_task_team") params.push("task_id (optional) или session_id (ses_..., optional)");
    else if (name === "get_task_question") params.push("task_id (required, task_...)");
    else if (name === "reply_task_question") {
      params.push("task_id (required, task_...)", "request_id (required, the current question id)", "answers (required, string[][] — e.g. [[\"yes\"],[\"no\"]])");
    }
    else if (name.startsWith("preview_") || name === "confirm_delete") params.push("ids (1..100 ses_..., required)");
    else if (name !== "list_sessions") params.push("session_id (required, ses_...)");
    if (name === "stop_session") params.push("run_id (required, from get_session)");
    if (name === "confirm_delete") params.push("confirmed (literal true) · token (UUID preview-token)");
    return { name, description, params };
  });

  const staticTools = [
    { name: "list_projects", description: "List registered project working trees (local routes, no secrets, no network, no LLM calls)", params: ["(none)"] },
    { name: "list_routes", description: "List local routes (project + session + optional codex thread + optional Paperclip mapping). Secrets are never included", params: ["(none)"] },
    { name: "register_project", description: "Register a project-only route binding a working tree to a Codex thread (no session yet)", params: [
        "project (required, absolute path)",
        "codex_thread (optional, UUID; fallback: unique registered thread / CODEX_THREAD_ID env)",
        "label (optional, ≤ 200 chars)"
      ] },
    { name: "create_session", description: "Create a new empty MultiTool chat in a registered project (technical session.create; no LLM tokens)", params: [
        "project (required)",
        "title (optional, ≤ 200 chars, default \"New chat\")",
        `access_mode (${ACCESS_MODES.join(" | ")}; optional; default: persistent default or normal)`,
        `wait_ms (optional, 0..${MAX_WAIT_MS}, default 30000)`,
        "idempotency_key (optional, ≤ 200 chars)"
      ] },
    { name: "submit_task", description: "Submit a task to MultiTool through the local agent-bridge service", params: [
        "project (required)",
        `prompt (required, 1..${MAX_TASK_PROMPT} chars)`,
        `effort (${EFFORTS.join(" | ")}; optional, default ${DEFAULT_EFFORT})`,
        `model (optional, providerID/modelID, ≤ ${MAX_MODEL_LENGTH} chars; example: deepseek/multitool-fast)`,
        `access_mode (${ACCESS_MODES.join(" | ")}; optional, fresh sessions only; existing sessions are not modified)`,
        "session (optional, ses_...; reuse an existing session)",
        "fresh_session (optional boolean; default true when session is omitted)",
        "title (optional, ≤ 200 chars)",
        "codex_thread (optional, UUID; fallback: registry / CODEX_THREAD_ID)",
        "idempotency_key (optional, ≤ 200 chars)",
        `wait_ms (optional, 0..${MAX_WAIT_MS}, default 30000)`
      ] },
    { name: "get_task", description: "Get a compact task summary (status, effort, model, delivery/notification status)", params: ["task_id (required, task_...)"] },
    { name: "get_result", description: "Get a task result; optional bounded long poll", params: ["task_id (required)", `wait_ms (optional, 0..${MAX_WAIT_MS}, default 0)`] },
    { name: "retry_notification", description: "Safe explicit retry of Codex result delivery for completed/failed/uncertain tasks with failed/deferred notifications (no LLM rerun)", params: ["task_id (required, task_...)"] },
    { name: "get_session_access_default", description: "Read the persistent session-access default for FUTURE new MultiTool sessions", params: ["(none)"] },
    { name: "set_session_access_default", description: "Set the persistent session-access default for FUTURE new MultiTool sessions", params: [
        `mode (${ACCESS_MODES.join(" | ")}; required)`,
        "mandatory_allow_all (optional boolean; when provided it is applied explicitly; when omitted the flag is unchanged)"
      ] },
    { name: "clear_session_access_default", description: "Clear the persistent session-access default and the mandatory flag (future new sessions return to normal)", params: ["(none)"] },
    { name: "bridge_help", description: "Return this help reference (CLI commands, MCP tools, parameter defaults/limitations, session-management confirmation rules, effective access mode + mandatory flag)", params: ["(none)"] }
  ];

  return [...managementTools, ...staticTools];
}

function operationParams(name) {
  // Mirrors the parameter rules in the CLI dispatcher (src/cli/agent-bridge.mjs)
  // and the MCP input schemas (src/mcp/server.mjs).
  if (name === "list_sessions") return "--project <path>";
  if (name === "cancel_task") return "--project <path> --task <task_...>";
  if (name === "get_task_team") return "--project <path> --task <task_...> | --session <ses_...>";
  if (name === "get_task_question") return "--project <path> --task <task_...> [--session <ses_...>]";
  if (name === "reply_task_question") return "--project <path> --task <task_...> --request-id <requestID> --answers <json string[][]> [--session <ses_...>]";
  if (name.startsWith("preview_") || name === "confirm_delete") return "--project <path> --ids <ses_...,ses_...> (1..100)";
  if (name === "stop_session") return "--project <path> --session <ses_...> --run-id <run_...>";
  if (name === "confirm_delete") return "--project <path> --ids <...> --token <preview-token> --confirmed";
  return "--project <path> --session <ses_...>";
}

function operationConfirmation(name) {
  switch (name) {
    case "list_sessions": return "read-only";
    case "get_session": return "read-only";
    case "get_task_team": return "read-only";
    case "get_task_question": return "read-only; one exact verified task; only the current pending question; text/options truncated";
    case "reply_task_question": return "one exact verified task; question only, never permission; not re-executed; idempotent";
    case "stop_session": return "one exact session; --run-id from get_session required";
    case "cancel_task": return "cancels the current team by task_id; reconciles on retry; task_id required";
    case "archive_session": return "archive only an idle session; active Bridge task on it is refused";
    case "restore_session": return "restore an archived session; active Bridge task is refused";
    case "preview_archive": return "preview only; does not change anything";
    case "preview_delete": return "preview only; lists chats + consequences; no delete before explicit user confirmation";
    case "confirm_delete": return "fresh preview + token + same IDs + confirmed=true; general approval/auto-confirmation forbidden";
    default: return "read-only";
  }
}

function cliRows() {
  return cliCommands().map((row) => ({
    ...row,
    params: row.derived ? operationParams(row.name.replaceAll("-", "_")) : row.params,
    confirmation: row.derived ? operationConfirmation(row.name.replaceAll("-", "_")) : null
  }));
}

export function buildHelpReference(options = {}) {
  const stateDir = options.stateDir ? path.resolve(options.stateDir) : resolveSessionAccessDir();
  const pkg = readPackageInfo();
  const access = effectiveAccess(stateDir);
  const ops = Object.entries(operations);

  const lines = [];
  const push = (text = "") => lines.push(text);

  push("=".repeat(60));
  push("agent-bridge — СПРАВОЧНИК (HELP REFERENCE)");
  push("=".repeat(60));
  push(`project: ${pkg.name ?? "agent-bridge"}${pkg.version ? ` v${pkg.version}` : ""}  ·  MCP server: ${pkg.name ?? "agent-bridge"}  ·  loopback only: ${DEFAULT_SERVICE_URL}`);
  push("All values below are derived from the live code (shared/management.mjs, shared/session-access.mjs, shared/task-contract.mjs, src/mcp/server.mjs, src/cli/*.mjs); canonical schemas live in those files.");
  push("No secrets: tokens, receipts, keys and file contents that contain them are NEVER printed.");
  push("");

  push("== EFFECTIVE ACCESS MODE (ЭФФЕКТИВНЫЙ РЕЖИМ ДОСТУПА) ==");
  push(`  Effective mode: ${access.mode} (built-in default: ${DEFAULT_ACCESS_MODE})`);
  push(`  chatSecurityLevel: ${access.chatSecurityLevel ?? "-"}  (allow-all → ${ALLOW_ALL_CHAT_SECURITY_LEVEL})`);
  push(`  persistent default: ${access.persistent ? "yes" : "no (built-in default)"}  ·  file: ${access.file ?? "(not found)"}`);
  push(`  updatedAt: ${access.updatedAt ?? "—"}`);
  push(`  mandatory_allow_all: ${access.mandatory ? "on" : "off"}${access.mandatoryNote ? `  (${access.mandatoryNote})` : ""}`);
  push("  priority: mandatory policy > explicit access_mode per call > persistent default > normal");
  push(`  allow-all = chatSecurityLevel=${ALLOW_ALL_CHAT_SECURITY_LEVEL} for a NEW session only; existing sessions are never modified.`);
  if (access.unreadable) {
    push(`  WARNING: persistent default unreadable: ${access.unreadable}`);
  }
  push("");

  push("== SAFETY RULES (БЕЗОПАСНОСТЬ) ==");
  push("  - Never print tokens, receipts, keys or file contents that contain them.");
  push("  - Confirm destructive or state-changing operations explicitly with the user, not the agent.");
  push("  - Never start or stop the bridge via MCP (start/stop are manual: agent-bridge start).");
  push("  - If the bridge is offline, stop: the MCP server never starts or stops the bridge.");
  push("  - Do not change MultiTool settings, opencode.json or global permissions.");
  push("  - Session management: preview → explicit user confirmation → confirm_delete; automation/auto-confirmation is forbidden.");
  push("");

  push("== COMMON CLI OPTIONS ==");
  push("  --state-dir <path>  agent-bridge state directory (default: %LOCALAPPDATA%/AgentBridge)");
  push("  --json             print machine-readable output");
  push("  --non-interactive  force deny confirmation actions (even on a TTY)");
  push("  --help             show this help");
  push("");

  push("== SESSION MANAGEMENT (confirmation rules) ==");
  push("  General: --project <path> is required and must be registered; --session <ses_...> or --task <task_...> (or --ids) — one target.");
  push("  Delete flow:");
  push(`  ${deletionRule}`);
  push("  confirm_delete additionally: fresh preview (5 min) + the same IDs + token + confirmed=true; if the tree changed, start again.");
  push("  session-access set changes ONLY the mode; session-access clear resets mode AND mandatory flag to defaults.");
  push("");

  push("== CLI COMMANDS ==");
  const cliRowsData = cliRows();
  push(`  Total: ${cliRowsData.length} commands/operations (management operations are derived from shared/management.mjs).`);
  for (const row of cliRowsData) {
    push(`  * ${row.name}${row.derived ? "  (derived)" : ""} — ${row.description}`);
    push(`      params: ${row.params}`);
    if (row.requiresConfirmation) push("      WARNING: requires explicit user confirmation (interactive console)");
    if (row.confirmation) push(`      confirmation: ${row.confirmation}`);
  }
  push("");

  push("== MCP TOOLS ==");
  const mcpRowsData = mcpToolRows();
  push(`  Total: ${mcpRowsData.length} tools (management operations derived from shared/management.mjs).`);
  for (const tool of mcpRowsData) {
    push(`  * ${tool.name} — ${tool.description}`);
    push(`      params: ${tool.params.join(" · ")}`);
  }
  push("");

  push("== EXAMPLES & LIMITATIONS (примеры и ограничения) ==");
  push(`  access_mode: ${ACCESS_MODES.join(" | ")}  (effective default: ${access.mode}) — use allow-all for new sessions under the user policy`);
  push(`  chatSecurityLevel: allow-all → ${ALLOW_ALL_CHAT_SECURITY_LEVEL}; normal → omitted (limitation: no intermediate levels)`);
  push(`  effort: ${EFFORTS.join(" | ")}  (default: ${DEFAULT_EFFORT}; limit: max requires rare, hard problems where high is clearly insufficient) — example: high for routine multi-file work`);
  push(`  model: providerID/modelID — provider 1..${MAX_MODEL_PROVIDER_CHARS} chars, modelID 1..${MAX_MODEL_MODEL_ID_CHARS} chars, ≤ ${MAX_MODEL_LENGTH} total — example: deepseek/multitool-fast (limitation: no arbitrary model names)`);
  push(`  task_id: task_[A-Za-z0-9_-]+ — example: task_<first-5-letters> (limitation: must match the pattern)`);
  push("  session_id: ses_[A-Za-z0-9_-]+ — example: ses_<identifier> (limitation: must match the pattern; no session value is printed)");
  push("  codex_thread: UUID — example: <8-4-4-4-12 hex pattern> (limitation: validated as UUID; no value is printed)");
  push(`  prompt: 1..${MAX_TASK_PROMPT} chars (required in submit_task; example: short task statement)`);
  push(`  wait_ms: 0..${MAX_WAIT_MS} (default: 30000; example: 5000; limitation: bounded wait; never poll forever)`);
  push("  title/label: ≤ 200 chars");
  push("  idempotency_key: ≤ 200 chars");
  push(`  result: truncated to ${MAX_RESULT_CHARS} chars in MCP output (stored ≤ ${MAX_RESULT_TEXT} chars; example: first 4000 chars of the result text)`);
  push(`  management capability: "${managementCapability}"`);
  push(`  session-access capability: "${SESSION_ACCESS_CAPABILITY}"`);
  push("");
  push("— end of help reference —");

  return lines.join("\n");
}

function effectiveAccess(stateDir) {
  let setting = { mode: DEFAULT_ACCESS_MODE, persistent: false, updatedAt: null, mandatoryAllowAll: false, file: null };
  let error = null;

  try {
    const raw = readSessionAccessSetting(stateDir);
    setting = {
      mode: raw?.mode ?? DEFAULT_ACCESS_MODE,
      persistent: Boolean(raw?.persistent),
      updatedAt: raw?.updatedAt ?? null,
      mandatoryAllowAll: typeof raw?.mandatoryAllowAll === "boolean" ? raw.mandatoryAllowAll : false,
      file: raw?.file ?? sessionAccessFileName(stateDir)
    };
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  const mandatory = mandatoryFlag(stateDir);
  const mode = mandatory.value ? "allow-all" : setting.mode;

  return {
    mode,
    chatSecurityLevel: accessModeToChatSecurityLevel(mode) ?? null,
    persistent: setting.persistent,
    updatedAt: setting.updatedAt,
    file: setting.file,
    mandatory: mandatory.value,
    mandatoryNote: mandatory.note,
    unreadable: error
  };
}

function mandatoryFlag(stateDir) {
  // Prefer the dedicated shared reader (per the contract); fall back to the
  // setting record's flag; absent everywhere means off (default).
  if (typeof readMandatoryAllowAll === "function") {
    try {
      const value = Boolean(readMandatoryAllowAll(stateDir));
      return {
        value,
        note: value
          ? "on: new sessions without an explicit mode resolve to allow-all (even with a normal persistent default); explicit mode=normal is refused"
          : "off"
      };
    } catch {
      return { value: false, note: "flag unreadable" };
    }
  }

  let fromSetting = null;
  try {
    const setting = readSessionAccessSetting(stateDir);
    if (typeof setting?.mandatoryAllowAll === "boolean") fromSetting = setting.mandatoryAllowAll;
  } catch {
    // ignore — the caller already reported the error
  }

  if (fromSetting !== null) return { value: fromSetting, note: "flag (setting)" };

  return { value: false, note: "flag unavailable (shared helper absent) — default off" };
}

function sessionAccessFileName(stateDir) {
  try {
    const file = sharedSessionAccess.sessionAccessFile?.(stateDir);
    return typeof file === "string" ? file : null;
  } catch {
    return null;
  }
}
