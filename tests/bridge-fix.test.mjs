import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { createCodexAdapter, createFakeCodexRunner } from "../src/adapter/codex-adapter.mjs";
import { ensureLocalToken } from "../src/shared/auth.mjs";
import { TEST_TOKEN, authHeaders, createTempDir, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function runNode(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { cwd: ROOT, windowsHide: true });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function createFakeClient(handler) {
  const calls = [];

  const client = {
    session: {
      promptAsync: async (options) => {
        calls.push(options);
        if (handler) return handler(options);
        return { response: { status: 204 } };
      }
    }
  };

  return { client, calls };
}

async function startService(options = {}) {
  const dir = options.dataDir ?? createTempDir();

  const service = createEventService({
    port: 0,
    dataDir: dir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: "token" in options ? options.token : TEST_TOKEN,
    codexAdapter: options.codexAdapter ?? null
  });

  await service.listen(0);
  return { service, dir };
}

async function createTask(service, body, serviceToken = TEST_TOKEN) {
  return rawRequest(`${service.url}/tasks`, {
    method: "POST",
    headers: authHeaders(serviceToken),
    body: {
      targetSession: "ses_work",
      project: "C:\\work\\project",
      prompt: "Выполни задачу",
      ...body
    }
  });
}

test("real plugin options read token from project .agent-bridge/token file without direct token", async () => {
  const projectDir = createTempDir("agent-bridge-project-");
  const dataDir = createTempDir("agent-bridge-data-");
  const token = ensureLocalToken({ tokenFile: path.join(projectDir, ".agent-bridge", "token") });

  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token
  });

  const fake = createFakeClient();
  let bridge;

  try {
    await service.listen(0);
    bridge = createAgentBridge(
      { client: fake.client, directory: projectDir, worktree: projectDir },
      { serviceUrl: service.url, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const submitted = await createTask(
      service,
      { targetSession: "ses_file_token", project: projectDir },
      token
    );
    assert.equal(submitted.status, 202);

    await waitFor(() => fake.calls.length === 1);
    assert.equal(fake.calls[0].path.id, "ses_file_token");

    await waitFor(() => service.getDeliveries(submitted.json.eventId).length === 1);
    assert.equal(service.getDeliveries(submitted.json.eventId)[0].status, "delivered");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(projectDir);
    removeDir(dataDir);
  }
});

test("plugin re-reads token on reconnect when token file appears later", async () => {
  const projectDir = createTempDir("agent-bridge-project-late-");
  const dataDir = createTempDir("agent-bridge-data-late-");
  const tokenFile = path.join(projectDir, ".agent-bridge", "token");
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: "late-token"
  });

  const fake = createFakeClient();
  let bridge;

  try {
    await service.listen(0);
    bridge = createAgentBridge(
      { client: fake.client, directory: projectDir, worktree: projectDir },
      { serviceUrl: service.url, logger: silentLogger, reconnectBaseMs: 40, reconnectMaxMs: 80 }
    );
    await sleep(250);
    assert.equal(service.getHealth().subscribers, 0);

    mkdirSync(path.dirname(tokenFile), { recursive: true });
    writeFileSync(tokenFile, "late-token\n", "utf8");

    await waitFor(() => service.getHealth().subscribers === 1, { timeout: 5000 });
    const submitted = await createTask(
      service,
      { targetSession: "ses_late", project: projectDir },
      "late-token"
    );
    await waitFor(() => fake.calls.length === 1, { timeout: 5000 });
    assert.equal(fake.calls[0].path.id, "ses_late");
    await waitFor(() => service.getDeliveries(submitted.json.eventId).length === 1, { timeout: 5000 });
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(projectDir);
    removeDir(dataDir);
  }
});

