import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEventService } from "../src/service/event-service.mjs";
import {
  classifyCodexProcess,
  createCodexAdapter,
  createCodexAvailabilityDetector,
  createFakeCodexRunner,
  parseQueueOutput
} from "../src/adapter/codex-adapter.mjs";
import { retryNotification } from "../src/cli/retry-notification.mjs";
import { buildNotificationMessage } from "../src/cli/submit-result.mjs";
import { registerRoute } from "../src/shared/routes.mjs";
import { TEST_TOKEN, createTempDir, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SUBMIT_RESULT_CLI = path.join(ROOT, "src", "cli", "submit-result.mjs");
const MCP_SERVER = path.join(ROOT, "src", "mcp", "server.mjs");
const PROJECT = "C:\\work\\ab-011";
const THREAD = "11111111-2222-4333-8444-555555555555";
const QUEUE_ID = "01a29e09-06df-7f63-bbbf-a6c7d22ec6ad";
const QUEUED_STDOUT = `Queued message ${QUEUE_ID} for thread ${THREAD}.\n`;
const QUEUED_STDERR = `Warning: message was queued, but could not resume thread ${THREAD}: start a local daemon or specify a server with --remote\n`;

function runNode(script, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, ...env }
    });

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

function createAvailabilityController(initialAvailable) {
  const state = { available: initialAvailable };

  const availability = () => ({
    available: state.available,
    kind: state.available ? "desktop" : null,
    reason: state.available ? "running" : "codex_not_running"
  });
  return {
    state,
    availability,
    set(value) {
      state.available = Boolean(value);
    }
  };
}

async function startService(dataDir, codexAdapter) {
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN,
    codexAdapter
  });
  await service.listen(0);

  return service;
}

async function createTaskForThread(service, dataDir, extra = {}) {
  registerRoute({ project: PROJECT, session: "ses_ab011", codexThread: THREAD }, { stateDir: dataDir, add: true });

  const created = await rawRequest(`${service.url}/tasks`, {
    method: "POST",
    body: { targetSession: "ses_ab011", project: PROJECT, prompt: "AB-011 work", ...extra }
  });
  assert.equal(created.status, 202, created.text);

  return created.json;
}

async function submitResultHttp(service, taskId, receipt, body = { status: "completed", result: "saved result" }) {
  return rawRequest(`${service.url}/tasks/${taskId}/result`, {
    method: "POST",
    headers: { "X-Task-Receipt": receipt },
    body
  });
}

