import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveStateDir } from "./state.mjs";

export const ACCESS_MODES = Object.freeze(["normal", "allow-all"]);
export const DEFAULT_ACCESS_MODE = "normal";
export const ALLOW_ALL_CHAT_SECURITY_LEVEL = "permissive";
export const SESSION_ACCESS_CAPABILITY = "session-access";
export const SESSION_ACCESS_FILE = "session-access.json";

// Persistent opt-in flag: when enabled, new sessions may not be created with
// the normal mode (the refusal happens before any session is created).
// Old session-access.json files lack the field and keep working as not set.
export const DEFAULT_MANDATORY_ALLOW_ALL = false;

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

export function isValidMandatoryAllowAll(value) {
  return typeof value === "boolean";
}

function readMandatoryAllowAllFromParsed(parsed) {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return DEFAULT_MANDATORY_ALLOW_ALL;
  }

  return isValidMandatoryAllowAll(parsed.mandatoryAllowAll)
    ? parsed.mandatoryAllowAll
    : DEFAULT_MANDATORY_ALLOW_ALL;
}

function readExistingSettingRecord(stateDir) {
  try {
    const file = sessionAccessFile(stateDir);

    if (!existsSync(file)) return null;

    const parsed = JSON.parse(readFileSync(file, "utf8"));

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !isValidAccessMode(parsed.mode)) {
      return null;
    }

    return {
      mode: parsed.mode,
      mandatoryAllowAll: readMandatoryAllowAllFromParsed(parsed),
      updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : null
    };
  } catch {
    return null;
  }
}

function atomicWriteSettingFile(file, record) {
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
    return { mode: DEFAULT_ACCESS_MODE, persistent: false, updatedAt: null, mandatoryAllowAll: DEFAULT_MANDATORY_ALLOW_ALL, file };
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
    mandatoryAllowAll: readMandatoryAllowAllFromParsed(parsed),
    file
  };
}

export function readMandatoryAllowAll(stateDir) {
  try {
    const file = sessionAccessFile(stateDir);

    if (!existsSync(file)) {
      return DEFAULT_MANDATORY_ALLOW_ALL;
    }

    const parsed = JSON.parse(readFileSync(file, "utf8"));

    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !isValidAccessMode(parsed.mode)) {
      return DEFAULT_MANDATORY_ALLOW_ALL;
    }

    return readMandatoryAllowAllFromParsed(parsed);
  } catch {
    return DEFAULT_MANDATORY_ALLOW_ALL;
  }
}

export function writeSessionAccessSetting(stateDir, mode, { now = new Date() } = {}) {
  const normalized = normalizeAccessMode(mode);
  const file = sessionAccessFile(stateDir);
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const existing = readExistingSettingRecord(stateDir);
  const mandatoryAllowAll = existing ? existing.mandatoryAllowAll : DEFAULT_MANDATORY_ALLOW_ALL;
  const record = { mode: normalized, mandatoryAllowAll, updatedAt: now.toISOString() };
  atomicWriteSettingFile(file, record);

  return { mode: normalized, persistent: true, updatedAt: record.updatedAt, mandatoryAllowAll, file };
}

export function clearSessionAccessSetting(stateDir) {
  const file = sessionAccessFile(stateDir);
  const existing = readExistingSettingRecord(stateDir);

  if (existing && existing.mandatoryAllowAll) {
    // Keep the explicit mandatory-allow-all flag when clearing the mode override.
    const record = { mode: DEFAULT_ACCESS_MODE, mandatoryAllowAll: true, updatedAt: new Date().toISOString() };
    atomicWriteSettingFile(file, record);

    return { mode: DEFAULT_ACCESS_MODE, persistent: false, updatedAt: null, file, cleared: true, mandatoryAllowAll: true };
  }

  rmSync(file, { force: true });

  return { mode: DEFAULT_ACCESS_MODE, persistent: false, updatedAt: null, file, cleared: true, mandatoryAllowAll: false };
}

export function writeMandatoryAllowAll(stateDir, on, { now = new Date() } = {}) {
  if (typeof on !== "boolean") {
    throw new Error("mandatoryAllowAll must be a boolean (true to enable, false to disable)");
  }

  const file = sessionAccessFile(stateDir);
  const existing = readExistingSettingRecord(stateDir);
  const mode = existing ? existing.mode : DEFAULT_ACCESS_MODE;
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const record = { mode, mandatoryAllowAll: on, updatedAt: now.toISOString() };
  atomicWriteSettingFile(file, record);

  return { mode, persistent: true, updatedAt: record.updatedAt, mandatoryAllowAll: on, file };
}

export function clearMandatoryAllowAll(stateDir, { now = new Date() } = {}) {
  return writeMandatoryAllowAll(stateDir, false, { now });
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
    chatSecurityLevel: accessModeToChatSecurityLevel(mode) ?? null,
    mandatoryAllowAll: isValidMandatoryAllowAll(setting.mandatoryAllowAll)
      ? setting.mandatoryAllowAll
      : DEFAULT_MANDATORY_ALLOW_ALL
  };
}

export function resolveNewSessionAccess({ requestedMode, stateDir } = {}) {
  const explicit = requestedMode !== undefined && requestedMode !== null && requestedMode !== "";

  if (explicit && !isValidAccessMode(requestedMode)) {
    throw new Error(`accessMode must be one of: ${ACCESS_MODES.join(", ")}`);
  }

  const mandatory = readMandatoryAllowAll(stateDir);

  if (mandatory) {
    // Mandatory allow-all: explicit normal is rejected outright.
    if (explicit && requestedMode === DEFAULT_ACCESS_MODE) {
      throw new Error("mandatory allow-all is enabled: explicit mode=normal is refused for new sessions (create the session with mode=allow-all or disable the flag via session-access mandatory off)");
    }
    // Without an explicit mode, a new session resolves to allow-all even if the
    // persistent setting is normal.
    return {
      mode: "allow-all",
      source: explicit ? "explicit" : "mandatory",
      persistent: false,
      updatedAt: null,
      chatSecurityLevel: accessModeToChatSecurityLevel("allow-all")
    };
  }

  return resolveSessionAccess({ requestedMode, stateDir });
}
