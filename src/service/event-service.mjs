import { createManagement } from "./management.mjs";
import { managementCapability } from "../shared/management.mjs";
import http from "node:http";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { formatSseEvent } from "../shared/sse.mjs";
import { isLoopbackHostHeader, isLoopbackHostname } from "../shared/http.mjs";
import { bearerTokenFromHeader, ensureLocalToken, readLocalToken, resolveTokenFile, tokenEquals } from "../shared/auth.mjs";
import { migrateLegacyState, normalizeKeyDirectory, resolveServiceDataDir, resolveStateDir, resolveTokenFilePath, sameDirectory } from "../shared/state.mjs";
import { loadRoutes, registerRoute, resolveTaskRoute } from "../shared/routes.mjs";
import { EFFORTS, isValidEffort, isValidModel } from "../shared/task-contract.mjs";
import {
  ACCESS_MODES,
  SESSION_ACCESS_CAPABILITY,
  accessModeToChatSecurityLevel,
  isValidAccessMode,
  resolveNewSessionAccess
} from "../shared/session-access.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SUBMIT_RESULT_CLI = path.join(REPO_ROOT, "src", "cli", "submit-result.mjs");

export const DEFAULT_HOST = "127.0.0.1";
export const DEFAULT_PORT = 47821;

const MAX_BODY_BYTES = 256 * 1024;
const MAX_EVENT_TEXT = 20000;
const SESSION_ID_PATTERN = /^ses_[A-Za-z0-9_-]+$/;
const EVENT_TYPE_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const TASK_ID_PATTERN = /^task_[A-Za-z0-9_-]+$/;
const SESSION_REQUEST_ID_PATTERN = /^sreq_[A-Za-z0-9_-]+$/;
const SESSION_CREATE_TIMEOUT_DEFAULT_MS = 30000;
const RESULT_STATUSES = new Set(["completed", "failed", "uncertain"]);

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

function readJsonLines(file) {
  if (!file || !existsSync(file)) return [];

  const result = [];

  for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;

    try {
      const parsed = JSON.parse(line);
      if (isPlainObject(parsed)) result.push(parsed);
    } catch {
    }
  }

  return result;
}

function validateEventInput(input) {
  if (!isPlainObject(input)) throw new HttpError(400, "event body must be a JSON object");

  const type = input.type === undefined ? "wake" : input.type;
  if (typeof type !== "string" || !EVENT_TYPE_PATTERN.test(type)) {
    throw new HttpError(400, "invalid event type");
  }

  if (type === "session.manage") throw new HttpError(400, "Reserved event type");
  const event = { type };

  if (input.directory !== undefined) {
    if (typeof input.directory !== "string") throw new HttpError(400, "directory must be a string");
    event.directory = input.directory;
  }

  if (input.source !== undefined) {
    if (typeof input.source !== "string") throw new HttpError(400, "source must be a string");
    event.source = input.source;
  }

  if (input.meta !== undefined) {
    if (!isPlainObject(input.meta)) throw new HttpError(400, "meta must be an object");
    event.meta = input.meta;
  }

  if (type === "wake") {
    if (typeof input.sessionID !== "string" || !SESSION_ID_PATTERN.test(input.sessionID)) {
      throw new HttpError(400, "wake event requires sessionID like ses_...");
    }

    if (typeof input.text !== "string" || input.text.trim().length === 0 || input.text.length > MAX_EVENT_TEXT) {
      throw new HttpError(400, `wake event requires non-empty text (max ${MAX_EVENT_TEXT} chars)`);
    }

    event.sessionID = input.sessionID;
    event.text = input.text;
  }

  if (input.effort !== undefined) {
    if (!isValidEffort(input.effort)) {
      throw new HttpError(400, `effort must be one of: ${EFFORTS.join(", ")}`);
    }

    event.effort = input.effort;
  }

  if (input.model !== undefined) {
    if (!isValidModel(input.model)) {
      throw new HttpError(400, "model must be in providerID/modelID format (e.g. deepseek/multitool-fast)");
    }

    event.model = input.model;
  }

  if (input.taskId !== undefined) {
    if (typeof input.taskId !== "string" || !TASK_ID_PATTERN.test(input.taskId)) {
      throw new HttpError(400, "taskId must look like task_...");
    }

    event.taskId = input.taskId;
  }

  if (input.correlationId !== undefined) {
    if (typeof input.correlationId !== "string" || !input.correlationId.trim()) {
      throw new HttpError(400, "correlationId must be a non-empty string");
    }

    event.correlationId = input.correlationId.slice(0, 200);
  }

  if (input.deliveryToken !== undefined) {
    if (typeof input.deliveryToken !== "string" || !input.deliveryToken.trim()) {
      throw new HttpError(400, "deliveryToken must be a non-empty string");
    }

    event.deliveryToken = input.deliveryToken.slice(0, 200);
  }

  return event;
}

function validateSessionCreateInput(input) {
  if (!isPlainObject(input)) throw new HttpError(400, "session create body must be a JSON object");
  if (typeof input.project !== "string" || !input.project.trim()) throw new HttpError(400, "session create requires project");

  let title = "New chat";
  if (input.title !== undefined) {
    if (typeof input.title !== "string" || !input.title.trim() || input.title.length > 200) {
      throw new HttpError(400, "title must be a non-empty string (max 200 chars)");
    }

    title = input.title.trim();
  }

  const request = { project: input.project.trim(), projectKey: normalizeKeyDirectory(input.project), title };
  if (input.accessMode !== undefined) {
    if (!isValidAccessMode(input.accessMode)) {
      throw new HttpError(400, `accessMode must be one of: ${ACCESS_MODES.join(", ")}`);
    }

    request.accessMode = input.accessMode;
  }
  if (input.idempotencyKey !== undefined) {
    if (typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim()) {
      throw new HttpError(400, "idempotencyKey must be a non-empty string");
    }

    request.idempotencyKey = input.idempotencyKey.trim().slice(0, 200);
  }

  return request;
}

function validateSessionCreateResult(input) {
  if (!isPlainObject(input)) throw new HttpError(400, "session create result must be a JSON object");

  const result = {};
  if (input.status !== "created" && input.status !== "failed") {
    throw new HttpError(400, "session create result status must be created or failed");
  }

  result.status = input.status;

  if (input.sessionID !== undefined && input.sessionID !== null) {
    if (typeof input.sessionID !== "string" || !SESSION_ID_PATTERN.test(input.sessionID)) {
      throw new HttpError(400, "sessionID must look like ses_...");
    }

    result.sessionID = input.sessionID;
  }

  if (input.title !== undefined) {
    if (typeof input.title !== "string") throw new HttpError(400, "title must be a string");
    result.title = input.title.slice(0, 200);
  }

  if (input.accessMode !== undefined) {
    if (!isValidAccessMode(input.accessMode)) {
      throw new HttpError(400, `accessMode must be one of: ${ACCESS_MODES.join(", ")}`);
    }

    result.accessMode = input.accessMode;
  }

  if (input.chatSecurityLevel !== undefined) {
    if (input.chatSecurityLevel !== "permissive") {
      throw new HttpError(400, "chatSecurityLevel must be permissive when reported by the session.create result");
    }

    result.chatSecurityLevel = input.chatSecurityLevel;
  }

  if (input.detail !== undefined) {
    if (typeof input.detail !== "string") throw new HttpError(400, "detail must be a string");
    result.detail = input.detail.slice(0, 4000);
  }

  if (Number.isFinite(input.durationMs)) result.durationMs = input.durationMs;

  if (input.correlationId !== undefined) {
    if (typeof input.correlationId !== "string") throw new HttpError(400, "correlationId must be a string");
    result.correlationId = input.correlationId.slice(0, 200);
  }

  return result;
}

function validateDeliveryInput(input) {
  if (!isPlainObject(input)) throw new HttpError(400, "delivery body must be a JSON object");

  if (typeof input.eventId !== "string" || !input.eventId.trim()) {
    throw new HttpError(400, "delivery requires eventId");
  }

  if (input.status !== "delivered" && input.status !== "failed") {
    throw new HttpError(400, "delivery status must be delivered or failed");
  }

  const delivery = { eventId: input.eventId, status: input.status };

  if (input.sessionID !== undefined) {
    if (typeof input.sessionID !== "string") throw new HttpError(400, "sessionID must be a string");
    delivery.sessionID = input.sessionID;
  }

  if (input.detail !== undefined) {
    if (typeof input.detail !== "string") throw new HttpError(400, "detail must be a string");
    delivery.detail = input.detail.slice(0, 4000);
  }

  if (Number.isFinite(input.durationMs)) delivery.durationMs = input.durationMs;
  if (Number.isInteger(input.responseStatus)) delivery.responseStatus = input.responseStatus;

  if (input.deliveryId !== undefined) {
    if (typeof input.deliveryId !== "string" || !input.deliveryId.trim()) {
      throw new HttpError(400, "deliveryId must be a non-empty string");
    }

    delivery.deliveryId = input.deliveryId.slice(0, 200);
  }

  return delivery;
}

