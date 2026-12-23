import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createCodexDaemonManager,
  formatDaemonStatus,
  isDaemonHelperProcess,
  isManagedDaemonProcess,
  isProcessForCodexHome,
  listCodexProcesses,
  resolveCodexCliPath,
  runCodexCli
} from "../src/manager/codex-daemon.mjs";
import { removeDir, sleep } from "./helpers.mjs";

const cliProbeEnv = { ...process.env };
delete cliProbeEnv.AGENT_BRIDGE_CODEX_CLI;
delete cliProbeEnv.AGENT_BRIDGE_CODEX_CLI_PATH;
delete cliProbeEnv.AGENT_BRIDGE_LOCALAPPDATA;
const realCliPath = resolveCodexCliPath({ env: cliProbeEnv });
const skipReal =
  process.platform !== "win32" ||
  !existsSync(realCliPath) ||
  process.env.AGENT_BRIDGE_REAL_DAEMON_TEST !== "1";

test(
  "AB-015 real isolated npm daemon with short CODEX_HOME: version RPC ready without Node socket stat and owner=auto error recovery",
  { skip: skipReal, timeout: 90000 },
  async () => {
    // Keep the path short because Windows AF_UNIX socket paths are limited,
    // and keep it outside the system temp dir (the Codex CLI refuses helper
    // installation inside %TEMP%). Everything lives under this isolated root.
    const root = path.join(
      os.homedir(),
      `ab15r-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 6)}`
    );
    const stateDir = path.join(root, "state");
    const codexHome = path.join(root, "ch");
    const env = { ...process.env, CODEX_HOME: codexHome, AGENT_BRIDGE_LOCALAPPDATA: root };
    delete env.AGENT_BRIDGE_CODEX_CLI;
    delete env.AGENT_BRIDGE_CODEX_CLI_PATH;
    mkdirSync(stateDir, { recursive: true });
    mkdirSync(codexHome, { recursive: true });

    const createManager = () =>
      createCodexDaemonManager({
        stateDir,
        env,
        cliPath: realCliPath,
        listProcesses: () => listCodexProcesses({ env }),
        sleep: (ms) => sleep(Math.min(ms, 100)),
        pollMs: 100,
        readyTimeoutMs: 10000,
        startTimeoutMs: 20000,
        stopTimeoutMs: 10000,
        stopReadyTimeoutMs: 8000,
        versionTimeoutMs: 5000,
        helperVerifyTimeoutMs: 2000,
        retryBaseMs: 60000,
        retryMaxMs: 120000,
        log: () => {}
      });

    const manager = createManager();
    let second = null;
    try {
      await manager.ready;
      const opened = await manager.handleDesktopSnapshot({ open: true, pids: [1], source: "ab015-real" });
      assert.equal(opened.status, "running", JSON.stringify(opened));
      assert.equal(opened.owner, "auto");
      assert.equal(opened.lastError, null);
      assert.equal(opened.pendingHelperCleanup, null);
      assert.ok(opened.pid);
      assert.ok(opened.identity?.birthTime);
      assert.equal(opened.socketPath, path.join(codexHome, "app-server-control", "app-server-control.sock"));
      assert.match(opened.cliVersion ?? "", /^\d+\.\d+\.\d+/);
      assert.match(opened.appServerVersion ?? "", /^\d+\.\d+\.\d+/);
      assert.equal(opened.cliVersion, "0.179.0");

      // Real Windows AF_UNIX socket: authoritative RPC is ready even though
      // Node may not be able to stat the socket path.
      const text = formatDaemonStatus(manager.getStatus());
      assert.match(text, /daemon: running owner=auto/);
      assert.match(text, /socket: .*\(ready\)/);
      assert.doesNotMatch(text, /not-ready/);

      const daemonPid = opened.pid;
      const procs = await listCodexProcesses({ env });
      const helper = procs.find(
        (proc) => isDaemonHelperProcess(proc) && isProcessForCodexHome(proc, codexHome)
      );
      assert.ok(helper, "real daemon helper is visible");
      const identityBirth = opened.identity.birthTime;
      manager.dispose();

      // Reproduce the persisted error state from the bug and recover without
      // restarting/killing the real daemon or its helper.
      const stateFile = path.join(stateDir, "codex-daemon.json");
      const persisted = JSON.parse(readFileSync(stateFile, "utf8"));
      writeFileSync(
        stateFile,
        `${JSON.stringify(
          {
            ...persisted,
            status: "error",
            lastError: "daemon socket/version verification failed (socket-missing)",
            startFailure: { at: new Date().toISOString(), reason: "ab015-real", error: "socket-missing" },
            pendingHelperCleanup: {
              runStartedAt: identityBirth,
              codexHome,
              helpers: [{ pid: helper.pid }],
              cleanupFailed: false,
              source: "failed-start-cleanup",
              updatedAt: new Date().toISOString()
            }
          },
          null,
          2
        )}\n`,
        "utf8"
      );

      second = createManager();
      await second.ready;

      const recovered = second.getStatus();
      assert.equal(recovered.status, "running", JSON.stringify(recovered));
      assert.equal(recovered.owner, "auto");
      assert.equal(recovered.pid, daemonPid);
      assert.equal(recovered.identity?.birthTime, identityBirth);
      assert.equal(recovered.lastError, null);
      assert.equal(recovered.startFailure, null);
      assert.equal(recovered.pendingHelperCleanup, null);

      const procsAfter = await listCodexProcesses({ env });
      const daemonStill = procsAfter.find((proc) => proc.pid === daemonPid);
      assert.ok(daemonStill && isManagedDaemonProcess(daemonStill), "same real daemon process is still running");
      assert.ok(
        procsAfter.some((proc) => proc.pid === helper.pid && isDaemonHelperProcess(proc)),
        "real daemon helper was not killed by recovery"
      );
    } finally {
      second?.dispose();
      await manager.shutdown({ reason: "ab015-real-cleanup" }).catch(() => null);
      await second?.shutdown({ reason: "ab015-real-cleanup" }).catch(() => null);
      // Verify cleanup: stop daemon via real CLI if something remains, then
      // only targeted cleanup of processes whose executable is inside root.
      await runCodexCli(realCliPath, ["app-server", "daemon", "stop"], {
        env,
        codexHome,
        timeoutMs: 8000
      }).catch(() => null);
      await sleep(400);
      let remaining = [];
      try {
        remaining = (await listCodexProcesses({ env })).filter(
          (proc) =>
            isProcessForCodexHome(proc, codexHome) &&
            (isManagedDaemonProcess(proc) || isDaemonHelperProcess(proc))
        );
      } catch {
      }
      for (const proc of remaining) {
        try {
          process.kill(proc.pid);
        } catch {
        }
      }
      // The real daemon may briefly keep files open while exiting (and may
      // have started a background plugin sync), so retry directory removal.
      for (let attempt = 0; attempt < 40 && existsSync(root); attempt += 1) {
        removeDir(root);
        if (existsSync(root)) await sleep(250);
      }
    }
  }
);
