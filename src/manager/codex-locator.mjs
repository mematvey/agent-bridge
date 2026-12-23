import { existsSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { execFileSync as nodeExecFileSync } from "node:child_process";

function isExecutableFile(file) {
  try {
    if (!existsSync(file) || !statSync(file).isFile()) return false;
  } catch {
    return false;
  }

  if (process.platform === "win32") {
    // The packaged desktop app itself is named Codex.exe; it has no queue CLI.
    if (/[/\\]app[/\\]codex\.exe$/i.test(file)) return false;
    return /\.exe$/i.test(file);
  }
  return true;
}

export function parseWhereOutput(stdout) {
  return String(stdout ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => {
      if (process.platform === "win32") return /\.exe$/i.test(line) && !/\.(cmd|bat|ps1)$/i.test(line);
      return path.basename(line) === "codex";
    });
}

function findInDirectory(root, depth = 0) {
  if (!root || depth > 3) return null;
  for (const candidate of [path.join(root, "app", "resources", "codex.exe"), path.join(root, "resources", "codex.exe")]) {
    if (isExecutableFile(candidate)) return candidate;
  }
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const full = path.join(root, entry.name);
    if (entry.isFile() && /^codex(\.exe)?$/i.test(entry.name) && isExecutableFile(full)) return full;
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const found = findInDirectory(path.join(root, entry.name), depth + 1);
    if (found) return found;
  }
  return null;
}

function findWindowsAppsCodex(env, options) {
  const roots = [];
  const localAppData = env.LOCALAPPDATA;
  if (localAppData) {
    roots.push(path.join(localAppData, "Microsoft", "WindowsApps"));
    roots.push(path.join(localAppData, "Programs", "Codex"));
  }

  const programFiles = env.ProgramFiles || "C:\\Program Files";
  roots.push(path.join(programFiles, "WindowsApps"));

  const direct = [];
  if (localAppData) direct.push(path.join(localAppData, "Microsoft", "WindowsApps", "codex.exe"));

  for (const candidate of direct) {
    if (isExecutableFile(candidate)) return candidate;
  }

  for (const root of roots) {
    let entries;
    try {
      entries = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      const full = path.join(root, entry.name);
      if (entry.isFile() && /^codex\.exe$/i.test(entry.name) && isExecutableFile(full)) return full;
      if (!entry.isDirectory()) continue;
      if (!/codex/i.test(entry.name)) continue;
      const found = findInDirectory(full, 1);
      if (found) return found;
    }
  }

  const execFileSync = options.execFileSyncImpl ?? (options.queryPackages === false ? null : nodeExecFileSync);
  if (typeof execFileSync === "function" && process.platform === "win32") {
    try {
      const output = execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "(Get-AppxPackage -Name '*Codex*' | Select-Object -ExpandProperty InstallLocation)"
        ],
        { encoding: "utf8", windowsHide: true, timeout: 8000 }
      );
      for (const line of String(output ?? "").split(/\r?\n/).map((item) => item.trim()).filter(Boolean)) {
        const found = findInDirectory(line, 0);
        if (found) return found;
      }
    } catch {
    }
  }

  return null;
}

export function findCodexExecutable(options = {}) {
  const env = options.env ?? process.env;
  const explicit = options.codexPath ?? env.AGENT_BRIDGE_CODEX_PATH;
  if (typeof explicit === "string" && explicit.trim()) {
    const resolved = path.resolve(explicit.trim());
    if (isExecutableFile(resolved)) return resolved;
  }

  const execFileSync = options.execFileSyncImpl ?? nodeExecFileSync;
  try {
    const command = process.platform === "win32" ? "where.exe" : "which";
    const output = execFileSync(command, ["codex.exe"], {
      encoding: "utf8",
      windowsHide: true,
      timeout: 5000
    });
    for (const candidate of parseWhereOutput(output)) {
      if (isExecutableFile(candidate)) return candidate;
    }
  } catch {
  }

  const pathValue = env.PATH ?? env.Path ?? "";
  for (const entry of String(pathValue).split(path.delimiter).map((item) => item.trim()).filter(Boolean)) {
    const candidate = path.join(entry, process.platform === "win32" ? "codex.exe" : "codex");
    if (isExecutableFile(candidate)) return candidate;
  }

  const userProfile = env.USERPROFILE;
  const localAppData = env.LOCALAPPDATA;
  const directCandidates = [];
  if (localAppData) {
    directCandidates.push(path.join(localAppData, "Programs", "Codex", "codex.exe"));
    directCandidates.push(path.join(localAppData, "Microsoft", "WindowsApps", "codex.exe"));
  }
  if (userProfile) directCandidates.push(path.join(userProfile, ".codex", "bin", "codex.exe"));
  if (env.APPDATA) directCandidates.push(path.join(env.APPDATA, "npm", "codex.exe"));

  for (const candidate of directCandidates) {
    if (isExecutableFile(candidate)) return candidate;
  }

  return findWindowsAppsCodex(env, { ...options, execFileSyncImpl: options.execFileSyncImpl });
}

export function buildServiceEnv(baseEnv, services, options = {}) {
  const env = { ...baseEnv };
  const codex = findCodexExecutable({ env, codexPath: options.codexPath, execFileSyncImpl: options.execFileSyncImpl });
  if (codex) env.AGENT_BRIDGE_CODEX_PATH = codex;

  return env;
}
