import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { resolveStateDir } from "./state.mjs";
import { readLocalToken } from "./auth.mjs";

export const PAPERCLIP_LOCAL_FILE = "paperclip.local.json";
export const PAPERCLIP_CREDENTIALS_FILE = path.join("paperclip", "credentials.json");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function readJsonObject(file) {
  if (!file || !existsSync(file)) return null;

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

export function resolveLocalConfigFile(options = {}) {
  if (typeof options.localConfigFile === "string" && options.localConfigFile.trim()) {
    return path.resolve(options.localConfigFile.trim());
  }

  const stateDir = options.stateDir ?? resolveStateDir(options);

  return path.join(stateDir, PAPERCLIP_LOCAL_FILE);
}

export function resolveCredentialsFile(options = {}) {
  if (typeof options.credentialsFile === "string" && options.credentialsFile.trim()) {
    return path.resolve(options.credentialsFile.trim());
  }

  const stateDir = options.stateDir ?? resolveStateDir(options);

  return path.join(stateDir, PAPERCLIP_CREDENTIALS_FILE);
}

export function localConfigMapping(local, options = {}) {
  if (!isPlainObject(local)) return null;

  const agentId = local.agentId;
  const targetSession = local.session ?? local.targetSession;
  const project = local.project;
  if (!agentId || !targetSession || !project) return null;

  return {
    agentId,
    companyId: local.companyId ?? null,
    projectId: local.projectId ?? null,
    paperclipProjectId: local.paperclipProjectId ?? local.projectId ?? null,
    targetSession,
    project
  };
}

export function readPaperclipLocal(options = {}) {
  const file = resolveLocalConfigFile(options);
  const local = readJsonObject(file);

  return { file, exists: Boolean(local), local, mapping: localConfigMapping(local) };
}

export function loadCredentials(options = {}) {
  const file = resolveCredentialsFile(options);
  const stored = readJsonObject(file);

  return { file, credentials: isPlainObject(stored?.credentials) ? stored.credentials : {} };
}

export function saveCredentials(credentials, options = {}) {
  const file = resolveCredentialsFile(options);

  return writeJsonAtomic(file, { version: 1, credentials });
}

export function setCredential(agentId, patch, options = {}) {
  if (typeof agentId !== "string" || !agentId.trim()) throw new Error("agentId is required");

  const { credentials } = loadCredentials(options);
  const id = agentId.trim();
  const previous = isPlainObject(credentials[id]) ? credentials[id] : {};
  const next = { ...previous };

  for (const [key, value] of Object.entries(patch ?? {})) {
    if (value === undefined) continue;
    if (value === null || value === "") delete next[key];
    else next[key] = typeof value === "string" ? value.trim() : value;
  }

  if (Object.keys(next).length === 0) delete credentials[id];
  else credentials[id] = next;

  saveCredentials(credentials, options);

  return { agentId: id, fields: Object.keys(next) };
}

export function removeCredential(agentId, options = {}) {
  const { credentials } = loadCredentials(options);
  const id = String(agentId ?? "").trim();
  if (!credentials[id]) return { removed: false };

  delete credentials[id];
  saveCredentials(credentials, options);

  return { removed: true };
}

export function redactCredential(credential) {
  if (!isPlainObject(credential)) return { configured: false };

  const fields = {};

  for (const key of ["apiKey", "webhookToken"]) {
    fields[key] = typeof credential[key] === "string" && credential[key] ? "configured" : "missing";
  }

  return { configured: Boolean(credential.apiKey || credential.webhookToken), ...fields };
}

export function loadPaperclipConfig(options = {}) {
  const stateDir = options.stateDir ?? resolveStateDir(options);
  const localResult = readPaperclipLocal({ ...options, stateDir });
  const env = options.env ?? process.env;
  const local = localResult.local;
  const envMapping = {
    companyId: env.PAPERCLIP_COMPANY_ID,
    agentId: env.PAPERCLIP_AGENT_ID,
    projectId: env.PAPERCLIP_PROJECT_ID,
    targetSession: env.AGENT_BRIDGE_SESSION_ID,
    project: env.AGENT_BRIDGE_PROJECT_DIR
  };
  const mapping = options.mapping ?? (localResult.mapping || (envMapping.agentId ? envMapping : null));
  const globalToken =
    options.bridgeToken !== undefined
      ? options.bridgeToken
      : readLocalToken({
          stateDir,
          tokenFile: options.tokenFile,
          projectDir: options.projectDir,
          token: null
        });
  const webhookToken =
    options.webhookToken ??
    local?.webhookToken ??
    env.AGENT_BRIDGE_PAPERCLIP_WEBHOOK_TOKEN ??
    globalToken ??
    null;
  const apiKey = options.paperclipApiKey ?? local?.apiKey ?? env.PAPERCLIP_API_KEY ?? null;

  return {
    stateDir,
    dataDir: options.dataDir ?? path.join(stateDir, "paperclip"),
    localFile: localResult.file,
    localExists: localResult.exists,
    local: local ?? null,
    mapping,
    webhookToken,
    apiKey,
    bridgeToken: globalToken ?? null,
    paperclipApiUrl: String(options.paperclipApiUrl ?? env.PAPERCLIP_API_URL ?? "http://127.0.0.1:3100").replace(/\/+$/, ""),
    bridgeUrl: String(options.bridgeUrl ?? env.AGENT_BRIDGE_URL ?? "http://127.0.0.1:47821").replace(/\/+$/, "")
  };
}

export function migratePaperclipLocalConfig(options = {}) {
  const stateDir = options.stateDir ?? resolveStateDir(options);
  const destination = resolveLocalConfigFile({ ...options, stateDir });
  const source = path.resolve(options.legacyDataDir ?? path.join(options.projectDir ?? process.cwd(), ".agent-bridge"), PAPERCLIP_LOCAL_FILE);

  if (existsSync(destination) || !existsSync(source) || path.resolve(source) === path.resolve(destination)) {
    return { migrated: false, source, destination };
  }

  const local = readJsonObject(source);
  if (!local) return { migrated: false, source, destination };

  writeJsonAtomic(destination, local);

  return { migrated: true, source, destination };
}
