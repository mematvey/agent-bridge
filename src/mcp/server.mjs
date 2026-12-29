import { operations } from "../shared/management.mjs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { pathToFileURL } from "node:url";
import { readLocalToken } from "../shared/auth.mjs";
import { isLoopbackUrl, requestJson } from "../shared/http.mjs";
import {
  loadRoutes,
  registerProjectRoute,
  registerRoute,
  validateThreadId
} from "../shared/routes.mjs";
import { resolveStateDir, sameDirectory } from "../shared/state.mjs";
import { DEFAULT_EFFORT, EFFORTS, isValidEffort, isValidModel } from "../shared/task-contract.mjs";
import {
  ACCESS_MODES,
  DEFAULT_ACCESS_MODE,
  accessModeToChatSecurityLevel,
  clearMandatoryAllowAll,
  clearSessionAccessSetting,
  describeSessionAccess,
  readMandatoryAllowAll,
  readSessionAccessSetting,
  resolveSessionAccessDir,
  sessionAccessFile,
  writeMandatoryAllowAll,
  writeSessionAccessSetting
} from "../shared/session-access.mjs";
import { rmSync } from "node:fs";
import { createSession } from "../cli/create-session.mjs";
import { TASK_ID_RE, SESSION_ID_RE, MAX_WAIT_MS, MAX_RESULT_CHARS, buildHelpReference } from "../cli/help-reference.mjs";

export const DEFAULT_SERVICE_URL = "http://127.0.0.1:47821";
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

function stateDir() {
  return resolveStateDir();
}

function serviceUrl() {
  const raw = String(process.env.AGENT_BRIDGE_URL ?? DEFAULT_SERVICE_URL);
  let parsed;

  try {
    parsed = new URL(raw);
  } catch {
    throw new Error("Invalid AGENT_BRIDGE_URL");
  }

  if (!LOOPBACK_HOSTS.has(parsed.hostname) || !isLoopbackUrl(parsed)) {
    throw new Error("Refusing non-loopback event service url");
  }

  return { url: parsed, text: raw.replace(/\/+$/, "") };
}

function localToken() {
  return readLocalToken({
    tokenFile: process.env.AGENT_BRIDGE_TOKEN_FILE,
    token: process.env.AGENT_BRIDGE_TOKEN
  });
}

function offlineMessage(baseUrl, error) {
  const code = error?.code ?? null;

  if (code === "ECONNREFUSED" || code === "ENOTFOUND" || code === "ECONNRESET" || code === "EHOSTUNREACH") {
    return `agent-bridge event service is offline at ${baseUrl} (${code}); start it manually with \`agent-bridge start\`. The MCP server never starts or stops the bridge.`;
  }

  if (/timeout/i.test(error?.message ?? "")) {
    return `agent-bridge event service did not respond at ${baseUrl}: ${error.message}`;
  }

  return error instanceof Error ? error.message : String(error);
}

async function apiRequest(method, pathname, { body, headers = {}, timeoutMs = 15000 } = {}) {
  const { url, text } = serviceUrl();
  const token = localToken();

  if (!token) {
    throw new Error("No local agent-bridge token found; set AGENT_BRIDGE_TOKEN or AGENT_BRIDGE_TOKEN_FILE");
  }

  const target = new URL(pathname, url);

  try {
    return await requestJson(target, {
      method,
      body,
      timeoutMs,
      headers: {
        Authorization: `Bearer ${token}`,
        ...headers
      }
    });
  } catch (error) {
    if (error?.status) {
      const detail =
        error.body && typeof error.body === "object" && typeof error.body.error === "string"
          ? error.body.error
          : `HTTP ${error.status}`;
      const wrapped = new Error(detail);
      wrapped.status = error.status;

      throw wrapped;
    }

    throw new Error(offlineMessage(text, error));
  }
}

function truncate(text, max = MAX_RESULT_CHARS) {
  if (typeof text !== "string") return undefined;
  if (text.length <= max) return text;

  return text.slice(0, max);
}

function jsonResult(payload) {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function errorResult(error) {
  const message = error instanceof Error ? error.message : String(error);

  return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }] };
}