function validateTaskInput(input) {
  if (!isPlainObject(input)) throw new HttpError(400, "task body must be a JSON object");

  if (typeof input.targetSession !== "string" || !SESSION_ID_PATTERN.test(input.targetSession)) {
    throw new HttpError(400, "task requires targetSession like ses_...");
  }

  if (typeof input.project !== "string" || !input.project.trim()) {
    throw new HttpError(400, "task requires project");
  }

  if (typeof input.prompt !== "string" || !input.prompt.trim() || input.prompt.length > MAX_EVENT_TEXT) {
    throw new HttpError(400, `task requires non-empty prompt (max ${MAX_EVENT_TEXT} chars)`);
  }

  const task = {
    targetSession: input.targetSession,
    project: input.project.trim(),
    projectKey: normalizeKeyDirectory(input.project),
    prompt: input.prompt
  };

  if (input.allowParallel === true) task.allowParallel = true;
  if (input.newSession === true) task.newSession = true;

  if (input.effort !== undefined) {
    if (!isValidEffort(input.effort)) {
      throw new HttpError(400, `effort must be one of: ${EFFORTS.join(", ")}`);
    }

    task.effort = input.effort;
  }

  if (input.model !== undefined) {
    if (!isValidModel(input.model)) {
      throw new HttpError(400, "model must be in providerID/modelID format (e.g. deepseek/multitool-fast)");
    }

    task.model = input.model;
  }

  if (input.source !== undefined) {
    if (typeof input.source !== "string") throw new HttpError(400, "source must be a string");
    task.source = input.source;
  }

  if (input.accessMode !== undefined) {
    if (!isValidAccessMode(input.accessMode)) {
      throw new HttpError(400, `accessMode must be one of: ${ACCESS_MODES.join(", ")}`);
    }

    task.accessMode = input.accessMode;
  }

  if (input.idempotencyKey !== undefined) {
    if (typeof input.idempotencyKey !== "string" || !input.idempotencyKey.trim()) {
      throw new HttpError(400, "idempotencyKey must be a non-empty string");
    }

    task.idempotencyKey = input.idempotencyKey.trim().slice(0, 200);
  }

  if (input.meta !== undefined) {
    if (!isPlainObject(input.meta)) throw new HttpError(400, "meta must be an object");
    task.meta = input.meta;
  }

  if (input.codexThread !== undefined) {
    if (
      typeof input.codexThread !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.codexThread)
    ) {
      throw new HttpError(400, "codexThread must be a UUID");
    }

    task.codexThread = input.codexThread;
  }

  return task;
}

function validateResultInput(input) {
  if (!isPlainObject(input)) throw new HttpError(400, "result body must be a JSON object");

  if (!RESULT_STATUSES.has(input.status)) {
    throw new HttpError(400, "result status must be completed, failed or uncertain");
  }

  const result = { status: input.status };

  if (input.result !== undefined) {
    if (typeof input.result !== "string") throw new HttpError(400, "result must be a string");
    result.result = input.result.slice(0, MAX_EVENT_TEXT);
  }

  if (input.error !== undefined) {
    if (typeof input.error !== "string") throw new HttpError(400, "error must be a string");
    result.error = input.error.slice(0, 4000);
  }

  if (input.deliveryId !== undefined) {
    if (typeof input.deliveryId !== "string" || !input.deliveryId.trim()) {
      throw new HttpError(400, "deliveryId must be a non-empty string");
    }

    result.deliveryId = input.deliveryId.slice(0, 200);
  }

  if (input.receipt !== undefined) {
    if (typeof input.receipt !== "string" || !input.receipt.trim()) {
      throw new HttpError(400, "receipt must be a non-empty string");
    }

    result.receipt = input.receipt.trim().slice(0, 200);
  }

  return result;
}

function sendJson(res, status, body) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
    }
    return;
  }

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

