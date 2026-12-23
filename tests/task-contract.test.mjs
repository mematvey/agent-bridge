import test from "node:test";
import assert from "node:assert/strict";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { createCodexAdapter, createFakeCodexRunner, validateCodexTarget } from "../src/adapter/codex-adapter.mjs";
import { TEST_TOKEN, authHeaders, createTempDir, openSse, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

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
    token: TEST_TOKEN,
    codexAdapter: options.codexAdapter ?? null
  });

  await service.listen(0);
  return { service, dir };
}

function receiptHeaders(receipt) {
  return { ...authHeaders(), "X-Task-Receipt": receipt };
}

test("task submit wakes target session via SSE and stays queued until result is submitted", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient();
  let bridge;

  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\agent-bridge" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const submitted = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_work1",
        project: "C:\\work\\agent-bridge",
        prompt: "Выполни тестовую задачу",
        idempotencyKey: "key-1"
      }
    });
    assert.equal(submitted.status, 202);
    assert.match(submitted.json.taskId, /^task_/);
    assert.ok(submitted.json.resultReceipt);
    assert.equal(submitted.json.status, "queued");
    assert.equal(submitted.json.reused, false);
    assert.ok(submitted.json.eventId);

    await waitFor(() => fake.calls.length === 1);
    assert.equal(fake.calls[0].path.id, "ses_work1");

    const text = fake.calls[0].body.parts[0].text;
    assert.match(text, /^Выполни тестовую задачу/);
    assert.ok(text.includes(`[agent-bridge] taskId: ${submitted.json.taskId}`));
    assert.ok(text.includes(`--task ${submitted.json.taskId} --status completed --receipt ${submitted.json.resultReceipt}`));
    assert.ok(text.includes(`--task ${submitted.json.taskId} --status failed --receipt ${submitted.json.resultReceipt}`));
    assert.ok(text.includes("C:\\work\\agent-bridge"));

    await waitFor(() => service.getDeliveries(submitted.json.eventId).length === 1);
    const accepted = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}`);
    assert.equal(accepted.status, 200);
    assert.equal(accepted.json.status, "accepted");
    assert.equal(accepted.json.wakeDeliveryStatus, "delivered");
    assert.equal(accepted.json.result, undefined);

    const result = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}/result`, {
      headers: receiptHeaders(submitted.json.resultReceipt),
      method: "POST",
      body: { status: "completed", result: "готово" }
    });
    assert.equal(result.status, 201);
    assert.equal(result.json.status, "completed");
    assert.equal(result.json.duplicate, false);

    const fetched = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}`);
    assert.equal(fetched.json.status, "completed");
    assert.equal(fetched.json.result.result, "готово");

    const duplicateSubmit = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_work1",
        project: "C:\\work\\agent-bridge",
        prompt: "Другой текст дубля",
        idempotencyKey: "key-1"
      }
    });
    assert.equal(duplicateSubmit.status, 200);
    assert.equal(duplicateSubmit.json.reused, true);
    assert.equal(duplicateSubmit.json.taskId, submitted.json.taskId);

    await sleep(80);
    assert.equal(fake.calls.length, 1);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
  }
});

test("task and result endpoints require local bearer token", async () => {
  const { service, dir } = await startService();
  try {
    const health = await rawRequest(`${service.url}/health`, { auth: false });
    assert.equal(health.status, 200);
    assert.equal(health.json.auth, "token");
    assert.equal(JSON.stringify(health.json).includes(TEST_TOKEN), false);

    const noAuth = await rawRequest(`${service.url}/tasks`, {
      auth: false,
      method: "POST",
      body: { targetSession: "ses_x", project: "C:\\work", prompt: "x" }
    });
    assert.equal(noAuth.status, 401);

    const wrongAuth = await rawRequest(`${service.url}/tasks`, {
      headers: { Authorization: "Bearer wrong" },
      method: "POST",
      body: { targetSession: "ses_x", project: "C:\\work", prompt: "x" }
    });
    assert.equal(wrongAuth.status, 401);

    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_x", project: "C:\\work", prompt: "x" }
    });

    const resultNoAuth = await rawRequest(`${service.url}/tasks/${created.json.taskId}/result`, {
      auth: false,
      method: "POST",
      body: { status: "completed", result: "x" }
    });
    assert.equal(resultNoAuth.status, 401);

    const event = service.getTask(created.json.taskId);
    const forged = await rawRequest(`${service.url}/deliveries`, {
      method: "POST",
      body: { eventId: event.eventId, status: "delivered", sessionID: "ses_other" }
    });
    assert.equal(forged.status, 403);

    const wrongToken = await rawRequest(`${service.url}/deliveries`, {
      headers: { "X-Delivery-Token": "wrong-delivery-token" },
      method: "POST",
      body: { eventId: event.eventId, status: "delivered" }
    });
    assert.equal(wrongToken.status, 403);

    const forgedDeliveryId = await rawRequest(`${service.url}/tasks/${created.json.taskId}/result`, {
      headers: receiptHeaders(created.json.resultReceipt),
      method: "POST",
      body: { status: "completed", result: "x", deliveryId: "dlv_forged" }
    });
    assert.equal(forgedDeliveryId.status, 403);
  } finally {
    await service.close();
    removeDir(dir);
  }
});

test("result is idempotent, rejects conflicting rewrite, validates ids and survives restart", async () => {
  const dir = createTempDir();
  let first = await startService({ dataDir: dir });
  let second;
  try {
    const created = await rawRequest(`${first.service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_persist", project: "C:\\work\\persist", prompt: "persist task" }
    });
    const taskId = created.json.taskId;
    const receipt = created.json.resultReceipt;
    const firstResult = await rawRequest(`${first.service.url}/tasks/${taskId}/result`, {
      headers: receiptHeaders(receipt),
      method: "POST",
      body: { status: "failed", error: "сбой кодека" }
    });
    assert.equal(firstResult.status, 201);
    const repeat = await rawRequest(`${first.service.url}/tasks/${taskId}/result`, {
      headers: receiptHeaders(receipt),
      method: "POST",
      body: { status: "failed", error: "сбой кодека" }
    });
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.duplicate, true);
    const conflict = await rawRequest(`${first.service.url}/tasks/${taskId}/result`, {
      headers: receiptHeaders(receipt),
      method: "POST",
      body: { status: "completed", result: "другой результат" }
    });
    assert.equal(conflict.status, 409);
    const badStatus = await rawRequest(`${first.service.url}/tasks/${taskId}/result`, {
      headers: receiptHeaders(receipt),
      method: "POST",
      body: { status: "unknown" }
    });
    assert.equal(badStatus.status, 400);
    const unknown = await rawRequest(`${first.service.url}/tasks/task_missing/result`, {
      headers: receiptHeaders(receipt),
      method: "POST",
      body: { status: "completed", result: "x" }
    });
    assert.equal(unknown.status, 404);
    const malformedId = await rawRequest(`${first.service.url}/tasks/not-a-task/result`, {
      headers: receiptHeaders(receipt),
      method: "POST",
      body: { status: "completed", result: "x" }
    });
    assert.equal(malformedId.status, 404);
    await first.service.close();

    second = await startService({ dataDir: dir });
    const restored = await rawRequest(`${second.service.url}/tasks/${taskId}`);
    assert.equal(restored.status, 200);
    assert.equal(restored.json.status, "failed");
    assert.equal(restored.json.result.error, "сбой кодека");
    const repeatAfterRestart = await rawRequest(`${second.service.url}/tasks/${taskId}/result`, {
      headers: receiptHeaders(receipt),
      method: "POST",
      body: { status: "failed", error: "сбой кодека" }
    });
    assert.equal(repeatAfterRestart.status, 200);
    assert.equal(repeatAfterRestart.json.duplicate, true);
  } finally {
    if (second) await second.service.close();
    removeDir(dir);
  }
});