function sanitizeRoute(route) {
  const safe = {};

  for (const field of [
    "project",
    "session",
    "projectOnly",
    "codexThread",
    "agentId",
    "companyId",
    "projectId",
    "paperclipProjectId",
    "label"
  ]) {
    if (route[field] !== undefined && route[field] !== null) safe[field] = route[field];
  }

  return safe;
}

function activeTaskSummary(task) {
  const summary = {
    task_id: task.id,
    status: task.status,
    effort: task.effort ?? null,
    effective_effort: task.effort ?? DEFAULT_EFFORT,
    model: task.model ?? null,
    access_mode: task.accessMode ?? null,
    chat_security_level: task.chatSecurityLevel ?? null,
    project: task.project,
    target_session: task.targetSession,
    codex_thread: task.codexThread ?? null,
    source: task.source ?? null,
    created_at: task.createdAt ?? null,
    updated_at: task.updatedAt ?? null,
    wake_delivery_status: task.wakeDeliveryStatus ?? task.deliveryStatus ?? null,
    notification_status: task.notificationStatus ?? "not_requested",
    notification_id: task.notificationId ?? null,
    queue_id: task.notificationQueueId ?? null,
    notification_resumed: typeof task.notificationResumed === "boolean" ? task.notificationResumed : null,
    notification_reason: task.notificationReason ?? null,
    ...(typeof task.notificationError === "string"
      ? { notification_error: truncate(task.notificationError, 1000) }
      : {}),
    ...(typeof task.notificationResumeError === "string"
      ? { notification_resume_error: truncate(task.notificationResumeError, 1000) }
      : {})
  };
  if (task.acceptedAt) summary.accepted_at = task.acceptedAt;

  if (task.result) {
    summary.result = {
      status: task.result.status,
      ...(typeof task.result.result === "string"
        ? {
            text: truncate(task.result.result),
            truncated: task.result.result.length > MAX_RESULT_CHARS,
            length: task.result.result.length
          }
        : {}),
      ...(typeof task.result.error === "string" ? { error: truncate(task.result.error, 1000) } : {}),
      recorded_at: task.result.recordedAt ?? null
    };
  }

  return summary;
}

function resolveThreadForProject(project, explicitThread, { env = process.env } = {}) {
  if (explicitThread !== undefined && explicitThread !== null && explicitThread !== "") {
    return validateThreadId(explicitThread);
  }

  const routes = loadRoutes({ stateDir: stateDir() }).routes;
  const matching = routes.filter((route) => sameDirectory(route.project, project));
  const uniqueThreads = [
    ...new Set(matching.map((route) => route.codexThread).filter((value) => typeof value === "string" && value))
  ];

  if (uniqueThreads.length === 1) return uniqueThreads[0];

  if (uniqueThreads.length > 1) {
    throw new Error(
      "cannot determine Codex thread: project routes have multiple threads; pass codex_thread (CODEX_THREAD_ID env is ignored when routes are ambiguous)"
    );
  }

  const fromEnv = validateThreadId(env.CODEX_THREAD_ID ?? null);
  if (fromEnv) return fromEnv;

  throw new Error(
    "cannot determine Codex thread: pass codex_thread, set CODEX_THREAD_ID, or register a route with a thread for this project"
  );
}

function compactSessionResult(created) {
  return {
    ok: Boolean(created.ok),
    status: created.status ?? null,
    request_id: created.requestId ?? null,
    session_id: created.sessionID ?? null,
    project: created.project ?? null,
    title: created.title ?? null,
    access_mode: created.accessMode ?? null,
    access_source: created.accessSource ?? null,
    chat_security_level: created.chatSecurityLevel ?? null,
    reused: Boolean(created.reused),
    ...(created.timedOut ? { timed_out: true } : {}),
    ...(created.uncertain ? { uncertain: true } : {}),
    ...(created.error ? { error: created.error } : {})
  };
}

