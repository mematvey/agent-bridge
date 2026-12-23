import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolveStateDir } from "../shared/state.mjs";

function parseArgs(argv) {
  const args = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }

    if (!arg.startsWith("--")) continue;

    const equals = arg.indexOf("=");

    if (equals !== -1) {
      args[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }

    const next = argv[index + 1];

    if (next !== undefined && !next.startsWith("--")) {
      args[arg.slice(2)] = next;
      index += 1;
    } else {
      args[arg.slice(2)] = true;
    }
  }

  return args;
}

function printHelp() {
  console.log(`Usage: node src/cli/install-command.mjs [options]

One-time per-user install of the global "agent-bridge" command.
Creates %LOCALAPPDATA%\\AgentBridge\\bin\\agent-bridge.cmd and adds that bin
directory to the per-user PATH (HKCU\\Environment\\Path) only.
Does NOT register autostart, scheduled tasks, services or Startup shortcuts.

Options:
  --state-dir <path>   default %LOCALAPPDATA%\\AgentBridge
  --path-file <file>   file used only for tests to fake per-user PATH storage
  --dry-run            show planned changes without writing
  --json               machine-readable output
  --help               show this help`);
}

function readPathFile(file) {
  if (!existsSync(file)) return "";

  return readFileSync(file, "utf8").trim();
}

function pathContains(entries, target) {
  const wanted = path.resolve(target).toLowerCase();

  return entries.some((entry) => path.resolve(entry).toLowerCase() === wanted);
}

function renderLauncher(nodePath, launcherPath, stateDir) {
  return [
    "@echo off",
    "setlocal",
    `set "AGENT_BRIDGE_STATE_DIR=${stateDir}"`,
    `"${nodePath}" "${launcherPath}" %*`,
    ""
  ].join("\r\n");
}

export async function installCommand(options = {}) {
  const stateDir = path.resolve(options.stateDir ?? resolveStateDir());
  const binDir = path.join(stateDir, "bin");
  const commandFile = path.join(binDir, "agent-bridge.cmd");
  const launcher = path.resolve(options.launcher ?? path.join(path.dirname(fileURLToPath(import.meta.url)), "agent-bridge.mjs"));
  const nodePath = options.nodePath ?? process.execPath;
  const dryRun = Boolean(options.dryRun);
  const pathFile = options.pathFile ?? null;

  const content = renderLauncher(nodePath, launcher, stateDir);
  const current = pathFile ? readPathFile(pathFile) : process.env.PATH ?? "";
  const entries = current.split(";").filter(Boolean);
  const alreadyOnPath = pathContains(entries, binDir);

  const result = {
    stateDir,
    binDir,
    commandFile,
    launcher,
    nodePath,
    dryRun,
    createdCommand: false,
    pathUpdated: false,
    alreadyOnPath,
    restartShellRequired: false,
    autostartRegistered: false
  };

  if (dryRun) return result;

  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  writeFileSync(commandFile, content, "utf8");
  result.createdCommand = true;

  if (pathFile) {
    const next = alreadyOnPath ? current : (entries.length > 0 ? `${current};${binDir}` : binDir);

    writeFileSync(pathFile, `${next}\n`, "utf8");
    result.pathUpdated = !alreadyOnPath;
    result.restartShellRequired = !alreadyOnPath;

    return result;
  }

  if (!alreadyOnPath && process.platform === "win32" && !options.skipRegistry) {
    const { spawnSync } = await import("node:child_process");
    const script = `$p=[Environment]::GetEnvironmentVariable('Path','User'); if (-not $p) { $p='' }; if (($p -split ';') -notcontains '${binDir.replace(/'/g, "''")}') { $n = if ($p) { $p + ';' } else { '' }; $n = $n + '${binDir.replace(/'/g, "''")}'; [Environment]::SetEnvironmentVariable('Path',$n,'User') }`;
    const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, encoding: "utf8" });

    if (run.status !== 0) throw new Error(`failed to update user PATH: ${run.stderr || run.stdout}`);

    result.pathUpdated = true;
    result.restartShellRequired = true;
  }

  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  const result = await installCommand({
    stateDir: args["state-dir"],
    pathFile: args["path-file"],
    dryRun: Boolean(args["dry-run"])
  });

  if (args.json) console.log(JSON.stringify(result, null, 2));
  else {
    console.log(`Installed command: ${result.commandFile}${result.dryRun ? " (dry-run)" : ""}`);
    console.log(`User PATH ${result.pathUpdated ? "updated" : result.alreadyOnPath ? "already contains bin dir" : "not changed"}; autostart not registered.`);
    if (result.restartShellRequired) console.log("Open a new terminal to use the agent-bridge command.");
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
