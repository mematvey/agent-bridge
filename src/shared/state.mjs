import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const APP_DATA_DIR_NAME = "AgentBridge";

export function resolveStateDir(options = {}) {
  const explicit = options.stateDir ?? process.env.AGENT_BRIDGE_STATE_DIR;
  if (typeof explicit === "string" && explicit.trim()) return path.resolve(explicit.trim());

  const envLocalAppData = process.env.AGENT_BRIDGE_LOCALAPPDATA || process.env.LOCALAPPDATA;
  const base = envLocalAppData && envLocalAppData.trim() ? envLocalAppData.trim() : path.join(os.homedir(), "AppData", "Local");

  return path.join(path.resolve(base), APP_DATA_DIR_NAME);
}

export function resolveLegacyDataDir(options = {}) {
  const base = options.legacyProjectDir ?? options.projectDir ?? options.cwd ?? process.cwd();

  return path.resolve(base, ".agent-bridge");
}

export function normalizeKeyDirectory(value) {
  if (typeof value !== "string" || !value.trim()) return null;

  let normalized = path.resolve(value.trim()).replace(/\\/g, "/").replace(/\/+$/, "");
  if (!normalized) normalized = "/";
  if (/^[A-Za-z]:\//.test(normalized) || normalized.startsWith("//")) normalized = normalized.toLowerCase();

  return normalized;
}

export function sameDirectory(a, b) {
  const left = normalizeKeyDirectory(a);
  const right = normalizeKeyDirectory(b);

  return Boolean(left && right && left === right);
}

export function ensureStateDir(options = {}) {
  const stateDir = path.resolve(options.stateDir ?? resolveStateDir(options));
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  return stateDir;
}

export function resolveTokenFilePath(options = {}) {
  if (typeof options.tokenFile === "string" && options.tokenFile.trim()) {
    return path.resolve(options.tokenFile.trim());
  }

  const envFile = process.env.AGENT_BRIDGE_TOKEN_FILE;
  if (typeof envFile === "string" && envFile.trim()) return path.resolve(envFile.trim());

  if (options.projectDir && !options.stateDir && !options.dataDir && !process.env.AGENT_BRIDGE_STATE_DIR && !process.env.AGENT_BRIDGE_DATA_DIR) {
    return path.resolve(options.projectDir, ".agent-bridge", "token");
  }

  if (options.dataDir && typeof options.dataDir === "string" && options.dataDir.trim()) {
    return path.join(path.resolve(options.dataDir.trim()), "token");
  }

  return path.join(resolveStateDir(options), "token");
}

function copyIfMissing(source, destination, copied) {
  if (!existsSync(source) || existsSync(destination)) return;

  mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  writeFileSync(destination, readFileSync(source), { mode: 0o600 });
  copied.push(path.basename(destination));
}

function recordTimestamp(record) {
  const candidates = [record?.updatedAt, record?.createdAt, record?.recordedAt, record?.at, record?.timestamp];
  let best = null;

  for (const candidate of candidates) {
    if (typeof candidate !== "string" && typeof candidate !== "number") continue;

    const value = typeof candidate === "number" ? candidate : Date.parse(candidate);
    if (Number.isFinite(value) && (best === null || value > best)) best = value;
  }

  return best;
}

function pickLatestRecord(currentLine, candidateLine, keyField) {
  if (!keyField) return null;

  let candidate;
  let current;

  try {
    candidate = JSON.parse(candidateLine);
    current = JSON.parse(currentLine);
  } catch {
    return null;
  }

  if (!candidate || typeof candidate[keyField] !== "string") return null;
  if (!current || typeof current[keyField] !== "string" || current[keyField] !== candidate[keyField]) return null;

  const candidateTs = recordTimestamp(candidate);
  const currentTs = recordTimestamp(current);

  if (candidateTs !== null && currentTs !== null) {
    if (candidateTs < currentTs) return currentLine;

    return candidateLine;
  }

  if (candidateTs !== null) return candidateLine;
  if (currentTs !== null) return currentLine;

  return candidateLine;
}

function mergeRecordsByTimestamp(source, destination, copied, keyField) {
  if (!existsSync(source)) return;

  mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const sourceLines = readFileSync(source, "utf8").split(/\r?\n/).filter((line) => line.trim());

  if (!existsSync(destination)) {
    if (sourceLines.length === 0) return;

    const deduped = dedupeByKey(sourceLines, keyField);
    writeFileSync(destination, `${deduped.join("\n")}\n`, { mode: 0o600 });
    copied.push(path.basename(destination));
    return;
  }

  const existingText = readFileSync(destination, "utf8");
  const existingLines = existingText.split(/\r?\n/).filter((line) => line.trim());
  const merged = dedupeByKey(existingLines, keyField);
  const indexByKey = new Map();

  merged.forEach((line, index) => {
    const key = lineKey(line, keyField);
    if (key) indexByKey.set(key, index);
  });

  let changed = false;
  const additions = [];

  for (const line of sourceLines) {
    const key = lineKey(line, keyField);

    if (!key) {
      if (!merged.includes(line)) {
        additions.push(line);
        changed = true;
      }
      continue;
    }

    const index = indexByKey.get(key);

    if (index === undefined) {
      merged.push(line);
      indexByKey.set(key, merged.length - 1);
      changed = true;
      continue;
    }

    const chosen = pickLatestRecord(merged[index], line, keyField);

    if (chosen !== null && chosen !== merged[index]) {
      merged[index] = chosen;
      changed = true;
    }
  }

  const nextLines = [...merged, ...additions];
  const nextText = `${nextLines.join("\n")}\n`;
  if (!changed && nextText === normalizeTrailing(existingText)) return;
  if (nextText === existingText) return;

  writeFileSync(destination, nextText, { mode: 0o600 });
  copied.push(path.basename(destination));
}

function normalizeTrailing(text) {
  return text.endsWith("\n") ? text : `${text}\n`;
}

function lineKey(line, keyField) {
  if (!keyField) return null;

  try {
    const parsed = JSON.parse(line);
    if (parsed && typeof parsed[keyField] === "string") return `k:${parsed[keyField]}`;
  } catch {
  }

  return `l:${line}`;
}

function dedupeByKey(lines, keyField) {
  const result = [];
  const indexByKey = new Map();

  for (const line of lines) {
    const key = lineKey(line, keyField);

    if (!key) {
      result.push(line);
      continue;
    }

    const index = indexByKey.get(key);

    if (index === undefined) {
      indexByKey.set(key, result.length);
      result.push(line);
      continue;
    }

    const chosen = pickLatestRecord(result[index], line, keyField);
    if (chosen !== null) result[index] = chosen;
  }

  return result;
}

function mergeJsonLines(source, destination, copied, keyField = "id") {
  if (!existsSync(source)) return;

  mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 });
  const sourceLines = readFileSync(source, "utf8").split(/\r?\n/).filter((line) => line.trim());

  if (!existsSync(destination)) {
    writeFileSync(destination, readFileSync(source), { mode: 0o600 });
    if (sourceLines.length > 0) copied.push(path.basename(destination));
    return;
  }

  const existingText = readFileSync(destination, "utf8");
  const existingLines = existingText.split(/\r?\n/).filter((line) => line.trim());
  const seen = new Set();

  for (const line of existingLines) {
    try {
      const parsed = JSON.parse(line);
      if (keyField && typeof parsed?.[keyField] === "string") seen.add(`k:${parsed[keyField]}`);
      else seen.add(`l:${line}`);
    } catch {
      seen.add(`l:${line}`);
    }
  }

  const additions = [];

  for (const line of sourceLines) {
    let key = `l:${line}`;

    try {
      const parsed = JSON.parse(line);
      if (keyField && typeof parsed?.[keyField] === "string") key = `k:${parsed[keyField]}`;
    } catch {
    }

    if (seen.has(key)) continue;

    seen.add(key);
    additions.push(line);
  }

  if (additions.length === 0) return;

  const prefix = existingText.endsWith("\n") || existingText.length === 0 ? "" : "\n";
  writeFileSync(destination, `${existingText}${prefix}${additions.join("\n")}\n`, { mode: 0o600 });
  copied.push(path.basename(destination));
}

