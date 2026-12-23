import http from "node:http";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { tokenEquals, bearerTokenFromHeader } from "../shared/auth.mjs";
import { isLoopbackHostHeader } from "../shared/http.mjs";

export const CONTROL_FILE_NAME = "supervisor.control.json";
export const LOCK_FILE_NAME = "supervisor.lock";

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function controlFilePath(stateDir) {
  return path.join(path.resolve(stateDir), CONTROL_FILE_NAME);
}

export function lockFilePath(stateDir) {
  return path.join(path.resolve(stateDir), LOCK_FILE_NAME);
}

function readJsonFile(file) {
  if (!existsSync(file)) return null;
  try {
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function writeJsonAtomic(file, value) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
  renameSync(temp, file);
  return file;
}

export function readControlFile(stateDir) {
  const value = readJsonFile(controlFilePath(stateDir));
  if (!value || !Number.isInteger(value.pid) || !Number.isInteger(value.port) || typeof value.token !== "string") return null;
  return value;
}

export function writeControlFile(stateDir, record) {
  return writeJsonAtomic(controlFilePath(stateDir), record);
}

export function removeControlFile(stateDir) {
  try {
    unlinkSync(controlFilePath(stateDir));
  } catch {
  }
}

export function readLockFile(stateDir) {
  return readJsonFile(lockFilePath(stateDir));
}

export function removeLockFile(stateDir) {
  try {
    unlinkSync(lockFilePath(stateDir));
  } catch {
  }
}

export function controlRequest(record, method, pathname, body = null, timeoutMs = 2000) {
  return new Promise((resolve, reject) => {
    const payload = body === null || body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = { Accept: "application/json", Authorization: `Bearer ${record.token}` };
    if (payload) {
      headers["Content-Type"] = "application/json";
      headers["Content-Length"] = payload.length;
    }

    const req = http.request(
      { host: "127.0.0.1", port: record.port, path: pathname, method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = null;
          }

          if (res.statusCode >= 200 && res.statusCode < 300) {
            resolve({ status: res.statusCode, json });
            return;
          }

          const error = new Error(json?.error ?? `control HTTP ${res.statusCode}`);
          error.status = res.statusCode;
          reject(error);
        });
      }
    );
    req.setTimeout(timeoutMs, () => req.destroy(new Error("control request timeout")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function handshakeSupervisor(stateDir, options = {}) {
  const record = readControlFile(stateDir);
  if (!record) return { ok: false, reason: "no-control-file" };

  try {
    const response = await controlRequest(record, "GET", "/handshake", null, options.timeoutMs ?? 1500);
    const json = response.json;
    if (!json || json.ok !== true || json.pid !== record.pid || json.instanceId !== record.instanceId) {
      return { ok: false, reason: "handshake-mismatch", record };
    }

    return { ok: true, record, pid: record.pid, instanceId: record.instanceId, port: record.port };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error), record };
  }
}

export async function acquireSupervisorLock(stateDir, record, options = {}) {
  const file = lockFilePath(stateDir);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const payload = `${JSON.stringify({ ...record, createdAt: new Date().toISOString() }, null, 2)}\n`;
  const tryCreate = () => {
    try {
      writeFileSync(file, payload, { encoding: "utf8", mode: 0o600, flag: "wx" });
      return true;
    } catch (error) {
      if (error?.code === "EEXIST") return false;
      throw error;
    }
  };
  if (tryCreate()) return { acquired: true, file, staleRemoved: false };

  const existing = readLockFile(stateDir) ?? {};
  const existingPid = Number.isInteger(existing.pid) ? existing.pid : null;
  const alive = options.isAlive ?? ((pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;

    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return error?.code === "EPERM";
    }
  });
  if (existingPid && alive(existingPid)) {
    let handshake = { ok: false };
    const deadline = Date.now() + (options.handshakeWaitMs ?? 1500);
    while (Date.now() < deadline) {
      handshake = await handshakeSupervisor(stateDir, { timeoutMs: 400 });
      if (handshake.ok && handshake.pid === existingPid) {
        return { acquired: false, reason: "already-running", pid: existingPid, file };
      }

      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    return { acquired: false, reason: "lock-unverified", pid: existingPid, file };
  }

  removeLockFile(stateDir);
  removeControlFile(stateDir);
  if (!tryCreate()) return { acquired: false, reason: "lock-race", file };

  return { acquired: true, file, staleRemoved: true };
}

export function createControlServer(options) {
  const stateDir = path.resolve(options.stateDir);
  const instanceId = options.instanceId;
  const token = options.token;
  const onStop = options.onStop ?? (() => {});
  if (typeof instanceId !== "string" || !instanceId || typeof token !== "string" || !token) {
    throw new Error("control server requires instanceId and token");
  }
  const onDaemonStart = options.onDaemonStart ?? null;
  const onDaemonStop = options.onDaemonStop ?? null;
  const onDaemonRecover = options.onDaemonRecover ?? null;
  const getDaemonStatus = options.getDaemonStatus ?? null;

  let listening = false;
  let boundPort = null;
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => {
      if (res.writableEnded || res.destroyed) return;

      const payload = JSON.stringify(body);
      res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": Buffer.byteLength(payload),
        "Cache-Control": "no-store"
      });
      res.end(payload);
    };
    const readJsonBody = async () => {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 16 * 1024) {
          const error = new Error("body too large");
          error.status = 413;
          throw error;
        }

        chunks.push(chunk);
      }

      try {
        return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
      } catch {
        const error = new Error("invalid JSON body");
        error.status = 400;
        throw error;
      }
    };
    try {
      const remote = req.socket.remoteAddress;
      const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (!loopback || !isLoopbackHostHeader(req.headers.host)) {
        send(403, { error: "forbidden" });
        return;
      }

      const bearer = bearerTokenFromHeader(req.headers.authorization);
      if (!tokenEquals(token, bearer)) {
        send(401, { error: "unauthorized" });
        return;
      }

      const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
      if (req.method === "GET" && pathname === "/handshake") {
        send(200, { ok: true, service: "agent-bridge-supervisor", pid: process.pid, instanceId, stateDir });
        return;
      }

      if (req.method === "GET" && pathname === "/daemon/status") {
        if (typeof getDaemonStatus !== "function") {
          send(501, { ok: false, error: "daemon lifecycle not configured" });
          return;
        }

        const result = await getDaemonStatus();
        send(200, result && typeof result === "object" ? { ok: true, ...result } : { ok: true, status: result ?? null });
        return;
      }

      if (
        req.method === "POST" &&
        (pathname === "/daemon/start" || pathname === "/daemon/stop" || pathname === "/daemon/recover")
      ) {
        const handler =
          pathname === "/daemon/start" ? onDaemonStart : pathname === "/daemon/recover" ? onDaemonRecover : onDaemonStop;
        if (typeof handler !== "function") {
          send(501, { ok: false, error: "daemon lifecycle not configured" });
          return;
        }

        let body;
        try {
          body = await readJsonBody();
        } catch (error) {
          send(error.status ?? 400, { error: error.message });
          return;
        }

        if ((body.pid !== undefined && body.pid !== process.pid) || (body.instanceId !== undefined && body.instanceId !== instanceId)) {
          send(409, { error: "ownership mismatch" });
          return;
        }

        const result = await handler({
          reason: typeof body.reason === "string" && body.reason ? body.reason : "control",
          source: "control"
        });
        send(200, result && typeof result === "object" ? result : { ok: true, result });
        return;
      }

      if (req.method === "POST" && pathname === "/stop") {
        let body;
        try {
          body = await readJsonBody();
        } catch (error) {
          send(error.status ?? 400, { error: error.message });
          return;
        }

        if ((body.pid !== undefined && body.pid !== process.pid) || (body.instanceId !== undefined && body.instanceId !== instanceId)) {
          send(409, { error: "ownership mismatch" });
          return;
        }

        send(202, { ok: true, accepted: true, pid: process.pid, instanceId });
        setImmediate(() => {
          try {
            onStop(typeof body.reason === "string" && body.reason ? body.reason : "control");
          } catch {
          }
        });
        return;
      }

      send(404, { error: "not_found" });
    } catch (error) {
      send(500, { ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  return {
    server,
    get port() {
      return boundPort;
    },
    start() {
      return new Promise((resolve, reject) => {
        const onError = (error) => reject(error);
        server.once("error", onError);
        server.listen(0, "127.0.0.1", () => {
          server.off("error", onError);
          listening = true;
          boundPort = server.address().port;
          resolve({ port: boundPort });
        });
      });
    },
    async close() {
      if (!listening) return;
      await new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      listening = false;
    }
  };
}

export function createInstanceCredentials() {
  return { instanceId: randomUUID(), token: randomBytes(32).toString("hex") };
}