export function createEventService(options = {}) {
  const host = options.host ?? DEFAULT_HOST;
  if (host !== "127.0.0.1" && host !== "::1") {
    throw new Error("event service may listen on loopback only (127.0.0.1 or ::1)");
  }

  if (!isLoopbackHostname(host)) {
    throw new Error("event service may listen on loopback only");
  }

  const logger = options.logger ?? console;
  const heartbeatMs = options.heartbeatMs ?? 15000;
  const maxEvents = options.maxEvents ?? 1000;
  const dataDir = options.dataDir === undefined ? null : options.dataDir;
  const stateDir = options.stateDir ?? (dataDir ? dataDir : resolveStateDir());
  if (dataDir === null && !options.stateDir) migrateLegacyState({ stateDir, projectDir: options.projectDir ?? process.cwd() });

  const eventsFile = dataDir ? path.join(dataDir, "events.jsonl") : null;
  const deliveriesFile = dataDir ? path.join(dataDir, "deliveries.jsonl") : null;
  const tasksFile = dataDir ? path.join(dataDir, "tasks.jsonl") : null;
  const resultsFile = dataDir ? path.join(dataDir, "results.jsonl") : null;
  const sessionRequestsFile = dataDir ? path.join(dataDir, "session-requests.jsonl") : null;

  const tokenFile = resolveTokenFile({ tokenFile: options.tokenFile, dataDir, stateDir });
  const requireAuth = options.auth !== false;

  let token = options.token ?? null;
  if (!token) {
    try {
      token = ensureLocalToken({ tokenFile });
    } catch (error) {
      logger.warn?.(`[event-service] could not create local token file: ${error instanceof Error ? error.message : String(error)}`);
      token = readLocalToken({ tokenFile });
    }
  }

  if (!token && requireAuth) {
    throw new Error("local token is required for authenticated service");
  }

  const codexAdapter = options.codexAdapter ?? null;

  let events = [];
  let nextSeq = 1;

  const deliveries = [];
  const tasks = new Map();
  const taskIdempotency = new Map();
  const sessionRequests = new Map();
  const sessionAccessBySession = new Map();
  const sessionIdempotency = new Map();
  const sessionWaiters = new Map();
  const resultSubscribers = new Map();
  const notificationWaiters = new Map();
  const notificationRetries = new Map();
  const subscribers = new Set();
  const deliveryWaiters = new Map();

  let heartbeatTimer = null;
  let listening = false;
  let closed = false;
  let boundPort = options.port ?? DEFAULT_PORT;
  const management = createManagement({
    tasks, getTask, append: appendTaskRecord, connected: project => connectedPlugins(normalizeDirectory(project)),
    send: sendEventToSubscriber, stateDir, fail: message => new HttpError(409, message),
    async recover(task, result) {
      if (closed || task.result || task.status !== "accepted" || typeof result !== "string" ||
          !result.trim() || result.includes(task.resultReceipt)) return;
      await submitResult(task.id, { status: "uncertain", result,
        error: "Recovered final assistant response for the original turn. Execution outcome requires verification." },
        { receipt: task.resultReceipt });
    },
    notify(task, block) {
      if (closed || !codexAdapter?.enabled || !task.codexThread) return;
      const payload = {
        type: "agent-bridge-blocked", taskId: task.id, project: task.project,
        targetSession: block.id, waiting: block.waiting, thread: task.codexThread,
        requestID: block.requestID ?? null
      };
      Promise.resolve().then(() => {
        if (!closed && !task.result && task.status !== "cancelled" && task.status !== "cancelling" && task.blocks?.includes(block)) {
          return codexAdapter.deliver(payload, "block:" + task.id + ":" + block.requestID, { thread: task.codexThread });
        }
      }).catch(() => logger.warn?.("Block notification failed"));
    },
    settle(task) {
      for (const waiter of resultSubscribers.get(task.id) ?? []) {
        clearTimeout(waiter.timer);
        waiter.resolve({ taskId: task.id, settled: true, task });
      }
      resultSubscribers.delete(task.id);
    }
  });

  if (dataDir) {
    mkdirSync(dataDir, { recursive: true });

    for (const event of readJsonLines(eventsFile)) {
      if (typeof event.id !== "string" || !Number.isFinite(event.seq)) continue;

      events.push(event);
      nextSeq = Math.max(nextSeq, event.seq + 1);
    }

    events = events.slice(-maxEvents);

    for (const delivery of readJsonLines(deliveriesFile)) {
      if (typeof delivery.id === "string" && typeof delivery.eventId === "string") deliveries.push(delivery);
    }

    for (const task of readJsonLines(tasksFile)) {
      if (typeof task.id !== "string" || typeof task.status !== "string") continue;

      const previous = tasks.get(task.id);
      const merged = { ...(previous ?? {}), ...task };
      if (!Array.isArray(merged.sentToSubscribers)) merged.sentToSubscribers = [];

      tasks.set(task.id, merged);
    }
    for (const stored of readJsonLines(resultsFile)) {
      if (typeof stored.taskId !== "string") continue;

      const task = tasks.get(stored.taskId);
      if (!task) continue;

      const storedStatus = stored.status;
      if (storedStatus === "completed" || storedStatus === "failed" || storedStatus === "uncertain") {
        task.result = {
          status: storedStatus,
          ...(typeof stored.result === "string" ? { result: stored.result } : {}),
          ...(typeof stored.error === "string" ? { error: stored.error } : {}),
          ...(typeof stored.deliveryId === "string" ? { deliveryId: stored.deliveryId } : {}),
          ...(typeof stored.receipt === "string" ? { receipt: stored.receipt } : {}),
          recordedAt: stored.recordedAt ?? task.result?.recordedAt ?? null
        };
        task.status = storedStatus;
      } else if (storedStatus === "accepted") {
        task.status = "accepted";
        if (typeof stored.acceptedAt === "string") task.acceptedAt = stored.acceptedAt;
        if (typeof stored.deliveryId === "string") task.deliveryId = stored.deliveryId;
      } else if (storedStatus === "pending" || storedStatus === "delivering") {
        task.status = "uncertain";
        task.result = {
          status: "uncertain",
          error: task.result?.error ?? "result notification status unknown after restart",
          recordedAt: stored.recordedAt ?? task.result?.recordedAt ?? null
        };
      }

      if (typeof stored.wakeDeliveryStatus === "string") task.wakeDeliveryStatus = stored.wakeDeliveryStatus;
      if (typeof stored.wakeDeliveryId === "string") task.wakeDeliveryId = stored.wakeDeliveryId;
      if (typeof stored.notificationStatus === "string") {
        task.notificationStatus = stored.notificationStatus;
        if (typeof stored.notificationId === "string") task.notificationId = stored.notificationId;

        if (typeof stored.notificationQueueId === "string") task.notificationQueueId = stored.notificationQueueId;
        else if (stored.notificationQueueId === null) delete task.notificationQueueId;

        if (typeof stored.notificationResumed === "boolean") task.notificationResumed = stored.notificationResumed;
        else if (stored.notificationResumed === null) delete task.notificationResumed;

        if (typeof stored.notificationReason === "string") task.notificationReason = stored.notificationReason;
        else if (stored.notificationReason === null) delete task.notificationReason;

        if (typeof stored.notificationResumeError === "string") task.notificationResumeError = stored.notificationResumeError;
        else if (stored.notificationResumeError === null) delete task.notificationResumeError;

        if (typeof stored.notificationError === "string") task.notificationError = stored.notificationError;
        else if (stored.notificationError === null) delete task.notificationError;

        if (stored.notificationSettled !== undefined) task.notificationSettled = stored.notificationSettled;
      }
    }
    for (const task of tasks.values()) {
      if (task.status === "cancelled" || task.status === "cancelling") continue;
      const pendingNotification = task.notificationStatus === "pending" || task.notificationStatus === "delivering";

      if (pendingNotification && !task.notificationSettled) {
        // Only the notification outcome is unknown after a crash/restart.
        // The execution result (if it was finalized and persisted) keeps its own status.
        task.notificationStatus = "uncertain";
        task.notificationReason = "unknown_after_restart";
        task.notificationError =
          task.notificationError ??
          "result notification status unknown after restart; saved result preserved, manual inspection required";
        task.notificationSettled = false;

        if (!task.result) {
          task.status = "uncertain";
          task.uncertain = true;
        }
      }
    }

    for (const task of tasks.values()) {
      if (task.notificationSettled === false && task.notificationStatus === "not_requested") task.notificationStatus = "not_requested";
    }

    for (const task of tasks.values()) {
      if (task.idempotencyKey) taskIdempotency.set(taskIdempotencyKey(task.project, task.idempotencyKey), task.id);
    }

    for (const request of readJsonLines(sessionRequestsFile)) {
      if (typeof request.id !== "string" || typeof request.status !== "string") continue;

      if (request.status === "pending") {
        request.status = "uncertain";
        request.error = request.error ?? "session create status unknown after restart";
      }

      request.id = request.id;
      if (!request.projectKey) request.projectKey = normalizeDirectory(request.project) ?? request.project;
      sessionRequests.set(request.id, request);

      if (request.status === "created" && request.sessionID) {
        sessionAccessBySession.set(request.sessionID, {
          accessMode: request.accessMode ?? "normal",
          chatSecurityLevel: request.chatSecurityLevel ?? null,
          project: request.project
        });
      }

      if (request.idempotencyKey) sessionIdempotency.set(`${request.projectKey}\u0000${request.idempotencyKey}`, request.id);
    }
  }

  function taskIdempotencyKey(project, key) {
    return `${normalizeKeyDirectory(project) ?? project}\u0000${key}`;
  }

  function hasAuthorization(req) {
    if (!requireAuth) return true;

    const bearer = bearerTokenFromHeader(req.headers.authorization);
    return tokenEquals(token, bearer);
  }

  function sendEventToSubscriber(subscriber, event) {
    const { res } = subscriber;

    if (res.writableEnded || res.destroyed) {
      subscribers.delete(subscriber);
      return;
    }

    try {
      res.write(formatSseEvent({ id: event.seq, event: event.type, data: event }));
      subscriber.lastSeq = event.seq;
    } catch {
      subscribers.delete(subscriber);
      try {
        res.destroy();
      } catch {
      }
    }
  }

  function publish(input) {
    const validated = validateEventInput(input);
    const event = {
      ...validated,
      id: `evt_${randomUUID()}`,
      seq: nextSeq++,
      createdAt: new Date().toISOString()
    };

    events.push(event);
    if (events.length > maxEvents) events = events.slice(-maxEvents);
    if (eventsFile) appendFileSync(eventsFile, `${JSON.stringify(event)}\n`, "utf8");
    for (const subscriber of [...subscribers]) sendEventToSubscriber(subscriber, event);

    logger.info?.(`[event-service] published ${event.id} seq=${event.seq} type=${event.type}${event.sessionID ? ` session=${event.sessionID}` : ""}`);
    return event;
  }

  function registerDelivery(input, deliveryToken = null) {
    const validated = validateDeliveryInput(input);
    const event = events.find((item) => item.id === validated.eventId);
    if (!validated.eventId.startsWith("evt_") || !event) {
      throw new HttpError(404, "unknown eventId");
    }

    if (validated.sessionID && validated.sessionID !== event.sessionID) {
      throw new HttpError(403, "delivery sessionID does not match event");
    }

    if (event.deliveryToken && !tokenEquals(event.deliveryToken, deliveryToken)) {
      throw new HttpError(403, "delivery token mismatch");
    }

    const duplicate = deliveries.find((item) => item.eventId === validated.eventId);
    if (duplicate) {
      if (duplicate.status === "delivered" && validated.status === "failed") {
        throw new HttpError(409, "delivery already recorded as delivered");
      }

      if (duplicate.status === validated.status) {
        const waiters = deliveryWaiters.get(duplicate.eventId);
        if (waiters) {
          deliveryWaiters.delete(duplicate.eventId);
          for (const waiter of waiters) {
            clearTimeout(waiter.timer);
            waiter.resolve(duplicate);
          }
        }

        return duplicate;
      }
    }

    const delivery = {
      ...validated,
      id: `dlv_${randomUUID()}`,
      createdAt: new Date().toISOString()
    };
    deliveries.push(delivery);
    if (deliveriesFile) appendFileSync(deliveriesFile, `${JSON.stringify(delivery)}\n`, "utf8");

    if (event.taskId) {
      const task = tasks.get(event.taskId);
      if (task) {
        if (task.status === "queued") {
          task.status = "accepted";
          task.acceptedAt = delivery.createdAt;
          task.updatedAt = delivery.createdAt;
        }

        if (delivery.status === "delivered") {
          task.wakeDeliveryStatus = "delivered";
          task.wakeDeliveryId = task.wakeDeliveryId ?? delivery.id;
          task.deliveryStatus = "delivered";
          task.deliveryId = task.deliveryId ?? delivery.id;
        } else if (task.wakeDeliveryStatus !== "delivered") {
          task.wakeDeliveryStatus = "failed";
          task.wakeDeliveryId = task.wakeDeliveryId ?? delivery.id;
          task.deliveryStatus = "failed";
          task.deliveryId = task.deliveryId ?? delivery.id;
          task.deliveryError = delivery.detail ?? "wake delivery failed";
          task.wakeError = task.deliveryError;
        }

        appendTaskRecord(task);
      }
    }

    const waiters = deliveryWaiters.get(delivery.eventId);
    if (waiters) {
      deliveryWaiters.delete(delivery.eventId);
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(delivery);
      }
    }

    logger.info?.(`[event-service] delivery ${delivery.status} event=${delivery.eventId}${delivery.sessionID ? ` session=${delivery.sessionID}` : ""}`);
    return delivery;
  }

  function appendTaskRecord(task) {
    if (!tasksFile) return;
    appendFileSync(tasksFile, `${JSON.stringify(task)}\n`, "utf8");
  }

  function findDeliveryById(deliveryId) {
    if (typeof deliveryId !== "string" || !deliveryId.trim()) return null;
    return deliveries.find((item) => item.id === deliveryId) ?? null;
  }

  function deliverQueuedTaskToSubscriber(task, subscriber) {
    if (!task || task.status !== "queued") return;
    if (!task.eventId || subscriber.sentTaskIds.has(task.id)) return;
    if (subscriber.sessionID && subscriber.sessionID !== task.targetSession) return;
    if (task.project && subscriber.normalizedDirectory && normalizeDirectory(task.project) !== subscriber.normalizedDirectory) return;

    const event = events.find((item) => item.id === task.eventId);
    if (!event) return;

    if (!task.dispatched) {
      task.dispatched = true;
      appendTaskRecord(task);
    }
    subscriber.sentTaskIds.add(task.id);
    sendEventToSubscriber(subscriber, event);
  }

  function normalizeDirectory(value) {
    if (typeof value !== "string" || !value.trim()) return null;

    let normalized = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
    if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")) normalized = normalized.toLowerCase();

    return normalized || "/";
  }

  function waitForDelivery(eventId, timeoutMs = 30000) {
    const existing = deliveries.find((delivery) => delivery.eventId === eventId);
    if (existing) return Promise.resolve(existing);

    const boundedTimeout = Math.max(0, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 30000, 600000));
    return new Promise((resolve) => {
      const entry = {
        resolve,
        timer: null
      };
      entry.timer = setTimeout(() => {
        const set = deliveryWaiters.get(eventId);
        if (set) {
          set.delete(entry);
          if (set.size === 0) deliveryWaiters.delete(eventId);
        }

        resolve(null);
      }, boundedTimeout);
      entry.timer.unref?.();

      const set = deliveryWaiters.get(eventId) ?? new Set();
      set.add(entry);
      deliveryWaiters.set(eventId, set);
    });
  }

  function getDeliveries(eventId) {
    return eventId ? deliveries.filter((delivery) => delivery.eventId === eventId) : [...deliveries];
  }

  function persistResult(taskId, result) {
    if (resultsFile) appendFileSync(resultsFile, `${JSON.stringify({ taskId, ...result })}\n`, "utf8");
  }

  function buildTaskPromptText(task) {
    const cli = path.resolve(SUBMIT_RESULT_CLI);
    const tokenPath = path.resolve(tokenFile);

    return [
      task.prompt,
      "",
      `[agent-bridge] taskId: ${task.id}`,
      `[agent-bridge] token-file: ${tokenPath}`,
      "[agent-bridge] После выполнения отправь результат командой (из корня проекта или из любого cwd, см. --token-file):",
      `node src/cli/submit-result.mjs --task ${task.id} --status completed --receipt ${task.resultReceipt} --result "<краткий итог>"`,
      `Если cwd не корень проекта: node "${cli}" --task ${task.id} --status completed --receipt ${task.resultReceipt} --token-file "${tokenPath}" --result "<краткий итог>"`,
      `Для ошибки: node src/cli/submit-result.mjs --task ${task.id} --status failed --receipt ${task.resultReceipt} --error "<причина>"`,
      `Для ошибки из любого cwd: node "${cli}" --task ${task.id} --status failed --receipt ${task.resultReceipt} --token-file "${tokenPath}" --error "<причина>"`,
      "[agent-bridge] Доставка результата в Codex выполняется автоматически после submit-result (результат сохраняется до проверки Codex).",
      "[agent-bridge] Если submit-result сообщает notificationStatus=deferred, обязательно явно напиши пользователю в чате: задача выполнена, результат сохранён; по команде пользователя результат будет отправлен позже без повторной работы. При notificationReason=availability_unverified пиши «не удалось проверить состояние Codex» (не «Codex выключен»); иначе — «Codex выключен».",
      "[agent-bridge] Если notificationStatus=queued, честно укажи, что сообщение поставлено в очередь Codex, но исходный чат не возобновлён (resume failed); не утверждай, что результат доставлен.",
      "[agent-bridge] Если notificationStatus=uncertain, явно укажи, что результат сохранён, но исход доставки в Codex неизвестен; требуется ручная проверка очереди/чата Codex, автоматический повтор не выполняется. Ручной повтор для failed/deferred: retry-notification --task <taskId> --receipt <receipt> (повторно LLM не запускает).",
      `Рабочая папка проекта: ${task.project}`
    ].join("\n");
  }

  function sessionDirKey(project) {
    return normalizeDirectory(project) ?? project;
  }

  function getSessionRequest(requestId) {
    if (typeof requestId !== "string" || !SESSION_REQUEST_ID_PATTERN.test(requestId)) {
      throw new HttpError(404, "session request not found");
    }
    const request = sessionRequests.get(requestId);
    if (!request) throw new HttpError(404, "session request not found");
    return request;
  }

  function appendSessionRecord(request) {
    if (!sessionRequestsFile) return;
    appendFileSync(sessionRequestsFile, `${JSON.stringify(request)}\n`, "utf8");
  }

  function sanitizeSessionRequest(request) {
    return {
      requestId: request.id,
      project: request.project,
      title: request.title,
      status: request.status,
      sessionID: request.sessionID ?? null,
      error: request.error ?? null,
      accessMode: request.accessMode ?? null,
      accessSource: request.accessSource ?? null,
      chatSecurityLevel: request.chatSecurityLevel ?? null,
      createdAt: request.createdAt,
      updatedAt: request.updatedAt
    };
  }

  function connectedPlugins(directoryKey) {
    if (!directoryKey) return [];
    const connected = [];
    for (const subscriber of [...subscribers]) {
      if (subscriber.res.writableEnded || subscriber.res.destroyed) {
        subscribers.delete(subscriber);
        continue;
      }
      if (subscriber.normalizedDirectory && subscriber.normalizedDirectory === directoryKey) connected.push(subscriber);
    }
    return connected;
  }

  function hasConnectedPlugin(directoryKey) {
    return connectedPlugins(directoryKey).length > 0;
  }

  function projectCodexThread(project) {
    try {
      const routes = loadRoutes({ stateDir }).routes;
      const projectRoute = routes.find(
        (route) => route.projectOnly && !route.session && sameDirectory(route.project, project)
      );
      if (projectRoute?.codexThread) return projectRoute.codexThread;
    } catch {
    }
    return null;
  }

  function createSessionRequest(input) {
    const validated = validateSessionCreateInput(input);
    const directoryKey = sessionDirKey(validated.project);
    let access;
    try {
      access = resolveNewSessionAccess({ requestedMode: validated.accessMode, stateDir });
    } catch (error) {
      throw new HttpError(409, error instanceof Error ? error.message : String(error));
    }
    let matchingRoutes = [];
    try {
      matchingRoutes = loadRoutes({ stateDir }).routes.filter((route) => sameDirectory(route.project, validated.project));
    } catch {
      matchingRoutes = [];
    }
    if (matchingRoutes.length === 0) {
      throw new HttpError(409, "project is not registered or not connected; register a route for this working tree first");
    }
    const idempotencyKey = validated.idempotencyKey ? `${directoryKey}\u0000${validated.idempotencyKey}` : null;
    if (idempotencyKey) {
      const existingId = sessionIdempotency.get(idempotencyKey);
      if (existingId) {
        const existing = sessionRequests.get(existingId);
        if (existing) {
          const existingMode = existing.accessMode ?? "normal";
          if (existingMode !== access.mode) {
            throw new HttpError(
              409,
              `idempotencyKey was already used with accessMode=${existingMode}; refusing accessMode=${access.mode}`
            );
          }
          return { request: existing, reused: true, route: matchingRoutes[0] };
        }
      }
    }
    const connected = connectedPlugins(directoryKey);
    if (connected.length === 0) {
      throw new HttpError(
        409,
        `plugin is not connected to project "${validated.project}": no MultiTool plugin SSE subscriber for this directory; open the project with the agent-bridge plugin enabled (no session.create event was published)`
      );
    }
    if (access.chatSecurityLevel && !connected.some((subscriber) => subscriber.capabilities?.has(SESSION_ACCESS_CAPABILITY))) {
      throw new HttpError(
        409,
        `connected MultiTool plugin does not support session access modes (missing capability "${SESSION_ACCESS_CAPABILITY}"); refusing accessMode=${access.mode} before creating a session or sending a task`
      );
    }
    const now = new Date().toISOString();
    const request = {
      id: `sreq_${randomUUID()}`,
      project: validated.project,
      projectKey: directoryKey,
      title: validated.title,
      status: "pending",
      eventId: null,
      receipt: randomUUID(),
      accessMode: access.mode,
      accessSource: access.source,
      ...(access.chatSecurityLevel ? { chatSecurityLevel: access.chatSecurityLevel } : {}),
      ...(validated.idempotencyKey ? { idempotencyKey: validated.idempotencyKey } : {}),
      createdAt: now,
      updatedAt: now
    };
    const event = {
      id: `evt_${randomUUID()}`,
      seq: nextSeq++,
      type: "session.create",
      directory: validated.project,
      source: "session.create",
      correlationId: request.id,
      deliveryToken: request.receipt,
      sessionRequestId: request.id,
      title: validated.title,
      accessMode: access.mode,
      accessSource: access.source,
      ...(access.chatSecurityLevel ? { chatSecurityLevel: access.chatSecurityLevel } : {}),
      meta: {
        requestId: request.id,
        correlationId: request.id,
        title: validated.title,
        project: validated.project,
        accessMode: access.mode,
        ...(access.chatSecurityLevel ? { chatSecurityLevel: access.chatSecurityLevel } : {})
      },
      createdAt: now
    };
    request.eventId = event.id;
    request.seq = event.seq;
    events.push(event);
    if (events.length > maxEvents) events = events.slice(-maxEvents);
    if (eventsFile) appendFileSync(eventsFile, `${JSON.stringify(event)}\n`, "utf8");
    sessionRequests.set(request.id, request);
    if (idempotencyKey) sessionIdempotency.set(idempotencyKey, request.id);
    appendSessionRecord(request);
    let candidates = [...subscribers].filter((subscriber) => eventMatchesSubscriber(event, subscriber));
    const capableCandidates = candidates.filter((subscriber) =>
      subscriber.capabilities?.has(SESSION_ACCESS_CAPABILITY)
    );
    if (capableCandidates.length > 0) candidates = capableCandidates;
    if (access.chatSecurityLevel) {
      candidates = candidates.filter((subscriber) => subscriber.capabilities?.has(SESSION_ACCESS_CAPABILITY));
    }
    const claimed = candidates[0] ?? null;
    for (const subscriber of candidates) {
      if (subscriber.res.writableEnded || subscriber.res.destroyed) {
        subscribers.delete(subscriber);
        continue;
      }
      if (subscriber !== claimed) {
        logger.info?.(`[event-service] session.create claim held by another subscriber; skipping duplicate dispatch`);
        continue;
      }
      try {
        subscriber.res.write(formatSseEvent({ id: event.seq, event: event.type, data: event }));
        subscriber.lastSeq = event.seq;
      } catch {
        subscribers.delete(subscriber);
        try {
          subscriber.res.destroy();
        } catch {
        }
      }
    }
    logger.info?.(`[event-service] published ${event.id} seq=${event.seq} type=session.create request=${request.id} claimed=${Boolean(claimed)}`);
    return { request, reused: false, route: matchingRoutes[0] };
  }

  function submitSessionCreateResult(requestId, input) {
    const request = getSessionRequest(requestId);
    const validated = validateSessionCreateResult(input);
    if (request.status !== "pending") {
      if (request.status === validated.status && request.sessionID === (validated.sessionID ?? null)) {
        return { request, duplicate: true };
      }
      throw new HttpError(409, "session create result already finalized");
    }
    if (validated.status === "created" && request.chatSecurityLevel && validated.chatSecurityLevel !== request.chatSecurityLevel) {
      validated.status = "failed";
      validated.detail = `MultiTool did not apply required chatSecurityLevel=${request.chatSecurityLevel} (reported: ${validated.chatSecurityLevel ?? "none"})`;
      delete validated.sessionID;
    }
    if (validated.status === "created") {
      if (!validated.sessionID) throw new HttpError(400, "created result requires sessionID");
      request.initiator = "plugin";
      const now = new Date().toISOString();
      const inheritedThread = projectCodexThread(request.project);
      const registered = registerRoute(
        {
          project: request.project,
          session: validated.sessionID,
          ...(inheritedThread ? { codexThread: inheritedThread } : {}),
          label: validated.title ?? request.title
        },
        { stateDir, add: true }
      );
      request.route = registered.route;
    }
    const now = new Date().toISOString();
    request.status = validated.status;
    request.sessionID = validated.sessionID ?? null;
    request.error = validated.status === "failed" ? validated.detail ?? "session create failed" : null;
    request.chatSecurityLevel =
      validated.status === "created" ? validated.chatSecurityLevel ?? request.chatSecurityLevel ?? null : null;
    request.accessMode = request.accessMode ?? validated.accessMode ?? "normal";
    if (validated.status === "created" && validated.sessionID) {
      sessionAccessBySession.set(validated.sessionID, {
        accessMode: request.accessMode,
        chatSecurityLevel: request.chatSecurityLevel,
        project: request.project
      });
    }
    request.result = validated;
    request.updatedAt = now;
    appendSessionRecord(request);
    const waiters = sessionWaiters.get(request.id);
    if (waiters) {
      sessionWaiters.delete(request.id);
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve({ requestId: request.id, settled: true, request });
      }
    }
    logger.info?.(`[event-service] session.create ${request.id} ${request.status}${request.sessionID ? ` session=${request.sessionID}` : ""}`);
    return { request, duplicate: false };
  }

  function waitForSessionCreate(requestId, timeoutMs = 0) {
    const request = getSessionRequest(requestId);
    if (request.status !== "pending") return Promise.resolve({ requestId: request.id, settled: true, request });
    const boundedTimeout = Math.max(0, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 0, 600000));
    if (boundedTimeout === 0) return Promise.resolve({ requestId: request.id, settled: false, request });
    return new Promise((resolve) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const set = sessionWaiters.get(requestId);
        if (set) {
          set.delete(entry);
          if (set.size === 0) sessionWaiters.delete(requestId);
        }
        resolve({ requestId: request.id, settled: false, request: sessionRequests.get(request.id) });
      }, boundedTimeout);
      entry.timer.unref?.();
      const set = sessionWaiters.get(requestId) ?? new Set();
      set.add(entry);
      sessionWaiters.set(requestId, set);
    });
  }

  function activeTasksInDirectory(project) {
    const active = [];
    const wanted = normalizeKeyDirectory(project);
    for (const task of tasks.values()) {
      if (!task || !task.project) continue;
      if (!["queued", "accepted", "running", "pending", "cancelling"].includes(task.status)) continue;
      if (task.result) continue;
      if (normalizeKeyDirectory(task.project) !== wanted) continue;
      active.push(task);
    }
    return active;
  }

  function createTask(input) {
    const validated = validateTaskInput(input);
    if (validated.accessMode !== undefined && validated.accessMode !== "normal" && validated.newSession !== true) {
      throw new HttpError(
        409,
        `accessMode=${validated.accessMode} can only be applied to a new session; existing sessions are not modified`
      );
    }
    if (validated.accessMode === "allow-all") {
      const granted = validated.newSession === true ? sessionAccessBySession.get(validated.targetSession) : null;
      if (
        !granted ||
        granted.accessMode !== "allow-all" ||
        granted.chatSecurityLevel !== "permissive" ||
        !sameDirectory(granted.project, validated.project)
      ) {
        throw new HttpError(
          409,
          "accessMode=allow-all requires targetSession to be a new session created through /session-requests with allow-all (chatSecurityLevel=permissive); existing or unknown sessions are not modified"
        );
      }
    }
    if (validated.idempotencyKey) {
      const key = taskIdempotencyKey(validated.project, validated.idempotencyKey);
      const existingId = taskIdempotency.get(key);
      if (existingId) {
        const existing = tasks.get(existingId);
        if (existing) return { task: existing, reused: true };
      }
    }
    if (validated.newSession === true) {
      let access;
      try {
        access = resolveNewSessionAccess({ requestedMode: validated.accessMode, stateDir });
      } catch (error) {
        throw new HttpError(409, error instanceof Error ? error.message : String(error));
      }
      // Persist the resolved mode so the task and its fresh session agree.
      validated.accessMode = access.mode;
    }
    if (management.locked(validated.project) || activeTasksInDirectory(validated.project).some(t =>
      t.status === "cancelling")) {
      throw new HttpError(409, "Session or project is locked pending reconciliation");
    }
    if (validated.newSession === true && validated.allowParallel !== true) {
      const active = activeTasksInDirectory(validated.project);
      if (active.length > 0) {
        throw new HttpError(
          409,
          `another task is already active in this working tree (task=${active[0].id}, status=${active[0].status}); wait for it or pass --allow-parallel to override`
        );
      }
    }
    const now = new Date().toISOString();
    const task = {
      id: `task_${randomUUID()}`,
      status: "queued",
      targetSession: validated.targetSession,
      project: validated.project,
      prompt: validated.prompt,
      ...(validated.effort ? { effort: validated.effort } : {}),
      ...(validated.model ? { model: validated.model } : {}),
      ...(validated.source ? { source: validated.source } : {}),
      ...(validated.accessMode ? { accessMode: validated.accessMode } : {}),
      ...(validated.accessMode && accessModeToChatSecurityLevel(validated.accessMode)
        ? { chatSecurityLevel: accessModeToChatSecurityLevel(validated.accessMode) }
        : {}),
      ...(validated.idempotencyKey ? { idempotencyKey: validated.idempotencyKey } : {}),
      ...(validated.meta ? { meta: validated.meta } : {}),
      createdAt: now,
      updatedAt: now,
      wakeDeliveryStatus: "pending",
      notificationStatus: "not_requested",
      sentToSubscribers: []
    };
    task.resultReceipt = randomUUID();
    if (input.codexThread === undefined && validated.codexThread === undefined) {
      const metaThread = validated.meta?.codexThread;
      if (typeof metaThread === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(metaThread)) {
        validated.codexThread = metaThread;
      }
    }
    let registeredRoutes = [];
    try {
      registeredRoutes = loadRoutes({ stateDir }).routes;
    } catch {
      registeredRoutes = [];
    }
    const legacyTarget = registeredRoutes.length === 0 ? (options.codexTarget ?? codexAdapter?.target ?? null) : null;
    const routed = resolveTaskRoute({
      targetSession: task.targetSession,
      project: task.project,
      explicitThread: validated.codexThread ?? null,
      options: {
        stateDir,
        legacyCodexTarget: legacyTarget
      }
    });
    if (routed.error) throw new HttpError(409, routed.error);
    task.codexThread = routed.thread ?? null;
    task.codexThreadSource = routed.source;
    const event = {
      id: `evt_${randomUUID()}`,
      seq: nextSeq++,
      type: "wake",
      sessionID: task.targetSession,
      text: buildTaskPromptText(task),
      ...(task.effort ? { effort: task.effort } : {}),
      ...(task.model ? { model: task.model } : {}),
      ...(task.accessMode ? { accessMode: task.accessMode } : {}),
      ...(task.chatSecurityLevel ? { chatSecurityLevel: task.chatSecurityLevel } : {}),
      directory: task.project,
      source: task.source ?? "task",
      taskId: task.id,
      correlationId: task.id,
      deliveryToken: task.resultReceipt,
      meta: {
        taskId: task.id,
        correlationId: task.id,
        ...(task.codexThread ? { codexThread: task.codexThread } : {}),
        ...(validated.meta ?? {})
      },
      createdAt: now
    };
    if (connectedPlugins(normalizeDirectory(task.project)).some(s => s.capabilities.has(managementCapability))) {
      const timestamp = (BigInt(Date.now()) * 4096n).toString(16).padStart(14, "0");
      task.messageID = event.messageID = "msg_" + timestamp + randomUUID().replaceAll("-", "").slice(0, 14);
    }
    task.eventId = event.id;
    task.seq = event.seq;
    events.push(event);
    if (events.length > maxEvents) events = events.slice(-maxEvents);
    if (eventsFile) appendFileSync(eventsFile, `${JSON.stringify(event)}\n`, "utf8");
    tasks.set(task.id, task);
    if (validated.idempotencyKey) {
      taskIdempotency.set(taskIdempotencyKey(validated.project, validated.idempotencyKey), task.id);
    }
    appendTaskRecord(task);
    for (const subscriber of [...subscribers]) deliverQueuedTaskToSubscriber(task, subscriber);
    logger.info?.(`[event-service] published ${event.id} seq=${event.seq} type=${event.type} task=${task.id}`);
    return { task, reused: false };
  }

  function getTask(taskId) {
    if (typeof taskId !== "string" || !TASK_ID_PATTERN.test(taskId)) {
      throw new HttpError(404, "task not found");
    }
    const task = tasks.get(taskId);
    if (!task) throw new HttpError(404, "task not found");
    return task;
  }

  function notificationSnapshot(task) {
    return {
      notificationStatus: task.notificationStatus ?? null,
      notificationId: task.notificationId ?? null,
      notificationQueueId: task.notificationQueueId ?? null,
      notificationResumed: task.notificationResumed ?? null,
      notificationReason: task.notificationReason ?? null,
      notificationError: task.notificationError ?? null,
      notificationResumeError: task.notificationResumeError ?? null,
      notificationSettled: task.notificationSettled ?? null
    };
  }

  function persistTaskNotification(task) {
    appendTaskRecord(task);
    if (task.result) persistResult(task.id, { ...task.result, ...notificationSnapshot(task) });
  }

  function applyNotificationRecord(task, record) {
    task.notificationStatus = record.status;
    if (record.id) task.notificationId = record.id;
    task.notificationQueueId = record.queueId ?? null;
    task.notificationResumed = typeof record.resumed === "boolean" ? record.resumed : null;
    task.notificationReason = record.reason ?? null;
    if (record.error) task.notificationError = record.error;
    else delete task.notificationError;
    task.notificationSettled =
      record.status === "delivered" ||
      record.status === "queued" ||
      record.status === "deferred" ||
      record.status === "failed";
    if (record.resumeError) task.notificationResumeError = record.resumeError;
    else delete task.notificationResumeError;
  }

  function resolveNotificationWaiters(task) {
    const waiters = notificationWaiters.get(task.id);
    if (!waiters) return;
    notificationWaiters.delete(task.id);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve({ taskId: task.id, settled: true, task });
    }
  }

  async function submitResult(taskId, input, context = {}) {
    const task = getTask(taskId);
    const validated = validateResultInput(input);
    const providedReceipt = context.receipt ?? validated.receipt ?? null;
    if (task.resultReceipt && !tokenEquals(task.resultReceipt, providedReceipt)) {
      throw new HttpError(403, "result receipt mismatch");
    }
    if (task.status === "cancelled") return { task, duplicate: true };
    if (validated.receipt) delete validated.receipt;
    if (validated.deliveryId !== undefined) {
      const known = findDeliveryById(validated.deliveryId);
      if (!known || known.eventId !== task.eventId) {
        throw new HttpError(403, "unknown deliveryId for task");
      }
      if (known.sessionID && known.sessionID !== task.targetSession) {
        throw new HttpError(403, "deliveryId belongs to another session");
      }
    }
    if (task.result) {
      const same =
        task.result.status === validated.status &&
        task.result.result === validated.result &&
        task.result.error === validated.error &&
        task.result.deliveryId === validated.deliveryId;
      if (same) return { task, duplicate: true };
      throw new HttpError(409, "result already finalized");
    }
    const result = {
      ...validated,
      recordedAt: new Date().toISOString()
    };
    task.result = result;
    task.blocks = [];
    task.status = validated.status;
    task.updatedAt = result.recordedAt;
    task.deliveryStatus = task.wakeDeliveryStatus ?? task.deliveryStatus ?? "not_configured";
    const routedThread = task.codexThread ?? null;
    const willNotify = Boolean(routedThread && codexAdapter?.enabled);
    task.notificationStatus = !routedThread ? "not_requested" : willNotify ? "pending" : "deferred";
    task.notificationSettled = !willNotify;
    if (routedThread && !codexAdapter?.enabled) {
      task.notificationReason = "codex_unavailable";
      task.notificationResumed = false;
      task.notificationQueueId = null;
      task.notificationSettled = true;
      task.notificationError = "Codex is not available/configured; result saved, notification deferred until explicit retry-notification";
    } else if (!routedThread) {
      delete task.notificationReason;
      delete task.notificationError;
      delete task.notificationResumeError;
      delete task.notificationQueueId;
      delete task.notificationResumed;
    }
    persistResult(task.id, { ...result, ...notificationSnapshot(task) });
    appendTaskRecord(task);
    const waiters = resultSubscribers.get(task.id);
    if (waiters) {
      resultSubscribers.delete(task.id);
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve({ taskId: task.id, settled: true, task });
      }
    }
    if (task.notificationStatus === "pending" && codexAdapter?.enabled && routedThread) {
      const payload = {
        type: "agent-bridge-result",
        taskId: task.id,
        project: task.project,
        targetSession: task.targetSession,
        thread: routedThread,
        status: task.status,
        result: task.result.result ?? null,
        error: task.result.error ?? null
      };
      const key = `result:${task.id}`;
      Promise.resolve()
        .then(() => closed ? null : codexAdapter.deliver(payload, key, { thread: routedThread }))
        .then((record) => {
          // A restarted service owns subsequent writes. Leave any in-flight
          // notification for its normal pending-to-uncertain recovery.
          if (closed) return;
          if (!record) {
            if (codexAdapter.isDelivered?.(key)) {
              task.notificationStatus = "delivered";
              task.notificationResumed = true;
              task.notificationSettled = true;
            } else if (codexAdapter.isQueued?.(key)) {
              task.notificationStatus = "queued";
              task.notificationResumed = false;
              task.notificationReason = task.notificationReason ?? "resume_failed";
              task.notificationSettled = true;
            } else {
              task.notificationStatus = "failed";
              task.notificationError = task.notificationError ?? "codex adapter returned no delivery record";
              task.notificationSettled = true;
            }
          } else {
            applyNotificationRecord(task, record);
          }
          persistTaskNotification(task);
          resolveNotificationWaiters(task);
          if (task.notificationStatus === "failed") {
            logger.warn?.(`[event-service] codex notification failed for ${task.id} (exit=${record?.exitCode ?? "unknown"}): ${task.notificationError ?? "codex exited nonzero"}`);
          } else if (task.notificationStatus === "queued") {
            logger.warn?.(`[event-service] codex notification queued (not resumed) for ${task.id} queueId=${task.notificationQueueId ?? "unknown"}: ${task.notificationError ?? "resume failed"}`);
          } else if (task.notificationStatus === "uncertain") {
            logger.warn?.(`[event-service] codex notification uncertain for ${task.id}: ${task.notificationError ?? "unknown outcome"}`);
          } else {
            logger.info?.(`[event-service] codex notification ${task.notificationStatus} for ${task.id}`);
          }
        })
        .catch((error) => {
          if (closed) return;
          // The runner may already have been launched; do not mark this retryable failed.
          task.notificationStatus = "uncertain";
          task.notificationReason = "notification_error";
          task.notificationResumed = false;
          task.notificationError =
            error instanceof Error ? `notification outcome uncertain after error: ${error.message}` : String(error);
          task.notificationSettled = false;
          persistTaskNotification(task);
          resolveNotificationWaiters(task);
          logger.warn?.(`[event-service] codex notification uncertain for ${task.id}: ${task.notificationError}`);
        });
    } else if (task.notificationStatus === "deferred") {
      logger.warn?.(`[event-service] codex offline; notification deferred for ${task.id}: ${task.notificationError}`);
    }
    logger.info?.(`[event-service] task ${task.id} result ${validated.status}`);
    return { task, duplicate: false };
  }

  async function retryNotification(taskId, context = {}) {
    const task = getTask(taskId);
    const providedReceipt = context.receipt ?? null;
    if (task.resultReceipt && !tokenEquals(task.resultReceipt, providedReceipt)) {
      throw new HttpError(403, "task receipt mismatch");
    }
    if (!task.result) {
      throw new HttpError(
        409,
        `retry-notification requires a saved execution result (completed/failed/uncertain; task status=${task.status ?? "unknown"})`
      );
    }
    if (!["completed", "failed", "uncertain"].includes(task.status)) {
      throw new HttpError(
        409,
        `retry-notification requires a saved execution result (completed/failed/uncertain; task status=${task.status ?? "unknown"})`
      );
    }
    const status = task.notificationStatus ?? "not_requested";
    if (status === "delivered") throw new HttpError(409, "notification already delivered; retry refused");
    if (status === "queued") {
      throw new HttpError(
        409,
        `notification already queued${task.notificationQueueId ? ` (queueId=${task.notificationQueueId})` : ""}; retry refused to avoid duplicate`
      );
    }
    if (status === "delivering" || status === "pending") {
      throw new HttpError(409, `notification delivery is already ${status}; retry refused`);
    }
    if (status === "uncertain") {
      throw new HttpError(
        409,
        "notification status is uncertain; saved result preserved, manual inspection of Codex queue/thread required — automatic and blind retry refused"
      );
    }
    if (status !== "failed" && status !== "deferred") {
      throw new HttpError(
        409,
        `notification status is ${status}; retry-notification requires failed or deferred (saved result, no LLM re-run)`
      );
    }
    if (!codexAdapter?.enabled) throw new HttpError(409, "codex adapter is not enabled");
    const thread =
      typeof task.codexThread === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(task.codexThread)
        ? task.codexThread
        : null;
    if (!thread) throw new HttpError(409, "task has no persisted codex thread; retry refused");
    if (notificationRetries.has(task.id)) throw new HttpError(409, "notification retry already in progress for this task");
    notificationRetries.set(task.id, true);
    task.notificationStatus = "delivering";
    task.notificationSettled = false;
    task.notificationResumed = null;
    persistTaskNotification(task);
    try {
      const payload = {
        type: "agent-bridge-result",
        taskId: task.id,
        project: task.project,
        targetSession: task.targetSession,
        thread,
        status: task.status,
        result: task.result.result ?? null,
        error: task.result.error ?? null
      };
      const key = `result:${task.id}`;
      let record = null;
      let deliveryError = null;
      try {
        record = await codexAdapter.deliver(payload, key, { thread });
      } catch (error) {
        deliveryError = error instanceof Error ? error.message : String(error);
        record = null;
      }
      if (deliveryError) {
        // Adapter/runner errors after a possible process launch are not blindly retryable.
        task.notificationStatus = "uncertain";
        task.notificationReason = "notification_error";
        task.notificationResumed = false;
        task.notificationError = `notification outcome uncertain after error: ${deliveryError}`;
        task.notificationSettled = false;
      } else if (!record) {
        if (codexAdapter.isDelivered?.(key)) {
          task.notificationStatus = "delivered";
          task.notificationResumed = true;
          task.notificationReason = null;
          task.notificationSettled = true;
          delete task.notificationError;
        } else if (codexAdapter.isQueued?.(key)) {
          task.notificationStatus = "queued";
          task.notificationResumed = false;
          task.notificationReason = "resume_failed";
          task.notificationSettled = true;
          if (!task.notificationError) task.notificationError = "message was queued, but thread was not resumed";
        } else {
          task.notificationStatus = "failed";
          task.notificationResumed = false;
          task.notificationReason = "notification_error";
          task.notificationError = task.notificationError ?? "codex adapter returned no delivery record";
          task.notificationSettled = true;
        }
      } else {
        applyNotificationRecord(task, record);
      }
      persistTaskNotification(task);
      resolveNotificationWaiters(task);
      if (task.notificationStatus === "failed") {
        logger.warn?.(
          `[event-service] codex notification retry failed for ${task.id}: ${task.notificationError ?? "codex exited nonzero"}`
        );
      } else if (task.notificationStatus === "queued") {
        logger.warn?.(
          `[event-service] codex notification retry queued (not resumed) for ${task.id} queueId=${task.notificationQueueId ?? "unknown"}`
        );
      } else if (task.notificationStatus === "uncertain") {
        logger.warn?.(
          `[event-service] codex notification retry uncertain for ${task.id}: ${task.notificationError ?? "unknown outcome"}`
        );
      } else if (task.notificationStatus === "deferred") {
        logger.warn?.(`[event-service] codex still offline; notification deferred for ${task.id}`);
      } else {
        logger.info?.(`[event-service] codex notification retry ${task.notificationStatus} for ${task.id}`);
      }
      return {
        task,
        retried: true,
        delivered: task.notificationStatus === "delivered",
        queued: task.notificationStatus === "queued",
        deferred: task.notificationStatus === "deferred",
        uncertain: task.notificationStatus === "uncertain"
      };
    } finally {
      notificationRetries.delete(task.id);
    }
  }

  function waitForNotification(taskId, timeoutMs = 0) {
    const task = getTask(taskId);
    if (task.notificationStatus !== "pending" && task.notificationStatus !== "delivering") {
      return Promise.resolve({ taskId: task.id, settled: true, task });
    }
    const boundedTimeout = Math.max(0, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 0, 30000));
    if (boundedTimeout === 0) return Promise.resolve({ taskId: task.id, settled: false, task });
    return new Promise((resolve) => {
      const entry = { resolve, timer: null };
      entry.timer = setTimeout(() => {
        const set = notificationWaiters.get(taskId);
        if (set) {
          set.delete(entry);
          if (set.size === 0) notificationWaiters.delete(taskId);
        }
        resolve({ taskId: task.id, settled: false, task: tasks.get(task.id) });
      }, boundedTimeout);
      entry.timer.unref?.();
      const set = notificationWaiters.get(taskId) ?? new Set();
      set.add(entry);
      notificationWaiters.set(taskId, set);
    });
  }

  function waitForResult(taskId, timeoutMs = 0) {
    const task = getTask(taskId);
    if (task.result || task.status === "cancelled") return Promise.resolve({ taskId: task.id, settled: true, task });
    const boundedTimeout = Math.max(0, Math.min(Number.isFinite(timeoutMs) ? timeoutMs : 0, 300000));
    return new Promise((resolve) => {
      const entry = {
        resolve,
        timer: null
      };
      entry.timer = setTimeout(() => {
        const set = resultSubscribers.get(taskId);
        if (set) {
          set.delete(entry);
          if (set.size === 0) resultSubscribers.delete(taskId);
        }
        resolve({ taskId: task.id, settled: false, task: tasks.get(task.id) });
      }, boundedTimeout);
      entry.timer.unref?.();
      const set = resultSubscribers.get(taskId) ?? new Set();
      set.add(entry);
      resultSubscribers.set(taskId, set);
    });
  }

  function getHealth() {
    return {
      ok: true,
      service: "agent-bridge-events",
      host,
      port: boundPort,
      subscribers: subscribers.size,
      events: events.length,
      deliveries: deliveries.length,
      tasks: tasks.size,
      lastSeq: nextSeq - 1,
      auth: requireAuth ? "token" : "disabled",
      codexAdapter: codexAdapter?.enabled ?? false
    };
  }

  function eventMatchesSubscriber(event, subscriber) {
    if (event.type === "session.create") {
      if (!event.directory || !subscriber.normalizedDirectory) return false;
      return normalizeDirectory(event.directory) === subscriber.normalizedDirectory;
    }
    if (subscriber.sessionID && event.sessionID !== subscriber.sessionID) return false;
    if (event.directory && subscriber.normalizedDirectory && normalizeDirectory(event.directory) !== subscriber.normalizedDirectory) return false;
    if (event.taskId) {
      const task = tasks.get(event.taskId);
      if (task && task.status !== "queued") return false;
    }
    return true;
  }

  function handleSse(req, res, url) {
    const rawSince = url.searchParams.get("since") ?? req.headers["last-event-id"];
    let since;
    if (rawSince !== undefined && rawSince !== null && String(rawSince).trim() !== "") {
      const parsed = Number.parseInt(String(rawSince), 10);
      since = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    } else {
      since = nextSeq - 1;
    }
    const currentSeq = nextSeq - 1;
    const rawCapabilities = url.searchParams.get("capabilities") ?? req.headers["x-agent-bridge-capabilities"] ?? "";
    const capabilities = new Set(
      String(Array.isArray(rawCapabilities) ? rawCapabilities.join(",") : rawCapabilities)
        .split(",")
        .map((value) => value.trim())
        .filter(Boolean)
    );
    const subscriber = {
      res,
      lastSeq: currentSeq,
      sessionID: url.searchParams.get("sessionID"),
      normalizedDirectory: normalizeDirectory(url.searchParams.get("directory")),
      capabilities,
      sentTaskIds: new Set()
    };
    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    });
    res.write("retry: 1000\n\n");
    if (since < currentSeq) {
      for (const event of events) {
        if (event.seq > since && event.seq <= currentSeq && event.type !== "session.create" && eventMatchesSubscriber(event, subscriber)) {
          if (event.taskId && tasks.has(event.taskId)) {
            deliverQueuedTaskToSubscriber(tasks.get(event.taskId), subscriber);
            continue;
          }
          subscriber.sentTaskIds.add(event.taskId ?? "");
          res.write(formatSseEvent({ id: event.seq, event: event.type, data: event }));
        }
      }
    }
    res.write(formatSseEvent({ event: "ready", data: { type: "ready", seq: currentSeq, createdAt: new Date().toISOString() } }));
    subscribers.add(subscriber);
    if (subscriber.normalizedDirectory && subscriber.capabilities.has(managementCapability)) {
      management.reconcile(subscriber.normalizedDirectory, undefined, true)
        .then((report) => {
          if (report.errors.length) logger.warn?.(`[event-service] reconcile could not verify: ${report.errors.map(e => e.task_id).join(", ")}`);
        })
        .catch((error) => logger.warn?.(`Session reconciliation unavailable: ${error?.message ?? String(error)}`));
    }
    for (const task of tasks.values()) deliverQueuedTaskToSubscriber(task, subscriber);
    logger.info?.(`[event-service] sse connected subscribers=${subscribers.size}`);
    const cleanup = () => {
      management.disconnect(subscriber);
      if (subscribers.delete(subscriber)) {
        logger.info?.(`[event-service] sse disconnected subscribers=${subscribers.size}`);
      }
    };
    req.on("close", cleanup);
    res.on("close", cleanup);
    res.on("error", cleanup);
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!isLoopbackAddress(req.socket.remoteAddress) || !isLoopbackHostHeader(req.headers.host)) {
        sendJson(res, 403, { error: "forbidden" });
        return;
      }
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, getHealth());
        return;
      }
      if (!hasAuthorization(req)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      if (req.method === "GET" && url.pathname === "/events") {
        handleSse(req, res, url);
        return;
      }
      if (req.method === "POST" && url.pathname === "/session-signal") {
        const input = await readJsonBody(req);
        if (!isPlainObject(input) || !SESSION_ID_PATTERN.test(input.sessionID) || !normalizeDirectory(input.project)) {
          throw new HttpError(400, "Invalid session signal");
        }
        try {
          const report = await management.reconcile(input.project, input.sessionID, input.idle === true);
          if (report.errors.length) logger.warn?.(`[event-service] session-signal reconcile errors: ${report.errors.map(e => e.task_id).join(", ")}`);
        } catch (error) {
          logger.warn?.(`[event-service] session-signal reconcile unavailable: ${error?.message ?? String(error)}`);
        }
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/management") {
        const input = await readJsonBody(req);
        if (!isPlainObject(input)) throw new HttpError(400, "Invalid request");
        const response = await management.execute(input);
        sendJson(res, 200, response);
        return;
      }
      if (req.method === "POST" && url.pathname.startsWith("/management/")) {
        const body = await readJsonBody(req);
        if (!isPlainObject(body)) throw new HttpError(400, "Invalid response");
        management.respond(url.pathname.slice(12), req.headers["x-delivery-token"], body);
        sendJson(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/publish") {
        const body = await readJsonBody(req);
        const event = publish(body);
        sendJson(res, 201, event);
        return;
      }
      if (req.method === "POST" && url.pathname === "/deliveries") {
        const body = await readJsonBody(req);
        const deliveryToken = typeof req.headers["x-delivery-token"] === "string" ? req.headers["x-delivery-token"].trim() : null;
        const delivery = registerDelivery(body, deliveryToken);
        sendJson(res, 201, delivery);
        return;
      }
      if (req.method === "GET" && url.pathname === "/deliveries") {
        sendJson(res, 200, getDeliveries(url.searchParams.get("eventId")));
        return;
      }
      if (req.method === "GET" && url.pathname === "/deliveries/wait") {
        const eventId = url.searchParams.get("eventId");
        if (!eventId) {
          sendJson(res, 400, { error: "eventId is required" });
          return;
        }
        const timeoutMs = Number.parseInt(url.searchParams.get("timeoutMs") ?? "30000", 10);
        const delivery = await waitForDelivery(eventId, Number.isFinite(timeoutMs) ? timeoutMs : 30000);
        sendJson(res, 200, { delivery, timedOut: delivery === null });
        return;
      }
      if (req.method === "POST" && url.pathname === "/session-requests") {
        const body = await readJsonBody(req);
        const { request, reused } = createSessionRequest(body);
        sendJson(res, reused ? 200 : 202, {
          requestId: request.id,
          status: request.status,
          eventId: request.eventId,
          seq: request.seq,
          reused,
          receipt: request.receipt,
          accessMode: request.accessMode ?? "normal",
          accessSource: request.accessSource ?? "default",
          chatSecurityLevel: request.chatSecurityLevel ?? null
        });
        return;
      }
      const sessionRequestRoute = /^\/session-requests\/([^/]+)$/.exec(url.pathname);
      if (sessionRequestRoute && req.method === "GET") {
        const request = getSessionRequest(decodeURIComponent(sessionRequestRoute[1]));
        const timeoutMs = Number.parseInt(url.searchParams.get("waitMs") ?? "0", 10);
        const waited = await waitForSessionCreate(request.id, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0);
        const current = waited.request ?? getSessionRequest(request.id);
        sendJson(res, 200, {
          requestId: current.id,
          status: current.status,
          settled: waited.settled,
          sessionID: current.sessionID ?? null,
          project: current.project,
          title: current.title,
          error: current.error ?? null,
          accessMode: current.accessMode ?? "normal",
          accessSource: current.accessSource ?? "default",
          chatSecurityLevel: current.chatSecurityLevel ?? null
        });
        return;
      }
      const sessionResultRoute = /^\/session-requests\/([^/]+)\/result$/.exec(url.pathname);
      if (sessionResultRoute && req.method === "POST") {
        const body = await readJsonBody(req);
        const deliveryToken = typeof req.headers["x-delivery-token"] === "string" ? req.headers["x-delivery-token"].trim() : null;
        const request = getSessionRequest(decodeURIComponent(sessionResultRoute[1]));
        if (!tokenEquals(request.receipt, deliveryToken)) {
          sendJson(res, 403, { error: "session request receipt mismatch" });
          return;
        }
        const { request: updated, duplicate } = submitSessionCreateResult(request.id, body);
        sendJson(res, duplicate ? 200 : 201, {
          requestId: updated.id,
          status: updated.status,
          sessionID: updated.sessionID ?? null,
          duplicate,
          accessMode: updated.accessMode ?? "normal",
          chatSecurityLevel: updated.chatSecurityLevel ?? null,
          route: updated.route ?? null
        });
        return;
      }
      if (req.method === "POST" && url.pathname === "/tasks") {
        const body = await readJsonBody(req);
        const { task, reused } = createTask(body);
        sendJson(res, reused ? 200 : 202, {
          taskId: task.id,
          status: task.status,
          eventId: task.eventId,
          seq: task.seq,
          model: task.model ?? null,
          accessMode: task.accessMode ?? null,
          chatSecurityLevel: task.chatSecurityLevel ?? null,
          reused,
          resultReceipt: task.resultReceipt ?? null
        });
        return;
      }
      const taskRoute = /^\/tasks\/([^/]+)$/.exec(url.pathname);
      if (taskRoute && req.method === "GET") {
        const taskId = decodeURIComponent(taskRoute[1]);
        const waitNotificationMs = Number.parseInt(url.searchParams.get("waitNotificationMs") ?? "0", 10);
        if (Number.isFinite(waitNotificationMs) && waitNotificationMs > 0) {
          await waitForNotification(taskId, waitNotificationMs);
        }
        const task = getTask(taskId);
        sendJson(res, 200, task);
        return;
      }
      const resultRoute = /^\/tasks\/([^/]+)\/result$/.exec(url.pathname);
      if (resultRoute && req.method === "POST") {
        const body = await readJsonBody(req);
        const receipt = typeof req.headers["x-task-receipt"] === "string" ? req.headers["x-task-receipt"].trim() : null;
        const { task, duplicate } = await submitResult(decodeURIComponent(resultRoute[1]), body, { receipt });
        sendJson(res, duplicate ? 200 : 201, {
          taskId: task.id,
          status: task.status,
          duplicate,
          deliveryStatus: task.wakeDeliveryStatus ?? task.deliveryStatus ?? null,
          ...notificationSnapshot(task)
        });
        return;
      }
      if (resultRoute && req.method === "GET") {
        const task = getTask(decodeURIComponent(resultRoute[1]));
        const timeoutMs = Number.parseInt(url.searchParams.get("waitMs") ?? "0", 10);
        const waited = await waitForResult(task.id, Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 0);
        const current = tasks.get(task.id);
        sendJson(res, 200, {
          taskId: current.id,
          status: current.status,
          settled: waited.settled,
          model: current.model ?? null,
          result: current.result ?? null,
          ...notificationSnapshot(current)
        });
        return;
      }
      const retryNotificationRoute = /^\/tasks\/([^/]+)\/retry-notification$/.exec(url.pathname);
      if (retryNotificationRoute && req.method === "POST") {
        const receipt = typeof req.headers["x-task-receipt"] === "string" ? req.headers["x-task-receipt"].trim() : null;
        const body = await readJsonBody(req).catch(() => ({}));
        const retried = await retryNotification(decodeURIComponent(retryNotificationRoute[1]), {
          receipt: receipt ?? (typeof body.receipt === "string" ? body.receipt : null)
        });
        sendJson(res, 200, {
          taskId: retried.task.id,
          status: retried.task.status,
          ...notificationSnapshot(retried.task),
          delivered: retried.delivered,
          queued: Boolean(retried.queued),
          deferred: Boolean(retried.deferred),
          uncertain: Boolean(retried.uncertain)
        });
        return;
      }
      sendJson(res, 404, { error: "not_found" });
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof Error ? error.message : String(error);
      if (status >= 500) logger.error?.(`[event-service] request failed: ${message}`);
      sendJson(res, status, { error: message });
    }
  });

  function startHeartbeat() {
    if (heartbeatMs <= 0 || heartbeatTimer) return;
    heartbeatTimer = setInterval(() => {
      for (const subscriber of [...subscribers]) {
        if (subscriber.res.writableEnded || subscriber.res.destroyed) {
          subscribers.delete(subscriber);
          continue;
        }
        try {
          subscriber.res.write(": ping\n\n");
        } catch {
          subscribers.delete(subscriber);
        }
      }
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function listen(portOverride = boundPort) {
    return new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      server.once("error", onError);
      server.listen(portOverride, host, () => {
        server.off("error", onError);
        listening = true;
        const address = server.address();
        boundPort = isPlainObject(address) && Number.isInteger(address.port) ? address.port : portOverride;
        startHeartbeat();
        const hostForUrl = host.includes(":") ? `[${host}]` : host;
        const url = `http://${hostForUrl}:${boundPort}`;
        logger.info?.(`[event-service] listening on ${url}`);
        resolve({ host, port: boundPort, url });
      });
    });
  }

  async function close() {
    closed = true;
    management.disconnect();
    codexAdapter?.close?.();
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    for (const waiters of deliveryWaiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve(null);
      }
    }
    deliveryWaiters.clear();
    for (const waiters of resultSubscribers.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve({ settled: false });
      }
    }
    resultSubscribers.clear();
    for (const waiters of notificationWaiters.values()) {
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.resolve({ settled: false });
      }
    }
    notificationWaiters.clear();
    for (const subscriber of [...subscribers]) {
      subscribers.delete(subscriber);
      try {
        subscriber.res.end();
        subscriber.res.destroy();
      } catch {
      }
    }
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
      const hostForUrl = host.includes(":") ? `[${host}]` : host;
      return `http://${hostForUrl}:${boundPort}`;
    },
    listen,
    close,
    publish,
    registerDelivery,
    waitForDelivery,
    getDeliveries,
    getHealth,
    createTask,
    getTask,
    submitResult,
    retryNotification,
    waitForNotification,
    createSessionRequest,
    getSessionRequest,
    submitSessionCreateResult,
    waitForSessionCreate,
    waitForResult,
    getToken: () => token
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
    console.log("Usage: node src/service/event-service.mjs [--port 47821] [--host 127.0.0.1] [--data-dir .agent-bridge] [--no-persist]");
    return;
  }
  const port = Number.parseInt(args.port ?? process.env.AGENT_BRIDGE_PORT ?? String(DEFAULT_PORT), 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error("Invalid port");
    process.exit(1);
  }
  const host = args.host ?? DEFAULT_HOST;
  if (host !== "127.0.0.1" && host !== "::1") {
    console.error("The event service only listens on loopback (127.0.0.1 or ::1)");
    process.exit(1);
  }
  const projectDir = args["project-dir"] ?? process.env.AGENT_BRIDGE_PROJECT_DIR ?? process.cwd();
  const dataDir = args["no-persist"] ? null : args["data-dir"] ? path.resolve(args["data-dir"]) : resolveServiceDataDir({ projectDir });
  const heartbeatMs = args["heartbeat-ms"] !== undefined ? Number.parseInt(args["heartbeat-ms"], 10) : 15000;
  const tokenFile = args["token-file"] ?? process.env.AGENT_BRIDGE_TOKEN_FILE ?? path.join(dataDir, "token");
  const { createCodexAdapter } = await import("../adapter/codex-adapter.mjs");
  const codexAdapter = createCodexAdapter({
    codexPath: process.env.AGENT_BRIDGE_CODEX_PATH,
    codexTarget: process.env.AGENT_BRIDGE_CODEX_TARGET
  });
  const service = createEventService({ host, port, dataDir, heartbeatMs, tokenFile, codexAdapter, projectDir });
  await service.listen(port);
  console.log(`Event service ready at ${service.url}`);
  console.log(`SSE stream: ${service.url}/events`);
  console.log(`Publish: POST ${service.url}/publish`);
  console.log(`Local token file: ${path.resolve(tokenFile)} (ignored by git)`);
  const shutdown = async () => {
    await service.close();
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