test("offline: 0 queue calls, result saved as deferred, duplicate reflects current status, CLI explains offline", async () => {
  const dataDir = createTempDir("ab011-offline-");
  const runner = createFakeCodexRunner();
  const control = createAvailabilityController(false);
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: control.availability
  });
  const service = await startService(dataDir, adapter);

  try {
    const first = await createTaskForThread(service, dataDir);
    const submitted = await submitResultHttp(service, first.taskId, first.resultReceipt);
    assert.equal(submitted.status, 201);
    assert.equal(submitted.json.notificationStatus, "pending");
    assert.equal(runner.calls.length, 0, "queue CLI must not be called when Codex is offline");
    await waitFor(async () => {
      const status = await rawRequest(`${service.url}/tasks/${first.taskId}`);
      return status.json.notificationStatus === "deferred";
    });
    const settled = await rawRequest(`${service.url}/tasks/${first.taskId}`);
    assert.equal(settled.json.notificationStatus, "deferred");
    assert.equal(settled.json.notificationReason, "codex_offline");
    assert.equal(settled.json.notificationResumed, false);
    assert.equal(settled.json.notificationSettled, true);
    assert.equal(settled.json.status, "completed");
    assert.equal(settled.json.result.result, "saved result");
    assert.equal(settled.json.notificationQueueId, null);
    assert.equal(runner.calls.length, 0, "adapter availability gate must prevent queue calls");

    const duplicate = await submitResultHttp(service, first.taskId, first.resultReceipt);
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.json.duplicate, true);
    assert.equal(duplicate.json.notificationStatus, "deferred");
    assert.equal(duplicate.json.notificationReason, "codex_offline");
    assert.equal(runner.calls.length, 0, "duplicate result must not trigger queue");

    const second = await createTaskForThread(service, dataDir, { prompt: "CLI offline task" });
    const cli = await runNode(SUBMIT_RESULT_CLI, [
      "--task",
      second.taskId,
      "--status",
      "completed",
      "--receipt",
      second.resultReceipt,
      "--result",
      "cli saved result",
      "--url",
      service.url,
      "--token",
      TEST_TOKEN
    ]);
    assert.equal(cli.code, 0, cli.stderr);
    assert.match(cli.stdout, new RegExp(`codex-notification=deferred`));
    assert.match(cli.stdout, /Задача выполнена, результат сохранён\. Codex выключен/);
    assert.match(cli.stdout, /без повторной работы/);
    assert.match(cli.stdout, /retry-notification/);
    assert.equal(runner.calls.length, 0);

    const duplicateCli = await runNode(SUBMIT_RESULT_CLI, [
      "--task",
      second.taskId,
      "--status",
      "completed",
      "--receipt",
      second.resultReceipt,
      "--result",
      "cli saved result",
      "--url",
      service.url,
      "--token",
      TEST_TOKEN,
      "--json"
    ]);
    assert.equal(duplicateCli.code, 0, duplicateCli.stderr);
    const parsed = JSON.parse(duplicateCli.stdout);
    assert.equal(parsed.duplicate, true);
    assert.equal(parsed.notificationStatus, "deferred");
    assert.match(parsed.notificationMessage, /Codex выключен/);

    const events = readFileSync(path.join(dataDir, "events.jsonl"), "utf8");
    assert.match(events, /notificationStatus=deferred/);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("finalized result is persisted before any asynchronous availability check and there is no preflight availability call", async () => {
  const dataDir = createTempDir("ab011-persist-first-");
  const runner = createFakeCodexRunner();
  let resolveAvailability;
  const availabilityGate = new Promise((resolve) => {
    resolveAvailability = resolve;
  });
  let availabilityCalls = 0;
  const availability = async () => {
    availabilityCalls += 1;
    await availabilityGate;
    return { available: false, kind: null, reason: "codex_not_running" };
  };
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability
  });
  const service = await startService(dataDir, adapter);
  try {
    const created = await createTaskForThread(service, dataDir);
    const submitted = await submitResultHttp(service, created.taskId, created.resultReceipt, {
      status: "completed",
      result: "persisted before availability check"
    });
    assert.equal(submitted.status, 201);
    assert.equal(submitted.json.notificationStatus, "pending");

    // The result and task record must already be on disk while availability check is still pending.
    const resultsLines = readFileSync(path.join(dataDir, "results.jsonl"), "utf8").trim().split(/\r?\n/);
    const lastResult = JSON.parse(resultsLines[resultsLines.length - 1]);
    assert.equal(lastResult.taskId, created.taskId);
    assert.equal(lastResult.status, "completed");
    assert.equal(lastResult.result, "persisted before availability check");
    assert.equal(lastResult.notificationStatus, "pending");
    const tasksLines = readFileSync(path.join(dataDir, "tasks.jsonl"), "utf8").trim().split(/\r?\n/);
    const lastTask = JSON.parse(tasksLines[tasksLines.length - 1]);
    assert.equal(lastTask.id, created.taskId);
    assert.equal(lastTask.status, "completed");
    assert.equal(lastTask.notificationStatus, "pending");
    assert.equal(runner.calls.length, 0);

    // GET /result returns the saved result immediately without waiting for the notification.
    const resultRes = await rawRequest(`${service.url}/tasks/${created.taskId}/result`);
    assert.equal(resultRes.status, 200);
    assert.equal(resultRes.json.result.status, "completed");
    assert.equal(resultRes.json.result.result, "persisted before availability check");

    // Only the adapter's gate (inside deliver) checks availability, not a service preflight.
    await waitFor(() => availabilityCalls === 1);
    await sleep(50);
    assert.equal(availabilityCalls, 1, "availability must be checked once, immediately before queue");
    resolveAvailability();
    await waitFor(async () => {
      const status = await rawRequest(`${service.url}/tasks/${created.taskId}`);
      return status.json.notificationStatus === "deferred";
    });
    assert.equal(runner.calls.length, 0);
  } finally {
    resolveAvailability();
    await service.close();
    removeDir(dataDir);
  }
});

