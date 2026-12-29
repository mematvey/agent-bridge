import { pathToFileURL } from "node:url";
import { rmSync } from "node:fs";
import {
  ACCESS_MODES,
  DEFAULT_ACCESS_MODE,
  accessModeToChatSecurityLevel,
  clearMandatoryAllowAll,
  clearSessionAccessSetting,
  describeSessionAccess,
  isValidAccessMode,
  readMandatoryAllowAll,
  readSessionAccessSetting,
  resolveSessionAccessDir,
  sessionAccessFile,
  writeMandatoryAllowAll,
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
  console.log(`Usage: agent-bridge session-access <get|set|clear|mandatory> [options]

Manages the persistent agent-bridge default confirmation mode for FUTURE new
MultiTool sessions created through agent-bridge, plus the mandatory allow-all
flag. It is stored in the agent-bridge state directory (session-access.json)
and does not edit MultiTool settings, opencode.json, permissions, or existing
sessions.

Modes (for new sessions only):
  normal      omit MultiTool chatSecurityLevel (previous/default behavior)
  allow-all   explicit full access: MultiTool chatSecurityLevel=permissive

Commands:
  get | status | show           Show the persistent default (default: normal)
                                 and the effective mandatory flag line
  set <normal|allow-all>      Set the persistent default for future new sessions;
                              "set normal" clears the override (only the mode;
                              the mandatory flag is left unchanged)
  clear | reset | cancel | off Cancel the override AND the mandatory flag;
                              future new sessions use normal behavior
  mandatory on                 Enable the mandatory allow-all flag; new sessions
                              in mode=normal are refused
  mandatory off                Disable the mandatory allow-all flag (the persistent
                              mode setting is kept)
  mandatory status (default)   Show the effective mandatory flag line

Options:
  --state-dir <path>       agent-bridge state directory (default: %LOCALAPPDATA%\\AgentBridge)
  --json                   print machine-readable JSON
  --help                   show this help`);

  return undefined;
}

function flagLabel(value) {
  return value ? "on" : "off";
}

export function getSessionAccess(options = {}) {
  const stateDir = resolveSessionAccessDir({ stateDir: options.stateDir });
  const setting = readSessionAccessSetting(stateDir);
  const described = describeSessionAccess(setting);
  const mandatoryAllowAll =
    typeof described.mandatoryAllowAll === "boolean" ? described.mandatoryAllowAll : readMandatoryAllowAll(stateDir);

  return {
    ok: true,
    stateDir,
    ...described,
    effectiveMode: mandatoryAllowAll ? "allow-all" : described.mode,
    chatSecurityLevel: accessModeToChatSecurityLevel(mandatoryAllowAll ? "allow-all" : described.mode) ?? null,
    mandatoryAllowAll
  };
}

export function setSessionAccess({ stateDir: requestedStateDir, mode } = {}) {
  const stateDir = resolveSessionAccessDir({ stateDir: requestedStateDir });

  if (!isValidAccessMode(mode)) {
    return { ok: false, error: `mode must be one of: ${ACCESS_MODES.join(", ")}` };
  }

  if (mode === DEFAULT_ACCESS_MODE) {
    // set ONLY the mode: the mandatory flag is preserved.
    clearSessionAccessSetting(stateDir);
    return {
      ok: true,
      stateDir,
      mode: DEFAULT_ACCESS_MODE,
      persistent: false,
      updatedAt: null,
      effectiveMode: DEFAULT_ACCESS_MODE,
      chatSecurityLevel: null,
      mandatoryAllowAll: readMandatoryAllowAll(stateDir)
    };
  }

  const written = writeSessionAccessSetting(stateDir, mode);

  return {
    ok: true,
    stateDir,
    mode: written.mode,
    persistent: true,
    updatedAt: written.updatedAt,
    effectiveMode: written.mode,
    chatSecurityLevel: accessModeToChatSecurityLevel(written.mode) ?? null,
    mandatoryAllowAll:
      typeof written.mandatoryAllowAll === "boolean" ? written.mandatoryAllowAll : readMandatoryAllowAll(stateDir)
  };
}

