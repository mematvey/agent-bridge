import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTempDir, removeDir, waitFor, sleep } from "./helpers.mjs";
import { ensureLocalToken } from "../src/shared/auth.mjs";
import { loadPaperclipConfig, migratePaperclipLocalConfig, loadCredentials } from "../src/shared/paperclip-config.mjs";
import { findRouteByPaperclipExact, registerRoute, loadRoutes } from "../src/shared/routes.mjs";
import { migrateLegacyState } from "../src/shared/state.mjs";
import { stopManaged } from "../src/manager/lifecycle.mjs";
import { handshakeSupervisor, acquireSupervisorLock } from "../src/manager/control.mjs";
import { isProcessAlive, writePidFile } from "../src/manager/process-utils.mjs";
import { findCodexExecutable, parseWhereOutput } from "../src/manager/codex-locator.mjs";
import { installPlugin, PLUGIN_ENTRY } from "../src/install/plugin-provisioning.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NODE = process.execPath;

function runNode(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(NODE, args, {
      cwd: options.cwd ?? ROOT,
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"]
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));

    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();

    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;

      server.close(() => resolve(port));
    });
  });
}

test("Paperclip config migration loads local tokens/keys and global bridge token", () => {
  const project = createTempDir("ab007f-project-");
  const state = createTempDir("ab007f-state-");
  try {
    const legacy = path.join(project, ".agent-bridge");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(path.join(legacy, "paperclip.local.json"), JSON.stringify({
      companyId: "c-1",
      projectId: "p-1",
      agentId: "agent-1",
      webhookToken: "hook-secret",
      apiKey: "pc-secret",
      session: "ses_local",
      project: project
    }), "utf8");

    ensureLocalToken({ stateDir: state, token: "global-bridge-token" });
    const migrated = migratePaperclipLocalConfig({ stateDir: state, projectDir: project });

    assert.equal(migrated.migrated, true);
    assert.equal(existsSync(path.join(state, "paperclip.local.json")), true);
    assert.equal(readFileSync(path.join(legacy, "paperclip.local.json"), "utf8").includes("agent-1"), true);

    const config = loadPaperclipConfig({ stateDir: state, projectDir: project, env: {} });
    assert.equal(config.webhookToken, "hook-secret");
    assert.equal(config.apiKey, "pc-secret");
    assert.equal(config.bridgeToken, "global-bridge-token");
    assert.equal(config.mapping.agentId, "agent-1");
    assert.equal(config.dataDir, path.join(state, "paperclip"));
  } finally {
    removeDir(project);
    removeDir(state);
  }
});

test("credentials CLI stores per-agent secrets outside routes and redacts list output", async () => {
  const state = createTempDir("ab007f-cred-");
  const project = createTempDir("ab007f-routes-");
  try {
    registerRoute({ project, session: "ses_a", agentId: "agent-a", paperclipProjectId: "pc-a" }, { stateDir: state });
    const cli = path.join(ROOT, "src", "cli", "credentials.mjs");

    const set = await runNode([
      cli,
      "set",
      "--agent-id",
      "agent-b",
      "--api-key",
      "SECRET-A",
      "--webhook-token",
      "SECRET-W",
      "--session",
      "ses_b",
      "--project",
      project,
      "--paperclip-project",
      "pc-b",
      "--state-dir",
      state,
      "--json"
    ]);
    assert.equal(set.code, 0, set.stderr);
    assert.equal(set.stdout.includes("SECRET-A"), false);

    const list = await runNode([cli, "list", "--state-dir", state, "--json"]);
    assert.equal(list.code, 0, list.stderr);
    assert.equal(list.stdout.includes("SECRET-A"), false);
    assert.equal(list.stdout.includes("SECRET-W"), false);

    const parsed = JSON.parse(list.stdout);
    const b = parsed.credentials.find((item) => item.agentId === "agent-b");
    assert.equal(b.apiKey, "configured");
    assert.equal(b.paperclipProjectId, "pc-b");

    const stored = loadCredentials({ stateDir: state });
    assert.equal(stored.credentials["agent-b"].apiKey, "SECRET-A");
    assert.equal(readFileSync(path.join(state, "routes.json"), "utf8").includes("SECRET-A"), false);

    const routes = loadRoutes({ stateDir: state }).routes;
    assert.equal(findRouteByPaperclipExact({ routes }, { agentId: "agent-a", projectId: "pc-a", companyId: null }).session, "ses_a");
    assert.equal(findRouteByPaperclipExact({ routes }, { agentId: "agent-a", projectId: "pc-foreign", companyId: null }), null);
  } finally {
    removeDir(state);
    removeDir(project);
  }
});