export function createBridgeMcpServer() {
  const server = new McpServer({
    name: "agent-bridge",
    version: "0.3.0",
    instructions: [
      "agent-bridge guidance shown at connect time:",
      "- Never print tokens, receipts, keys or file contents that contain them.",
      "- Resolve routine technical questions within the assigned scope using get_task_question and reply_task_question. Ask the user for permissions or destructive actions.",
      "- For Git worktrees deliver through the original project and restrict each executor to the assigned absolute cwd and files.",
      "- Session management: preview → explicit user confirmation → confirm_delete (fresh preview, same IDs, token, confirmed=true; general approval or agent permission does not count).",
      "- allow-all is an explicit full-access grant for a NEW session only (chatSecurityLevel=permissive); existing sessions are never modified. With mandatory_allow_all enabled, omitted mode resolves to allow-all and explicit normal is refused.",
      "- Never start or stop the bridge. If the bridge is offline, stop and wait — the user can start it manually with `agent-bridge start`.",
      "- Do not change MultiTool settings, opencode.json or global permissions."
    ].join("\n")
  });

  for (const [operation, description] of Object.entries(operations)) {
    const inputSchema = { project: z.string().min(1) };
    if (operation === "cancel_task") inputSchema.task_id = z.string().regex(TASK_ID_RE);
    else if (operation === "get_task_team") {
      inputSchema.task_id = z.string().regex(TASK_ID_RE).optional();
      inputSchema.session_id = z.string().regex(SESSION_ID_RE).optional();
    } else if (operation === "get_task_question") {
      inputSchema.task_id = z.string().regex(TASK_ID_RE);
      inputSchema.session_id = z.string().regex(SESSION_ID_RE).optional();
    } else if (operation === "reply_task_question") {
      inputSchema.task_id = z.string().regex(TASK_ID_RE);
      inputSchema.session_id = z.string().regex(SESSION_ID_RE).optional();
      inputSchema.request_id = z.string().min(1);
      inputSchema.answers = z
        .array(z.array(z.string().max(500)).min(1))
        .min(1)
        .max(50);
    } else if (operation.startsWith("preview_") || operation === "confirm_delete") {
      inputSchema.ids = z.array(z.string().regex(SESSION_ID_RE)).min(1).max(100);
    } else if (operation !== "list_sessions") inputSchema.session_id = z.string().regex(SESSION_ID_RE);
    if (operation === "stop_session") inputSchema.run_id = z.string().min(1);
    if (operation === "confirm_delete") {
      inputSchema.confirmed = z.literal(true);
      inputSchema.token = z.string().uuid();
    }
    server.registerTool(operation, { description, inputSchema }, async args => {
      try {
        const response = await apiRequest("POST", "/management", { body: { operation, ...args }, timeoutMs: 40000 });
        return jsonResult(response.json);
      } catch (error) {
        return errorResult(error);
      }
    });
  }

  server.registerTool(
    "list_projects",
    {
      title: "List agent-bridge projects",
      description:
        "List registered project working trees from the local agent-bridge route registry (no secrets, no network, no LLM calls).",
      inputSchema: {}
    },
    async () => {
      try {
        const routes = loadRoutes({ stateDir: stateDir() }).routes;
        const byProject = new Map();

        for (const route of routes) {
          const key = route.project;

          if (!byProject.has(key)) {
            byProject.set(key, {
              project: route.project,
              sessions: new Set(),
              threads: new Set(),
              project_only_route: false,
              labels: new Set()
            });
          }

          const entry = byProject.get(key);
          if (route.session) entry.sessions.add(route.session);
          if (route.projectOnly) entry.project_only_route = true;
          if (typeof route.codexThread === "string") entry.threads.add(route.codexThread);
          if (typeof route.label === "string") entry.labels.add(route.label);
        }

        const projects = [...byProject.values()].map((entry) => ({
          project: entry.project,
          sessions: [...entry.sessions],
          codex_threads: [...entry.threads],
          project_only_route: entry.project_only_route,
          labels: [...entry.labels]
        }));

        return jsonResult({ projects });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "list_routes",
    {
      title: "List agent-bridge routes",
      description:
        "List local agent-bridge routes (project + session + optional codex thread + optional Paperclip mapping). Secrets are never included.",
      inputSchema: {}
    },
    async () => {
      try {
        const routes = loadRoutes({ stateDir: stateDir() }).routes.map(sanitizeRoute);

        return jsonResult({ routes });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "register_project",
    {
      title: "Register project route",
      description:
        "Register (or update) a project-only route binding a working tree to a Codex thread, so a fresh MultiTool session can later be created in it. Uses the local route registry; no network and no LLM calls.",
      inputSchema: {
        project: z.string().min(1).describe("Absolute project working directory"),
        codex_thread: z
          .string()
          .optional()
          .describe("Codex thread UUID (optional: falls back to the project's unique registered thread or CODEX_THREAD_ID env)"),
        label: z.string().max(200).optional().describe("Optional label")
      }
    },
    async (args) => {
      try {
        if (!args.project || !args.project.trim()) throw new Error("project is required");

        const thread = resolveThreadForProject(args.project.trim(), args.codex_thread);
        if (!thread) throw new Error("codex_thread is required");

        const result = registerProjectRoute(
          { project: args.project.trim(), codexThread: thread, label: args.label },
          { stateDir: stateDir() }
        );

        return jsonResult({
          route: sanitizeRoute(result.route),
          replaced: Boolean(result.replaced),
          added: Boolean(result.added)
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "create_session",
    {
      title: "Create MultiTool session",
      description:
        "Create a new empty MultiTool chat in a registered project with a connected plugin (technical session.create; does not spend LLM tokens). Waits for the technical result up to wait_ms. access_mode controls the confirmation mode of the NEW session only: normal omits MultiTool chatSecurityLevel (previous/default behavior); allow-all explicitly requests full access via chatSecurityLevel=permissive for this session. Omit access_mode to use the persistent agent-bridge default for future new sessions (if set). Existing sessions are never modified; an unsupported requested mode fails before any task is sent.",
      inputSchema: {
        project: z.string().min(1).describe("Registered project directory"),
        title: z.string().max(200).optional().describe("Chat title (default: New chat)"),
        access_mode: z
          .enum(ACCESS_MODES)
          .optional()
          .describe("Confirmation mode for the NEW session: normal (default behavior) | allow-all (explicit full access, chatSecurityLevel=permissive). Omit to use the persistent default (if set)."),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("Bounded wait for session creation (default 30000)"),
        idempotency_key: z.string().max(200).optional().describe("Optional idempotency key for the session request")
      }
    },
    async (args) => {
      try {
        if (!args.project || !args.project.trim()) throw new Error("project is required");

        const { text } = serviceUrl();
        const token = localToken();
        if (!token) throw new Error("No local agent-bridge token found; set AGENT_BRIDGE_TOKEN or AGENT_BRIDGE_TOKEN_FILE");

        const waitMs = Number.isFinite(args.wait_ms) ? Math.max(0, Math.min(args.wait_ms, MAX_WAIT_MS)) : 30000;
        const created = await createSession(
          {
            project: args.project.trim(),
            title: args.title,
            url: text,
            token,
            "token-file": process.env.AGENT_BRIDGE_TOKEN_FILE,
            "wait-ms": waitMs,
            "access-mode": args.access_mode,
            "idempotency-key": args.idempotency_key
          },
          { fetchImpl: fetch }
        );
        const compact = compactSessionResult(created);

        if (!compact.ok) return { isError: true, content: [{ type: "text", text: JSON.stringify(compact, null, 2) }] };

        return jsonResult(compact);
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "submit_task",
    {
      title: "Submit task to MultiTool",
      description: [
        "Submit a task to MultiTool through the local agent-bridge service.",
        "By default creates a fresh MultiTool session in the project (fresh_session defaults to true) and registers its route; pass session to reuse an explicit existing ses_... session instead.",
        "effort controls DeepSeek V4.1 Flash reasoning effort via promptAsync body.variant. Choose it by task complexity, not by keywords:",
        "medium = routine, well-scoped work (small edits, simple questions, short reports);",
        "high = default for substantial multi-step engineering, analysis, or multi-file changes;",
        "max = rare, genuinely hard research or deeply coupled problems where high effort is clearly insufficient and extended autonomy is justified.",
        "Never use max routinely. model is an optional per-task override as providerID/modelID (for example deepseek/multitool-fast); when omitted the task keeps the current MultiTool plugin model configuration, and no global config is changed. No implicit parallel execution; the server guard rejects an active task in the same working tree unless separately allowed by existing rules.",
        "access_mode controls the confirmation mode of a FRESH session only: normal omits MultiTool chatSecurityLevel (previous/default behavior); allow-all explicitly requests chatSecurityLevel=permissive for that new session. Omit access_mode to use the persistent agent-bridge default for future new sessions (if set). Existing sessions are never modified; access_mode=allow-all with an explicit existing session is refused before the task is sent. If the requested mode cannot be applied, the call fails before a task is sent.",
        "No task receipt or token is returned to the caller."
      ].join(" "),
      inputSchema: {
        project: z.string().min(1).describe("Target project directory"),
        prompt: z.string().min(1).max(20000).describe("Task prompt"),
        effort: z
          .enum(EFFORTS)
          .optional()
          .default(DEFAULT_EFFORT)
          .describe("Reasoning effort: medium | high | max (optional, default high)"),
        model: z
          .string()
          .optional()
          .describe("Optional per-task model override as providerID/modelID (e.g. deepseek/multitool-fast); omit to keep the configured MultiTool model"),
        access_mode: z
          .enum(ACCESS_MODES)
          .optional()
          .describe("Confirmation mode for the FRESH session: normal (default behavior) | allow-all (explicit full access, chatSecurityLevel=permissive). Omit to use the persistent default (if set). Refused for an explicit existing session."),
        session: z
          .string()
          .regex(SESSION_ID_RE)
          .optional()
          .describe("Explicit existing MultiTool session ses_... to reuse instead of creating a fresh session"),
        fresh_session: z
          .boolean()
          .optional()
          .describe("Create a fresh MultiTool session (default true when session is omitted)"),
        title: z.string().max(200).optional().describe("Title for a fresh session"),
        codex_thread: z
          .string()
          .optional()
          .describe("Codex thread UUID for a fresh session route (optional: registry / CODEX_THREAD_ID fallback)"),
        idempotency_key: z.string().max(200).optional().describe("Optional client idempotency key"),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("Bounded wait for fresh session creation (default 30000)")
      }
    },
    async (args) => {
      try {
        if (!args.project || !args.project.trim()) throw new Error("project is required");
        if (!args.prompt || !args.prompt.trim()) throw new Error("prompt is required");
        if (!isValidEffort(args.effort)) throw new Error(`effort must be one of: ${EFFORTS.join(", ")}`);

        if (args.model !== undefined && !isValidModel(args.model)) {
          throw new Error("model must be in providerID/modelID format (e.g. deepseek/multitool-fast)");
        }

        const effort = args.effort;
        const model = args.model;
        const project = args.project.trim();
        const explicitSession = typeof args.session === "string" && args.session.trim() ? args.session.trim() : null;

        if (explicitSession && args.fresh_session === true) {
          throw new Error("session and fresh_session=true are mutually exclusive");
        }

        const fresh = explicitSession ? false : args.fresh_session !== false;

        if (!fresh && !explicitSession) {
          throw new Error("provide session (existing) or fresh_session=true");
        }

        if (!fresh && args.access_mode !== undefined && args.access_mode !== "normal") {
          throw new Error(
            `access_mode ${args.access_mode} can only be applied to a fresh session; existing sessions are not modified`
          );
        }

        let targetSession = explicitSession;
        let createdSession = null;
        let createdAccessMode = null;
        let createdChatSecurityLevel = null;
        let route = null;

        if (fresh) {
          const thread = resolveThreadForProject(project, args.codex_thread);
          const { text } = serviceUrl();
          const token = localToken();
          if (!token) throw new Error("No local agent-bridge token found; set AGENT_BRIDGE_TOKEN or AGENT_BRIDGE_TOKEN_FILE");

          const waitMs = Number.isFinite(args.wait_ms) ? Math.max(0, Math.min(args.wait_ms, MAX_WAIT_MS)) : 30000;
          const created = await createSession(
            {
              project,
              title: args.title,
              url: text,
              token,
              "token-file": process.env.AGENT_BRIDGE_TOKEN_FILE,
              "wait-ms": waitMs,
              "access-mode": args.access_mode,
              "idempotency-key": args.idempotency_key ? `${args.idempotency_key}:session` : undefined
            },
            { fetchImpl: fetch }
          );

          if (!created.ok || !created.sessionID) {
            const compact = { stage: "create-session", ...compactSessionResult(created) };
            return { isError: true, content: [{ type: "text", text: JSON.stringify(compact, null, 2) }] };
          }

          createdSession = compactSessionResult(created);
          createdAccessMode = created.accessMode ?? args.access_mode ?? "normal";
          createdChatSecurityLevel = created.chatSecurityLevel ?? null;
          targetSession = created.sessionID;

          const registered = registerRoute(
            {
              project,
              session: targetSession,
              codexThread: thread,
              label: typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined
            },
            { stateDir: stateDir(), add: true }
          );
          route = registered.route;
        }

        const body = {
          targetSession,
          project,
          prompt: args.prompt,
          effort,
          source: "mcp"
        };

        if (model) body.model = model;
        if (fresh) body.newSession = true;
        if (fresh) {
          body.accessMode = createdAccessMode;
        } else if (args.access_mode !== undefined) {
          body.accessMode = args.access_mode;
        }

        if (typeof args.idempotency_key === "string" && args.idempotency_key.trim()) {
          body.idempotencyKey = args.idempotency_key.trim();
        }

        if (route?.codexThread) body.codexThread = route.codexThread;

        const response = await apiRequest("POST", "/tasks", { body, timeoutMs: 20000 });
        const json = response.json ?? {};

        return jsonResult({
          task_id: json.taskId ?? null,
          status: json.status ?? null,
          event_id: json.eventId ?? null,
          seq: json.seq ?? null,
          reused: Boolean(json.reused),
          effort,
          model: json.model ?? model ?? null,
          access_mode: json.accessMode ?? (fresh ? createdAccessMode : args.access_mode) ?? null,
          chat_security_level: json.chatSecurityLevel ?? (fresh ? createdChatSecurityLevel : null) ?? null,
          project,
          target_session: targetSession,
          ...(fresh
            ? {
                session_created: true,
                session_request_id: createdSession?.request_id ?? null,
                session_reused: Boolean(createdSession?.reused),
                codex_thread: route?.codexThread ?? null
              }
            : { session_created: false })
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "get_task",
    {
      title: "Get task summary",
      description:
        "Get a compact task summary from the local agent-bridge service (status, effort, model, delivery/notification status). No receipts or tokens are returned.",
      inputSchema: {
        task_id: z.string().regex(TASK_ID_RE).describe("Task id like task_...")
      }
    },
    async (args) => {
      try {
        const response = await apiRequest("GET", `/tasks/${encodeURIComponent(args.task_id)}`);
        const task = response.json ?? {};
        if (!task.id) throw new Error("task not found");

        return jsonResult(activeTaskSummary(task));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "get_result",
    {
      title: "Get task result",
      description:
        "Get a task result from the local agent-bridge service, including the task model override when set. Optional bounded long poll (wait_ms, max 60000) returns as soon as the result is recorded or on timeout. No receipts or tokens are returned.",
      inputSchema: {
        task_id: z.string().regex(TASK_ID_RE).describe("Task id like task_..."),
        wait_ms: z.number().int().min(0).max(MAX_WAIT_MS).optional().describe("Bounded wait for the result (default 0, max 60000)")
      }
    },
    async (args) => {
      try {
        const waitMs = Number.isFinite(args.wait_ms) ? Math.max(0, Math.min(args.wait_ms, MAX_WAIT_MS)) : 0;
        const query = waitMs > 0 ? `?waitMs=${waitMs}` : "";
        const response = await apiRequest("GET", `/tasks/${encodeURIComponent(args.task_id)}/result${query}`, {
          timeoutMs: waitMs + 15000
        });
        const body = response.json ?? {};
        const result = body.result ?? null;
        const payload = {
          task_id: body.taskId ?? args.task_id,
          status: body.status ?? null,
          settled: Boolean(body.settled),
          model: body.model ?? null,
          notification_status: body.notificationStatus ?? null,
          queue_id: body.notificationQueueId ?? null,
          notification_resumed:
            typeof body.notificationResumed === "boolean" ? body.notificationResumed : null,
          notification_reason: body.notificationReason ?? null
        };

        if (typeof body.notificationError === "string") {
          payload.notification_error = truncate(body.notificationError, 1000);
        }

        if (result) {
          payload.result_status = result.status ?? null;

          if (typeof result.result === "string") {
            payload.text = truncate(result.result);
            payload.truncated = result.result.length > MAX_RESULT_CHARS;
            payload.length = result.result.length;
          }

          if (typeof result.error === "string") payload.error = truncate(result.error, 1000);
          if (result.recordedAt) payload.recorded_at = result.recordedAt;
        }

        return jsonResult(payload);
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "retry_notification",
    {
      title: "Retry Codex result notification",
      description:
        "Safe explicit retry of Codex result delivery for a task with a saved execution result (completed/failed/uncertain) whose notificationStatus is failed or deferred (Codex was offline, availability_unverified, or delivery failed). Refuses delivered/queued/uncertain notifications to avoid duplicates (uncertain requires manual inspection of the Codex queue/thread). The task-specific receipt is read internally from the local service and is never returned. Uses the persisted result and Codex thread; does not re-run the task/LLM and does not poll or auto-deliver when Codex starts.",
      inputSchema: {
        task_id: z.string().regex(TASK_ID_RE).describe("Task id like task_... with a saved result")
      }
    },
    async (args) => {
      try {
        const taskResponse = await apiRequest("GET", `/tasks/${encodeURIComponent(args.task_id)}`);
        const task = taskResponse.json ?? {};
        const receipt = typeof task.resultReceipt === "string" ? task.resultReceipt : null;
        if (!receipt) throw new Error("Task has no persisted receipt; cannot request notification retry");

        const response = await apiRequest("POST", `/tasks/${encodeURIComponent(args.task_id)}/retry-notification`, {
          body: { receipt },
          headers: { "X-Task-Receipt": receipt },
          timeoutMs: 30000
        });
        const json = response.json ?? {};

        return jsonResult({
          task_id: json.taskId ?? args.task_id,
          status: json.status ?? null,
          notification_status: json.notificationStatus ?? null,
          delivered: Boolean(json.delivered),
          queued: Boolean(json.queued) || json.notificationStatus === "queued",
          deferred: Boolean(json.deferred) || json.notificationStatus === "deferred",
          uncertain: Boolean(json.uncertain) || json.notificationStatus === "uncertain",
          ...(json.notificationId ? { notification_id: json.notificationId } : {}),
          ...(json.notificationQueueId ? { queue_id: json.notificationQueueId } : {}),
          ...(typeof json.notificationResumed === "boolean"
            ? { notification_resumed: json.notificationResumed }
            : {}),
          ...(json.notificationReason ? { notification_reason: json.notificationReason } : {}),
          ...(json.notificationError ? { notification_error: json.notificationError } : {})
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "get_session_access_default",
    {
      title: "Get persistent session access default",
      description:
        "Read the persistent agent-bridge confirmation-mode default for FUTURE new MultiTool sessions. Stored in the agent-bridge state directory (session-access.json), not in MultiTool settings, opencode.json, or global permissions. Existing sessions are never modified.",
      inputSchema: {}
    },
    async () => {
      try {
        const setting = readSessionAccessSetting(resolveSessionAccessDir());
        const described = describeSessionAccess(setting);

        return jsonResult({
          mode: described.mode,
          persistent: described.persistent,
          updated_at: described.updatedAt,
          effective_mode: described.mode,
          chat_security_level: accessModeToChatSecurityLevel(described.mode) ?? null,
          mandatory_allow_all:
            typeof described.mandatoryAllowAll === "boolean"
              ? described.mandatoryAllowAll
              : readMandatoryAllowAll(resolveSessionAccessDir()),
          priority: "explicit per-call access_mode > persistent default > normal",
          existing_sessions: "not modified; explicit access_mode=allow-all is refused for an existing session"
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "set_session_access_default",
    {
      title: "Set persistent session access default",
      description:
        "Set the persistent agent-bridge confirmation mode for FUTURE new MultiTool sessions only. mode=allow-all sets explicit full access (MultiTool chatSecurityLevel=permissive for newly created sessions); mode=normal clears the override and restores the normal default. Does not change MultiTool settings, opencode.json, global permissions, or existing sessions. mandatory_allow_all (optional): when provided, the mandatory allow-all flag is applied explicitly (true = new normal-mode sessions are refused; false = flag cleared); when omitted the flag is left unchanged.",
      inputSchema: {
        mode: z.enum(ACCESS_MODES).describe("normal (clear override) | allow-all (permissive for future new sessions)"),
        mandatory_allow_all: z
          .boolean()
          .optional()
          .describe("Optional: apply the mandatory allow-all flag explicitly (true = new normal-mode sessions are refused; false = flag cleared). Omit to leave the flag unchanged.")
      }
    },
    async (args) => {
      try {
        const dir = resolveSessionAccessDir();
        if (args.mode === DEFAULT_ACCESS_MODE) {
          clearSessionAccessSetting(dir); // clears the mode only; the mandatory flag is preserved
        } else {
          writeSessionAccessSetting(dir, args.mode); // writes the mode only; the mandatory flag is preserved
        }

        if (args.mandatory_allow_all !== undefined) {
          if (args.mandatory_allow_all === true) {
            writeMandatoryAllowAll(dir, true);
          } else {
            clearMandatoryAllowAll(dir);
          }
        }

        const setting = readSessionAccessSetting(dir);

        return jsonResult({
          ok: true,
          mode: setting.mode,
          persistent: setting.persistent,
          updated_at: setting.updatedAt ?? null,
          effective_mode: setting.mode,
          chat_security_level: accessModeToChatSecurityLevel(setting.mode) ?? null,
          mandatory_allow_all:
            typeof setting.mandatoryAllowAll === "boolean" ? setting.mandatoryAllowAll : readMandatoryAllowAll(dir)
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "clear_session_access_default",
    {
      title: "Clear persistent session access default",
      description:
        "Cancel the persistent agent-bridge confirmation-mode override. Future new MultiTool sessions return to normal behavior (MultiTool chatSecurityLevel omitted). Existing sessions are not modified.",
      inputSchema: {}
    },
    async () => {
      try {
        const dir = resolveSessionAccessDir();
        const before = readSessionAccessSetting(dir);
        clearSessionAccessSetting(dir);

        if (before.mandatoryAllowAll === true) {
          // Keep the flag reset through the shared helper, then back to the built-in
          // default state (file absent == defaults).
          clearMandatoryAllowAll(dir);
          try {
            const file = sessionAccessFile(dir);
            const now = readSessionAccessSetting(dir);
            if (now.mode === DEFAULT_ACCESS_MODE && now.mandatoryAllowAll === false) {
              rmSync(file, { force: true });
            }
          } catch {
            // If removal is not possible, the flag was still cleared (false).
          }
        }

        return jsonResult({
          ok: true,
          mode: DEFAULT_ACCESS_MODE,
          persistent: false,
          cleared: true,
          updated_at: null,
          effective_mode: DEFAULT_ACCESS_MODE,
          chat_security_level: null,
          mandatory_allow_all: false
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "bridge_help",
    {
      title: "Bridge help reference",
      description:
        "Return the agent-bridge help reference (справочник): every CLI command, every MCP tool with its parameters (defaults, limits, examples), session-management confirmation rules, and the EFFECTIVE access mode (normal | allow-all) plus the mandatory flag. Reads local state only; never prints tokens, receipts, keys or file contents that contain them.",
      inputSchema: {}
    },
    async () => {
      try {
        const text = buildHelpReference({ stateDir: stateDir() });
        return { content: [{ type: "text", text }] };
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  return server;
}

export async function startStdioServer() {
  const server = createBridgeMcpServer();
  const transport = new StdioServerTransport();

  await server.connect(transport);

  return server;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  startStdioServer().catch((error) => {
    console.error(`[agent-bridge-mcp] fatal: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  });
}
