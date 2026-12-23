import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PS1 = path.join(HERE, "desktop-watcher.ps1");

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (!arg.startsWith("--")) continue;

    const equals = arg.indexOf("=");
    if (equals !== -1) {
      args[arg.slice(2, equals)] = arg.slice(equals + 1);
    } else {
      args[arg.slice(2)] = argv[index + 1];
      index += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));
const parentPid = Number.parseInt(args["parent-pid"] ?? String(process.pid), 10);
const scanIntervalMs = Number.parseInt(args["scan-interval-ms"] ?? process.env.AGENT_BRIDGE_WATCH_SCAN_MS ?? "1000", 10);
const snapshotIntervalMs = Number.parseInt(args["snapshot-interval-ms"] ?? process.env.AGENT_BRIDGE_WATCH_SNAPSHOT_MS ?? "30000", 10);
const matchRoot = args["match-root"] ?? process.env.AGENT_BRIDGE_DESKTOP_MATCH_ROOT ?? "";
const trackCodex = args["track-codex"] === "0" ? 0 : 1;

function send(event) {
  try {
    process.stdout.write(`${JSON.stringify(event)}\n`);
  } catch {
  }
}

let shuttingDown = false;
let psChild = null;

function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;

  try {
    psChild?.kill();
  } catch {
  }

  setTimeout(() => process.exit(code), 30);
  setTimeout(() => process.exit(code), 300).unref?.();
}

const psArgs = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-File",
  PS1,
  "-ParentPid",
  String(process.pid),
  "-ScanIntervalMs",
  String(Number.isInteger(scanIntervalMs) && scanIntervalMs >= 25 ? scanIntervalMs : 1000),
  "-SnapshotIntervalMs",
  String(Number.isInteger(snapshotIntervalMs) && snapshotIntervalMs >= 1000 ? snapshotIntervalMs : 30000),
  "-TrackCodex",
  String(trackCodex)
];

if (typeof matchRoot === "string" && matchRoot.trim()) {
  psArgs.push("-MatchRoot", matchRoot.trim());
}

try {
  psChild = spawn("powershell.exe", psArgs, {
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
} catch (error) {
  send({ type: "watcher-error", message: error instanceof Error ? error.message : String(error) });
  process.exit(1);
}

let buffer = "";
psChild.stdout.setEncoding("utf8");
psChild.stdout.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\n")) !== -1) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;

    try {
      const event = JSON.parse(line);
      if (event && typeof event === "object") send(event);
    } catch {
      send({ type: "watcher-log", message: line.slice(0, 500) });
    }
  }
});

let stderrBuffer = "";
psChild.stderr.setEncoding("utf8");
psChild.stderr.on("data", (chunk) => {
  stderrBuffer += chunk;
  if (stderrBuffer.length > 4000) stderrBuffer = stderrBuffer.slice(-4000);
});

psChild.once("error", (error) => {
  send({ type: "watcher-error", message: error instanceof Error ? error.message : String(error) });
  if (!shuttingDown) {
    shuttingDown = true;
    process.exit(1);
  }
});

psChild.once("exit", (code, signal) => {
  if (shuttingDown) {
    process.exit(0);
    return;
  }
  send({
    type: "watcher-exit",
    code: code ?? null,
    signal: signal ?? null,
    stderr: stderrBuffer.trim().slice(-1500)
  });
  process.exit(code && code !== 0 ? code : 1);
});

process.stdin.resume();
process.stdin.on("end", () => shutdown(0));
process.stdin.on("close", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
process.on("SIGINT", () => shutdown(0));
process.on("SIGBREAK", () => shutdown(0));
process.stdout.on("error", () => shutdown(0));
