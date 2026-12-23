import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createSseParser } from "../src/shared/sse.mjs";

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