test("legacy pending tasks are merged during migration without duplicates", () => {
  const project = createTempDir("ab007f-mig-project-");
  const state = createTempDir("ab007f-mig-state-");
  try {
    const legacy = path.join(project, ".agent-bridge");
    mkdirSync(legacy, { recursive: true });
    writeFileSync(path.join(state, "tasks.jsonl"), '{"id":"task_old","status":"completed"}\n', "utf8");
    writeFileSync(path.join(legacy, "tasks.jsonl"), '{"id":"task_old","status":"completed"}\n{"id":"task_pending","status":"queued"}\n', "utf8");
    writeFileSync(path.join(legacy, "results.jsonl"), '{"taskId":"task_old","status":"completed"}\n', "utf8");
    const first = migrateLegacyState({ legacyDataDir: legacy, stateDir: state });
    assert.equal(first.migrated, true);
    const text = readFileSync(path.join(state, "tasks.jsonl"), "utf8");
    assert.equal((text.match(/task_old/g) ?? []).length, 1);
    assert.match(text, /task_pending/);
    const second = migrateLegacyState({ legacyDataDir: legacy, stateDir: state });
    assert.equal(second.copied.length, 0);
  } finally {
    removeDir(project);
    removeDir(state);
  }
});

test("CLI wrapper preserves registry stdout and global submit uses global token from another cwd", async () => {
  const state = createTempDir("ab007f-cli-state-");
  const otherCwd = createTempDir("ab007f-cli-cwd-");
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    server.lastRequest = { url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) };
    const payload = JSON.stringify({ taskId: "task_x", status: "completed" });
    res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
    res.end(payload);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    writeFileSync(path.join(state, "token"), "global-submit-token\n", "utf8");
    const env = { ...process.env, AGENT_BRIDGE_STATE_DIR: state };
    const cli = path.join(ROOT, "src", "cli", "agent-bridge.mjs");

    const reg = await runNode([
      cli,
      "register",
      "--state-dir",
      state,
      "--project",
      "C:\\work\\global",
      "--session",
      "ses_global",
      "--agent-id",
      "agent-g",
      "--json"
    ], { env });
    assert.equal(reg.code, 0, reg.stderr);
    assert.equal(JSON.parse(reg.stdout).route.session, "ses_global");

    const list = await runNode([cli, "list", "--state-dir", state, "--json"], { env });
    assert.equal(list.code, 0, list.stderr);
    assert.equal(JSON.parse(list.stdout).routes.length, 1);

    const port = server.address().port;
    const submit = await runNode([
      path.join(ROOT, "src", "cli", "agent-bridge.mjs"),
      "submit-result",
      "--task",
      "task_x",
      "--status",
      "completed",
      "--receipt",
      "r",
      "--result",
      "ok",
      "--url",
      `http://127.0.0.1:${port}`,
      "--json"
    ], { cwd: otherCwd, env });
    assert.equal(submit.code, 0, submit.stderr);
    assert.equal(JSON.parse(submit.stdout).status, "completed");
    assert.equal(server.lastRequest.url, "/tasks/task_x/result");
    assert.equal(server.lastRequest.headers.authorization, "Bearer global-submit-token");
  } finally {
    await new Promise((resolve) => server.close(resolve));
    removeDir(state);
    removeDir(otherCwd);
  }
});