test("codex adapter builds argv without shell, handles runner failure and does not repeat identical notification", async () => {
  const runner = createFakeCodexRunner();
  const target = "11111111-2222-4333-8444-555555555555";
  const adapter = createCodexAdapter({
    codexPath: "C:\\Program Files\\Codex\\codex.exe",
    codexTarget: target,
    runner
  });
  assert.equal(adapter.enabled, true);
  const payload = { taskId: "task_1", status: "completed", result: "ok" };
  const first = await adapter.deliver(payload, "result:task_1");
  assert.equal(first.status, "delivered");
  assert.equal(runner.calls.length, 1);
  assert.equal(runner.calls[0].args[0], "queue");
  assert.equal(runner.calls[0].args[1], "--thread");
  assert.equal(runner.calls[0].args[2], target);
  assert.equal(runner.calls[0].args[3], "--message");
  assert.equal(runner.calls[0].args[5], "--resume");
  assert.equal(JSON.parse(runner.calls[0].args[4]).taskId, "task_1");
  const second = await adapter.deliver(payload, "result:task_1");
  assert.equal(second, null);
  assert.equal(runner.calls.length, 1);

  const failingRunner = {
    calls: [],
    async run() {
      throw new Error("spawn ENOENT");
    }
  };
  const failing = createCodexAdapter({
    codexPath: "C:\\Program Files\\Codex\\codex.exe",
    codexTarget: target,
    runner: failingRunner
  });
  const failed = await failing.deliver(payload, "result:task_2");
  assert.equal(failed.status, "uncertain", "runner error without a definite spawn failure must be uncertain");
  assert.match(failed.error, /ENOENT/);

  const definiteSpawnFailureRunner = {
    calls: [],
    async run() {
      const error = new Error("spawn ENOENT");
      error.spawned = false;
      error.definiteSpawnFailure = true;
      throw error;
    }
  };
  const definiteFailing = createCodexAdapter({
    codexPath: "C:\\Program Files\\Codex\\codex.exe",
    codexTarget: target,
    runner: definiteSpawnFailureRunner
  });
  const definiteFailed = await definiteFailing.deliver(payload, "result:task_3");
  assert.equal(definiteFailed.status, "failed");
  assert.match(definiteFailed.error, /ENOENT/);
  assert.throws(() => validateCodexTarget("../../evil"), /UUID/);
  assert.throws(() => validateCodexTarget("not-a-uuid"), /UUID/);
});

