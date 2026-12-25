import { pathToFileURL } from "node:url";
import {
  ACCESS_MODES,
  DEFAULT_ACCESS_MODE,
  accessModeToChatSecurityLevel,
  clearSessionAccessSetting,
  describeSessionAccess,
  isValidAccessMode,
  readSessionAccessSetting,
  resolveSessionAccessDir,
  writeSessionAccessSetting
} from "../shared/session-access.mjs";

function parseArgs(argv) {
  const args = { _: [] };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }

    if (!arg.startsWith("--")) {
      args._.push(arg);
      continue;
    }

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
  console.log(`Usage: agent-bridge session-access <get|set|clear> [options]

Manages the persistent agent-bridge default confirmation mode for FUTURE new
MultiTool sessions created through agent-bridge. It is stored in the agent-bridge
state directory (session-access.json) and does not edit MultiTool settings,
opencode.json, permissions, or existing sessions.

Modes (for new sessions only):
  normal      omit MultiTool chatSecurityLevel (previous/default behavior)
  allow-all   explicit full access: MultiTool chatSecurityLevel=permissive

Commands:
  get | status             Show the persistent default (default: normal)
  set <normal|allow-all>   Set the persistent default for future new sessions;
                           "set normal" clears the override
  clear | reset | cancel   Cancel the override and restore the normal default

Options:
  --state-dir <path>       agent-bridge state directory (default: %LOCALAPPDATA%\\AgentBridge)
  --json                   print machine-readable JSON
  --help                   show this help`);

  return undefined;
}

export function getSessionAccess(options = {}) {
  const stateDir = resolveSessionAccessDir({ stateDir: options.stateDir });
  const setting = readSessionAccessSetting(stateDir);
  const described = describeSessionAccess(setting);

  return {
    ok: true,
    stateDir,
    ...described,
    effectiveMode: described.mode,
    chatSecurityLevel: accessModeToChatSecurityLevel(described.mode) ?? null
  };
}

export function setSessionAccess({ stateDir: requestedStateDir, mode } = {}) {
  const stateDir = resolveSessionAccessDir({ stateDir: requestedStateDir });

  if (!isValidAccessMode(mode)) {
    return { ok: false, error: `mode must be one of: ${ACCESS_MODES.join(", ")}` };
  }

  if (mode === DEFAULT_ACCESS_MODE) return clearSessionAccess(stateDir);

  const written = writeSessionAccessSetting(stateDir, mode);

  return {
    ok: true,
    stateDir,
    mode: written.mode,
    persistent: true,
    updatedAt: written.updatedAt,
    effectiveMode: written.mode,
    chatSecurityLevel: accessModeToChatSecurityLevel(written.mode) ?? null
  };
}

export function clearSessionAccess(requestedStateDir) {
  const stateDir = resolveSessionAccessDir({ stateDir: requestedStateDir });
  const cleared = clearSessionAccessSetting(stateDir);

  return {
    ok: true,
    stateDir,
    mode: cleared.mode,
    persistent: false,
    updatedAt: null,
    cleared: true,
    effectiveMode: cleared.mode,
    chatSecurityLevel: null
  };
}

export async function runSessionAccess(argv, io = {}) {
  const args = parseArgs(argv);
  const stdout = io.stdout ?? process.stdout;
  const stderr = io.stderr ?? process.stderr;
  const json = Boolean(args.json);

  if (args.help) {
    printHelp();
    return 0;
  }

  const command = args._[0] ?? "get";
  let result;

  try {
    if (command === "get" || command === "status" || command === "show") {
      result = getSessionAccess({ stateDir: args["state-dir"] });
    } else if (command === "set") {
      const mode = args._[1] ?? (typeof args.mode === "string" ? args.mode : undefined);
      if (!mode || !isValidAccessMode(mode)) {
        throw new Error(`set requires mode: ${ACCESS_MODES.join(", ")}`);
      }
      result = setSessionAccess({ stateDir: args["state-dir"], mode });
    } else if (command === "clear" || command === "reset" || command === "cancel" || command === "off") {
      result = clearSessionAccess(args["state-dir"]);
    } else {
      throw new Error(`unknown session-access command: ${command}`);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    result = { ok: false, error: message };
  }

  if (json) {
    stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.ok) {
    if (command === "set" || command === "clear" || command === "reset" || command === "cancel" || command === "off") {
      stdout.write(
        result.persistent
          ? `Persistent session access default set to ${result.mode}${result.chatSecurityLevel ? ` (chatSecurityLevel=${result.chatSecurityLevel})` : ""} for future new sessions\n`
          : "Persistent session access default cleared; future new sessions use normal behavior\n"
      );
    } else {
      stdout.write(
        `Session access default: ${result.mode}${result.persistent ? " (persistent)" : " (built-in default)"}${
          result.chatSecurityLevel ? ` chatSecurityLevel=${result.chatSecurityLevel}` : ""
        }\n`
      );
    }
  } else {
    stderr.write(`${result.error ?? "session-access failed"}\n`);
  }

  return result.ok ? 0 : 1;
}

async function main() {
  process.exitCode = await runSessionAccess(process.argv.slice(2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
