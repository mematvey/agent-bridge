import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  findRouteByPaperclip,
  loadRoutes,
  registerRoute,
  resolveTaskRoute,
  validateThreadId
} from "../src/shared/routes.mjs";
import { migrateLegacyState, normalizeKeyDirectory } from "../src/shared/state.mjs";
import { installPlugin, PLUGIN_ENTRY } from "../src/install/plugin-provisioning.mjs";
import { findCodexExecutable, parseWhereOutput } from "../src/manager/codex-locator.mjs";
import { requestUserConfirmation, needsConfirmation, renderCmdLauncher } from "../src/manager/confirmation.mjs";
import { stopManaged, listSupervisorProcesses } from "../src/manager/lifecycle.mjs";
import { createTempDir, removeDir, TEST_TOKEN } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runNode(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: options.cwd ?? ROOT, windowsHide: true });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));

    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("state migration copies legacy token/data without deleting source and normalizes Windows paths", () => {
  const project = createTempDir("ab007-project-");
  const stateDir = createTempDir("ab007-state-");
  try {
    const legacy = path.join(project, ".agent-bridge");
    mkdirSync(legacy, { recursive: true });

    writeFileSync(path.join(legacy, "token"), "legacy-token\n", "utf8");
    writeFileSync(path.join(legacy, "tasks.jsonl"), '{"id":"task_1"}\n', "utf8");
    writeFileSync(path.join(legacy, "results.jsonl"), '{"taskId":"task_1","status":"completed"}\n', "utf8");
    writeFileSync(path.join(legacy, "paperclip.local.json"), '{"agentId":"agent-1"}\n', "utf8");

    const result = migrateLegacyState({ legacyDataDir: legacy, stateDir });
    assert.equal(result.migrated, true);
    assert.equal(readFileSync(path.join(stateDir, "token"), "utf8").trim(), "legacy-token");
    assert.match(readFileSync(path.join(stateDir, "tasks.jsonl"), "utf8"), /task_1/);
    assert.match(readFileSync(path.join(stateDir, "results.jsonl"), "utf8"), /task_1/);
    assert.match(readFileSync(path.join(stateDir, "paperclip.local.json"), "utf8"), /agent-1/);
    assert.equal(readFileSync(path.join(legacy, "token"), "utf8").trim(), "legacy-token");

    const again = migrateLegacyState({ legacyDataDir: legacy, stateDir });
    assert.equal(again.copied.length, 0);
    assert.equal(normalizeKeyDirectory("C:\\Work\\Project\\"), normalizeKeyDirectory("c:/work/project"));
  } finally {
    removeDir(project);
    removeDir(stateDir);
  }
});

