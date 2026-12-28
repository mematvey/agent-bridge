import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSseParser } from "../src/shared/sse.mjs";
import { createManagement } from "../src/service/management.mjs";
import { managementCapability } from "../src/shared/management.mjs";
import { sameDirectory } from "../src/shared/state.mjs";

const ISOLATED_ENV_DIR = mkdtempSync(path.join(os.tmpdir(), "agent-bridge-test-env-"));
process.env.AGENT_BRIDGE_LOCALAPPDATA = ISOLATED_ENV_DIR;

for (const name of [
  "AGENT_BRIDGE_STATE_DIR",
  "AGENT_BRIDGE_DATA_DIR",
  "AGENT_BRIDGE_PAPERCLIP_DATA_DIR",
  "AGENT_BRIDGE_TOKEN_FILE",
  "AGENT_BRIDGE_URL",
  "AGENT_BRIDGE_TOKEN",
  "AGENT_BRIDGE_PROJECT_DIR",
  "AGENT_BRIDGE_PORT",
  "AGENT_BRIDGE_PAPERCLIP_PORT",
  "PAPERCLIP_COMPANY_ID",
  "PAPERCLIP_AGENT_ID",
  "PAPERCLIP_PROJECT_ID",
  "PAPERCLIP_API_KEY",
  "PAPERCLIP_API_URL",
  "AGENT_BRIDGE_PAPERCLIP_WEBHOOK_TOKEN",
  "AGENT_BRIDGE_SESSION_ID",
  "AGENT_BRIDGE_CODEX_CLI",
  "AGENT_BRIDGE_CODEX_CLI_PATH",
  "AGENT_BRIDGE_DESKTOP_MATCH_ROOT",
  "AGENT_BRIDGE_WATCH_SCAN_MS",
  "AGENT_BRIDGE_WATCH_SNAPSHOT_MS",
  "CODEX_THREAD_ID"
]) {
  delete process.env[name];
}

process.env.AGENT_BRIDGE_DESKTOP_WATCH = "0";
process.env.CODEX_HOME = path.join(ISOLATED_ENV_DIR, "codex-home");
process.env.AGENT_BRIDGE_CODEX_CLI = path.join(
  ISOLATED_ENV_DIR,
  "missing-codex-cli",
  "node_modules",
  ".bin",
  "codex.cmd"
);

export const silentLogger = {
  info() {},
  warn() {},
  error() {}
};

export function createTempDir(prefix = "agent-bridge-test-") {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function removeDir(dir) {
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(predicate, { timeout = 4000, interval = 10 } = {}) {
  const startedAt = Date.now();
  let lastError;

  while (Date.now() - startedAt < timeout) {
    try {
      const value = await predicate();
      if (value) return value;
    } catch (error) {
      lastError = error;
    }

    await sleep(interval);
  }

  throw new Error(`waitFor timed out after ${timeout} ms${lastError ? `: ${lastError.message}` : ""}`);
}

export const TEST_TOKEN = "test-local-token-0123456789abcdef";

export function authHeaders(token = TEST_TOKEN) {
  return { Authorization: `Bearer ${token}` };
}

export function rawRequest(target, options = {}) {
  const url = target instanceof URL ? target : new URL(String(target));

  return new Promise((resolve, reject) => {
    const method = options.method ?? "GET";
    const body =
      options.body === undefined
        ? undefined
        : Buffer.from(typeof options.body === "string" ? options.body : JSON.stringify(options.body), "utf8");

    const headers = {
      ...(body ? { "Content-Type": "application/json", "Content-Length": body.length } : {}),
      ...(options.auth === false ? {} : authHeaders()),
      ...(options.headers ?? {})
    };

    const req = http.request(url, { method, headers, agent: false }, (res) => {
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

        resolve({ status: res.statusCode, headers: res.headers, text, json });
      });
    });

    req.on("error", reject);

    if (body) req.write(body);
    req.end();
  });
}