test("manual retry works for saved failed/uncertain execution results with deferred/failed notification without re-running LLM", async () => {
  const dataDir = createTempDir("ab011-failed-exec-retry-");
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: "" })
  });
  const control = createAvailabilityController(false);
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: control.availability
  });
  const service = await startService(dataDir, adapter);
  try {
    const failedTask = await createTaskForThread(service, dataDir, { prompt: "failed execution" });
    const submittedFailed = await submitResultHttp(service, failedTask.taskId, failedTask.resultReceipt, {
      status: "failed",
      error: "execution failed inside agent"
    });
    assert.equal(submittedFailed.status, 201);
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${failedTask.taskId}`);
      return task.json.notificationStatus === "deferred";
    });
    assert.equal(runner.calls.length, 0);

    control.set(true);
    const retriedFailed = await retryNotification(
      { task: failedTask.taskId, receipt: failedTask.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retriedFailed.ok, true, retriedFailed.error);
    assert.equal(retriedFailed.delivered, true);
    assert.equal(runner.calls.length, 1);
    const payload = JSON.parse(runner.calls[0].args[4]);
    assert.equal(payload.taskId, failedTask.taskId);
    assert.equal(payload.status, "failed");
    assert.equal(payload.error, "execution failed inside agent");
    const failedAfter = await rawRequest(`${service.url}/tasks/${failedTask.taskId}`);
    assert.equal(failedAfter.json.status, "failed");
    assert.equal(failedAfter.json.notificationStatus, "delivered");

    control.set(false);
    const uncertainTask = await createTaskForThread(service, dataDir, { prompt: "uncertain execution" });
    const submittedUncertain = await submitResultHttp(service, uncertainTask.taskId, uncertainTask.resultReceipt, {
      status: "uncertain",
      error: "execution result uncertain"
    });
    assert.equal(submittedUncertain.status, 201);
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${uncertainTask.taskId}`);
      return task.json.notificationStatus === "deferred";
    });
    control.set(true);
    const retriedUncertain = await retryNotification(
      { task: uncertainTask.taskId, receipt: uncertainTask.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retriedUncertain.ok, true, retriedUncertain.error);
    assert.equal(retriedUncertain.delivered, true);
    assert.equal(runner.calls.length, 2);
    const secondPayload = JSON.parse(runner.calls[1].args[4]);
    assert.equal(secondPayload.status, "uncertain");
    assert.equal(secondPayload.error, "execution result uncertain");
    assert.equal(runner.calls[1].args[4] === runner.calls[0].args[4], false, "payload differs by task/result only");
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("offline deferred retry stays deferred without queue call; manual retry after Codex starts uses persisted result and original thread", async () => {
  const dataDir = createTempDir("ab011-retry-");
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: "" })
  });
  const control = createAvailabilityController(false);
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: control.availability
  });
  const service = await startService(dataDir, adapter);
  try {
    const created = await createTaskForThread(service, dataDir);
    const submitted = await submitResultHttp(service, created.taskId, created.resultReceipt);
    assert.equal(submitted.json.notificationStatus, "pending");
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
      return task.json.notificationStatus === "deferred";
    });
    const eventsBefore = service.getHealth().events;

    const stillOffline = await retryNotification(
      { task: created.taskId, receipt: created.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(stillOffline.ok, false);
    assert.equal(stillOffline.deferred, true);
    assert.equal(stillOffline.notificationStatus, "deferred");
    assert.match(stillOffline.error, /still offline|deferred/i);
    assert.equal(runner.calls.length, 0);

    control.set(true);
    const retried = await retryNotification(
      { task: created.taskId, receipt: created.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.delivered, true);
    assert.equal(retried.notificationStatus, "delivered");
    assert.equal(retried.notificationResumed, true);
    assert.equal(retried.notificationQueueId, QUEUE_ID);
    assert.equal(runner.calls.length, 1);
    const args = runner.calls[0].args;
    assert.deepEqual(args.slice(0, 3), ["queue", "--thread", THREAD]);
    assert.equal(args[5], "--resume");
    const payload = JSON.parse(args[4]);
    assert.equal(payload.taskId, created.taskId);
    assert.equal(payload.result, "saved result");
    assert.equal(payload.status, "completed");
    assert.equal(payload.thread, THREAD);
    assert.equal(service.getHealth().events, eventsBefore, "retry must not publish a new wake event");

    const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
    assert.equal(task.json.result.result, "saved result");
    assert.equal(task.json.notificationStatus, "delivered");
    assert.equal(task.json.notificationQueueId, QUEUE_ID);
    assert.equal(task.json.notificationResumed, true);

    const again = await retryNotification(
      { task: created.taskId, receipt: created.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(again.ok, false);
    assert.equal(again.status, 409);
    assert.match(again.error, /already delivered/);
    assert.equal(runner.calls.length, 1);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("queued resume warning is recorded honestly with queue id, CLI reports not resumed, duplicate and retry do not resend", async () => {
  const dataDir = createTempDir("ab011-queued-");
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: QUEUED_STDERR })
  });
  const control = createAvailabilityController(true);
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: control.availability
  });
  const service = await startService(dataDir, adapter);
  try {
    const created = await createTaskForThread(service, dataDir);
    const cli = await runNode(SUBMIT_RESULT_CLI, [
      "--task",
      created.taskId,
      "--status",
      "completed",
      "--receipt",
      created.resultReceipt,
      "--result",
      "queued result",
      "--url",
      service.url,
      "--token",
      TEST_TOKEN,
      "--notify-wait-ms",
      "2000"
    ]);
    assert.equal(cli.code, 0, cli.stderr);
    assert.match(cli.stdout, /codex-notification=queued/);
    assert.match(cli.stdout, new RegExp(`queueId=${QUEUE_ID}`));
    assert.match(cli.stdout, /resumed=false/);
    assert.match(cli.stdout, /не возобновлён/);
    assert.equal(runner.calls.length, 1);

    const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
    assert.equal(task.json.status, "completed");
    assert.equal(task.json.notificationStatus, "queued");
    assert.equal(task.json.notificationQueueId, QUEUE_ID);
    assert.equal(task.json.notificationResumed, false);
    assert.equal(task.json.notificationReason, "resume_failed");
    assert.equal(task.json.notificationSettled, true);
    assert.match(task.json.notificationError, /could not resume thread/i);
    assert.match(task.json.notificationResumeError, /start a local daemon or specify a server with --remote/);

    const duplicate = await submitResultHttp(service, created.taskId, created.resultReceipt, {
      status: "completed",
      result: "queued result"
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.json.duplicate, true);
    assert.equal(duplicate.json.notificationStatus, "queued");
    assert.equal(duplicate.json.notificationQueueId, QUEUE_ID);
    assert.equal(runner.calls.length, 1, "duplicate must not resend already queued message");

    const retry = await retryNotification(
      { task: created.taskId, receipt: created.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retry.ok, false);
    assert.equal(retry.status, 409);
    assert.match(retry.error, /already queued/);
    assert.match(retry.error, new RegExp(QUEUE_ID));
    assert.equal(runner.calls.length, 1, "retry must refuse queued notification without duplicating");
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("failed queue delivery is recorded and explicit retry uses persisted result; duplicate does not resend", async () => {
  const dataDir = createTempDir("ab011-failed-");
  let call = 0;
  const runner = createFakeCodexRunner({
    onRun: async () => {
      call += 1;
      if (call === 1) return { status: 2, stdout: "", stderr: "codex queue failed" };
      return { status: 0, stdout: QUEUED_STDOUT, stderr: "" };
    }
  });
  const control = createAvailabilityController(true);
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: control.availability
  });
  const service = await startService(dataDir, adapter);
  try {
    const created = await createTaskForThread(service, dataDir);
    const submitted = await submitResultHttp(service, created.taskId, created.resultReceipt, {
      status: "completed",
      result: "persisted failure result"
    });
    assert.equal(submitted.status, 201);
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
      return task.json.notificationStatus === "failed";
    });
    const failedTask = await rawRequest(`${service.url}/tasks/${created.taskId}`);
    assert.equal(failedTask.json.notificationResumed, false);
    assert.match(failedTask.json.notificationError, /codex queue failed/);
    assert.equal(runner.calls.length, 1);

    const retried = await retryNotification(
      { task: created.taskId, receipt: created.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.delivered, true);
    assert.equal(retried.notificationStatus, "delivered");
    assert.equal(retried.notificationQueueId, QUEUE_ID);
    assert.equal(runner.calls.length, 2);
    assert.deepEqual(runner.calls[1].args, runner.calls[0].args);
    const payload = JSON.parse(runner.calls[1].args[4]);
    assert.equal(payload.result, "persisted failure result");
    assert.equal(payload.taskId, created.taskId);
    assert.equal(payload.thread, THREAD);

    const duplicate = await submitResultHttp(service, created.taskId, created.resultReceipt, {
      status: "completed",
      result: "persisted failure result"
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.json.duplicate, true);
    assert.equal(duplicate.json.notificationStatus, "delivered");
    assert.equal(runner.calls.length, 2);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("restart keeps deferred and queued states, converts pending to uncertain, and never auto-delivers", async () => {
  const dataDir = createTempDir("ab011-restart-");
  let releasePending;
  const pendingDelivery = new Promise((resolve) => { releasePending = resolve; });
  const runner = createFakeCodexRunner({
    onRun: async ({ args }) => {
      if (String(args[4]).includes("hang-task")) return pendingDelivery;
      return { status: 0, stdout: QUEUED_STDOUT, stderr: QUEUED_STDERR };
    }
  });
  const control = createAvailabilityController(false);
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: control.availability
  });
  const service = await startService(dataDir, adapter);
  let deferredId;
  let deferredReceipt;
  let queuedId;
  let queuedReceipt;
  let pendingId;
  let pendingReceipt;
  try {
    const deferred = await createTaskForThread(service, dataDir);
    deferredId = deferred.taskId;
    deferredReceipt = deferred.resultReceipt;
    await submitResultHttp(service, deferredId, deferredReceipt, { status: "completed", result: "deferred result" });
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${deferredId}`);
      return task.json.notificationStatus === "deferred";
    });

    control.set(true);
    const queued = await createTaskForThread(service, dataDir);
    queuedId = queued.taskId;
    queuedReceipt = queued.resultReceipt;
    await submitResultHttp(service, queuedId, queuedReceipt, { status: "completed", result: "queued result" });
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${queuedId}`);
      return task.json.notificationStatus === "queued";
    });

    const pending = await createTaskForThread(service, dataDir);
    pendingId = pending.taskId;
    pendingReceipt = pending.resultReceipt;
    const pendingSubmitted = await submitResultHttp(service, pendingId, pendingReceipt, {
      status: "completed",
      result: "hang-task pending result"
    });
    assert.equal(pendingSubmitted.json.notificationStatus, "pending");

    await waitFor(() => runner.calls.length === 2);
  } finally {
    await service.close();
  }

  const runner2 = createFakeCodexRunner();
  const adapter2 = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner: runner2,
    availability: () => ({ available: true, reason: "running" })
  });
  const restarted = await startService(dataDir, adapter2);
  try {
    const deferredTask = await rawRequest(`${restarted.url}/tasks/${deferredId}`);
    assert.equal(deferredTask.json.notificationStatus, "deferred");
    assert.equal(deferredTask.json.notificationReason, "codex_offline");
    const queuedTask = await rawRequest(`${restarted.url}/tasks/${queuedId}`);
    assert.equal(queuedTask.json.notificationStatus, "queued");
    assert.equal(queuedTask.json.notificationQueueId, QUEUE_ID);
    assert.equal(queuedTask.json.notificationResumed, false);

    const pendingTask = await rawRequest(`${restarted.url}/tasks/${pendingId}`);
    assert.equal(pendingTask.json.notificationStatus, "uncertain");
    assert.equal(pendingTask.json.status, "completed", "execution result status must be preserved on restart");
    assert.equal(pendingTask.json.result.status, "completed");
    assert.equal(pendingTask.json.result.result, "hang-task pending result");
    assert.equal(pendingTask.json.notificationReason, "unknown_after_restart");
    assert.match(pendingTask.json.notificationError, /unknown after restart/i);
    assert.equal(runner2.calls.length, 0, "restart must not auto-deliver deferred/queued/uncertain tasks");
    const recordsAfterRestart = readFileSync(path.join(dataDir, "tasks.jsonl"), "utf8");
    releasePending({ status: 0, stdout: QUEUED_STDOUT, stderr: "" });
    await waitFor(() => adapter.deliveries.every((record) => record.finishedAt));
    await new Promise(setImmediate);
    assert.equal(readFileSync(path.join(dataDir, "tasks.jsonl"), "utf8"), recordsAfterRestart, "a late notification from the closed service must not overwrite restart recovery");

    const queuedRetry = await retryNotification(
      { task: queuedId, receipt: queuedReceipt, url: restarted.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(queuedRetry.ok, false);
    assert.equal(queuedRetry.status, 409);
    assert.match(queuedRetry.error, /already queued/);
    assert.equal(runner2.calls.length, 0);

    const uncertainRetry = await retryNotification(
      { task: pendingId, receipt: pendingReceipt, url: restarted.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(uncertainRetry.ok, false);
    assert.equal(uncertainRetry.status, 409);
    assert.match(uncertainRetry.error, /uncertain/);
    assert.equal(runner2.calls.length, 0);

    const deferredRetry = await retryNotification(
      { task: deferredId, receipt: deferredReceipt, url: restarted.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(deferredRetry.ok, true, deferredRetry.error);
    assert.equal(deferredRetry.delivered, true);
    assert.equal(runner2.calls.length, 1);
    assert.equal(JSON.parse(runner2.calls[0].args[4]).result, "deferred result");
  } finally {
    await restarted.close();
    removeDir(dataDir);
  }
});

test("deferred retry enforces auth/receipt, concurrent retries are locked, and duplicate result during delivery does not duplicate queue", async () => {
  const dataDir = createTempDir("ab011-auth-race-");
  let releaseInitial;
  const initialGate = new Promise((resolve) => {
    releaseInitial = resolve;
  });
  let releaseRetry;
  const retryGate = new Promise((resolve) => {
    releaseRetry = resolve;
  });
  let firstRun = true;
  const runner = createFakeCodexRunner({
    onRun: async () => {
      if (firstRun) return { status: 0, stdout: QUEUED_STDOUT, stderr: "" };
      return { status: 0, stdout: QUEUED_STDOUT, stderr: "" };
    }
  });
  const control = createAvailabilityController(false);
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: control.availability
  });
  const service = await startService(dataDir, adapter);
  try {
    const created = await createTaskForThread(service, dataDir);
    await submitResultHttp(service, created.taskId, created.resultReceipt);
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
      return task.json.notificationStatus === "deferred";
    });
    assert.equal(runner.calls.length, 0);

    const noAuth = await rawRequest(`${service.url}/tasks/${created.taskId}/retry-notification`, {
      method: "POST",
      body: { receipt: created.resultReceipt },
      auth: false
    });
    assert.equal(noAuth.status, 401);
    const wrongReceipt = await rawRequest(`${service.url}/tasks/${created.taskId}/retry-notification`, {
      method: "POST",
      headers: { "X-Task-Receipt": "wrong-receipt" },
      body: { receipt: "wrong-receipt" }
    });
    assert.equal(wrongReceipt.status, 403);
    const noResultReceipt = await retryNotification(
      { task: created.taskId, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(noResultReceipt.ok, false);
    assert.match(noResultReceipt.error, /receipt is required/);
    assert.equal(runner.calls.length, 0);

    control.set(true);
    let slow = true;
    const originalRun = runner.run.bind(runner);
    runner.run = async (file, args) => {
      if (slow) {
        slow = false;
        await retryGate;
      }
      return originalRun(file, args);
    };
    const firstRetryPromise = retryNotification(
      { task: created.taskId, receipt: created.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    await sleep(50);
    const secondRetry = await retryNotification(
      { task: created.taskId, receipt: created.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(secondRetry.ok, false);
    assert.equal(secondRetry.status, 409);
    assert.match(secondRetry.error, /already in progress|already delivering/);
    releaseRetry();
    const firstRetry = await firstRetryPromise;
    assert.equal(firstRetry.ok, true, firstRetry.error);
    assert.equal(runner.calls.length, 1);
    firstRun = false;

    // Duplicate result while initial delivery is in flight must not trigger a second queue call.
    const created2 = await createTaskForThread(service, dataDir, { prompt: "race duplicate" });
    const originalRun2 = runner.run.bind(runner);
    let slowInitial = true;
    let resolveInitialStarted;
    const initialStarted = new Promise((resolve) => {
      resolveInitialStarted = resolve;
    });
    runner.run = async (file, args) => {
      if (slowInitial) {
        slowInitial = false;
        resolveInitialStarted();
        await initialGate;
      }
      return originalRun2(file, args);
    };
    const initial = await submitResultHttp(service, created2.taskId, created2.resultReceipt, {
      status: "completed",
      result: "race result"
    });
    assert.equal(initial.status, 201);
    assert.equal(initial.json.notificationStatus, "pending");
    await initialStarted;
    const duplicate = await submitResultHttp(service, created2.taskId, created2.resultReceipt, {
      status: "completed",
      result: "race result"
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.json.duplicate, true);
    assert.equal(duplicate.json.notificationStatus, "pending");
    assert.equal(runner.calls.length, 1, "duplicate result must not enqueue twice while delivering");
    releaseInitial();
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${created2.taskId}`);
      return task.json.notificationStatus === "delivered";
    });
    assert.equal(runner.calls.length, 2);
  } finally {
    releaseRetry();
    releaseInitial();
    await service.close();
    removeDir(dataDir);
  }
});

test("availability detector recognizes Desktop ChatGPT.exe and real app-server, excludes queue CLI/helper/current process", async () => {
  const processes = [
    {
      ProcessId: 100,
      Name: "ChatGPT.exe",
      ExecutablePath:
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe",
      CommandLine: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe"'
    },
    {
      ProcessId: 101,
      Name: "codex.exe",
      ExecutablePath:
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe",
      CommandLine:
        '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe" -c features.code_mode_host=true app-server --analytics-default-enabled'
    },
    {
      ProcessId: 102,
      Name: "codex.exe",
      ExecutablePath: "C:\\codex\\codex.exe",
      CommandLine: '"C:\\codex\\codex.exe" queue --thread 11111111-2222-4333-8444-555555555555 --message x --resume'
    },
    {
      ProcessId: 103,
      Name: "codex.exe",
      ExecutablePath: "C:\\codex\\codex.exe",
      CommandLine: '"C:\\codex\\codex.exe" app-server generate-json-schema --out C:\\temp\\schema'
    },
    {
      ProcessId: 106,
      Name: "codex.exe",
      ExecutablePath: "C:\\codex\\codex.exe",
      CommandLine: '"C:\\codex\\codex.exe" app-server daemon version'
    },
    {
      ProcessId: 107,
      Name: "codex.exe",
      ExecutablePath: "C:\\codex\\codex.exe",
      CommandLine: '"C:\\codex\\codex.exe" app-server daemon stop'
    },
    {
      ProcessId: 108,
      Name: "codex.exe",
      ExecutablePath: "C:\\codex\\codex.exe",
      CommandLine: '"C:\\codex\\codex.exe" app-server daemon --help'
    },
    {
      ProcessId: 109,
      Name: "codex.exe",
      ExecutablePath: "C:\\codex\\codex.exe",
      CommandLine: '"C:\\codex\\codex.exe" app-server --help'
    },
    {
      ProcessId: 110,
      Name: "codex.exe",
      ExecutablePath: "C:\\codex\\codex.exe",
      CommandLine: '"C:\\codex\\codex.exe" app-server proxy'
    },
    {
      ProcessId: 104,
      Name: "codex-computer-use-swift.exe",
      ExecutablePath:
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\resources\\cua_node\\bin\\swift.exe",
      CommandLine: '"swift.exe" --parent-pid 100'
    },
    {
      ProcessId: 105,
      Name: "ChatGPT.exe",
      ExecutablePath:
        "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe",
      CommandLine: "self"
    }
  ];
  assert.equal(classifyCodexProcess(processes[0], { selfPid: 999 }).kind, "desktop");
  assert.equal(classifyCodexProcess(processes[1], { selfPid: 999 }).kind, "app-server");
  assert.equal(classifyCodexProcess(processes[2], { selfPid: 999 }), null);
  assert.equal(classifyCodexProcess(processes[3], { selfPid: 999 }), null);
  assert.equal(classifyCodexProcess(processes[4], { selfPid: 999 }), null);
  assert.equal(classifyCodexProcess(processes[5], { selfPid: 999 }), null);
  assert.equal(classifyCodexProcess(processes[6], { selfPid: 999 }), null);
  assert.equal(classifyCodexProcess(processes[7], { selfPid: 999 }), null);
  assert.equal(classifyCodexProcess(processes[8], { selfPid: 999 }), null);
  assert.equal(classifyCodexProcess(processes[9], { selfPid: 999 }), null);
  assert.equal(classifyCodexProcess(processes[10], { selfPid: 105 }), null);

  const withDesktop = await createCodexAvailabilityDetector({
    listProcesses: () => processes.slice(0, 2),
    selfPid: 999
  })();
  assert.equal(withDesktop.available, true);
  assert.equal(withDesktop.kind, "desktop");

  const onlyCliCommands = await createCodexAvailabilityDetector({
    listProcesses: () => processes.slice(2, 10),
    selfPid: 999
  })();
  assert.equal(onlyCliCommands.available, false);
  assert.equal(onlyCliCommands.reason, "codex_not_running");

  // AB-014-FIX: an orphan MSIX Desktop app-server without any ChatGPT.exe
  // Desktop process is stale Desktop infrastructure and must not count as an
  // available interactive Codex.
  const desktopOrphanAppServer = await createCodexAvailabilityDetector({
    listProcesses: () => [processes[1]],
    selfPid: 999
  })();
  assert.equal(desktopOrphanAppServer.available, false);
  assert.equal(desktopOrphanAppServer.reason, "daemon_only");

  // An explicitly launched independent CLI/app-server (not under the MSIX
  // OpenAI.Codex_* package) remains available with Desktop closed.
  const independentAppServer = {
    ProcessId: 150,
    Name: "codex.exe",
    ExecutablePath: "C:\\codex\\codex.exe",
    CommandLine: '"C:\\codex\\codex.exe" app-server --analytics-default-enabled'
  };
  const appServerOnly = await createCodexAvailabilityDetector({
    listProcesses: () => [independentAppServer],
    selfPid: 999
  })();
  assert.equal(appServerOnly.available, true);
  assert.equal(appServerOnly.kind, "app-server");

  const parsed = parseQueueOutput({ stdout: QUEUED_STDOUT, stderr: QUEUED_STDERR });
  assert.equal(parsed.queueId, QUEUE_ID);
  assert.equal(parsed.thread, THREAD);
  assert.match(parsed.resumeWarning, /could not resume thread/);
  assert.match(parsed.resumeError, /start a local daemon or specify a server with --remote/);
});

test("queue output classification distinguishes confirmed queue from missing/mismatched thread, nonzero exit with queue id and runner errors", async () => {
  const makeAdapter = (onRun) =>
    createCodexAdapter({
      codexPath: "C:\\fake\\codex.exe",
      codexTarget: THREAD,
      runner: createFakeCodexRunner({ onRun }),
      availability: () => ({ available: true, reason: "running" })
    });

  const realistic = await makeAdapter(async () => ({
    status: 0,
    stdout: `Queued message ${QUEUE_ID} for thread ${THREAD}.\n`,
    stderr: ""
  })).deliver({ taskId: "t", result: "r" }, "result:t");
  assert.equal(realistic.status, "delivered");
  assert.equal(realistic.resumed, true);
  assert.equal(realistic.queueId, QUEUE_ID);

  const missingOutput = await makeAdapter(async () => ({ status: 0, stdout: "", stderr: "" })).deliver(
    { taskId: "t", result: "r" },
    "result:t"
  );
  assert.equal(missingOutput.status, "uncertain");
  assert.equal(missingOutput.resumed, false);
  assert.equal(missingOutput.reason, "queue_unconfirmed");
  assert.match(missingOutput.error, /did not confirm/i);

  const mismatchedThread = await makeAdapter(async () => ({
    status: 0,
    stdout: `Queued message ${QUEUE_ID} for thread 99999999-2222-4333-8444-555555555555.\n`,
    stderr: `Warning: message was queued, but could not resume thread ${THREAD}: start a local daemon or specify a server with --remote\n`
  })).deliver({ taskId: "t", result: "r" }, "result:t");
  assert.equal(mismatchedThread.status, "uncertain");
  assert.equal(mismatchedThread.reason, "queue_output_thread_mismatch");
  assert.equal(mismatchedThread.resumed, false);

  const warningNoQueueId = await makeAdapter(async () => ({
    status: 0,
    stdout: "",
    stderr: `Warning: message was queued, but could not resume thread ${THREAD}: start a local daemon or specify a server with --remote\n`
  })).deliver({ taskId: "t", result: "r" }, "result:t");
  assert.equal(warningNoQueueId.status, "uncertain");
  assert.equal(warningNoQueueId.reason, "queue_id_unparsed");

  const nonzeroWithQueueId = await makeAdapter(async () => ({
    status: 3,
    stdout: `Queued message ${QUEUE_ID} for thread ${THREAD}.\n`,
    stderr: "some post-queue error"
  })).deliver({ taskId: "t", result: "r" }, "result:t");
  assert.equal(nonzeroWithQueueId.status, "queued", "valid queue id + target with nonzero exit must not be retried blindly");
  assert.equal(nonzeroWithQueueId.queueId, QUEUE_ID);
  assert.equal(nonzeroWithQueueId.resumed, false);
  assert.equal(nonzeroWithQueueId.reason, "queue_nonzero_exit");

  const nonzeroWithoutQueue = await makeAdapter(async () => ({
    status: 2,
    stdout: "",
    stderr: "invalid arguments"
  })).deliver({ taskId: "t", result: "r" }, "result:t");
  assert.equal(nonzeroWithoutQueue.status, "failed");
  assert.equal(nonzeroWithoutQueue.reason, "queue_exit_nonzero");

  const postLaunchError = await makeAdapter(async () => {
    const error = new Error("runner crashed after spawn");
    error.spawned = true;
    throw error;
  }).deliver({ taskId: "t", result: "r" }, "result:t");
  assert.equal(postLaunchError.status, "uncertain");
  assert.equal(postLaunchError.reason, "runner_error_after_launch");
  assert.match(postLaunchError.error, /runner crashed after spawn/);

  const genericRunnerError = await makeAdapter(async () => {
    throw new Error("unknown runner failure");
  }).deliver({ taskId: "t", result: "r" }, "result:t");
  assert.equal(genericRunnerError.status, "uncertain", "runner errors without definite spawn failure must be uncertain");

  const definiteSpawnFailure = await makeAdapter(async () => {
    const error = new Error("spawn ENOENT");
    error.spawned = false;
    error.definiteSpawnFailure = true;
    throw error;
  }).deliver({ taskId: "t", result: "r" }, "result:t");
  assert.equal(definiteSpawnFailure.status, "failed");
  assert.equal(definiteSpawnFailure.reason, "spawn_failed");
});

test("nonzero exit with valid queue id is recorded as queued and manual retry refuses to duplicate", async () => {
  const dataDir = createTempDir("ab011-nonzero-queued-");
  const runner = createFakeCodexRunner({
    onRun: async () => ({
      status: 3,
      stdout: `Queued message ${QUEUE_ID} for thread ${THREAD}.\n`,
      stderr: "post-queue failure"
    })
  });
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: () => ({ available: true, reason: "running" })
  });
  const service = await startService(dataDir, adapter);
  try {
    const created = await createTaskForThread(service, dataDir);
    await submitResultHttp(service, created.taskId, created.resultReceipt, {
      status: "completed",
      result: "queued despite nonzero exit"
    });
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
      return task.json.notificationStatus === "queued";
    });
    const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
    assert.equal(task.json.notificationQueueId, QUEUE_ID);
    assert.equal(task.json.notificationResumed, false);
    assert.equal(task.json.notificationReason, "queue_nonzero_exit");
    assert.equal(runner.calls.length, 1);

    const retry = await retryNotification(
      { task: created.taskId, receipt: created.resultReceipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retry.ok, false);
    assert.equal(retry.status, 409);
    assert.match(retry.error, /already queued/);
    assert.equal(runner.calls.length, 1, "manual retry must not duplicate an already queued message");
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("MCP retry_notification supports deferred task and exposes delivery status without secrets", async () => {
  const stateDir = createTempDir("ab011-mcp-");
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: QUEUED_STDERR })
  });
  const control = createAvailabilityController(false);
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: control.availability
  });
  const service = await startService(stateDir, adapter);
  let client;
  let transport;
  try {
    const created = await createTaskForThread(service, stateDir);
    await submitResultHttp(service, created.taskId, created.resultReceipt, {
      status: "completed",
      result: "mcp deferred result"
    });
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
      return task.json.notificationStatus === "deferred";
    });
    const connected = await (async () => {
      const t = new StdioClientTransport({
        command: process.execPath,
        args: [MCP_SERVER],
        env: {
          ...process.env,
          AGENT_BRIDGE_URL: service.url,
          AGENT_BRIDGE_TOKEN: TEST_TOKEN,
          AGENT_BRIDGE_STATE_DIR: stateDir
        },
        stderr: "pipe"
      });
      const c = new Client({ name: "ab-011-test-client", version: "1.0.0" });
      await c.connect(t);
      return { client: c, transport: t };
    })();
    client = connected.client;
    transport = connected.transport;

    const toolJson = (result) => JSON.parse(result?.content?.map((item) => item.text ?? "").join("") ?? "{}");
    const summary = toolJson(await client.callTool({ name: "get_task", arguments: { task_id: created.taskId } }));
    assert.equal(summary.notification_status, "deferred");
    assert.equal(summary.notification_resumed, false);
    assert.equal(summary.notification_reason, "codex_offline");
    assert.equal(JSON.stringify(summary).includes(TEST_TOKEN), false);
    assert.equal(/"receipt"\s*:/i.test(JSON.stringify(summary)), false);

    control.set(true);
    const retried = toolJson(
      await client.callTool({ name: "retry_notification", arguments: { task_id: created.taskId } })
    );
    assert.equal(retried.delivered, false);
    assert.equal(retried.queued, true);
    assert.equal(retried.notification_status, "queued");
    assert.equal(retried.queue_id, QUEUE_ID);
    assert.equal(retried.notification_resumed, false);
    assert.equal(JSON.stringify(retried).includes(TEST_TOKEN), false);
    assert.equal(/"receipt"\s*:/i.test(JSON.stringify(retried)), false);
    assert.equal(runner.calls.length, 1);

    const again = await client.callTool({ name: "retry_notification", arguments: { task_id: created.taskId } });
    assert.equal(again.isError, true);
    assert.match(again.content.map((item) => item.text ?? "").join(""), /already queued/);
    assert.equal(runner.calls.length, 1);
  } finally {
    await client?.close().catch(() => {});
    void transport;
    await service.close();
    removeDir(stateDir);
  }
});

test("missing/disabled Codex adapter defers notification without queue calls when a thread is persisted", async () => {
  const dataDir = createTempDir("ab011-disabled-");
  const service = await startService(dataDir, null);
  try {
    const created = await createTaskForThread(service, dataDir);
    const submitted = await submitResultHttp(service, created.taskId, created.resultReceipt);
    assert.equal(submitted.status, 201);
    assert.equal(submitted.json.notificationStatus, "deferred");
    assert.equal(submitted.json.notificationReason, "codex_unavailable");
    assert.equal(submitted.json.notificationResumed, false);
    assert.equal(submitted.json.notificationSettled, true);
    const task = await rawRequest(`${service.url}/tasks/${created.taskId}`);
    assert.equal(task.json.result.result, "saved result");
    assert.equal(task.json.notificationStatus, "deferred");
    assert.equal(task.json.notificationReason, "codex_unavailable");
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("notification message builder is honest for deferred, queued, delivered, uncertain and failed", () => {
  assert.match(buildNotificationMessage({ status: "completed", notificationStatus: "deferred" }), /Codex выключен/);
  assert.match(buildNotificationMessage({ status: "completed", notificationStatus: "deferred" }), /без повторной работы/);
  assert.match(
    buildNotificationMessage({ status: "completed", notificationStatus: "deferred", taskId: "task_x1" }),
    /retry-notification --task task_x1 --receipt <receipt>/
  );
  assert.match(
    buildNotificationMessage({
      status: "completed",
      notificationStatus: "queued",
      notificationQueueId: QUEUE_ID,
      notificationResumeError: "start a local daemon or specify a server with --remote"
    }),
    /не возобновлён.*start a local daemon/
  );
  assert.match(buildNotificationMessage({ status: "completed", notificationStatus: "delivered", notificationResumed: true }), /доставлено/);
  assert.match(
    buildNotificationMessage({ status: "completed", notificationStatus: "uncertain", taskId: "task_x2" }),
    /неизвестен.*ручная проверка/
  );
  assert.match(
    buildNotificationMessage({ status: "completed", notificationStatus: "uncertain", taskId: "task_x2" }),
    /retry-notification --task task_x2/
  );
  assert.match(
    buildNotificationMessage({ status: "completed", notificationStatus: "failed", notificationError: "boom", taskId: "task_x3" }),
    /boom.*retry-notification --task task_x3/
  );
});