test("route registry registers project/session/thread, normalizes paths, survives reload and routes results", () => {
  const stateDir = createTempDir("ab007-routes-");
  try {
    const threadA = "11111111-1111-4111-8111-111111111111";
    const threadB = "22222222-2222-4222-8222-222222222222";

    const a = registerRoute({ project: "C:\\Work\\ProjectA\\", session: "ses_a", codexThread: threadA, agentId: "agent-a", paperclipProjectId: "pc-a" }, { stateDir });
    assert.equal(a.replaced, false);
    assert.equal(a.route.project, normalizeKeyDirectory("c:/work/projecta"));

    registerRoute({ project: "C:\\work\\projectb", session: "ses_b", codexThread: threadB, agentId: "agent-b", paperclipProjectId: "pc-b" }, { stateDir });
    assert.throws(() => registerRoute({ project: "C:\\work\\other", session: "ses_a" }, { stateDir }), /another project/);

    const updated = registerRoute({ project: "c:/work/projecta", session: "ses_a", codexThread: threadA, agentId: "agent-a", paperclipProjectId: "pc-a" }, { stateDir });
    assert.equal(updated.replaced, true);
    assert.equal(loadRoutes({ stateDir }).routes.length, 2);
    assert.equal(findRouteByPaperclip(loadRoutes({ stateDir }), { agentId: "agent-b", projectId: "pc-b" }).session, "ses_b");

    const routed = resolveTaskRoute({ targetSession: "ses_b", project: "C:\\work\\projectb", options: { stateDir, legacyCodexTarget: "99999999-9999-4999-8999-999999999999" } });
    assert.equal(routed.thread, threadB);
    assert.equal(routed.source, "registry");

    const explicit = resolveTaskRoute({ targetSession: "ses_b", project: "C:\\work\\projectb", explicitThread: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", options: { stateDir } });
    assert.equal(explicit.thread, "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa");
    assert.equal(explicit.source, "request");

    const unregistered = resolveTaskRoute({ targetSession: "ses_new", project: "C:\\work\\new", options: { stateDir } });
    assert.equal(unregistered.source, "unregistered");
    assert.match(unregistered.error, /not registered/);

    const bypass = resolveTaskRoute({ targetSession: "ses_new", project: "C:\\work\\new", explicitThread: "cccccccc-cccc-4ccc-8ccc-cccccccccccc", options: { stateDir, legacyCodexTarget: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } });
    assert.equal(bypass.source, "unregistered");
    assert.equal(bypass.thread, null);

    const emptyState = createTempDir("ab007-routes-empty-");
    try {
      const legacy = resolveTaskRoute({ targetSession: "ses_new", project: "C:\\work\\new", options: { stateDir: emptyState, legacyCodexTarget: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" } });
      assert.equal(legacy.source, "legacy");
    } finally {
      removeDir(emptyState);
    }

    assert.throws(() => validateThreadId("not-a-uuid"), /UUID/);
  } finally {
    removeDir(stateDir);
  }
});

test("registry CLI register/list works from temp state without secrets", async () => {
  const stateDir = createTempDir("ab007-registry-cli-");
  try {
    const cli = path.join(ROOT, "src", "cli", "registry.mjs");

    const reg = await runNode([cli, "register", "--project", "C:\\Work\\X", "--session", "ses_x", "--agent-id", "agent-x", "--state-dir", stateDir, "--json"]);
    assert.equal(reg.code, 0, reg.stderr);
    assert.equal(JSON.parse(reg.stdout).route.session, "ses_x");

    const list = await runNode([cli, "list", "--state-dir", stateDir, "--json"]);
    assert.equal(list.code, 0, list.stderr);
    assert.equal(JSON.parse(list.stdout).routes.length, 1);
  } finally {
    removeDir(stateDir);
  }
});

test("plugin provisioning is idempotent, preserves other config and avoids duplicate registration", () => {
  const dir = createTempDir("ab007-provision-");
  try {
    const configFile = path.join(dir, "gigatool", "opencode.json");
    mkdirSync(path.dirname(configFile), { recursive: true });
    writeFileSync(configFile, JSON.stringify({ theme: "dark", plugin: ["other-plugin"] }), "utf8");

    const first = installPlugin({ configFile, serviceUrl: "http://127.0.0.1:47821", projectDir: dir });
    assert.equal(first.action, "add");
    assert.equal(first.changed, true);

    const after = JSON.parse(readFileSync(configFile, "utf8"));
    assert.equal(after.theme, "dark");
    assert.ok(after.plugin.some((entry) => entry === "other-plugin"));
    assert.ok(after.plugin.some((entry) => Array.isArray(entry) && entry[0] === PLUGIN_ENTRY));

    const second = installPlugin({ configFile, serviceUrl: "http://127.0.0.1:47821", projectDir: dir });
    assert.equal(second.action, "keep");
    assert.equal(second.changed, false);

    const duplicate = JSON.parse(readFileSync(configFile, "utf8"));
    duplicate.plugin.push([PLUGIN_ENTRY, { serviceUrl: "http://127.0.0.1:47821" }]);
    writeFileSync(configFile, JSON.stringify(duplicate), "utf8");

    const deduped = installPlugin({ configFile, serviceUrl: "http://127.0.0.1:47821", projectDir: dir });
    assert.equal(deduped.action, "dedupe");

    const count = JSON.parse(readFileSync(configFile, "utf8")).plugin.filter((entry) => Array.isArray(entry) && entry[0] === PLUGIN_ENTRY).length;
    assert.equal(count, 1);
  } finally {
    removeDir(dir);
  }
});

test("paperclip adapter routes multiple agents/projects with their own api keys and sessions", async () => {
  const { createPaperclipAdapter } = await import("../src/adapter/paperclip-adapter.mjs");
  const { createTempDir: _mk } = await import("./helpers.mjs");
  const dir = _mk("ab007-multi-");
  const stateDir = _mk("ab007-multi-state-");
  const http = await import("node:http");
  const send = (res, status, body) => {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload)
    });
    res.end(payload);
  };

  const calls = [];
  const issues = new Map([
    ["i-a", { id: "i-a", companyId: "c-a", projectId: "pc-a", assigneeAgentId: "agent-a", title: "A", status: "todo" }],
    ["i-b", { id: "i-b", companyId: "c-b", projectId: "pc-b", assigneeAgentId: "agent-b", title: "B", status: "todo" }]
  ]);

  const pcServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);

    const body = Buffer.concat(chunks).toString("utf8") ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    const url = new URL(req.url, "http://127.0.0.1");
    calls.push({ method: req.method, path: url.pathname, headers: req.headers, body });

    const issueMatch = /^\/api\/issues\/([^/]+)$/.exec(url.pathname);
    if (req.method === "GET" && issueMatch) return send(res, 200, issues.get(issueMatch[1]));
    if (req.method === "GET" && /\/comments$/.test(url.pathname)) return send(res, 200, []);
    if (req.method === "POST" && /\/checkout$/.test(url.pathname)) {
      const issue = issues.get(url.pathname.split("/")[3]);
      issue.status = "in_progress";
      return send(res, 200, issue);
    }
    if (req.method === "PATCH" && issueMatch) {
      const issue = issues.get(issueMatch[1]);
      issue.status = body.status;
      return send(res, 200, issue);
    }
    return send(res, 404, {});
  });
  const bridgeTasks = new Map();
  const bridgeCalls = [];
  const bridgeServer = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString("utf8") ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
    const url = new URL(req.url, "http://127.0.0.1");
    bridgeCalls.push({ method: req.method, path: url.pathname, body });
    if (req.method === "POST" && url.pathname === "/tasks") {
      const taskId = `task_${bridgeTasks.size + 1}`;
      bridgeTasks.set(taskId, { taskId, status: "completed", result: { status: "completed", result: `ok-${body.targetSession}` } });
      return send(res, 202, { taskId, resultReceipt: "r" });
    }
    const m = /^\/tasks\/([^/]+)\/result$/.exec(url.pathname);
    if (req.method === "GET" && m) {
      const task = bridgeTasks.get(m[1]);
      if (task) return send(res, 200, { taskId: task.taskId, status: "completed", settled: true, result: task.result });
      return send(res, 404, {});
    }
    return send(res, 404, {});
  });
  const listenPc = new Promise((resolve) => pcServer.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${pcServer.address().port}`)));
  const listenBr = new Promise((resolve) => bridgeServer.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${bridgeServer.address().port}`)));
  const [pcUrl, brUrl] = await Promise.all([listenPc, listenBr]);
  const adapter = createPaperclipAdapter({
    port: 0,
    env: {},
    stateDir,
    logger: { info() {}, warn() {}, error() {} },
    webhookToken: "hook",
    paperclipApiUrl: pcUrl,
    bridgeUrl: brUrl,
    bridgeToken: null,
    routes: [
      { agentId: "agent-a", companyId: "c-a", paperclipProjectId: "pc-a", targetSession: "ses_a", project: "C:\\proj\\a", apiKey: "key-a" },
      { agentId: "agent-b", companyId: "c-b", paperclipProjectId: "pc-b", targetSession: "ses_b", project: "C:\\proj\\b", apiKey: "key-b" }
    ],
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const hook = (body) =>
      new Promise((resolve, reject) => {
        const payload = Buffer.from(JSON.stringify(body));
        const req = http.request(`${adapter.url}/paperclip/heartbeat`, { method: "POST", headers: { "Content-Type": "application/json", "Content-Length": payload.length, Authorization: "Bearer hook" }, agent: false }, (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString("utf8")) }));
        });
        req.on("error", reject);
        req.end(payload);
      });
    const resA = await hook({ runId: "run-a", agentId: "agent-a", context: { issueId: "i-a", wakeReason: "issue_assigned" } });
    const resB = await hook({ runId: "run-b", agentId: "agent-b", context: { issueId: "i-b", wakeReason: "issue_assigned" } });
    assert.equal(resA.status, 200);
    assert.equal(resB.status, 200);
    assert.equal(bridgeCalls.filter((c) => c.path === "/tasks")[0].body.targetSession, "ses_a");
    assert.equal(bridgeCalls.filter((c) => c.path === "/tasks")[1].body.targetSession, "ses_b");
    const patches = calls.filter((c) => c.method === "PATCH");
    assert.equal(patches[0].headers.authorization, "Bearer key-a");
    assert.equal(patches[1].headers.authorization, "Bearer key-b");
  } finally {
    await adapter.close();
    pcServer.close();
    bridgeServer.close();
  }
  removeDir(dir);
  removeDir(stateDir);
});