export function openSse(target, options = {}) {
  const url = target instanceof URL ? target : new URL(String(target));
  const messages = [];
  const waiters = new Set();
  let closed = false;
  let response = null;

  const parser = createSseParser((message) => {
    let payload = null;

    try {
      payload = JSON.parse(message.data);
    } catch {
      payload = null;
    }

    const entry = { message, payload };
    messages.push(entry);

    for (const waiter of [...waiters]) {
      if (waiter.predicate(entry)) {
        waiters.delete(waiter);
        clearTimeout(waiter.timer);
        waiter.resolve(entry);
      }
    }
  });

  const req = http.request(url, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      ...(options.auth === false ? {} : authHeaders()),
      ...(options.headers ?? {})
    },
    agent: false
  });

  const connected = new Promise((resolve, reject) => {
    req.on("error", reject);
    req.on("response", (res) => {
      response = res;

      if (res.statusCode !== 200) {
        res.resume();
        reject(new Error(`SSE HTTP ${res.statusCode}`));
        return;
      }

      res.setEncoding("utf8");
      res.on("data", (chunk) => parser.push(chunk));
      res.on("end", () => parser.end());
      res.on("close", () => {
        closed = true;
      });

      resolve(res);
    });
  });

  connected.catch(() => {});
  req.end();

  function waitForEvent(predicate, timeout = 3000) {
    const existing = messages.find(predicate);
    if (existing) return Promise.resolve(existing);

    return new Promise((resolve, reject) => {
      const waiter = {
        predicate,
        resolve,
        reject,
        timer: null
      };

      waiter.timer = setTimeout(() => {
        waiters.delete(waiter);
        reject(new Error("waitForEvent timed out"));
      }, timeout);

      waiters.add(waiter);
    });
  }

  function close() {
    closed = true;

    try {
      response?.destroy();
    } catch {
    }

    try {
      req.destroy();
    } catch {
    }

    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error("SSE closed"));
    }

    waiters.clear();
  }

  return {
    connected,
    messages,
    waitForEvent,
    close,
    isClosed: () => closed
  };
}

// --- Mock SDK client for team.mjs manage() (management scenarios) ---
// Sessions are plain objects: { id, title, parentID, directory, time: { created, updated, archived } }.
// `children` maps parent id -> array of child sessions (or ids). `statuses` maps id -> { type, runID } | undefined.
// `messages` maps id -> array of message items: { info: { id, role, parentID, time: { created, completed }, modelID, model, tokens, parts } }.
// `pendingLists` maps permission/question -> { asks: [{ sessionID, id }] } or { error: Error }.
export function createManageClient({
  directory = "/proj/a",
  sessions = [],
  children = {},
  statuses = {},
  messages = {},
  pendingLists = {},
  updateMode = "apply",
  abortRemovesStatus = false
} = {}) {
  const store = new Map(sessions.map((session) => [session.id, { ...session, time: { ...(session.time ?? {}) } }]));
  const deleted = new Set();
  const calls = { get: [], list: [], children: [], messages: [], status: [], abort: [], delete: [], update: [], asks: [] };

  const session = {
    get: async (options) => {
      const id = options?.path?.id;
      calls.get.push(id);
      if (deleted.has(id)) return { data: null, response: { status: 404 } };
      const item = store.get(id);
      if (!item) return { data: null, response: { status: 404 } };
      return { data: item, response: { status: 200 } };
    },
    list: async () => {
      calls.list.push("list");
      return { data: [...store.values()].filter((s) => !deleted.has(s.id)), response: { status: 200 } };
    },
    children: async (options) => {
      const id = options?.path?.id;
      calls.children.push(id);
      if (deleted.has(id) || !store.has(id)) return { data: null, response: { status: 404 } };
      const kids = (children[id] ?? []).map((child) => store.get(child?.id ?? child) ?? child)
        .filter(child => child && !deleted.has(child.id));
      return { data: kids, response: { status: 200 } };
    },
    messages: async (options) => {
      const id = options?.path?.id;
      calls.messages.push(id);
      if (deleted.has(id) || !store.has(id)) return { data: null, response: { status: 404 } };
      return { data: (messages[id] ?? []).map((item) => structuredClone(item)), response: { status: 200 } };
    },
    status: async () => {
      calls.status.push("status");
      const map = {};
      for (const [id, value] of Object.entries(statuses)) {
        if (value) map[id] = structuredClone(value);
      }
      return { data: map, response: { status: 200 } };
    },
    abort: async (options) => {
      const id = options?.path?.id;
      calls.abort.push(id);
      if (deleted.has(id) || !store.has(id)) return { data: null, response: { status: 404 } };
      if (abortRemovesStatus) delete statuses[id];
      return { data: true, response: { status: 200 } };
    },
    delete: async (options) => {
      const id = options?.path?.id;
      calls.delete.push(id);
      if (deleted.has(id) || !store.has(id)) return { data: null, response: { status: 404 } };
      deleted.add(id);
      return { data: true, response: { status: 200 } };
    },
    update: async (options) => {
      const id = options?.path?.id;
      calls.update.push({ id, body: structuredClone(options?.body ?? {}) });
      if (deleted.has(id)) return { data: null, response: { status: 404 } };
      const item = store.get(id);
      if (!item) return { data: null, response: { status: 404 } };
      if (updateMode === "apply" && options?.body?.time) {
        if (Object.prototype.hasOwnProperty.call(options.body.time, "archived")) {
          item.time.archived = options.body.time.archived;
        }
      }
      return { data: item, response: { status: 200 } };
    }
  };

  const client = {
    session,
    permission: {
      list: async () => {
        calls.asks.push("permission");
        const p = pendingLists.permission;
        if (p?.error) throw p.error;
        return { data: p?.asks ?? [], response: { status: 200 } };
      }
    },
    question: {
      list: async () => {
        calls.asks.push("question");
        const q = pendingLists.question;
        if (q?.error) throw q.error;
        return { data: q?.asks ?? [], response: { status: 200 } };
      }
    }
  };

  return { client, calls, store, deleted, statuses };
}

