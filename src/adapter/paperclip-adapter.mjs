import http from "node:http";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { bearerTokenFromHeader, tokenEquals } from "../shared/auth.mjs";
import { isLoopbackHostHeader } from "../shared/http.mjs";
import { findRouteByPaperclipExact, loadRoutes, routeFromMapping } from "../shared/routes.mjs";
import { normalizeKeyDirectory, resolveStateDir } from "../shared/state.mjs";
import { loadCredentials, loadPaperclipConfig, migratePaperclipLocalConfig } from "../shared/paperclip-config.mjs";

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 47822;
const MAX_BODY_BYTES = 512 * 1024;
const DEFAULT_MAX_WAIT_MS = 15 * 60 * 1000;
const DEFAULT_RESULT_WAIT_MS = 60000;
const DEFAULT_RETRY_DELAY_MS = 500;

const PERSISTED_FIELDS = [
  "key",
  "runId",
  "issueId",
  "agentId",
  "project",
  "commentId",
  "wakeReason",
  "status",
  "taskId",
  "taskStatus",
  "checkedOut",
  "issueStatus",
  "summary",
  "paperclipNotified",
  "notificationStatus",
  "notificationQueueId",
  "notificationResumed",
  "notificationReason",
  "routeAgentId",
  "routeCompanyId",
  "routeProjectId",
  "routePaperclipProjectId",
  "error",
  "createdAt",
  "updatedAt"
];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isLoopbackAddress(address) {
  return address === "127.0.0.1" || address === "::1" || address === "::ffff:127.0.0.1";
}

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return;

  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
    "Cache-Control": "no-store"
  });
  res.end(payload);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let failed = false;

    req.on("data", (chunk) => {
      if (failed) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        failed = true;
        reject(new HttpError(413, "request body too large"));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });

    req.on("error", (error) => {
      if (!failed) {
        failed = true;
        reject(error);
      }
    });

    req.on("end", () => {
      if (failed) return;

      const text = Buffer.concat(chunks).toString("utf8");
      if (!text.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new HttpError(400, "invalid JSON body"));
      }
    });
  });
}

function readJsonLines(file) {
  if (!file || !existsSync(file)) return [];
  const output = [];
  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (isPlainObject(parsed)) output.push(parsed);
    } catch {
    }
  }
  return output;
}

