import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveStateDir } from "./state.mjs";

export const ACCESS_MODES = Object.freeze(["normal", "allow-all"]);
export const DEFAULT_ACCESS_MODE = "normal";
export const ALLOW_ALL_CHAT_SECURITY_LEVEL = "permissive";
export const SESSION_ACCESS_CAPABILITY = "session-access";
export const SESSION_ACCESS_FILE = "session-access.json";

// MultiTool's installed ChatLevel schema is ["strict", "balanced", "permissive"].
// Agent Bridge only exposes the explicit one-run/persistent "allow-all" mode,
// which maps to MultiTool's "permissive" session-level grant.
export function isValidAccessMode(value) {
  return typeof value === "string" && ACCESS_MODES.includes(value);
}

export function normalizeAccessMode(value, field = "accessMode") {
  if (!isValidAccessMode(value)) {
    throw new Error(`${field} must be one of: ${ACCESS_MODES.join(", ")}`);
  }

  return value;
}

export function accessModeToChatSecurityLevel(mode) {
  if (!isValidAccessMode(mode)) {
    throw new Error(`accessMode must be one of: ${ACCESS_MODES.join(", ")}`);
  }

  return mode === "allow-all" ? ALLOW_ALL_CHAT_SECURITY_LEVEL : undefined;
}

export function sessionAccessFile(stateDir) {
  if (typeof stateDir !== "string" || !stateDir.trim()) throw new Error("stateDir is required for session access settings");
  return path.join(path.resolve(stateDir), SESSION_ACCESS_FILE);
}

export function readSessionAccessSetting(stateDir) {
  const file = sessionAccessFile(stateDir);

  if (!existsSync(file)) {
    return { mode: DEFAULT_ACCESS_MODE, persistent: false, updatedAt: null, file };
  }

  let parsed;

  try {
    parsed = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error(`session access setting is invalid (${file}): expected valid JSON`);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !isValidAccessMode(parsed.mode)) {
    throw new Error(`session access setting is invalid (${file}): mode must be one of: ${ACCESS_MODES.join(", ")}`);
  }

  return {
    mode: parsed.mode,
    persistent: true,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null,
    file
  };
}

export function writeSessionAccessSetting(stateDir, mode, { now = new Date() } = {}) {
  const normalized = normalizeAccessMode(mode);
  const file = sessionAccessFile(stateDir);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const record = { mode: normalized, updatedAt: now.toISOString() };
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;

  try {
    writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch (error) {
    try {
      rmSync(tmp, { force: true });
    } catch {
    }
    throw error;
  }

  return { mode: normalized, persistent: true, updatedAt: record.updatedAt, file };
}

export function clearSessionAccessSetting(stateDir) {
  const file = sessionAccessFile(stateDir);
  rmSync(file, { force: true });

  return { mode: DEFAULT_ACCESS_MODE, persistent: false, updatedAt: null, file, cleared: true };
}

export function resolveSessionAccessDir(options = {}) {
  const explicit = options.stateDir ?? process.env.AGENT_BRIDGE_STATE_DIR;
  if (typeof explicit === "string" && explicit.trim()) return path.resolve(explicit.trim());

  const dataDir = process.env.AGENT_BRIDGE_DATA_DIR;
  if (typeof dataDir === "string" && dataDir.trim()) return path.resolve(dataDir.trim());

  return resolveStateDir(options);
}

export function resolveSessionAccess({ requestedMode, stateDir } = {}) {
  const explicit = requestedMode !== undefined && requestedMode !== null && requestedMode !== "";

  if (explicit) {
    if (!isValidAccessMode(requestedMode)) {
      throw new Error(`accessMode must be one of: ${ACCESS_MODES.join(", ")}`);
    }

    // Explicit per-call mode wins without depending on the persistent file.
    return {
      mode: requestedMode,
      source: "explicit",
      persistent: false,
      updatedAt: null,
      chatSecurityLevel: accessModeToChatSecurityLevel(requestedMode)
    };
  }

  const setting = readSessionAccessSetting(stateDir);

  return {
    mode: setting.mode,
    source: setting.persistent ? "persistent" : "default",
    persistent: setting.persistent,
    updatedAt: setting.updatedAt ?? null,
    chatSecurityLevel: accessModeToChatSecurityLevel(setting.mode)
  };
}

export function describeSessionAccess(setting = {}) {
  const mode = isValidAccessMode(setting.mode) ? setting.mode : DEFAULT_ACCESS_MODE;

  return {
    mode,
    persistent: Boolean(setting.persistent ?? (mode !== DEFAULT_ACCESS_MODE)),
    updatedAt: setting.updatedAt ?? null,
    chatSecurityLevel: accessModeToChatSecurityLevel(mode) ?? null
  };
}
