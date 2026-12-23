import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { createCodexAdapter, createFakeCodexRunner } from "../src/adapter/codex-adapter.mjs";
import { loadRoutes, registerProjectRoute, registerRoute, resolveTaskRoute, findRouteByPaperclipExact } from "../src/shared/routes.mjs";
import { migrateLegacyState } from "../src/shared/state.mjs";
import { createSession } from "../src/cli/create-session.mjs";
import { retryNotification } from "../src/cli/retry-notification.mjs";
import { TEST_TOKEN, authHeaders, createTempDir, openSse, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const PROJECT = "C:\\work\\ab-009-new";
const OTHER = "C:\\work\\ab-009-other";
const THREAD = "11111111-2222-4333-8444-555555555555";
const OTHER_THREAD = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function runNode(args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: options.cwd ?? process.cwd(),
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

function createFakeClient() {
  const calls = [];

  const client = {
    session: {
      promptAsync: async (options) => {
        calls.push({ method: "promptAsync", options });
        return { response: { status: 204 } };
      },
      create: async (options) => {
        calls.push({ method: "create", options });
        return { data: { id: "ses_ab009new" }, response: { status: 200 } };
      }
    }
  };
  return { client, calls };
}

async function startService(options = {}) {
  const service = createEventService({
    port: 0,
    dataDir: options.dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN,
    codexAdapter: options.codexAdapter ?? null
  });
  await service.listen(0);

  return service;
}

function createBridge(service, client, directory = PROJECT) {
  return createAgentBridge(
    { client, directory },
    { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
  );
}

test("register-project CLI creates a project-only route without ses_ session", async () => {
  const stateDir = createTempDir("ab009-state-");
  try {
    const env = { ...process.env, AGENT_BRIDGE_STATE_DIR: stateDir, AGENT_BRIDGE_TOKEN: TEST_TOKEN };

    const result = await runNode(
      [path.join(process.cwd(), "src", "cli", "register-project.mjs"), "--project", PROJECT, "--codex-thread", THREAD, "--json"],
      { env }
    );
    assert.equal(result.code, 0, result.stderr);

    const out = JSON.parse(result.stdout);
    assert.equal(out.route.projectOnly, true);
    assert.equal(out.route.codexThread, THREAD);
    assert.equal(out.route.session, undefined);

    const routes = loadRoutes({ stateDir }).routes;
    assert.equal(routes.length, 1);
    assert.equal(routes[0].projectOnly, true);
    // task routing must still require an exact project + session pair
    const routed = resolveTaskRoute({ targetSession: "ses_any", project: PROJECT, options: { stateDir } });
    assert.equal(routed.error, "project/session pair is not registered");
    // Paperclip exact lookup ignores project-only entries
    assert.equal(findRouteByPaperclipExact({ routes }, { agentId: "agent-1", projectId: "pc-1", companyId: "c-1" }), null);
  } finally {
    removeDir(stateDir);
  }
});

test("create-session allows a project-only route when plugin matches directory, then registers the session route", async () => {
  const dataDir = createTempDir("ab009-state-");
  const service = await startService({ dataDir });
  const fake = createFakeClient();
  let bridge;
  try {
    registerProjectRoute({ project: PROJECT, codexThread: THREAD }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client, PROJECT);
    await waitFor(() => service.getHealth().subscribers === 1);

    const created = await createSession(
      { project: PROJECT, title: "New project chat", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(created.ok, true, created.error);
    assert.equal(created.sessionID, "ses_ab009new");

    const routes = loadRoutes({ stateDir: dataDir }).routes;
    assert.ok(routes.some((route) => route.projectOnly && route.codexThread === THREAD && !route.session));

    const sessionRoute = routes.find((route) => route.session === "ses_ab009new");
    assert.ok(sessionRoute);
    assert.equal(sessionRoute.codexThread, THREAD);
    // Unrelated directory must not be involved and no fake session was registered for OTHER
    assert.equal(routes.some((route) => route.project === "c:/work/ab-009-other"), false);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("create-session refuses before publishing when plugin is not connected to the project", async () => {
  const dataDir = createTempDir("ab009-state-");
  const service = await startService({ dataDir });
  const fake = createFakeClient();
  let bridge;
  try {
    registerProjectRoute({ project: PROJECT, codexThread: THREAD }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client, OTHER);
    await waitFor(() => service.getHealth().subscribers === 1);

    const refused = await createSession(
      { project: PROJECT, title: "No plugin", url: service.url, token: TEST_TOKEN, "wait-ms": "100" },
      { fetchImpl: fetch }
    );
    assert.equal(refused.ok, false);
    assert.equal(refused.status, 409);
    assert.equal(refused.uncertain, undefined);
    assert.match(refused.error, /plugin is not connected to project/);
    assert.equal(fake.calls.length, 0);

    const requestsFile = path.join(dataDir, "session-requests.jsonl");
    assert.ok(!existsSync(requestsFile) || readFileSync(requestsFile, "utf8").trim() === "");
    // no session request was published: registry still has only the project-only route
    assert.equal(loadRoutes({ stateDir: dataDir }).routes.length, 1);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("project-only route does not weaken exact project/session pair checks for tasks and Paperclip", async () => {
  const stateDir = createTempDir("ab009-state-");
  try {
    registerProjectRoute({ project: PROJECT, codexThread: THREAD }, { stateDir });
    registerRoute({ project: PROJECT, session: "ses_real", codexThread: THREAD, agentId: "agent-1", paperclipProjectId: "pc-1", companyId: "c-1" }, { stateDir });

    const registry = loadRoutes({ stateDir });

    const ok = resolveTaskRoute({ targetSession: "ses_real", project: PROJECT, options: { stateDir } });
    assert.equal(ok.thread, THREAD);
    assert.equal(ok.source, "registry");

    const wrongSession = resolveTaskRoute({ targetSession: "ses_other", project: PROJECT, options: { stateDir } });
    assert.equal(wrongSession.error, "project/session pair is not registered");

    const wrongProject = resolveTaskRoute({ targetSession: "ses_real", project: OTHER, options: { stateDir } });
    assert.equal(wrongProject.error, "project/session pair is not registered");

    const pcr = findRouteByPaperclipExact(registry, { agentId: "agent-1", projectId: "pc-1", companyId: "c-1" });
    assert.equal(pcr?.session, "ses_real");
  } finally {
    removeDir(stateDir);
  }
});

async function setupCompletedTaskWithFailedNotification() {
  const dataDir = createTempDir("ab009-state-");
  let failNext = true;
  const runner = createFakeCodexRunner({
    onRun: async () => {
      if (failNext) {
        failNext = false;
        return { status: 2, stdout: "", stderr: "codex queue failed" };
      }
      return { status: 0, stdout: `Queued message 01a29e09-06df-7f63-bbbf-a6c7d22ec6ad for thread ${THREAD}.\n`, stderr: "" };
    }
  });
  const adapter = createCodexAdapter({ codexPath: "C:\\fake\\codex.exe", runner, codexTarget: THREAD });
  const service = await startService({ dataDir, codexAdapter: adapter });
  registerRoute({ project: PROJECT, session: "ses_real", codexThread: THREAD }, { stateDir: dataDir });

  const created = await rawRequest(`${service.url}/tasks`, {
    method: "POST",
    body: { targetSession: "ses_real", project: PROJECT, prompt: "do work", codexThread: THREAD }
  });
  assert.equal(created.status, 202);

  const taskId = created.json.taskId;
  const receipt = created.json.resultReceipt;

  const submitted = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
    method: "POST",
    headers: { "X-Task-Receipt": receipt },
    body: { status: "completed", result: "saved result text" }
  });
  assert.equal(submitted.status, 201);

  await waitFor(async () => {
    const task = await rawRequest(`${service.url}/tasks/${taskId}`);
    return task.json.notificationStatus === "failed";
  });
  const task = await rawRequest(`${service.url}/tasks/${taskId}`);
  assert.equal(task.json.status, "completed");
  assert.match(task.json.notificationError, /codex queue failed|exit/i);
  return { dataDir, service, adapter, runner, taskId, receipt, task: task.json };
}

test("retry-notification redelivers saved result on persisted thread without re-running the task", async () => {
  const ctx = await setupCompletedTaskWithFailedNotification();
  try {
    const { service, runner, taskId, receipt } = ctx;
    const retried = await retryNotification({ task: taskId, receipt, url: service.url, token: TEST_TOKEN }, { fetchImpl: fetch });
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.notificationStatus, "delivered");
    assert.equal(runner.calls.length, 2);
    const first = runner.calls[0];
    const second = runner.calls[1];
    assert.deepEqual(second.args, first.args);
    assert.deepEqual(second.args.slice(0, 4), ["queue", "--thread", THREAD, "--message"]);
    const payload = JSON.parse(second.args[4]);
    assert.equal(payload.taskId, taskId);
    assert.equal(payload.result, "saved result text");
    assert.equal(payload.status, "completed");
    assert.equal(payload.thread, THREAD);

    // result was saved once, not reintroduced
    const task = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(task.json.notificationStatus, "delivered");
    assert.equal(task.json.notificationError, undefined);

    // second retry after delivered is refused
    const again = await retryNotification({ task: taskId, receipt, url: service.url, token: TEST_TOKEN }, { fetchImpl: fetch });
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
    assert.match(again.error, /already delivered/);
    assert.equal(runner.calls.length, 2);
  } finally {
    await ctx.service.close();
    removeDir(ctx.dataDir);
  }
});

test("retry-notification requires auth and task receipt", async () => {
  const ctx = await setupCompletedTaskWithFailedNotification();
  try {
    const { service, taskId, receipt } = ctx;
    const noAuth = await rawRequest(`${service.url}/tasks/${taskId}/retry-notification`, {
      method: "POST",
      body: { receipt },
      auth: false
    });
    assert.equal(noAuth.status, 401);

    const wrongReceipt = await rawRequest(`${service.url}/tasks/${taskId}/retry-notification`, {
      method: "POST",
      headers: { "X-Task-Receipt": "wrong-receipt" },
      body: { status: "completed" }
    });
    assert.equal(wrongReceipt.status, 403);

    const missingReceipt = await retryNotification({ task: taskId, url: service.url, token: TEST_TOKEN }, { fetchImpl: fetch });
    assert.equal(missingReceipt.ok, false);
    assert.match(missingReceipt.error, /receipt is required/);
  } finally {
    await ctx.service.close();
    removeDir(ctx.dataDir);
  }
});

test("retry-notification refuses non-completed and non-failed states and locks concurrent retries", async () => {
  const ctx = await setupCompletedTaskWithFailedNotification();
  try {
    const { service, taskId, receipt, runner } = ctx;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const originalRun = runner.run.bind(runner);
    let slow = true;
    runner.run = async (file, args) => {
      if (slow) {
        slow = false;
        await gate;
      }
      return originalRun(file, args);
    };
    const first = retryNotification({ task: taskId, receipt, url: service.url, token: TEST_TOKEN }, { fetchImpl: fetch });
    await sleep(50);

    const second = await retryNotification({ task: taskId, receipt, url: service.url, token: TEST_TOKEN }, { fetchImpl: fetch });
    assert.equal(second.ok, false);
    assert.equal(second.status, 409);
    assert.match(second.error, /already in progress|already delivering/);

    release();
    const done = await first;
    assert.equal(done.ok, true, done.error);

    // delivered -> refused, no extra codex call
    const countAfter = runner.calls.length;
    const delivered = await retryNotification({ task: taskId, receipt, url: service.url, token: TEST_TOKEN }, { fetchImpl: fetch });
    assert.equal(delivered.ok, false);
    assert.match(delivered.error, /already delivered/);
    assert.equal(runner.calls.length, countAfter);
  } finally {
    await ctx.service.close();
    removeDir(ctx.dataDir);
  }
});

test("retry-notification requires a saved execution result and allows failed execution results with failed notification", async () => {
  const dataDir = createTempDir("ab009-state-");
  let failFirst = true;
  const runner = createFakeCodexRunner({
    onRun: async () => {
      if (failFirst) {
        failFirst = false;
        return { status: 2, stdout: "", stderr: "codex queue failed" };
      }
      return { status: 0, stdout: `Queued message 01a29e09-06df-7f63-bbbf-a6c7d22ec6ad for thread ${THREAD}.\n`, stderr: "" };
    }
  });
  const adapter = createCodexAdapter({ codexPath: "C:\\fake\\codex.exe", runner, codexTarget: THREAD });
  const service = await startService({ dataDir, codexAdapter: adapter });
  try {
    registerRoute({ project: PROJECT, session: "ses_real", codexThread: THREAD }, { stateDir: dataDir });

    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_real", project: PROJECT, prompt: "work", codexThread: THREAD }
    });
    const taskId = created.json.taskId;
    const receipt = created.json.resultReceipt;

    const notCompleted = await rawRequest(`${service.url}/tasks/${taskId}/retry-notification`, {
      method: "POST",
      headers: { "X-Task-Receipt": receipt },
      body: {}
    });
    assert.equal(notCompleted.status, 409);
    assert.match(notCompleted.json.error, /saved execution result/);

    await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": receipt },
      body: { status: "failed", error: "boom" }
    });
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${taskId}`);
      return task.json.notificationStatus === "failed";
    });

    const failedSave = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(failedSave.json.status, "failed");
    assert.equal(failedSave.json.result.status, "failed");

    const failedRetry = await retryNotification({ task: taskId, receipt, url: service.url, token: TEST_TOKEN }, { fetchImpl: fetch });
    assert.equal(failedRetry.ok, true, failedRetry.error);
    assert.equal(failedRetry.notificationStatus, "delivered");
    assert.equal(runner.calls.length, 2);

    const retryPayload = JSON.parse(runner.calls[1].args[4]);
    assert.equal(retryPayload.status, "failed");
    assert.equal(retryPayload.error, "boom");

    const afterRetry = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(afterRetry.json.status, "failed", "execution status stays failed; LLM is not re-run");
    assert.equal(afterRetry.json.notificationStatus, "delivered");
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("retry-notification refuses uncertain notification status with manual inspection instructions", async () => {
  const dataDir = createTempDir("ab009-state-");
  mkdirSync(dataDir, { recursive: true });
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: "", stderr: "" })
  });
  const adapter = createCodexAdapter({ codexPath: "C:\\fake\\codex.exe", runner, codexTarget: THREAD });
  const service = await startService({ dataDir, codexAdapter: adapter });
  try {
    registerRoute({ project: PROJECT, session: "ses_real", codexThread: THREAD }, { stateDir: dataDir });

    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_real", project: PROJECT, prompt: "work", codexThread: THREAD }
    });
    const taskId = created.json.taskId;
    const receipt = created.json.resultReceipt;

    await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": receipt },
      body: { status: "completed", result: "x" }
    });
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${taskId}`);
      return task.json.notificationStatus === "uncertain";
    });
    const uncertainTask = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(uncertainTask.json.status, "completed", "saved result status stays completed");
    const uncertainRetry = await retryNotification({ task: taskId, receipt, url: service.url, token: TEST_TOKEN }, { fetchImpl: fetch });
    assert.equal(uncertainRetry.ok, false);
    assert.equal(uncertainRetry.status, 409);
    assert.match(uncertainRetry.error, /uncertain.*manual inspection/i);
    assert.equal(runner.calls.length, 1, "blind retry of uncertain notification is refused");
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("migration keeps the latest paperclip run status by timestamp and is idempotent", () => {
  const project = createTempDir("ab009-mig-project-");
  const state = createTempDir("ab009-mig-state-");
  try {
    const legacy = path.join(project, ".agent-bridge");
    mkdirSync(path.join(legacy, "paperclip"), { recursive: true });
    mkdirSync(path.join(state, "paperclip"), { recursive: true });
    const t1 = "2026-12-20T10:00:00.000Z";
    const t2 = "2026-12-20T10:05:00.000Z";
    const t3 = "2026-12-20T10:10:00.000Z";
    // global state already has an old queued run record
    const globalFile = path.join(state, "paperclip", "paperclip-runs.jsonl");
    writeFileSync(
      globalFile,
      `${JSON.stringify({ key: "run-real:issue-1", runId: "run-real", issueId: "issue-1", agentId: "agent-1", status: "queued", updatedAt: t1 })}\n`,
      "utf8"
    );
    // legacy has the same key with later completed record and another run
    const legacyLines = [
      JSON.stringify({ key: "run-real:issue-1", runId: "run-real", issueId: "issue-1", agentId: "agent-1", status: "completed", updatedAt: t2 }),
      JSON.stringify({ key: "run-other:issue-2", runId: "run-other", issueId: "issue-2", agentId: "agent-1", status: "completed", updatedAt: t3 })
    ].join("\n");
    writeFileSync(path.join(legacy, "paperclip", "paperclip-runs.jsonl"), `${legacyLines}\n`, "utf8");

    const first = migrateLegacyState({ legacyDataDir: legacy, stateDir: state });
    assert.equal(first.error, null);
    assert.equal(first.migrated, true);
    const text = readFileSync(globalFile, "utf8");
    const lines = text.trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const real = lines.find((record) => record.key === "run-real:issue-1");
    assert.equal(real.status, "completed");
    assert.equal(lines.filter((record) => record.key === "run-real:issue-1").length, 1);
    assert.ok(lines.some((record) => record.key === "run-other:issue-2"));

    // idempotent: second migration does not change the file
    const second = migrateLegacyState({ legacyDataDir: legacy, stateDir: state });
    assert.equal(second.copied.length, 0);
    assert.equal(readFileSync(globalFile, "utf8"), text);

    // newer record in legacy wins even when existing global record has a different status
    const t4 = "2026-12-20T11:00:00.000Z";
    writeFileSync(
      globalFile,
      `${JSON.stringify({ key: "run-real:issue-1", runId: "run-real", issueId: "issue-1", agentId: "agent-1", status: "queued", updatedAt: t1 })}\n`,
      "utf8"
    );
    writeFileSync(
      path.join(legacy, "paperclip", "paperclip-runs.jsonl"),
      `${JSON.stringify({ key: "run-real:issue-1", runId: "run-real", issueId: "issue-1", agentId: "agent-1", status: "failed", updatedAt: t4 })}\n`,
      "utf8"
    );
    migrateLegacyState({ legacyDataDir: legacy, stateDir: state });
    const lines2 = readFileSync(globalFile, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const latest = lines2.filter((record) => record.key === "run-real:issue-1");
    assert.equal(latest.length, 1);
    assert.equal(latest[0].status, "failed");
  } finally {
    removeDir(project);
    removeDir(state);
  }
});