test("manual-only start/stop require confirmation and headless denies by default", async () => {
  assert.equal(needsConfirmation("start", {}), true);
  assert.equal(needsConfirmation("start", { confirmed: true }), false);
  const denied = await requestUserConfirmation("start", { stdin: { isTTY: false }, stdout: { write() {} } });
  assert.equal(denied, false);
  const confirmed = await requestUserConfirmation("start", { confirm: async () => true });
  assert.equal(confirmed, true);
  const cmd = renderCmdLauncher("node.exe", "C:\\repo\\src\\cli\\agent-bridge.mjs", "C:\\Users\\u\\AppData\\Local\\AgentBridge");
  assert.match(cmd, /AGENT_BRIDGE_STATE_DIR/);
  assert.match(cmd, /agent-bridge\.mjs/);
  assert.equal(cmd.includes("schtasks"), false);
});

test("codex locator finds exe dynamically and never falls back to hardcoded thread", () => {
  const dir = createTempDir("ab007-codex-");
  try {
    const exe = path.join(dir, "codex.exe");
    writeFileSync(exe, "x", "utf8");
    assert.equal(findCodexExecutable({ env: { AGENT_BRIDGE_CODEX_PATH: exe } }), exe);
    const fromWhere = findCodexExecutable({
      env: {},
      execFileSyncImpl: () => `${exe}\n`
    });
    assert.equal(fromWhere, exe);
    assert.deepEqual(parseWhereOutput(`${exe}\r\nC:\\other\\codex.exe\r\n`), [exe, "C:\\other\\codex.exe"]);
  } finally {
    removeDir(dir);
  }
});

