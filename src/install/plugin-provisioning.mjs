import path from "node:path";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const PLUGIN_ID = "agent-bridge";
export const PLUGIN_ENTRY = path.join(ROOT, "src", "plugin", "agent-bridge-plugin.mjs");

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function samePluginPath(entryPath, projectDir) {
  if (typeof entryPath !== "string") return false;

  const raw = entryPath.trim();
  if (!raw) return false;
  if (raw === PLUGIN_ENTRY || raw === PLUGIN_ENTRY.replace(/\\/g, "/")) return true;

  if (path.isAbsolute(raw)) return path.resolve(raw).toLowerCase() === PLUGIN_ENTRY.toLowerCase();
  if (!projectDir) return false;

  return path.resolve(projectDir, raw).toLowerCase() === PLUGIN_ENTRY.toLowerCase();
}

function existingConfig(file) {
  if (!existsSync(file)) return { exists: false, config: {} };

  const raw = readFileSync(file, "utf8");
  if (!raw.trim()) return { exists: true, config: {} };

  const parsed = JSON.parse(raw);
  if (!isPlainObject(parsed)) throw new Error(`config is not a JSON object: ${file}`);

  return { exists: true, config: parsed };
}

function normalizePluginList(existing) {
  if (existing === undefined || existing === null) return [];
  if (!Array.isArray(existing)) throw new Error("plugin must be an array");

  return [...existing];
}

export function planPluginInstall({ configFile, projectDir, serviceUrl, write = false, logger = null }) {
  const { exists, config } = existingConfig(configFile);
  const plugins = normalizePluginList(config.plugin);
  const matches = (entry) => {
    if (typeof entry === "string") return samePluginPath(entry, projectDir);
    if (Array.isArray(entry)) return samePluginPath(entry[0], projectDir);

    return false;
  };
  const indexes = [];
  plugins.forEach((entry, index) => {
    if (matches(entry)) indexes.push(index);
  });
  const action = indexes.length === 0 ? "add" : indexes.length > 1 ? "dedupe" : "keep";
  const next = [...plugins];

  for (let i = indexes.length - 1; i >= 1; i -= 1) next.splice(indexes[i], 1);

  if (indexes.length === 0) {
    next.push([PLUGIN_ENTRY, { serviceUrl }]);
  }

  const nextConfig = { ...config, plugin: next };
  const changed = JSON.stringify(nextConfig) !== JSON.stringify({ ...config, plugin: plugins }) || !exists;

  if (write && changed) {
    mkdirSync(path.dirname(configFile), { recursive: true });
    writeFileSync(configFile, `${JSON.stringify(nextConfig, null, 2)}\n`, "utf8");
  }

  return {
    configFile,
    existsBefore: exists,
    action,
    matched: indexes.length,
    changed: write && changed,
    wouldWrite: changed,
    pluginCount: next.length,
    projectDir,
    projectChanged: false,
    removedProjectEntries: 0,
    projectConfigWarning: null,
    logger
  };
}

export function installPlugin(options = {}) {
  const configFile = path.resolve(options.configFile);

  return planPluginInstall({ ...options, configFile, write: options.write !== false });
}