test("service result triggers codex adapter fake runner with configured target only", async () => {
  const runner = createFakeCodexRunner();
  const target = "11111111-2222-4333-8444-555555555555";
  const codexAdapter = createCodexAdapter({
    codexPath: "C:\\Program Files\\Codex\\codex.exe",
    codexTarget: target,
    runner
  });
  const { service, dir } = await startService({ codexAdapter });
  try {
    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_codex", project: "C:\\work\\codex", prompt: "do work" }
    });
    const result = await rawRequest(`${service.url}/tasks/${created.json.taskId}/result`, {
      headers: receiptHeaders(created.json.resultReceipt),
      method: "POST",
      body: { status: "completed", result: "итог" }
    });
    assert.equal(result.status, 201);
    await waitFor(() => runner.calls.length === 1);
    const args = runner.calls[0].args;
    assert.deepEqual(args.slice(0, 3), ["queue", "--thread", target]);
    assert.equal(args[5], "--resume");
    const message = JSON.parse(args[4]);
    assert.equal(message.taskId, created.json.taskId);
    assert.equal(message.result, "итог");
    await waitFor(() => service.getTask(created.json.taskId).notificationStatus === "delivered");
    assert.equal(typeof service.getTask(created.json.taskId).notificationId, "string");

    const repeat = await rawRequest(`${service.url}/tasks/${created.json.taskId}/result`, {
      headers: receiptHeaders(created.json.resultReceipt),
      method: "POST",
      body: { status: "completed", result: "итог" }
    });
    assert.equal(repeat.status, 200);
    await sleep(80);
    assert.equal(runner.calls.length, 1);
  } finally {
    await service.close();
    removeDir(dir);
  }
});

test("task replay with since skips accepted tasks and respects directory/session filtering", async () => {
  const { service, dir } = await startService();
  let sse;
  try {
    const accepted = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_target", project: "C:\\work\\proj", prompt: "already accepted" }
    });
    const delivered = await rawRequest(`${service.url}/deliveries`, {
      headers: { "X-Delivery-Token": accepted.json.resultReceipt },
      method: "POST",
      body: { eventId: accepted.json.eventId, sessionID: "ses_target", status: "delivered" }
    });
    assert.equal(delivered.status, 201);
    assert.equal(service.getTask(accepted.json.taskId).status, "accepted");

    const queued = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_target", project: "C:\\work\\proj", prompt: "still queued" }
    });
    const otherDir = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_target", project: "C:\\work\\other", prompt: "other project" }
    });
    const otherSession = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_other", project: "C:\\work\\proj", prompt: "other session" }
    });

    sse = openSse(`${service.url}/events?since=0&sessionID=ses_target&directory=${encodeURIComponent("C:\\work\\proj")}`);
    await sse.connected;
    await sse.waitForEvent((entry) => entry.payload?.type === "ready");
    await sleep(80);
    const replayedIds = sse.messages
      .filter((entry) => entry.payload?.type === "wake")
      .map((entry) => entry.payload.id);
    assert.deepEqual(replayedIds, [queued.json.eventId]);
    assert.equal(replayedIds.includes(accepted.json.eventId), false);
    assert.equal(replayedIds.includes(otherDir.json.eventId), false);
    assert.equal(replayedIds.includes(otherSession.json.eventId), false);
  } finally {
    sse?.close();
    await service.close();
    removeDir(dir);
  }
});

test("task creation keeps existing SSE admin publish compatible and requires project/session", async () => {
  const { service, dir } = await startService();
  let sse;
  try {
    const missing = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { prompt: "no target" }
    });
    assert.equal(missing.status, 400);
    const noProject = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_1", prompt: "no project" }
    });
    assert.equal(noProject.status, 400);
    const badSession = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "bad", project: "C:\\work", prompt: "bad" }
    });
    assert.equal(badSession.status, 400);

    sse = openSse(`${service.url}/events?since=0&sessionID=ses_ok&directory=${encodeURIComponent("C:\\work")}`);
    await sse.connected;
    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_ok", project: "C:\\work", prompt: "wake via sse" }
    });
    assert.equal(created.status, 202);
    const event = await sse.waitForEvent((entry) => entry.payload?.id === created.json.eventId);
    assert.equal(event.payload.type, "wake");
    assert.equal(event.payload.sessionID, "ses_ok");
    assert.equal(event.payload.taskId, created.json.taskId);
    assert.equal(event.payload.correlationId, created.json.taskId);
    assert.ok(event.payload.deliveryToken);
    assert.equal(event.payload.deliveryToken, created.json.resultReceipt);
    assert.match(event.payload.text, /^wake via sse/);

    const admin = await rawRequest(`${service.url}/publish`, {
      method: "POST",
      body: { type: "wake", sessionID: "ses_admin", text: "admin wake" }
    });
    assert.equal(admin.status, 201);
  } finally {
    sse?.close();
    await service.close();
    removeDir(dir);
  }
});
