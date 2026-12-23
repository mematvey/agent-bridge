import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(HERE, "desktop-watcher.mjs");

export function createDesktopWatcherController(options = {}) {
  const nodePath = options.nodePath ?? process.execPath;
  const script = options.script ?? SCRIPT;
  const env = options.env ?? process.env;
  const log = options.log ?? (() => {});
  const restartDelayMs = Number.isFinite(options.restartDelayMs) ? options.restartDelayMs : 1000;
  const restartMaxMs = Number.isFinite(options.restartMaxMs) ? options.restartMaxMs : 10000;

  let child = null;
  let onEvent = null;
  let stopping = false;
  let restartTimer = null;
  let restartAttempt = 0;
  let status = { state: "not-started", pid: null, error: null, restarts: 0, source: "native-handle-scan" };

  function setStatus(patch) {
    status = { ...status, ...patch };
  }

  function scheduleRestart(reason) {
    if (stopping) return;
    if (restartTimer) return;
    restartAttempt += 1;

    const delay = Math.min(restartMaxMs, restartDelayMs * 2 ** Math.max(0, restartAttempt - 1));
    log(`desktop watcher exited (${reason}); restarting in ${delay} ms`);
    restartTimer = setTimeout(() => {
      restartTimer = null;
      if (stopping) return;
      spawnChild();
    }, delay);
    restartTimer.unref?.();
  }

  function handleEvent(event) {
    if (!event || typeof event !== "object") return;

    if (event.type === "watcher-error" || event.type === "watcher-exit") {
      const message = event.message ?? event.stderr ?? `watcher exit code=${event.code}`;
      setStatus({ state: "error", error: String(message).slice(-500), pid: child?.pid ?? null });
      log(`desktop watcher error: ${status.error}`);
      onEvent?.(event);
      return;
    }

    if (status.state !== "running") {
      setStatus({ state: "running", error: null, source: event.source ?? status.source });
    }
    onEvent?.(event);
  }

  function spawnChild() {
    if (stopping) return;

    const args = [script, "--parent-pid", String(process.pid)];
    if (Number.isFinite(options.scanIntervalMs)) args.push("--scan-interval-ms", String(options.scanIntervalMs));
    if (Number.isFinite(options.snapshotIntervalMs)) args.push("--snapshot-interval-ms", String(options.snapshotIntervalMs));
    if (typeof options.matchRoot === "string" && options.matchRoot.trim()) args.push("--match-root", options.matchRoot.trim());
    if (options.trackCodex === false) args.push("--track-codex", "0");

    let proc;
    try {
      proc = spawn(nodePath, args, {
        env,
        cwd: options.cwd ?? HERE,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      setStatus({ state: "error", error: message, pid: null, restarts: status.restarts + 1 });
      log(`desktop watcher spawn failed: ${message}`);
      onEvent?.({ type: "watcher-error", message });
      scheduleRestart("spawn-failed");
      return;
    }

    child = proc;
    restartAttempt = 0;
    setStatus({ state: "starting", pid: proc.pid ?? null, error: null });

    let buffer = "";
    let stderr = "";
    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf("\n")) !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;

        try {
          const event = JSON.parse(line);
          handleEvent(event);
        } catch {
          log(`desktop watcher invalid event line: ${line.slice(0, 200)}`);
        }
      }
    });
    proc.stderr.setEncoding("utf8");
    proc.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (stderr.length > 4000) stderr = stderr.slice(-4000);
    });

    proc.on("error", (error) => {
      const message = error instanceof Error ? error.message : String(error);
      setStatus({ state: "error", error: message, pid: proc.pid ?? null });
      log(`desktop watcher process error: ${message}`);
    });

    proc.on("exit", (code, signal) => {
      if (child === proc) child = null;
      if (stopping) return;

      const detail = `code=${code ?? "null"} signal=${signal ?? "none"}${stderr.trim() ? ` stderr=${stderr.trim().slice(-300)}` : ""}`;
      setStatus({
        state: "stopped",
        error: detail,
        pid: null,
        restarts: status.restarts + 1
      });
      log(`desktop watcher exited ${detail}`);
      onEvent?.({ type: "watcher-exit", code, signal, stderr: stderr.trim().slice(-500) });
      scheduleRestart(detail);
    });
  }

  return {
    start(handler) {
      onEvent = handler;
      stopping = false;
      spawnChild();
    },
    async stop() {
      stopping = true;
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }

      setStatus({ state: "stopped", pid: null });
      const proc = child;
      child = null;
      if (!proc) return;

      try {
        proc.stdin?.end();
      } catch {
      }

      try {
        proc.kill();
      } catch {
      }

      await new Promise((resolve) => {
        if (proc.exitCode !== null && proc.exitCode !== undefined) {
          resolve();
          return;
        }

        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolve();
        };
        const timer = setTimeout(() => {
          try {
            proc.kill("SIGKILL");
          } catch {
          }
          finish();
        }, 1200);
        timer.unref?.();
        proc.once("exit", () => {
          clearTimeout(timer);
          finish();
        });
      });
    },
    getStatus() {
      return { ...status };
    }
  };
}

export function createWatcherDisabledStatus(reason = "disabled") {
  return { state: reason, pid: null, error: null, restarts: 0, source: null };
}
