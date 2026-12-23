import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveStateDir, resolveTokenFilePath } from "./state.mjs";

export const DEFAULT_TOKEN_FILE = ".agent-bridge/token";

export function resolveTokenFile(options = {}) {
  const explicitTokenFile = typeof options.tokenFile === "string" && options.tokenFile.trim();
  const envTokenFile = typeof process.env.AGENT_BRIDGE_TOKEN_FILE === "string" && process.env.AGENT_BRIDGE_TOKEN_FILE.trim();
  const explicitDir = Boolean(options.dataDir || options.stateDir || process.env.AGENT_BRIDGE_STATE_DIR);

  if (!explicitTokenFile && !envTokenFile && !explicitDir) {
    const stateToken = path.join(resolveStateDir(options), "token");
    if (existsSync(stateToken)) return stateToken;

    if (options.projectDir) {
      const projectFile = path.resolve(options.projectDir, DEFAULT_TOKEN_FILE);
      if (existsSync(projectFile)) return projectFile;

      return projectFile;
    }

    const cwdFile = path.resolve(process.cwd(), DEFAULT_TOKEN_FILE);
    if (existsSync(cwdFile)) return cwdFile;
  }

  return resolveTokenFilePath(options);
}

export function ensureLocalToken(options = {}) {
  const tokenFile = resolveTokenFile(options);

  if (existsSync(tokenFile)) {
    const existing = readFileSync(tokenFile, "utf8").trim();
    if (existing) return existing;
  }

  const provided = options.token ?? process.env.AGENT_BRIDGE_TOKEN;
  const token = typeof provided === "string" && provided.trim() ? provided.trim() : randomBytes(32).toString("hex");
  mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  writeFileSync(tokenFile, `${token}\n`, { encoding: "utf8", mode: 0o600 });

  return token;
}

export function readLocalToken(options = {}) {
  const tokenFile = resolveTokenFile(options);

  if (existsSync(tokenFile)) {
    const value = readFileSync(tokenFile, "utf8").trim();
    if (value) return value;
  }

  const envToken = options.token ?? process.env.AGENT_BRIDGE_TOKEN;
  if (typeof envToken === "string" && envToken.trim()) return envToken.trim();

  return null;
}

export function tokenEquals(expected, received) {
  if (typeof expected !== "string" || !expected || typeof received !== "string" || !received) return false;

  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  if (a.length !== b.length) return false;

  return timingSafeEqual(a, b);
}

export function bearerTokenFromHeader(headerValue) {
  if (typeof headerValue !== "string") return null;
  const match = /^Bearer\s+(.+)$/i.exec(headerValue.trim());
  return match ? match[1].trim() : null;
}
