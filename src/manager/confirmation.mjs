import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { readPidFile, isProcessAlive } from "./process-utils.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export function hasInteractiveConsole(stream = process.stdin) {
  return Boolean(stream && stream.isTTY === true);
}

export function needsConfirmation(action, options = {}) {
  if (options.confirmed === true) return false;
  return true;
}

export function decideConfirmation(action, options = {}) {
  if (options.nonInteractive === true) return { allowed: false, reason: "non-interactive" };
  if (options.yes === true) return { allowed: false, reason: "yes-flag-not-supported" };

  const interactive = options.interactive ?? hasInteractiveConsole(options.stdin);
  if (!interactive) return { allowed: false, reason: "headless-no-console" };

  return { allowed: true, reason: "interactive-prompt" };
}

export function confirmationPrompt(action) {
  return [
    `Confirm agent-bridge ${action} as the physical Windows user (${process.env.USERNAME ?? process.env.USER ?? "unknown"}).`,
    "This will start/stop local bridge processes on 127.0.0.1 only; nothing is registered for Windows logon autostart."
  ].join("\n");
}

export async function requestUserConfirmation(action, options = {}) {
  const prompt = options.prompt ?? confirmationPrompt;
  const stdin = options.stdin ?? process.stdin;
  const stdout = options.stdout ?? process.stdout;
  if (typeof options.confirm === "function") {
    return Boolean(await options.confirm(action));
  }

  if (!stdin || typeof stdin.isTTY !== "boolean" || !stdin.isTTY) {
    return false;
  }

  stdout.write(`${prompt(action)}\nType "yes" to confirm: `);
  return new Promise((resolve) => {
    let buffer = "";
    const onData = (chunk) => {
      buffer += String(chunk);
      if (!buffer.includes("\n")) return;

      stdin.off("data", onData);
      stdin.pause?.();
      resolve(buffer.trim().toLowerCase() === "yes");
    };

    stdin.setEncoding?.("utf8");
    stdin.resume?.();
    stdin.on("data", onData);
  });
}

export async function confirmFromDialog(action, options = {}) {
  const script = [
    "Add-Type -AssemblyName System.Windows.Forms",
    `$r=[System.Windows.Forms.MessageBox]::Show('${String(action).replace(/'/g, "''")} agent-bridge on 127.0.0.1?','agent-bridge',[System.Windows.Forms.MessageBoxButtons]::YesNo,[System.Windows.Forms.MessageBoxIcon]::Question)`,
    "if ($r -eq [System.Windows.Forms.DialogResult]::Yes) { exit 0 } else { exit 1 }"
  ].join("; ");

  const spawnImpl = options.spawn ?? (await import("node:child_process")).spawn;

  return new Promise((resolve) => {
    const child = spawnImpl(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-STA", "-Command", script],
      { windowsHide: false, stdio: "ignore" }
    );
    child.once("error", () => resolve(false));
    child.once("exit", (code) => resolve(code === 0));
  });
}

export function isManagedServiceEnabled(stateDir) {
  const record = readPidFile(path.join(stateDir, "supervisor.pid"));
  return Boolean(record?.pid && isProcessAlive(record.pid));
}

export function installPaths(options = {}) {
  const stateDir = path.resolve(options.stateDir);
  const binDir = path.resolve(options.binDir ?? path.join(stateDir, "bin"));

  return {
    stateDir,
    binDir,
    commandFile: path.join(binDir, "agent-bridge.cmd"),
    launcher: path.join(ROOT, "src", "cli", "agent-bridge.mjs"),
    repoRoot: ROOT
  };
}

export function renderCmdLauncher(nodePath, launcher, stateDir) {
  return [
    "@echo off",
    "setlocal",
    `set "AGENT_BRIDGE_STATE_DIR=${stateDir}"`,
    `"${nodePath}" "${launcher}" %*`
  ].join("\r\n");
}

export function isOwnStateDir(stateDir) {
  return existsSync(stateDir) && path.basename(path.resolve(stateDir)).toLowerCase() === "agentbridge";
}