test("supervisor integration: config loading, status CLI, restart, cooperative stop, no orphans", async () => {
  const state = createTempDir("ab007f-sup-state-");
  const project = createTempDir("ab007f-sup-project-");
  const servicePort = await freePort();
  const paperclipPort = await freePort();
  const legacy = path.join(project, ".agent-bridge");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(path.join(legacy, "paperclip.local.json"), JSON.stringify({
    companyId: "c-int",
    projectId: "p-int",
    agentId: "agent-int",
    webhookToken: "hook-int",
    apiKey: "api-int",
    session: "ses_int",
    project
  }), "utf8");
  const env = {
    ...process.env,
    AGENT_BRIDGE_STATE_DIR: state,
    AGENT_BRIDGE_PROJECT_DIR: project,
    AGENT_BRIDGE_PORT: String(servicePort),
    AGENT_BRIDGE_PAPERCLIP_PORT: String(paperclipPort),
    AGENT_BRIDGE_CODEX_PATH: path.join(project, "missing-codex.exe")
  };
  const supervisor = spawn(NODE, [path.join(ROOT, "src", "manager", "supervisor.mjs"), "--state-dir", state, "--project-dir", project], {
    cwd: ROOT,
    env,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"]
  });
  let supervisorLog = "";
  supervisor.stdout.on("data", (chunk) => (supervisorLog += chunk));
  supervisor.stderr.on("data", (chunk) => (supervisorLog += chunk));

  const logFile = path.join(state, "supervisor.log");
  try {
    await waitFor(
      async () => (await handshakeSupervisor(state, { timeoutMs: 400 })).ok && existsSync(path.join(state, "supervisor.pid")),
      { timeout: 10000 }
    );
    const pidRecord = JSON.parse(readFileSync(path.join(state, "supervisor.pid"), "utf8"));
    assert.equal(pidRecord.pid, supervisor.pid);

    await waitFor(async () => {
      try {
        const a = await fetch(`http://127.0.0.1:${servicePort}/health`);
        const b = await fetch(`http://127.0.0.1:${paperclipPort}/health`);
        return a.ok && b.ok;
      } catch {
        return false;
      }
    }, { timeout: 10000 });
    assert.equal(existsSync(path.join(state, "paperclip.local.json")), true);
    assert.equal(existsSync(path.join(project, ".agent-bridge", "paperclip.local.json")), true);

    const runs = await fetch(`http://127.0.0.1:${paperclipPort}/runs`, { headers: { Authorization: "Bearer hook-int" } });
    assert.equal(runs.status, 200);

    const status = await runNode([
      path.join(ROOT, "src", "cli", "agent-bridge.mjs"),
      "status",
      "--state-dir",
      state,
      "--json"
    ], { cwd: project, env });
    assert.equal(status.code, 0, status.stderr);
    const parsed = JSON.parse(status.stdout);
    assert.equal(parsed.supervisor.alive, true);
    assert.equal(parsed.supervisor.owned, true);
    assert.equal(parsed.health.service.ok, true);
    assert.equal(parsed.health.paperclip.ok, true);

    const logText = readFileSync(logFile, "utf8");
    const starts = [...logText.matchAll(/started service pid=(\d+)/g)].map((m) => Number(m[1]));
    assert.ok(starts.length >= 1);

    const oldChild = starts[starts.length - 1];
    process.kill(oldChild);
    await waitFor(() => {
      const text = readFileSync(logFile, "utf8");
      const found = [...text.matchAll(/started service pid=(\d+)/g)].map((m) => Number(m[1])).filter((pid) => pid !== oldChild);
      return found.length > 0 && found[found.length - 1];
    }, { timeout: 10000 });

    await waitFor(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${servicePort}/health`);
        return response.ok;
      } catch {
        return false;
      }
    }, { timeout: 8000 });

    const stopped = await stopManaged(state, { timeoutMs: 10000 });
    assert.equal(stopped.stopped, true, JSON.stringify(stopped));
    await waitFor(() => !isProcessAlive(pidRecord.pid), { timeout: 5000 });

    const finalLog = readFileSync(logFile, "utf8");
    const allPids = [...finalLog.matchAll(/started (?:service|paperclip) pid=(\d+)/g)].map((m) => Number(m[1]));
    await waitFor(() => allPids.every((pid) => !isProcessAlive(pid)), { timeout: 5000 });
  } finally {
    const stopped = await stopManaged(state, { timeoutMs: 3000 }).catch(() => null);
    if (!stopped?.stopped && isProcessAlive(supervisor.pid)) {
      try {
        process.kill(supervisor.pid);
      } catch {
      }
    }
    removeDir(project);
    removeDir(state);
  }
});

test("stop refuses unverified live PID and lock does not steal foreign live PID", async () => {
  const state = createTempDir("ab007f-safety-");
  try {
    writePidFile(path.join(state, "supervisor.pid"), { pid: process.pid, state: "running" });

    const stop = await stopManaged(state, { isAlive: () => true });
    assert.equal(stop.stopped, false);
    assert.equal(stop.reason, "unverified-pid");

    const lock = await acquireSupervisorLock(state, { pid: process.pid, instanceId: "new" }, { isAlive: () => true, handshakeWaitMs: 0 });
    assert.equal(lock.acquired, true);
  } finally {
    removeDir(state);
  }
});

test("codex resolver skips cmd shims and finds versioned WindowsApps packages", () => {
  const local = createTempDir("ab007f-codex-");
  try {
    const apps = path.join(local, "Microsoft", "WindowsApps");
    const pkg = path.join(apps, "OpenAI.CodexPrimaryRuntime.v26-1221-1159-0");
    mkdirSync(pkg, { recursive: true });
    const exe = path.join(pkg, "codex.exe");
    writeFileSync(exe, "MZ", "utf8");
    if (process.platform === "win32") {
      const found = findCodexExecutable({ env: { LOCALAPPDATA: local, ProgramFiles: path.join(local, "none") }, execFileSyncImpl: () => "C:\\x\\codex.cmd\n" });
      assert.equal(found, exe);
    }

    const parsed = parseWhereOutput("C:\\x\\codex.cmd\r\nC:\\x\\codex.exe\r\n");
    if (process.platform === "win32") assert.deepEqual(parsed, ["C:\\x\\codex.exe"]);
  } finally {
    removeDir(local);
  }
});

test("codex resolver chooses packaged command-line executable over the desktop GUI", () => {
  if (process.platform !== "win32") return;
  const local = createTempDir("ab007f-codex-desktop-");
  try {
    const app = path.join(local, "Microsoft", "WindowsApps", "OpenAI.Codex_26.1215.9514.0", "app");
    mkdirSync(path.join(app, "resources"), { recursive: true });
    const gui = path.join(app, "Codex.exe");
    const cli = path.join(app, "resources", "codex.exe");
    writeFileSync(gui, "MZ", "utf8");
    writeFileSync(cli, "MZ", "utf8");
    const found = findCodexExecutable({
      env: { LOCALAPPDATA: local, ProgramFiles: path.join(local, "none") },
      execFileSyncImpl: () => gui
    });
    assert.equal(found, cli);
  } finally {
    removeDir(local);
  }
});

test("global plugin provisioning dedupes global config and leaves project opencode.json untouched", () => {
  const dir = createTempDir("ab007f-plugin-");
  try {
    const globalFile = path.join(dir, ".config", "gigatool", "opencode.json");
    const projectFile = path.join(dir, "project", "opencode.json");
    mkdirSync(path.dirname(globalFile), { recursive: true });
    mkdirSync(path.dirname(projectFile), { recursive: true });
    const projectRaw = JSON.stringify({ theme: "x", plugin: [[PLUGIN_ENTRY, { serviceUrl: "http://127.0.0.1:47821" }], "keep"] });
    writeFileSync(globalFile, JSON.stringify({ plugin: ["other", [PLUGIN_ENTRY, { serviceUrl: "http://127.0.0.1:47821" }], [PLUGIN_ENTRY, { serviceUrl: "http://127.0.0.1:47821" }]] }), "utf8");
    writeFileSync(projectFile, projectRaw, "utf8");
    const result = installPlugin({ configFile: globalFile, projectDir: path.join(dir, "project"), serviceUrl: "http://127.0.0.1:47821" });
    assert.equal(result.action, "dedupe");
    assert.equal(result.changed, true);
    assert.equal(result.removedProjectEntries, 0);
    assert.equal(result.projectChanged, false);
    const globalConfig = JSON.parse(readFileSync(globalFile, "utf8"));
    assert.equal(globalConfig.plugin.filter((entry) => Array.isArray(entry) && entry[0] === PLUGIN_ENTRY).length, 1);
    assert.equal(globalConfig.plugin.includes("other"), true);
    assert.equal(readFileSync(projectFile, "utf8"), projectRaw);
  } finally {
    removeDir(dir);
  }
});

test("global plugin provisioning does not touch project opencode.json of the root repo", () => {
  const dir = createTempDir("ab007f-root-plugin-");
  try {
    const globalFile = path.join(dir, ".config", "gigatool", "opencode.json");
    mkdirSync(path.dirname(globalFile), { recursive: true });
    writeFileSync(globalFile, JSON.stringify({ plugin: ["other"] }), "utf8");
    const result = installPlugin({ configFile: globalFile, projectDir: ROOT, serviceUrl: "http://127.0.0.1:47821" });
    assert.equal(result.changed, true);
    assert.equal(result.removedProjectEntries, 0);
    const globalConfig = JSON.parse(readFileSync(globalFile, "utf8"));
    assert.equal(globalConfig.plugin.filter((entry) => Array.isArray(entry) && entry[0] === PLUGIN_ENTRY).length, 1);
  } finally {
    removeDir(dir);
  }
});