test("extracted submit-result prompt command runs real CLI and completes the task", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient();
  let bridge;

  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\project" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);
    const submitted = await createTask(service, { targetSession: "ses_prompt", prompt: "Сделай отчёт" });

    assert.equal(submitted.status, 202);
    assert.equal(typeof submitted.json.resultReceipt, "string");

    await waitFor(() => fake.calls.length === 1);
    const text = fake.calls[0].body.parts[0].text;

    assert.match(text, /Сделай отчёт/);
    const taskIdMatch = /\[agent-bridge\] taskId: (task_[A-Za-z0-9_-]+)/.exec(text);
    assert.ok(taskIdMatch, "taskId must be extractable from prompt");
    assert.equal(taskIdMatch[1], submitted.json.taskId);

    const commandMatch =
      /node src\/cli\/submit-result\.mjs --task (task_[A-Za-z0-9_-]+) --status completed --receipt ([A-Za-z0-9_-]+) --result "<краткий итог>"/.exec(
        text
      );
    assert.ok(commandMatch, "submit-result command with --receipt must be extractable from prompt");
    assert.equal(commandMatch[1], submitted.json.taskId);
    assert.equal(commandMatch[2], submitted.json.resultReceipt);
    assert.match(text, /--status failed --receipt [A-Za-z0-9_-]+ --error/);
    assert.match(text, /Рабочая папка проекта: C:\\work\\project/);
    assert.equal(text.includes(TEST_TOKEN), false);

    const accepted = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}`);
    assert.equal(accepted.json.status, "accepted");

    const cli = path.join(ROOT, "src", "cli", "submit-result.mjs");
    const result = await runNode([
      cli,
      "--task", commandMatch[1],
      "--status", "completed",
      "--receipt", commandMatch[2],
      "--result", "итог через CLI",
      "--url", service.url,
      "--token", TEST_TOKEN
    ]);
    assert.equal(result.code, 0, result.stderr);

    const completed = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}`);
    assert.equal(completed.json.status, "completed");
    assert.equal(completed.json.result.result, "итог через CLI");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
  }
});

test("result requires task-specific receipt and validates deliveryId correlation", async () => {
  const { service, dir } = await startService();
  try {
    const submitted = await createTask(service, { targetSession: "ses_receipt" });
    const taskId = submitted.json.taskId;
    const receipt = submitted.json.resultReceipt;
    assert.ok(receipt);

    const noReceipt = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      body: { status: "completed", result: "x" }
    });
    assert.equal(noReceipt.status, 403);
    const wrongReceipt = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      headers: { "X-Task-Receipt": "wrong" },
      method: "POST",
      body: { status: "completed", result: "x" }
    });
    assert.equal(wrongReceipt.status, 403);
    const forgedDelivery = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      headers: { "X-Task-Receipt": receipt },
      method: "POST",
      body: { status: "completed", result: "x", deliveryId: "dlv_forged" }
    });
    assert.equal(forgedDelivery.status, 403);

    const good = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      headers: { "X-Task-Receipt": receipt },
      method: "POST",
      body: { status: "completed", result: "готово" }
    });
    assert.equal(good.status, 201);
    assert.equal(good.json.status, "completed");
    const getResult = await rawRequest(`${service.url}/tasks/${taskId}/result`);
    assert.equal(getResult.json.result.result, "готово");
  } finally {
    await service.close();
    removeDir(dir);
  }
});

test("registerDelivery marks failed state, does not downgrade delivered, repeats are idempotent", async () => {
  const { service, dir } = await startService();
  try {
    const failed = await createTask(service, { targetSession: "ses_fail", project: "C:\\work\\fail" });
    const failDelivery = await rawRequest(`${service.url}/deliveries`, {
      headers: { "X-Delivery-Token": failed.json.resultReceipt },
      method: "POST",
      body: { eventId: failed.json.eventId, sessionID: "ses_fail", status: "failed", detail: "session missing" }
    });
    assert.equal(failDelivery.status, 201);
    let task = await rawRequest(`${service.url}/tasks/${failed.json.taskId}`);
    assert.equal(task.json.status, "accepted");
    assert.equal(task.json.wakeDeliveryStatus, "failed");
    assert.equal(task.json.deliveryError, "session missing");

    const ok = await createTask(service, { targetSession: "ses_ok", project: "C:\\work\\ok" });
    const first = await rawRequest(`${service.url}/deliveries`, {
      headers: { "X-Delivery-Token": ok.json.resultReceipt },
      method: "POST",
      body: { eventId: ok.json.eventId, sessionID: "ses_ok", status: "delivered", responseStatus: 204, deliveryId: "dlv_from_plugin" }
    });
    assert.equal(first.status, 201);
    const repeat = await rawRequest(`${service.url}/deliveries`, {
      headers: { "X-Delivery-Token": ok.json.resultReceipt },
      method: "POST",
      body: { eventId: ok.json.eventId, sessionID: "ses_ok", status: "delivered", responseStatus: 204, deliveryId: "dlv_from_plugin" }
    });
    assert.equal(repeat.status, 201);
    assert.equal(repeat.json.id, first.json.id);
    task = await rawRequest(`${service.url}/tasks/${ok.json.taskId}`);
    assert.equal(task.json.status, "accepted");
    assert.equal(task.json.wakeDeliveryStatus, "delivered");
    const downgrade = await rawRequest(`${service.url}/deliveries`, {
      headers: { "X-Delivery-Token": ok.json.resultReceipt },
      method: "POST",
      body: { eventId: ok.json.eventId, sessionID: "ses_ok", status: "failed", detail: "late" }
    });
    assert.equal(downgrade.status, 409);
  } finally {
    await service.close();
    removeDir(dir);
  }
});