export function migrateLegacyState(options = {}) {
  const legacyDir = path.resolve(options.legacyDataDir ?? resolveLegacyDataDir(options));
  const stateDir = path.resolve(options.stateDir ?? resolveStateDir(options));
  const result = { legacyDir, stateDir, migrated: false, skipped: false, copied: [], error: null };

  if (!existsSync(legacyDir) || normalizeKeyDirectory(legacyDir) === normalizeKeyDirectory(stateDir)) {
    result.skipped = true;
    return result;
  }

  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });

    for (const name of ["token", "paperclip.local.json"]) {
      copyIfMissing(path.join(legacyDir, name), path.join(stateDir, name), result.copied);
    }

    mergeJsonLines(path.join(legacyDir, "events.jsonl"), path.join(stateDir, "events.jsonl"), result.copied, "id");
    mergeJsonLines(path.join(legacyDir, "deliveries.jsonl"), path.join(stateDir, "deliveries.jsonl"), result.copied, "id");
    mergeJsonLines(path.join(legacyDir, "tasks.jsonl"), path.join(stateDir, "tasks.jsonl"), result.copied, "id");
    mergeJsonLines(path.join(legacyDir, "results.jsonl"), path.join(stateDir, "results.jsonl"), result.copied, null);

    const legacyPaperclipRuns = path.join(legacyDir, "paperclip", "paperclip-runs.jsonl");

    if (existsSync(legacyPaperclipRuns)) {
      mergeRecordsByTimestamp(legacyPaperclipRuns, path.join(stateDir, "paperclip", "paperclip-runs.jsonl"), result.copied, "key");
    }

    result.migrated = result.copied.length > 0;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
  }

  return result;
}

export function resolveServiceDataDir(options = {}) {
  const explicit = options.dataDir ?? process.env.AGENT_BRIDGE_DATA_DIR;
  if (typeof explicit === "string" && explicit.trim()) return path.resolve(explicit.trim());

  return migrateLegacyState(options).stateDir;
}

export function resolvePaperclipDataDir(options = {}) {
  const explicit = options.dataDir ?? process.env.AGENT_BRIDGE_PAPERCLIP_DATA_DIR;
  if (typeof explicit === "string" && explicit.trim()) return path.resolve(explicit.trim());

  return path.join(resolveStateDir(options), "paperclip");
}