test("no Windows autostart is registered anywhere in source or scripts", () => {
  const files = ["src", "scripts", "README.md", "package.json"].filter((item) => existsSync(path.join(ROOT, item)));
  const forbidden = /Register-ScheduledTask|schtasks\s+\/Create|StartupFolder|shell:startup|New-Service/i;
  const visit = (target) => {
    if (!existsSync(target)) return [];
    if (statSync(target).isDirectory()) {
      return readdirSync(target).flatMap((name) => visit(path.join(target, name)));
    }
    const text = readFileSync(target, "utf8");
    return forbidden.test(text) ? [target] : [];
  };
  const hits = files.flatMap((item) => visit(path.join(ROOT, item)));
  assert.deepEqual(hits, []);
  const lifecycle = readFileSync(path.join(ROOT, "src", "manager", "lifecycle.mjs"), "utf8");
  assert.equal(/Register-ScheduledTask|schtasks/i.test(lifecycle), false);
});

test("headless confirmation denies even with --yes and never starts a supervisor", async () => {
  const { decideConfirmation } = await import("../src/manager/confirmation.mjs");
  const { runCommand } = await import("../src/cli/agent-bridge.mjs");
  assert.equal(decideConfirmation("start", { interactive: false, yes: true }).allowed, false);
  assert.equal(decideConfirmation("start", { interactive: true, yes: true }).allowed, false);
  assert.equal(decideConfirmation("start", { interactive: true, yes: true }).reason, "yes-flag-not-supported");
  assert.equal(decideConfirmation("stop", { interactive: true, nonInteractive: true }).allowed, false);
  assert.equal(decideConfirmation("stop", { interactive: true }).reason, "interactive-prompt");
  const stateDir = createTempDir("ab007-headless-");
  try {
    let spawned = 0;
    const out = { write() {} };
    const result = await runCommand(["start", "--state-dir", stateDir, "--yes"], {
      stdin: { isTTY: false },
      stdout: out,
      stderr: out,
      spawn: () => {
        spawned += 1;
        throw new Error("must not spawn in headless mode");
      }
    });
    assert.equal(result.code, 2);
    assert.equal(result.denied, true);
    assert.equal(spawned, 0);
    assert.equal(existsSync(path.join(stateDir, "supervisor.pid")), false);
  } finally {
    removeDir(stateDir);
  }
});

test("install-command dry-run does not touch user PATH and registers no autostart", async () => {
  const { installCommand } = await import("../src/cli/install-command.mjs");
  const stateDir = createTempDir("ab007-install-");
  try {
    const result = await installCommand({ stateDir, dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.autostartRegistered, false);
    assert.equal(result.pathUpdated, false);
    assert.equal(existsSync(result.commandFile), false);
    const pathFile = path.join(stateDir, "user-path.txt");
    writeFileSync(pathFile, "C:\\Windows\\System32\n", "utf8");
    const installed = await installCommand({ stateDir, pathFile });
    assert.equal(installed.createdCommand, true);
    assert.equal(installed.pathUpdated, true);
    assert.match(readFileSync(installed.commandFile, "utf8"), /agent-bridge\.mjs/);
    assert.ok(readFileSync(pathFile, "utf8").toLowerCase().includes(path.join(stateDir, "bin").toLowerCase()));
    const again = await installCommand({ stateDir, pathFile });
    assert.equal(again.pathUpdated, false);
    assert.equal(again.alreadyOnPath, true);
  } finally {
    removeDir(stateDir);
  }
});

test("stop keeps confirmation semantics and reports own pid file only", async () => {
  const dir = createTempDir("ab007-stop-");
  try {
    assert.deepEqual(listSupervisorProcesses(dir).processes, []);
    const result = await stopManaged(dir, { isAlive: () => true });
    assert.equal(result.reason, "no-pid-file");
  } finally {
    removeDir(dir);
  }
});