test("results.jsonl stores taskId, pending notification becomes uncertain after restart while completed result status is preserved", async () => {
  const dataDir = createTempDir();
  let finishNotification;
  const pendingNotification = new Promise((resolve) => { finishNotification = resolve; });
  const runner = createFakeCodexRunner({
    onRun: () => pendingNotification
  });
  const codexAdapter = createCodexAdapter({
    codexPath: "C:\\Program Files\\Codex\\codex.exe",
    codexTarget: "11111111-2222-4333-8444-555555555555",
    runner
  });
  let first = createEventService({ port: 0, dataDir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN, codexAdapter });
  let second;
  try {
    await first.listen(0);
    const submitted = await createTask(first, { targetSession: "ses_pending" });
    const result = await rawRequest(`${first.url}/tasks/${submitted.json.taskId}/result`, {
      headers: { "X-Task-Receipt": submitted.json.resultReceipt },
      method: "POST",
      body: { status: "completed", result: "итог" }
    });
    assert.equal(result.status, 201);
    assert.equal(result.json.notificationStatus, "pending");
    assert.equal(runner.calls.length, 1);
    await first.close();

    second = createEventService({ port: 0, dataDir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN, codexAdapter });
    await second.listen(0);
    const task = await rawRequest(`${second.url}/tasks/${submitted.json.taskId}`);
    assert.equal(task.json.status, "completed");
    assert.equal(task.json.result.status, "completed");
    assert.equal(task.json.result.result, "итог");
    assert.equal(task.json.notificationStatus, "uncertain");
    assert.equal(task.json.notificationReason, "unknown_after_restart");
    assert.match(task.json.notificationError, /unknown after restart/i);

    const repeat = await rawRequest(`${second.url}/tasks/${submitted.json.taskId}/result`, {
      headers: { "X-Task-Receipt": submitted.json.resultReceipt },
      method: "POST",
      body: { status: "completed", result: "итог" }
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.duplicate, true);
    assert.equal(runner.calls.length, 1, "restart must not auto-deliver the pending notification again");
  } finally {
    finishNotification({ status: 0, stdout: "", stderr: "" });
    if (second) await second.close();
    removeDir(dataDir);
  }
});

test("queued task created while client disconnected is delivered on connect once", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient();
  let bridge;
  try {
    const submitted = await createTask(service, { targetSession: "ses_offline", project: "C:\\work\\offline" });
    assert.equal(submitted.status, 202);
    await sleep(80);
    assert.equal(fake.calls.length, 0);

    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\offline" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 30, reconnectMaxMs: 60 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);
    await waitFor(() => fake.calls.length === 1);
    assert.equal(fake.calls[0].path.id, "ses_offline");
    await waitFor(() => service.getTask(submitted.json.taskId).status === "accepted");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
  }
});

test("accepted task is not delivered again after client reconnect", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient();
  let bridge;
  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\accept" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 30, reconnectMaxMs: 60 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);
    const submitted = await createTask(service, { targetSession: "ses_acc", project: "C:\\work\\accept" });
    await waitFor(() => fake.calls.length === 1);
    await waitFor(() => service.getTask(submitted.json.taskId).status === "accepted");
    bridge.stop();
    await waitFor(() => service.getHealth().subscribers === 0);
    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\accept" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 30, reconnectMaxMs: 60 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);
    await sleep(120);
    assert.equal(fake.calls.length, 1);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
  }
});
