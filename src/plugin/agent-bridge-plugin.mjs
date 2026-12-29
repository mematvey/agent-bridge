import { manage } from "./team.mjs";
import { managementCapability } from "../shared/management.mjs";
import http from "node:http";
import https from "node:https";
import { createSseParser } from "../shared/sse.mjs";
import { isLoopbackUrl, postJson } from "../shared/http.mjs";
import path from "node:path";
import { readLocalToken, resolveTokenFile } from "../shared/auth.mjs";
import { DEFAULT_EFFORT, isValidEffort, parseModel } from "../shared/task-contract.mjs";
import {
  SESSION_ACCESS_CAPABILITY,
  accessModeToChatSecurityLevel,
  isValidAccessMode
} from "../shared/session-access.mjs";

export const DEFAULT_SERVICE_URL = "http://127.0.0.1:47821";
const DEFAULT_RECONNECT_BASE_MS = 500;
const DEFAULT_RECONNECT_MAX_MS = 15000;
const MAX_SEEN_EVENTS = 2000;

function logInfo(logger, message) {
  try {
    logger?.info?.(message);
  } catch {
  }
}

function logWarn(logger, message) {
  try {
    logger?.warn?.(message);
  } catch {
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

export function normalizeDirectory(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  let normalized = value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) normalized = "/";
  const windowsStyle = /^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//");
  return process.platform === "win32" || windowsStyle ? normalized.toLowerCase() : normalized;
}

export function subscribeToEvents(options) {
  const { serviceUrl, onEvent, onStatus, logger = console, authToken = null, getToken = null, directory = null } = options;
  const capabilities = Array.isArray(options.capabilities)
    ? options.capabilities.filter((value) => typeof value === "string" && value.trim()).map((value) => value.trim())
    : typeof options.capabilities === "string" && options.capabilities.trim()
      ? options.capabilities.split(",").map((value) => value.trim()).filter(Boolean)
      : [];
  const baseMs = Number.isFinite(options.reconnectBaseMs) ? Math.max(10, options.reconnectBaseMs) : DEFAULT_RECONNECT_BASE_MS;
  const maxMs = Number.isFinite(options.reconnectMaxMs)
    ? Math.max(baseMs, options.reconnectMaxMs)
    : DEFAULT_RECONNECT_MAX_MS;
  const initialCursor = Number.isFinite(options.since) && options.since >= 0 ? options.since : null;

  let lastSeq = initialCursor ?? 0;
  let hasCursor = initialCursor !== null;
  let stopped = false;
  let activeRequest = null;
  let activeResponse = null;
  let activeParser = null;
  let reconnectTimer = null;
  let backoffMs = baseMs;

  function scheduleReconnect(reason) {
    if (stopped || reconnectTimer) return;

    const delay = backoffMs;
    backoffMs = Math.min(backoffMs * 2, maxMs);
    logWarn(logger, `[agent-bridge] SSE reconnect in ${delay} ms (${reason})`);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
    reconnectTimer.unref?.();
  }

  function finishConnection(reason, req, res, parser) {
    if (activeParser === parser) {
      try {
        parser?.end();
      } catch {
      }
      activeParser = null;
    }

    if (activeResponse === res) activeResponse = null;
    if (activeRequest === req) activeRequest = null;

    if (!stopped) {
      try {
        onStatus?.("disconnected");
      } catch {
      }
      scheduleReconnect(reason);
    }
  }

  function connect() {
    if (stopped) return;

    let target;

    try {
      target = new URL("/events", serviceUrl);
    } catch {
      scheduleReconnect("invalid service URL");
      return;
    }

    if (directory) target.searchParams.set("directory", directory);
    if (capabilities.length > 0) target.searchParams.set("capabilities", capabilities.join(","));
    if (hasCursor) target.searchParams.set("since", String(lastSeq));

    const transport = target.protocol === "https:" ? https : http;
    const headers = {
      Accept: "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive"
    };
    const token = authToken ?? getToken?.() ?? null;
    if (token) headers.Authorization = `Bearer ${token}`;
    if (hasCursor) headers["Last-Event-ID"] = String(lastSeq);

    let req;

    try {
      req = transport.request(target, { method: "GET", headers, agent: false });
    } catch (error) {
      scheduleReconnect(errorMessage(error));
      return;
    }

    activeRequest = req;
    req.on("response", (res) => {
      activeResponse = res;

      if (res.statusCode !== 200) {
        logWarn(logger, `[agent-bridge] SSE endpoint returned HTTP ${res.statusCode}`);
        res.resume();
        if (activeResponse === res) activeResponse = null;
        if (activeRequest === req) activeRequest = null;
        scheduleReconnect(`http ${res.statusCode}`);
        return;
      }

      backoffMs = baseMs;
      logInfo(logger, `[agent-bridge] SSE connected to ${serviceUrl}`);

      try {
        onStatus?.("connected");
      } catch {
      }

      res.setEncoding("utf8");
      const parser = createSseParser((message) => {
        let payload;

        try {
          payload = JSON.parse(message.data);
        } catch {
          logWarn(logger, "[agent-bridge] SSE frame is not valid JSON");
          return;
        }

        if (payload && typeof payload === "object" && Number.isFinite(payload.seq) && payload.seq > lastSeq) {
          lastSeq = payload.seq;
          hasCursor = true;
        }

        try {
          Promise.resolve(onEvent?.(payload, message)).catch((error) => {
            logWarn(logger, `[agent-bridge] event handler failed: ${errorMessage(error)}`);
          });
        } catch (error) {
          logWarn(logger, `[agent-bridge] event handler failed: ${errorMessage(error)}`);
        }
      });
      activeParser = parser;
      res.on("data", (chunk) => {
        try {
          parser.push(chunk);
        } catch (error) {
          logWarn(logger, `[agent-bridge] SSE parse failed: ${errorMessage(error)}`);
        }
      });
      res.on("end", () => finishConnection("stream ended", req, res, parser));
      res.on("close", () => finishConnection("connection closed", req, res, parser));
      res.on("error", (error) => finishConnection(errorMessage(error), req, res, parser));
    });
    req.on("error", (error) => {
      if (activeRequest === req) activeRequest = null;

      if (!stopped) scheduleReconnect(errorMessage(error));
    });
    req.end();
  }

  function stop() {
    if (stopped) return;

    stopped = true;

    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    try {
      activeParser?.end();
    } catch {
    }
    activeParser = null;

    try {
      activeResponse?.destroy();
    } catch {
    }
    activeResponse = null;

    try {
      activeRequest?.destroy();
    } catch {
    }
    activeRequest = null;

    try {
      onStatus?.("stopped");
    } catch {
    }
  }

  connect();
  return {
    stop,
    getLastSeq: () => lastSeq,
    isConnected: () => activeResponse !== null
  };
}

export async function deliverEvent(client, event, { serviceUrl, logger = console, authToken = null, getToken = null, model = null, variant = null } = {}) {
  const startedAt = Date.now();
  const effectiveVariant = isValidEffort(event?.effort) ? event.effort : variant;
  let effectiveModel = model;

  if (event?.model !== undefined && event?.model !== null) {
    const parsedEventModel = parseModel(event.model);

    if (parsedEventModel) {
      effectiveModel = parsedEventModel;
    } else {
      logWarn(logger, `[agent-bridge] ignoring invalid event model: ${String(event.model).slice(0, 120)}`);
    }
  }

  // MultiTool's MoA is a team mode, not a standalone inference model. Its
  // prompt API requires ultraMode to select the coordinator and consultant.
  const ultraMode = effectiveModel?.providerID === "gigachat" && effectiveModel.modelID === "GigaChat-4-MoA";
  const record = {
    eventId: event.id ?? null,
    sessionID: event.sessionID,
    status: "delivered"
  };

  if (event.correlationId) record.correlationId = event.correlationId;
  if (event.meta?.taskId) record.taskId = event.meta.taskId;

  try {
    const result = await client.session.promptAsync({
      path: { id: event.sessionID },
      body: {
        ...(event.messageID && { messageID: event.messageID }),
        parts: [{ type: "text", text: event.text }],
        ...(effectiveModel ? { model: effectiveModel } : {}),
        ...(ultraMode ? { ultraMode: true } : {}),
        ...(effectiveVariant ? { variant: effectiveVariant } : {})
      },
      throwOnError: true
    });

    if (result && result.error) {
      throw new Error(result.error?.message ?? JSON.stringify(result.error));
    }

    if (Number.isInteger(result?.response?.status)) record.responseStatus = result.response.status;
  } catch (error) {
    record.status = "failed";
    record.detail = errorMessage(error).slice(0, 4000);
  }

  record.durationMs = Date.now() - startedAt;

  if (serviceUrl && event.id) {
    try {
      const token = authToken ?? getToken?.() ?? null;
      const headers = token ? { Authorization: `Bearer ${token}` } : {};

      if (event.deliveryToken) {
        headers["X-Delivery-Token"] = event.deliveryToken;
      }

      await postJson(new URL("/deliveries", serviceUrl), record, { timeoutMs: 5000, headers });
    } catch (error) {
      logWarn(logger, `[agent-bridge] could not register delivery for ${event.id}: ${errorMessage(error)}`);
    }
  }

  if (record.status === "delivered") {
    logInfo(logger, `[agent-bridge] wake delivered: session=${event.sessionID} event=${event.id} status=${record.responseStatus ?? "n/a"}`);
  } else {
    logWarn(logger, `[agent-bridge] wake failed: session=${event.sessionID} event=${event.id}: ${record.detail}`);
  }

  return record;
}

function resolveEventAccess(event) {
  if (event.accessMode !== undefined) {
    if (!isValidAccessMode(event.accessMode)) {
      return { error: `unsupported accessMode: ${String(event.accessMode).slice(0, 120)}` };
    }

    const chatSecurityLevel = accessModeToChatSecurityLevel(event.accessMode);
    if (event.chatSecurityLevel !== undefined && event.chatSecurityLevel !== chatSecurityLevel) {
      return {
        error: `accessMode=${event.accessMode} conflicts with chatSecurityLevel=${String(event.chatSecurityLevel).slice(0, 120)}`
      };
    }

    return { mode: event.accessMode, chatSecurityLevel };
  }

  if (event.chatSecurityLevel !== undefined) {
    if (event.chatSecurityLevel !== "permissive") {
      return { error: `unsupported chatSecurityLevel: ${String(event.chatSecurityLevel).slice(0, 120)}` };
    }

    return { mode: "allow-all", chatSecurityLevel: "permissive" };
  }

  return { mode: "normal", chatSecurityLevel: undefined };
}

export function createSessionCreateHandler({ client, directory, serviceUrl, logger = console, authToken = null, getToken = null }) {
  const normalizedDirectory = normalizeDirectory(directory);
  const seen = new Set();

  function remember(key) {
    seen.add(key);

    if (seen.size > MAX_SEEN_EVENTS) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
  }

  async function handleEvent(event) {
    if (!event || typeof event !== "object") return;
    if (event.type !== "session.create") return;

    if (!event.directory || !normalizedDirectory || normalizeDirectory(event.directory) !== normalizedDirectory) {
      logInfo(logger, `[agent-bridge] ignoring session.create ${event.id ?? event.seq} for another directory`);
      return;
    }

    const key = typeof event.id === "string" && event.id ? event.id : `seq:${event.seq}`;
    if (seen.has(key)) return;

    remember(key);

    const requestId = event.sessionRequestId ?? event.correlationId ?? null;

    if (!requestId) {
      logWarn(logger, "[agent-bridge] ignoring session.create without requestId");
      return;
    }

    const startedAt = Date.now();
    let result;
    const access = resolveEventAccess(event);

    if (access.error) {
      result = { status: "failed", detail: access.error.slice(0, 4000) };
    } else if (!client?.session || typeof client.session.create !== "function") {
      result = { status: "failed", detail: "unsupported SDK: client.session.create is not available" };
    } else {
      try {
        const title = typeof event.title === "string" && event.title.trim() ? event.title.trim() : "New chat";
        const body = { title };
        if (access.chatSecurityLevel) body.chatSecurityLevel = access.chatSecurityLevel;
        const response = await client.session.create({
          body,
          query: { directory: event.directory },
          throwOnError: true
        });

        if (response && response.error) {
          throw new Error(response.error?.message ?? JSON.stringify(response.error));
        }

        const payload = response?.data ?? response;
        const sessionID = payload?.id ?? payload?.sessionID ?? null;

        if (typeof sessionID !== "string" || !/^ses_[A-Za-z0-9_-]+$/.test(sessionID)) {
          throw new Error("SDK session.create returned no valid session id");
        }

        if (access.chatSecurityLevel && payload?.chatSecurityLevel !== access.chatSecurityLevel) {
          throw new Error(
            `MultiTool SDK session.create did not apply chatSecurityLevel=${access.chatSecurityLevel} (reported: ${
              payload?.chatSecurityLevel ?? "none"
            }); refusing to treat the session as allow-all`
          );
        }

        result = {
          status: "created",
          sessionID,
          title,
          accessMode: access.mode,
          ...(access.chatSecurityLevel ? { chatSecurityLevel: access.chatSecurityLevel } : {}),
          ...(Number.isInteger(response?.response?.status) ? { responseStatus: response.response.status } : {})
        };
      } catch (error) {
        result = { status: "failed", detail: errorMessage(error).slice(0, 4000) };
      }
    }

    result.durationMs = Date.now() - startedAt;

    try {
      const token = authToken ?? getToken?.() ?? null;
      const headers = token ? { Authorization: `Bearer ${token}` } : {};
      if (event.deliveryToken) headers["X-Delivery-Token"] = event.deliveryToken;

      await postJson(new URL(`/session-requests/${encodeURIComponent(requestId)}/result`, serviceUrl), result, {
        timeoutMs: 5000,
        headers
      });
    } catch (error) {
      logWarn(logger, `[agent-bridge] could not register session.create result for ${requestId}: ${errorMessage(error)}`);
    }

    if (result.status === "created") {
      logInfo(logger, `[agent-bridge] session.create ${requestId} -> ${result.sessionID}`);
    } else {
      logWarn(logger, `[agent-bridge] session.create ${requestId} failed: ${result.detail}`);
    }

    return result;
  }

  return { handleEvent, seenCount: () => seen.size };
}

export function createWakeHandler({ client, directory, serviceUrl, logger = console, authToken = null, getToken = null, model = null, variant = null }) {
  const normalizedDirectory = normalizeDirectory(directory);
  const seen = new Set();

  function remember(key) {
    seen.add(key);

    if (seen.size > MAX_SEEN_EVENTS) {
      const oldest = seen.values().next().value;
      seen.delete(oldest);
    }
  }

  async function handleEvent(event) {
    if (!event || typeof event !== "object") return;
    if (event.type !== "wake") return;

    if (typeof event.sessionID !== "string" || !event.sessionID || typeof event.text !== "string" || !event.text.trim()) {
      logWarn(logger, "[agent-bridge] ignoring malformed wake event");
      return;
    }

    if (event.directory && normalizedDirectory) {
      const eventDirectory = normalizeDirectory(event.directory);

      if (eventDirectory && eventDirectory !== normalizedDirectory) {
        logInfo(logger, `[agent-bridge] ignoring event ${event.id ?? event.seq} for another directory`);
        return;
      }
    }

    const key = typeof event.id === "string" && event.id ? event.id : `seq:${event.seq}`;
    if (seen.has(key)) return;

    remember(key);

    await deliverEvent(client, event, { serviceUrl, logger, authToken, getToken, model, variant });
  }

  return { handleEvent, seenCount: () => seen.size };
}

export function createAgentBridge(input, options = {}, deps = {}) {
  const logger = deps.logger ?? options.logger ?? console;
  const serviceUrl = options.serviceUrl ?? process.env.AGENT_BRIDGE_URL ?? DEFAULT_SERVICE_URL;
  const projectDir = input?.worktree ?? input?.directory ?? null;
  const explicitTokenFile = typeof options.tokenFile === "string" && options.tokenFile.trim() ? path.resolve(options.tokenFile.trim()) : null;
  const explicitToken = options.token ?? process.env.AGENT_BRIDGE_TOKEN ?? null;
  const getToken = () => {
    if (explicitToken) return explicitToken;

    try {
      const tokenFile = explicitTokenFile ?? (projectDir ? resolveTokenFile({ projectDir }) : null);
      if (!tokenFile) return null;

      return readLocalToken({ tokenFile, token: null });
    } catch {
      return null;
    }
  };
  const authToken = explicitToken;
  const disabled = { hooks: {}, stop() {}, getLastSeq: () => 0, isConnected: () => false };

  if (!input || !input.client || !input.client.session || typeof input.client.session.promptAsync !== "function") {
    logWarn(logger, "[agent-bridge] plugin context has no client.session.promptAsync; plugin disabled");
    return disabled;
  }

  if (!isLoopbackUrl(serviceUrl)) {
    logWarn(logger, `[agent-bridge] refusing non-loopback serviceUrl: ${serviceUrl}`);
    return disabled;
  }

  const model = typeof options.model?.providerID === "string" && typeof options.model?.modelID === "string"
    ? { providerID: options.model.providerID, modelID: options.model.modelID }
    : null;
  const configuredVariant = typeof options.variant === "string" && options.variant.trim() ? options.variant.trim() : null;
  const variant = configuredVariant ?? (model ? DEFAULT_EFFORT : null);
  const handler = createWakeHandler({ client: input.client, directory: input.directory, serviceUrl, logger, authToken, getToken, model, variant });
  const sessionHandler = createSessionCreateHandler({ client: input.client, directory: input.directory, serviceUrl, logger, authToken, getToken });
  const waiting = new Map();
  const requests = new Map();
  let actions = Promise.resolve();
  async function handleManagement(event) {
    if (normalizeDirectory(event.directory) !== normalizeDirectory(input.directory) ||
        requests.has(event.id) || Date.now() >= event.expires) return;
    requests.set(event.id, event.expires);
    for (const [id, expires] of requests) if (expires < Date.now()) requests.delete(id);
    const headers = { Authorization: "Bearer " + getToken(), "X-Delivery-Token": event.deliveryToken };
    const respond = body => postJson(new URL("/management/" + event.id, serviceUrl), body, { headers, timeoutMs: 5000 });
    await respond({ claim: true });
    if (Date.now() >= event.expires) return;
    let result;
    try {
      result = await manage(input.client, input.directory, { ...event.request, expires: event.expires }, waiting);
    } catch (error) {
      return respond({ error: error.message === "No pending question" || error.message?.startsWith("Unsupported SDK") ? error.message :
        "MultiTool operation failed or session missing. Check project, SDK and current state before retrying." });
    }
    // A verified reply removes the question at the SDK level; drop the
    // optimistic waiting hint so the session is not reported as waiting on
    // the answered question. The host's question.replied hook stays idempotent.
    if (result?.replied === true && typeof result.sessionID === "string" && result.sessionID) {
      waiting.delete(result.sessionID);
    }
    await respond({ result });
  }
  const subscription = subscribeToEvents({
    serviceUrl,
    authToken,
    getToken,
    capabilities: [SESSION_ACCESS_CAPABILITY, managementCapability],
    directory: input.directory ?? input.worktree ?? null,
    onEvent: (payload, message) => {
      if (payload?.type === "session.manage") {
        actions = actions.catch(() => {}).then(() => handleManagement(payload));
        return actions;
      }
      if (payload?.type === "session.create") return sessionHandler.handleEvent(payload);

      return handler.handleEvent(payload, message);
    },
    onStatus: (status) => {
      if (status === "connected") {
        logInfo(logger, `[agent-bridge] subscribed to events at ${serviceUrl} (${input.directory ?? "unknown directory"})`);
      }
    },
    logger,
    reconnectBaseMs: options.reconnectBaseMs,
    reconnectMaxMs: options.reconnectMaxMs
  });

  function stop() {
    subscription.stop();
  }

  const hooks = {
    event(payload) {
      const type = payload?.event?.type;
      const properties = payload?.event?.properties;
      const id = properties?.sessionID;
      if (id && ["permission.asked", "question.asked"].includes(type)) {
        waiting.set(id, type.split(".")[0]);
      }
      if (id && ["permission.replied", "question.replied", "question.rejected", "session.deleted"].includes(type)) {
        waiting.delete(id);
      }

      if (id && ["session.idle", "permission.asked", "question.asked", "permission.replied", "question.replied", "question.rejected"].includes(type)
          && subscription.isConnected()) {
        postJson(new URL("/session-signal", serviceUrl), { project: input.directory, sessionID: id, idle: type === "session.idle" }, {
          headers: { Authorization: "Bearer " + getToken() }, timeoutMs: 15000
        }).catch(() => logWarn(logger, "[agent-bridge] Could not reconcile waiting state"));
      }
      if (type === "server.instance.disposed" || type === "global.disposed") stop();
    }
  };

  return {
    hooks,
    stop,
    getLastSeq: subscription.getLastSeq,
    isConnected: subscription.isConnected
  };
}

export default {
  id: "agent-bridge",
  server: async (input, options = {}) => createAgentBridge(input, options).hooks
};