async function requestJson(target, options = {}) {
  const url = target instanceof URL ? target : new URL(String(target));
  const body = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers = {
    Accept: "application/json",
    ...(body !== undefined ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) } : {}),
    ...(options.headers ?? {})
  };
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method: options.method ?? "GET", headers, agent: false }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let json = null;
        if (text) {
          try {
            json = JSON.parse(text);
          } catch {
            json = null;
          }
        }
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve({ status: res.statusCode, json, text });
          return;
        }
        const error = new Error(`HTTP ${res.statusCode} ${options.method ?? "GET"} ${url.pathname}`);
        error.status = res.statusCode;
        error.body = json ?? text;
        reject(error);
      });
    });
    req.setTimeout(Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000, () => {
      req.destroy(new Error("request timeout"));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function sleep(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function sanitizeRun(run) {
  const safe = {};
  for (const field of PERSISTED_FIELDS) {
    if (run[field] !== undefined) safe[field] = run[field];
  }
  return safe;
}

function validateWebhookInput(input) {
  if (!isPlainObject(input)) throw new HttpError(400, "webhook body must be a JSON object");
  if (typeof input.runId !== "string" || !input.runId.trim()) throw new HttpError(400, "webhook requires runId");
  if (typeof input.agentId !== "string" || !input.agentId.trim()) throw new HttpError(400, "webhook requires agentId");
  const context = input.context;
  if (!isPlainObject(context)) throw new HttpError(400, "webhook requires context object");
  const issueId = context.issueId ?? context.taskId;
  if (typeof issueId !== "string" || !issueId.trim()) throw new HttpError(400, "webhook context requires issueId/taskId");
  const commentId = context.wakeCommentId ?? context.commentId ?? null;
  if (commentId !== null && typeof commentId !== "string") throw new HttpError(400, "commentId must be a string or null");
  const wakeReason = typeof context.wakeReason === "string" ? context.wakeReason : "";
  return {
    runId: input.runId.trim(),
    agentId: input.agentId.trim(),
    issueId: issueId.trim(),
    commentId: commentId ? commentId.trim() : null,
    wakeReason,
    connectionInstructions:
      isPlainObject(input.connectionInstructions) && typeof input.connectionInstructions.text === "string"
        ? { text: input.connectionInstructions.text.slice(0, 20000) }
        : null,
    wakeComment: isPlainObject(context.wakeComment) ? context.wakeComment : null,
    commentAuthorAgentId:
      typeof context.commentAuthorAgentId === "string"
        ? context.commentAuthorAgentId
        : typeof context.wakeCommentAuthorAgentId === "string"
          ? context.wakeCommentAuthorAgentId
          : typeof context.wakeComment?.authorAgentId === "string"
            ? context.wakeComment.authorAgentId
            : null,
    context
  };
}

function buildPrompt({ issue, issueId, runId, wakeReason, commentId, wakeComment }) {
  const lines = [`Paperclip issue: ${issueId}`, `Run: ${runId}`, `Wake reason: ${wakeReason || "unknown"}`];
  if (issue.title) lines.push(`Title: ${issue.title}`);
  if (issue.description) lines.push("", String(issue.description).slice(0, 12000));
  if (commentId) lines.push(`Wake comment: ${commentId}`);
  if (wakeComment && typeof wakeComment.body === "string") {
    lines.push("Comment:", wakeComment.body.slice(0, 4000));
  }
  return lines.join("\n").slice(0, 20000);
}

export function createPaperclipAdapter(options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  if (host !== "127.0.0.1" && host !== "::1") throw new Error("paperclip adapter may listen on loopback only");
  const logger = options.logger ?? console;
  const stateDirOption =
    options.stateDir ??
    (options.dataDir ? path.dirname(path.resolve(options.dataDir)) : resolveStateDir({ projectDir: options.projectDir }));
  if (options.ensureMigrated !== false && options.projectDir) {
    migratePaperclipLocalConfig({ stateDir: stateDirOption, projectDir: options.projectDir });
  }
  const config = loadPaperclipConfig({
    ...options,
    stateDir: stateDirOption,
    mapping: options.mapping,
    env: options.env ?? process.env
  });
  const webhookToken = config.webhookToken;
  const paperclipApiUrl = config.paperclipApiUrl;
  const paperclipApiKey = config.apiKey;
  const bridgeUrl = config.bridgeUrl;
  const bridgeToken = options.bridgeToken !== undefined ? options.bridgeToken : (config.bridgeToken ?? null);
  const hasLegacyMapping = Boolean(config.mapping);
  const legacyMapping = config.mapping ?? {};
  const configuredRoutes = Array.isArray(options.routes)
    ? options.routes
        .map((route) => {
          const base = routeFromMapping(route) ?? {};
          return {
            ...base,
            ...route,
            ...(base.session ? { session: base.session } : {}),
            project: normalizeKeyDirectory(route.project)
          };
        })
        .filter((route) => route.project && (route.session || route.targetSession))
    : [];
  const routesFileOptions = options.routesFile
    ? { routesFile: options.routesFile }
    : { stateDir: config.stateDir };
  function currentRoutes() {
    if (configuredRoutes.length > 0) return configuredRoutes;
    try {
      return loadRoutes(routesFileOptions).routes.filter((route) => route.session || route.targetSession);
    } catch {
      return [];
    }
  }
  function credentialFor(agentId) {
    if (!agentId) return null;
    const { credentials } = loadCredentials({ stateDir: config.stateDir, credentialsFile: options.credentialsFile });
    return credentials[agentId] ?? null;
  }
  function routeWithCredential(route, agentId = route?.agentId) {
    if (!route) return null;
    const credential = credentialFor(agentId);
    if (!credential) return route;
    const source = isPlainObject(credential.route) ? { ...credential, ...credential.route } : credential;
    return {
      ...route,
      ...(source.apiKey ? { apiKey: source.apiKey } : {}),
      ...(source.webhookToken ? { webhookToken: source.webhookToken } : {})
    };
  }
  function credentialRouteFor(agentId) {
    const credential = credentialFor(agentId);
    if (!credential) return null;
    const source = isPlainObject(credential.route) ? { ...credential, ...credential.route } : credential;
    const targetSession = source.targetSession ?? source.session ?? null;
    const project = source.project ?? source.projectDir ?? null;
    if (!targetSession || !project) return null;
    const route = routeFromMapping({
      project,
      session: targetSession,
      agentId,
      companyId: source.companyId ?? null,
      projectId: source.projectId ?? source.paperclipProjectId ?? null,
      paperclipProjectId: source.paperclipProjectId ?? source.projectId ?? null,
      codexThread: source.codexThread ?? null
    });
    if (!route) return null;
    return {
      ...route,
      ...(source.apiKey ? { apiKey: source.apiKey } : {}),
      ...(source.webhookToken ? { webhookToken: source.webhookToken } : {})
    };
  }
  function legacyRouteFor(input) {
    if (!hasLegacyMapping || legacyMapping.agentId !== input.agentId) return null;
    return routeFromMapping(legacyMapping);
  }
  function issueMatchesRoute(route, issue) {
    if (!route || !issue) return Boolean(route);
    if (route.companyId && issue.companyId !== route.companyId) return false;
    const routeProjectId = route.paperclipProjectId ?? route.projectId ?? null;
    if (routeProjectId && issue.projectId !== routeProjectId) return false;
    return true;
  }
  function candidateRouteFor(input) {
    const list = currentRoutes();
    const agentRoutes = list.filter((route) => route.agentId === input.agentId);
    if (agentRoutes.length > 0) return routeWithCredential(agentRoutes[0], input.agentId);
    if (list.length === 0) {
      const legacy = legacyRouteFor(input);
      if (legacy) return legacy;
    }
    return credentialRouteFor(input.agentId);
  }
  function resolveRouteFor(input, issue = null) {
    const list = currentRoutes();
    const agentRoutes = list.filter((route) => route.agentId === input.agentId);
    if (agentRoutes.length > 0) {
      if (!issue) return null;
      const exact = findRouteByPaperclipExact(
        { routes: list },
        { agentId: input.agentId, projectId: issue.projectId ?? null, companyId: issue.companyId ?? null }
      );
      return exact ? routeWithCredential(exact, input.agentId) : null;
    }
    if (list.length === 0) {
      const legacy = legacyRouteFor(input);
      if (legacy) return issueMatchesRoute(legacy, issue) ? legacy : null;
    }
    const credentialRoute = credentialRouteFor(input.agentId);
    if (!credentialRoute) return null;
    return issueMatchesRoute(credentialRoute, issue) ? credentialRoute : null;
  }
  const dataDir = config.dataDir;
  const runsFile = dataDir ? path.join(dataDir, "paperclip-runs.jsonl") : null;
  const maxWaitMs = Number.isFinite(options.maxWaitMs) ? Math.max(1, options.maxWaitMs) : DEFAULT_MAX_WAIT_MS;
  const resultWaitMs = Number.isFinite(options.resultWaitMs) ? Math.max(0, Math.min(options.resultWaitMs, DEFAULT_RESULT_WAIT_MS)) : DEFAULT_RESULT_WAIT_MS;
  const retryDelayMs = Number.isFinite(options.retryDelayMs) ? Math.max(1, options.retryDelayMs) : DEFAULT_RETRY_DELAY_MS;
  const runs = new Map();
  const processed = new Set();
  const inFlight = new Map();
  let listening = false;
  let boundPort = options.port ?? DEFAULT_PORT;
  let closed = false;

  if (dataDir) {
    mkdirSync(dataDir, { recursive: true });
    for (const stored of readJsonLines(runsFile)) {
      if (typeof stored.key !== "string") continue;
      const safe = sanitizeRun(stored);
      const previous = runs.get(safe.key);
      if (!previous || isRunNewer(safe, previous)) runs.set(safe.key, safe);
      processed.add(safe.key);
    }
  }

  function isRunNewer(candidate, current) {
    const ts = (run) => {
      for (const field of ["updatedAt", "createdAt"]) {
        const value = run?.[field];
        if (typeof value === "string") {
          const parsed = Date.parse(value);
          if (Number.isFinite(parsed)) return parsed;
        }
      }
      return null;
    };
    const candidateTs = ts(candidate);
    const currentTs = ts(current);
    if (candidateTs === null) return false;
    if (currentTs === null) return true;
    if (candidateTs > currentTs) return true;
    if (candidateTs < currentTs) return false;
    return true;
  }

  function persist(run) {
    if (runsFile) appendFileSync(runsFile, `${JSON.stringify(sanitizeRun(run))}\n`, "utf8");
  }

  function apiKeyFor(route, agentId = route?.agentId) {
    const credential = credentialFor(agentId);
    return (
      credential?.apiKey ??
      route?.apiKey ??
      (hasLegacyMapping ? (options.paperclipApiKey ?? process.env.PAPERCLIP_API_KEY ?? paperclipApiKey) : null) ??
      paperclipApiKey ??
      null
    );
  }

  function paperclipHeaders(runId = null, route = null) {
    const headers = {};
    const key = apiKeyFor(route, route?.agentId);
    if (key) headers.Authorization = `Bearer ${key}`;
    if (runId) headers["X-Paperclip-Run-Id"] = runId;
    return headers;
  }

  function runRoute(run) {
    const agentId = run.routeAgentId ?? run.agentId;
    const list = currentRoutes();
    const matching = list
      .filter((route) => route.agentId === agentId)
      .filter((route) => {
        const routeProjectId = route.paperclipProjectId ?? route.projectId ?? null;
        if (run.routeProjectId && routeProjectId !== run.routeProjectId) return false;
        if (run.routeCompanyId && route.companyId !== run.routeCompanyId) return false;
        if (run.project && normalizeKeyDirectory(route.project) !== normalizeKeyDirectory(run.project)) return false;
        return true;
      });
    if (matching.length === 1) return routeWithCredential(matching[0], agentId);
    if (list.length === 0) {
      const legacy = legacyRouteFor({ agentId });
      if (legacy) return legacy;
    }
    const credentialRoute = credentialRouteFor(agentId);
    if (credentialRoute && (!run.project || normalizeKeyDirectory(credentialRoute.project) === normalizeKeyDirectory(run.project))) return credentialRoute;
    return {
      agentId,
      project: run.project ?? null,
      companyId: run.routeCompanyId ?? null,
      projectId: run.routeProjectId ?? null,
      paperclipProjectId: run.routePaperclipProjectId ?? run.routeProjectId ?? null,
      session: null
    };
  }

  async function paperclipRequest(pathname, init = {}) {
    return requestJson(`${paperclipApiUrl}${pathname}`, { timeoutMs: 20000, ...init });
  }

  async function bridgeRequest(pathname, init = {}) {
    const headers = { ...(init.headers ?? {}) };
    if (bridgeToken) headers.Authorization = `Bearer ${bridgeToken}`;
    return requestJson(`${bridgeUrl}${pathname}`, { timeoutMs: 20000, ...init, headers });
  }

  async function fetchIssue(issueId, route = null) {
    const response = await paperclipRequest(`/api/issues/${encodeURIComponent(issueId)}`, {
      method: "GET",
      headers: paperclipHeaders(null, route)
    });
    return response.json ?? {};
  }

  async function fetchComment(issueId, commentId, route = null) {
    if (!commentId) return null;
    try {
      const response = await paperclipRequest(`/api/issues/${encodeURIComponent(issueId)}/comments/${encodeURIComponent(commentId)}`, {
        method: "GET",
        headers: paperclipHeaders(null, route)
      });
      return response.json ?? null;
    } catch {
      return null;
    }
  }

  function isCommentWake(wakeReason) {
    return typeof wakeReason === "string" && wakeReason.toLowerCase().includes("comment");
  }

  async function isOwnComment(run, input) {
    if (!isCommentWake(run.wakeReason) && !input.commentId) return false;
    const route = runRoute(run);
    const agentId = route?.agentId ?? run.agentId;
    if (input.commentAuthorAgentId === agentId) return true;
    if (input.wakeComment?.authorAgentId === agentId) return true;
    if (input.commentId) {
      const comment = await fetchComment(run.issueId, input.commentId, route);
      if (comment?.authorAgentId === agentId) return true;
    }
    return false;
  }

  async function checkoutIssue(run) {
    const route = runRoute(run);
    const response = await paperclipRequest(`/api/issues/${encodeURIComponent(run.issueId)}/checkout`, {
      method: "POST",
      headers: paperclipHeaders(run.runId, route),
      body: {
        agentId: route?.agentId ?? run.agentId,
        expectedStatuses: ["todo", "backlog", "blocked", "in_review"]
      }
    });
    return response.json ?? {};
  }

  function issueMatchesMapping(issue, run) {
    const route = runRoute(run);
    const agentId = route?.agentId ?? run.agentId;
    return (
      Boolean(issue) &&
      (!route?.companyId || issue.companyId === route.companyId) &&
      (!route?.projectId || issue.projectId === route.projectId) &&
      issue.assigneeAgentId === agentId
    );
  }

  async function fetchIssueComments(issueId, route = null) {
    try {
      const response = await paperclipRequest(`/api/issues/${encodeURIComponent(issueId)}/comments?order=desc&limit=20`, {
        method: "GET",
        headers: paperclipHeaders(null, route)
      });
      const value = response.json;
      if (Array.isArray(value)) return value;
      if (Array.isArray(value?.comments)) return value.comments;
      return [];
    } catch {
      return [];
    }
  }

  function hasRunMarker(comments, run) {
    if (!run.runId) return false;
    const marker = `paperclip run: ${run.runId}`;
    return comments.some((comment) => typeof comment?.body === "string" && comment.body.includes(marker));
  }

  async function patchIssue(run, status, comment) {
    const route = runRoute(run);
    const response = await paperclipRequest(`/api/issues/${encodeURIComponent(run.issueId)}`, {
      method: "PATCH",
      headers: paperclipHeaders(run.runId, route),
      body: { status, comment: String(comment).slice(0, 20000) }
    });
    return response.json ?? {};
  }

  async function verifyOwnershipBeforeWrite(run) {
    let issue;
    try {
      issue = await fetchIssue(run.issueId, runRoute(run));
    } catch (error) {
      return { ok: false, statusCode: 502, reason: `GET issue failed before writeback: ${error instanceof Error ? error.message : String(error)}` };
    }
    if (!issueMatchesMapping(issue, run)) {
      return { ok: false, statusCode: 409, reason: "issue ownership changed before writeback", conflict: true };
    }
    if (issue.status === "done" || issue.status === "cancelled") {
      return { ok: false, statusCode: 409, reason: `issue already closed (${issue.status})`, alreadyClosed: true, conflict: true };
    }
    return { ok: true, issue };
  }

  async function waitTaskResult(run, deadlineAt) {
    while (!closed) {
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) return { timedOut: true };
      const waitMs = Math.min(resultWaitMs, Math.max(0, remaining));
      const query = waitMs > 0 ? `?waitMs=${waitMs}` : "";
      try {
        const response = await bridgeRequest(`/tasks/${encodeURIComponent(run.taskId)}/result${query}`, {
          method: "GET",
          timeoutMs: waitMs + 15000
        });
        const body = response.json ?? {};
        const result = body.result ?? null;
        const taskStatus = result?.status ?? body.status;
        if (body.settled === true || taskStatus === "completed" || taskStatus === "failed" || taskStatus === "uncertain") {
          return {
            taskStatus,
            result,
            notificationStatus: body.notificationStatus ?? null,
            notificationQueueId: body.notificationQueueId ?? null,
            notificationResumed: typeof body.notificationResumed === "boolean" ? body.notificationResumed : null,
            notificationReason: body.notificationReason ?? null
          };
        }
        if (waitMs === 0) await sleep(Math.min(retryDelayMs, Math.max(0, deadlineAt - Date.now())));
      } catch (error) {
        if (closed) return { timedOut: true };
        run.lastPollError = error instanceof Error ? error.message : String(error);
        await sleep(Math.min(retryDelayMs, Math.max(0, deadlineAt - Date.now())));
      }
    }
    return { timedOut: true };
  }

  async function reflectError(run, errorMessage, status = 502) {
    if (closed) return { statusCode: status, body: { error: errorMessage } };
    if (!run.checkedOut) {
      run.status = "failed";
      run.error = errorMessage;
      run.updatedAt = new Date().toISOString();
      persist(run);
      return { statusCode: status, body: { error: errorMessage } };
    }
    const check = await verifyOwnershipBeforeWrite(run);
    if (!check.ok) {
      run.status = check.conflict ? "ownership_conflict" : "writeback_failed";
      run.error = check.reason;
      run.updatedAt = new Date().toISOString();
      persist(run);
      return { statusCode: check.statusCode, body: { error: errorMessage, reflected: false, reason: check.reason } };
    }
    try {
      await patchIssue(run, "blocked", `MultiTool bridge error: ${errorMessage}\n\npaperclip run: ${run.runId}`);
      run.status = "failed_reflected";
      run.issueStatus = "blocked";
      run.error = errorMessage;
      run.paperclipNotified = true;
      run.updatedAt = new Date().toISOString();
      persist(run);
      return { statusCode: 502, body: { error: errorMessage, reflected: true, issueStatus: "blocked" } };
    } catch (patchError) {
      const message = patchError instanceof Error ? patchError.message : String(patchError);
      run.status = "writeback_failed";
      run.error = `writeback failed after error: ${message}`;
      run.updatedAt = new Date().toISOString();
      persist(run);
      return { statusCode: 502, body: { error: errorMessage, reflected: false, writebackError: message } };
    }
  }

  function markIgnored(run, reason) {
    run.status = "ignored";
    run.error = reason;
    run.updatedAt = new Date().toISOString();
    persist(run);
    return { statusCode: 200, body: { accepted: true, ignored: true, reason, runId: run.runId, issueId: run.issueId } };
  }

  async function finalizeRun(run, taskStatus, result, deadlineAt, notification = null) {
    const summaryText =
      typeof result?.result === "string" && result.result.trim()
        ? result.result.trim()
        : typeof result?.error === "string" && result.error.trim()
          ? result.error.trim()
          : `bridge task ${taskStatus}`;
    const issueStatus = taskStatus === "completed" ? "done" : "blocked";
    run.taskStatus = taskStatus;
    run.issueStatus = issueStatus;
    run.summary = summaryText.slice(0, 4000);
    run.updatedAt = new Date().toISOString();
    persist(run);
    const check = await verifyOwnershipBeforeWrite(run);
    if (!check.ok) {
      if (check.alreadyClosed) {
        const comments = await fetchIssueComments(run.issueId, runRoute(run));
        if (hasRunMarker(comments, run)) {
          run.status = taskStatus;
          run.paperclipNotified = true;
          run.updatedAt = new Date().toISOString();
          persist(run);
          return {
            statusCode: 200,
            body: { ok: true, duplicate: true, runId: run.runId, issueId: run.issueId, taskId: run.taskId, status: taskStatus, issueStatus, alreadyApplied: true }
          };
        }
      }
      run.status = check.conflict ? "ownership_conflict" : "writeback_failed";
      run.paperclipNotified = false;
      run.error = check.reason;
      run.updatedAt = new Date().toISOString();
      persist(run);
      return { statusCode: check.statusCode, body: { error: "writeback refused", detail: check.reason, runId: run.runId, issueId: run.issueId } };
    }
    try {
      let notificationLine = "";
      if (run.notificationStatus && run.notificationStatus !== "not_requested") {
        notificationLine = `\nCodex notification: ${run.notificationStatus}`;
        if (run.notificationQueueId) notificationLine += ` (queueId=${run.notificationQueueId})`;
        if (run.notificationResumed === false) notificationLine += ", not resumed";
        else if (run.notificationResumed === true) notificationLine += ", resumed";
        if (run.notificationReason === "availability_unverified") notificationLine += ", availability unverified";
        else if (run.notificationReason) notificationLine += `, reason=${run.notificationReason}`;
      }
      const comment = `MultiTool result (${taskStatus}):\n${run.summary}${notificationLine}\n\nbridge task: ${run.taskId}\npaperclip run: ${run.runId}`;
      await patchIssue(run, issueStatus, comment);
      run.status = taskStatus;
      run.paperclipNotified = true;
      run.error = taskStatus === "completed" ? undefined : result?.error ?? run.error;
      run.updatedAt = new Date().toISOString();
      persist(run);
      return {
        statusCode: 200,
        body: { ok: true, runId: run.runId, issueId: run.issueId, taskId: run.taskId, status: taskStatus, issueStatus }
      };
    } catch (error) {
      if (error?.status === 409 || error?.status === 403) {
        run.status = "writeback_conflict";
        run.paperclipNotified = false;
        run.error = `writeback conflict: ${error.message}`;
        run.updatedAt = new Date().toISOString();
        persist(run);
        return { statusCode: 409, body: { error: "writeback conflict", runId: run.runId, issueId: run.issueId } };
      }
      run.status = "writeback_failed";
      run.paperclipNotified = false;
      run.error = `writeback failed: ${error instanceof Error ? error.message : String(error)}`;
      run.updatedAt = new Date().toISOString();
      persist(run);
      return { statusCode: 502, body: { error: "writeback failed", detail: run.error, runId: run.runId, issueId: run.issueId } };
    }
  }

  async function processRun(run, input) {
    const deadlineAt = Date.now() + maxWaitMs;
    try {
      const candidate = candidateRouteFor(input);
      if (!candidate) {
        const knownAgents = currentRoutes().map((item) => item.agentId).filter(Boolean);
        let credentialAgents = [];
        try {
          credentialAgents = Object.keys(loadCredentials({ stateDir: config.stateDir, credentialsFile: options.credentialsFile }).credentials);
        } catch {
        }
        if (knownAgents.length > 0 || hasLegacyMapping || credentialAgents.length > 0) {
          return reflectError(run, "webhook agentId does not match configured mapping", 403);
        }
        return reflectError(run, "adapter mapping is incomplete (agentId/targetSession/project)", 500);
      }
      if (!candidate.agentId) {
        return reflectError(run, "adapter mapping is incomplete (agentId/targetSession/project)", 500);
      }
      let issue;
      try {
        issue = await fetchIssue(run.issueId, candidate);
      } catch (error) {
        return reflectError(run, `GET issue failed: ${error instanceof Error ? error.message : String(error)}`, 502);
      }
      const route = resolveRouteFor(input, issue);
      if (!route) {
        return reflectError(run, "webhook agentId/project does not match a configured route", 403);
      }
      if (!route.agentId || !route.session || !route.project) {
        return reflectError(run, "adapter mapping is incomplete (agentId/targetSession/project)", 500);
      }
      if (input.agentId !== route.agentId) {
        return reflectError(run, "webhook agentId does not match configured mapping", 403);
      }
      run.project = route.project;
      run.routeAgentId = route.agentId;
      run.routeCompanyId = route.companyId ?? null;
      run.routeProjectId = route.projectId ?? route.paperclipProjectId ?? null;
      run.routePaperclipProjectId = route.paperclipProjectId ?? route.projectId ?? null;

      if (!run.taskId) {
        if (!issue.assigneeAgentId || issue.assigneeAgentId !== route.agentId) {
          return reflectError(run, "issue is not assigned to the mapped agent", 403);
        }
        if (await isOwnComment(run, input)) {
          return markIgnored(run, "own comment does not self-trigger MultiTool");
        }
        if (issue.status === "done" || issue.status === "cancelled") {
          const comments = await fetchIssueComments(run.issueId, route);
          if (hasRunMarker(comments, run)) {
            run.status = "completed";
            run.paperclipNotified = true;
            run.issueStatus = issue.status;
            run.updatedAt = new Date().toISOString();
            persist(run);
            return {
              statusCode: 200,
              body: { ok: true, duplicate: true, alreadyApplied: true, runId: run.runId, issueId: run.issueId }
            };
          }
          run.status = "ownership_conflict";
          run.error = `issue is closed (${issue.status})`;
          run.updatedAt = new Date().toISOString();
          persist(run);
          return { statusCode: 409, body: { error: "issue is closed", status: issue.status, runId: run.runId, issueId: run.issueId } };
        }
        try {
          await checkoutIssue(run);
          run.checkedOut = true;
          run.updatedAt = new Date().toISOString();
          persist(run);
        } catch (error) {
          if (error?.status === 409) {
            run.status = "conflict";
            run.error = "checkout conflict: issue is checked out by another agent";
            run.updatedAt = new Date().toISOString();
            persist(run);
            return { statusCode: 409, body: { error: "checkout conflict", runId: run.runId, issueId: run.issueId } };
          }
          return reflectError(run, `checkout failed: ${error instanceof Error ? error.message : String(error)}`, error?.status ?? 502);
        }

        const project = route.project;
        const session = route.session;
        const prompt = buildPrompt({
          issue,
          issueId: run.issueId,
          runId: run.runId,
          wakeReason: run.wakeReason,
          commentId: run.commentId,
          wakeComment: input.wakeComment
        });
        try {
          const submitted = await bridgeRequest("/tasks", {
            method: "POST",
            body: {
              targetSession: session,
              project,
              prompt,
              source: "paperclip",
              idempotencyKey: `paperclip:${run.runId}:${run.issueId}`,
              meta: {
                runId: run.runId,
                issueId: run.issueId,
                companyId: route.companyId ?? null,
                paperclipProjectId: route.paperclipProjectId ?? route.projectId ?? null,
                agentId: run.agentId,
                wakeReason: run.wakeReason,
                commentId: run.commentId
              }
            }
          });
          run.taskId = submitted.json?.taskId ?? null;
          run.resultReceipt = submitted.json?.resultReceipt ?? null;
          if (!run.taskId) throw new Error("bridge did not return taskId");
          run.status = "running";
          run.updatedAt = new Date().toISOString();
          persist(run);
        } catch (error) {
          return reflectError(run, `bridge task submit failed: ${error instanceof Error ? error.message : String(error)}`, error?.status ?? 502);
        }
      }

      const waited = await waitTaskResult(run, deadlineAt);
      if (waited.timedOut) {
        run.status = "running";
        run.updatedAt = new Date().toISOString();
        persist(run);
        return { statusCode: 504, body: { timedOut: true, runId: run.runId, issueId: run.issueId, taskId: run.taskId, status: "running" } };
      }
      if (waited.notificationStatus) run.notificationStatus = waited.notificationStatus;
      if (waited.notificationQueueId) run.notificationQueueId = waited.notificationQueueId;
      if (typeof waited.notificationResumed === "boolean") run.notificationResumed = waited.notificationResumed;
      if (waited.notificationReason) run.notificationReason = waited.notificationReason;
      return await finalizeRun(run, waited.taskStatus, waited.result, deadlineAt, waited);
    } catch (error) {
      return reflectError(run, error instanceof Error ? error.message : String(error));
    }
  }

  function webhookAuthorized(req) {
    if (!webhookToken) return false;
    const bearer = bearerTokenFromHeader(req.headers.authorization);
    return tokenEquals(webhookToken, bearer);
  }

  function startOrJoin(run, input) {
    const existing = inFlight.get(run.key);
    if (existing) return existing;
    const promise = processRun(run, input).finally(() => {
      if (inFlight.get(run.key) === promise) inFlight.delete(run.key);
    });
    inFlight.set(run.key, promise);
    return promise;
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: "forbidden" });
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true, service: "agent-bridge-paperclip-adapter", host, port: boundPort, runs: runs.size });
        return;
      }
      if (req.method === "GET" && url.pathname.startsWith("/runs")) {
        if (!webhookAuthorized(req)) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        if (url.pathname === "/runs") {
          sendJson(res, 200, { runs: [...runs.values()].map(sanitizeRun) });
          return;
        }
        const runId = decodeURIComponent(url.pathname.slice("/runs/".length));
        const run = [...runs.values()].find((item) => item.runId === runId);
        if (!run) {
          sendJson(res, 404, { error: "run not found" });
          return;
        }
        sendJson(res, 200, sanitizeRun(run));
        return;
      }
      if (req.method === "HEAD" && url.pathname === "/paperclip/heartbeat") {
        res.writeHead(204, { "Cache-Control": "no-store" });
        res.end();
        return;
      }
      if (req.method === "POST" && url.pathname === "/paperclip/heartbeat") {
        if (!webhookAuthorized(req)) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
        const body = await readJsonBody(req);
        const input = validateWebhookInput(body);
        const key = `${input.runId}:${input.issueId}`;
        const existing = inFlight.get(key);
        if (existing) {
          const result = await existing;
          sendJson(res, result.statusCode, { ...result.body, duplicate: true });
          return;
        }
        let run = runs.get(key);
        if (run && run.paperclipNotified === true && run.status !== "writeback_failed" && run.status !== "writeback_conflict") {
          sendJson(res, 200, { accepted: true, duplicate: true, runId: run.runId, issueId: run.issueId, status: run.status });
          return;
        }
        if (!run) {
          const now = new Date().toISOString();
          run = {
            key,
            runId: input.runId,
            issueId: input.issueId,
            agentId: input.agentId,
            commentId: input.commentId,
            wakeReason: input.wakeReason,
            status: "queued",
            createdAt: now,
            updatedAt: now
          };
          runs.set(key, run);
          processed.add(key);
          persist(run);
        }
        const pending = startOrJoin(run, input);
        const result = await pending;
        sendJson(res, result.statusCode, result.body);
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) logger.error?.(`[paperclip-adapter] request failed: ${message}`);
      sendJson(res, status, { error: message });
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 0;

  function listen(portOverride = boundPort) {
    return new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once("error", onError);
      server.listen(portOverride, host, () => {
        server.off("error", onError);
        listening = true;
        const address = server.address();
        boundPort = isPlainObject(address) && Number.isInteger(address.port) ? address.port : portOverride;
        resolve({ host, port: boundPort, url: `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}` });
      });
    });
  }

  async function close() {
    closed = true;
    for (const listeners of inFlight.values()) {
      try {
        await Promise.race([listeners, sleep(10)]);
      } catch {
      }
    }
    inFlight.clear();
    if (!listening) return;
    await new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections?.();
    });
    listening = false;
  }

  return {
    server,
    host,
    get port() {
      return boundPort;
    },
    get url() {
      return `http://${host.includes(":") ? `[${host}]` : host}:${boundPort}`;
    },
    listen,
    close,
    runs,
    processed
  };
}

function parseCliArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }
    if (!arg.startsWith("--")) continue;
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

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node src/adapter/paperclip-adapter.mjs [--port 47822] [--host 127.0.0.1] [--state-dir <dir>] [--project-dir <dir>]");
    return;
  }
  const port = Number.parseInt(args.port ?? process.env.AGENT_BRIDGE_PAPERCLIP_PORT ?? String(DEFAULT_PORT), 10);
  const host = args.host ?? DEFAULT_HOST;
  const projectDir = args["project-dir"] ?? process.env.AGENT_BRIDGE_PROJECT_DIR ?? process.cwd();
  const stateDir = args["state-dir"] ?? process.env.AGENT_BRIDGE_STATE_DIR ?? resolveStateDir({ projectDir });
  migratePaperclipLocalConfig({ stateDir, projectDir });
  const adapter = createPaperclipAdapter({
    host,
    port,
    stateDir,
    projectDir,
    dataDir: process.env.AGENT_BRIDGE_PAPERCLIP_DATA_DIR ?? null
  });
  await adapter.listen(port);
  console.log(`Paperclip adapter ready at ${adapter.url}`);
  const shutdown = async () => {
    await adapter.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
