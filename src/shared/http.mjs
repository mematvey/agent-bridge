import http from "node:http";
import https from "node:https";

export function isLoopbackHostname(hostname) {
  if (typeof hostname !== "string") return false;
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return normalized === "127.0.0.1" || normalized === "localhost" || normalized === "::1";
}

export function isLoopbackHostHeader(hostHeader) {
  if (typeof hostHeader !== "string" || !hostHeader.trim()) return false;

  const value = hostHeader.trim();
  let hostname;

  if (value.startsWith("[")) {
    const close = value.indexOf("]");
    if (close === -1) return false;

    hostname = value.slice(1, close);
  } else {
    const colon = value.lastIndexOf(":");
    hostname = colon === -1 ? value : value.slice(0, colon);
  }

  return isLoopbackHostname(hostname);
}

export function isLoopbackUrl(value) {
  let url;

  try {
    url = value instanceof URL ? value : new URL(String(value));
  } catch {
    return false;
  }

  if (url.protocol !== "http:" && url.protocol !== "https:") return false;
  if (url.username || url.password) return false;

  return isLoopbackHostname(url.hostname);
}

export function requestJson(target, options = {}) {
  const url = target instanceof URL ? target : new URL(String(target));
  const transport = url.protocol === "https:" ? https : http;
  const method = options.method ?? "GET";
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 10000;
  const payload = options.body === undefined ? undefined : Buffer.from(JSON.stringify(options.body), "utf8");
  const headers = {
    Accept: "application/json",
    ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}),
    ...(options.headers ?? {})
  };

  return new Promise((resolve, reject) => {
    const req = transport.request(
      url,
      { method, headers, agent: false },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("error", reject);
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
            resolve({ status: res.statusCode, headers: res.headers, json, text });
            return;
          }

          const error = new Error(`HTTP ${res.statusCode} ${method} ${url.pathname}`);
          error.status = res.statusCode;
          error.body = json ?? text;
          reject(error);
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`timeout after ${timeoutMs} ms`));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export function postJson(target, body, options = {}) {
  return requestJson(target, { ...options, method: "POST", body });
}

export function getJson(target, options = {}) {
  return requestJson(target, { ...options, method: "GET" });
}