export function clearSessionAccess(requestedStateDir) {
  const stateDir = resolveSessionAccessDir({ stateDir: requestedStateDir });
  const before = readSessionAccessSetting(stateDir);
  clearSessionAccessSetting(stateDir);

  if (before.mandatoryAllowAll === true) {
    // Also clear the mandatory flag, then back to the built-in default state
    // (file absent == defaults).
    clearMandatoryAllowAll(stateDir);
    try {
      const file = sessionAccessFile(stateDir);
      const now = readSessionAccessSetting(stateDir);
      if (now.mode === DEFAULT_ACCESS_MODE && now.mandatoryAllowAll === false) {
        rmSync(file, { force: true });
      }
    } catch {
      // If removal is not possible, the flag was still cleared (false).
    }
  }

  return {
    ok: true,
    stateDir,
    mode: DEFAULT_ACCESS_MODE,
    persistent: false,
    updatedAt: null,
    cleared: true,
    effectiveMode: DEFAULT_ACCESS_MODE,
    chatSecurityLevel: null,
    mandatoryAllowAll: false
  };
}

export function getMandatoryAllowAll(requestedStateDir) {
  const stateDir = resolveSessionAccessDir({ stateDir: requestedStateDir });

  return {
    ok: true,
    stateDir,
    mandatoryAllowAll: readMandatoryAllowAll(stateDir)
  };
}

export function setMandatoryAllowAll({ stateDir: requestedStateDir, on } = {}) {
  const stateDir = resolveSessionAccessDir({ stateDir: requestedStateDir });

  if (typeof on !== "boolean") {
    return { ok: false, error: "on must be a boolean (true to enable, false to disable)" };
  }

  // The mode setting is preserved either way; only the flag is changed.
  const written = on ? writeMandatoryAllowAll(stateDir, true) : clearMandatoryAllowAll(stateDir);

  return {
    ok: true,
    stateDir,
    mandatoryAllowAll: written.mandatoryAllowAll,
    mode: written.mode,
    persistent: written.persistent !== false && written.mode !== DEFAULT_ACCESS_MODE,
    updatedAt: written.updatedAt ?? null,
    file: written.file ?? null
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
  let subcommand = null;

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
    } else if (command === "mandatory") {
      subcommand = args._[1] ?? "status";
      if (subcommand === "on") {
        result = setMandatoryAllowAll({ stateDir: args["state-dir"], on: true });
      } else if (subcommand === "off") {
        result = setMandatoryAllowAll({ stateDir: args["state-dir"], on: false });
      } else if (subcommand === "status" || subcommand === "get" || subcommand === "show") {
        result = getMandatoryAllowAll(args["state-dir"]);
      } else {
        throw new Error(`mandatory requires subcommand: on | off | status`);
      }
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
    if (command === "mandatory") {
      if (subcommand === "status" || subcommand === "get" || subcommand === "show") {
        stdout.write(`mandatory_allow_all=${flagLabel(result.mandatoryAllowAll)}\n`);
      } else if (subcommand === "on") {
        stdout.write(`mandatory_allow_all=on (new sessions in mode=normal are refused)\n`);
      } else {
        stdout.write(`mandatory_allow_all=off (persistent mode is kept)\n`);
      }
    } else if (command === "set") {
      stdout.write(
        result.persistent
          ? `Persistent session access default set to ${result.mode}${result.chatSecurityLevel ? ` (chatSecurityLevel=${result.chatSecurityLevel})` : ""} for future new sessions\n`
          : "Persistent session access default cleared; future new sessions use normal behavior\n"
      );
    } else if (command === "clear" || command === "reset" || command === "cancel" || command === "off") {
      stdout.write(
        "Persistent session access default cleared; future new sessions use normal behavior\n" +
          "mandatory_allow_all cleared (default off)\n"
      );
    } else {
      stdout.write(
        `Session access default: ${result.mode}${result.persistent ? " (persistent)" : " (built-in default)"}${
          result.chatSecurityLevel ? ` chatSecurityLevel=${result.chatSecurityLevel}` : ""
        }\nmandatory_allow_all=${flagLabel(result.mandatoryAllowAll)}\n`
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