export function userMsg(id, { created = 1000, model = "deepseek/deepseek-v4.1-flash" } = {}) {
  return { info: { id, role: "user", time: { created }, model: { modelID: model } } };
}

export function assistantMsg(id, { parentID, created = 1100, completed = 1200, model = "deepseek/deepseek-v4.1-flash", tokens = { input: 10, output: 5, reasoning: 1, cache: { read: 2, write: 3 } }, parts = [] } = {}) {
  // Shape matches team.mjs: item = { info: { id, role, parentID, time, modelID, tokens }, parts: [...] }
  return { info: { id, role: "assistant", parentID, time: { created, completed }, modelID: model, tokens }, parts };
}

// --- Mock management service (management.mjs createManagement) ---
// Uses a real stateDir for routes; exposes spies for send/notify/append/settle.
export function createManagementHarness({ stateDir } = {}) {
  const dir = stateDir ?? createTempDir("agent-bridge-mgmt-");
  const tasks = new Map();
  const sent = [];
  const notifyCalls = [];
  const appendCalls = [];
  const settleCalls = [];
  const plugins = [];

  const management = createManagement({
    tasks,
    getTask: (id) => tasks.get(id) ?? null,
    append: (task) => { appendCalls.push({ ...task }); },
    connected: (project) => plugins.filter((plugin) => sameDirectory(plugin.project, project)),
    send: (subscriber, event) => { subscriber.sent.push(event); sent.push(event); },
    stateDir: dir,
    fail: (message) => Object.assign(new Error(message), { status: 409 }),
    notify: (task, block) => { notifyCalls.push({ taskId: task.id, block: { ...block } }); },
    settle: (task) => { settleCalls.push(task.id); }
  });

  function addPlugin(project, { withManagement = true } = {}) {
    const subscriber = {
      sessionID: null,
      capabilities: new Set(withManagement ? [managementCapability] : []),
      project,
      sent: []
    };
    plugins.push(subscriber);
    return subscriber;
  }

  function respondClaimed(event, result) {
    management.respond(event.id, event.deliveryToken, { claim: true });
    management.respond(event.id, event.deliveryToken, result === undefined ? { result: {} } : { result });
  }

  function cleanup() {
    try { management.disconnect(); } catch { /* ignore */ }
    if (!stateDir) removeDir(dir);
  }

  return { management, tasks, sent, notifyCalls, appendCalls, settleCalls, plugins, addPlugin, respondClaimed, cleanup, stateDir: dir };
}
