import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createCodexAdapter,
  createCodexAvailabilityDetector,
  createFakeCodexRunner,
  listWindowsProcesses
} from "../src/adapter/codex-adapter.mjs";
import { createEventService } from "../src/service/event-service.mjs";
import { buildNotificationMessage } from "../src/cli/submit-result.mjs";
import { retryNotification } from "../src/cli/retry-notification.mjs";
import { registerRoute } from "../src/shared/routes.mjs";
import { TEST_TOKEN, createTempDir, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SERVER = path.join(ROOT, "src", "mcp", "server.mjs");
const PROJECT = "C:\\work\\ab-018";
const THREAD = "11111111-2222-4333-8444-555555555555";
const QUEUE_ID = "01a29e09-06df-7f63-bbbf-a6c7d22ec6ad";
const QUEUED_STDOUT = `Queued message ${QUEUE_ID} for thread ${THREAD}.\n`;

function desktopProcess(pid = 100) {
  return {
    ProcessId: pid,
    Name: "ChatGPT.exe",
    ExecutablePath:
      "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe",
    CommandLine: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe"'
  };
}

function createFakeSpawn(outcomeFactory) {
  const calls = [];

  return {
    calls,
    spawnImpl(command, args, options) {
      calls.push({ command, args, options });

      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.killed = false;
      child.kill = () => {
        child.killed = true;
        return true;
      };

      process.nextTick(() => {
        const outcome = outcomeFactory({ command, args, options, child });
        if (outcome === "hang") return;

        if (outcome?.error) {
          child.emit("error", outcome.error);
          return;
        }

        if (outcome?.stdout !== undefined) child.stdout.write(outcome.stdout);
        if (outcome?.stderr !== undefined) child.stderr.write(outcome.stderr);
        child.stdout.end();
        child.stderr.end();
        child.emit("close", outcome?.code ?? 0);
      });

      return child;
    }
  };
}

test("AB-018: Windows availability query is targeted, async, Unicode-safe, and separates absence from failure", async () => {
  const unicodePath = "C:\\Users\\Пользователь\\AppData\\Local\\AgentBridge\\codex-cli\\codex.exe";
  const payload = {
    ok: true,
    source: "windows-targeted-process-query",
    desktop: [],
    codex: [
      {
        ProcessId: 210,
        Name: "codex.exe",
        ExecutablePath: unicodePath,
        CommandLine: `"${unicodePath}" app-server --analytics-default-enabled`
      }
    ],
    codexChecked: true,
    errors: []
  };
  const fake = createFakeSpawn(() => ({
    code: 0,
    stdout: Buffer.from(JSON.stringify(payload), "utf8")
  }));

  const processes = await listWindowsProcesses({ spawnImpl: fake.spawnImpl });
  assert.equal(processes.length, 1);
  assert.equal(processes[0].ExecutablePath, unicodePath, "UTF-8 JSON from PowerShell must stay intact");

  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].command, "powershell.exe");
  const script = fake.calls[0].args[fake.calls[0].args.length - 1];
  assert.match(script, /Get-Process -Name 'ChatGPT'/);
  assert.match(script, /Get-CimInstance Win32_Process -Filter "Name='codex\.exe'"/);
  assert.doesNotMatch(script, /Get-CimInstance Win32_Process \|/, "must not enumerate every process via CIM");

  const absentFake = createFakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({ ok: true, desktop: [], codex: [], codexChecked: true, errors: [] })
  }));
  assert.deepEqual(await listWindowsProcesses({ spawnImpl: absentFake.spawnImpl }), []);

  const failedFake = createFakeSpawn(() => ({
    code: 0,
    stdout: JSON.stringify({ ok: false, errors: ["desktop_path_unavailable_pid_123"] })
  }));
  await assert.rejects(
    listWindowsProcesses({ spawnImpl: failedFake.spawnImpl }),
    (error) => error.code === "desktop_path_unavailable_pid_123"
  );
});

test("AB-018: targeted Windows query has a bounded timeout and kills the child", async () => {
  let spawnedChild = null;
  const fake = createFakeSpawn(({ child }) => {
    spawnedChild = child;
    return "hang";
  });
  const startedAt = Date.now();

  await assert.rejects(
    listWindowsProcesses({ spawnImpl: fake.spawnImpl, processQueryTimeoutMs: 40 }),
    (error) => error.code === "availability_query_timeout"
  );

  assert.equal(spawnedChild?.killed, true);
  assert.ok(Date.now() - startedAt < 2000);
});

test("AB-018: transient verification failure retries once; persistent failure is availability_unverified without secrets", async () => {
  let attempts = 0;

  const recovered = createCodexAvailabilityDetector({
    selfPid: 999,
    retryDelayMs: 1,
    listProcesses: () => {
      attempts += 1;
      if (attempts === 1) {
        const error = new Error("token=SUPERSECRET process query failed");
        error.code = "availability_query_timeout";
        throw error;
      }
      return [desktopProcess()];
    }
  });
  const recoveredResult = await recovered();
  assert.equal(recoveredResult.available, true);
  assert.equal(recoveredResult.kind, "desktop");
  assert.equal(attempts, 2, "exactly one bounded retry");

  let failedAttempts = 0;
  const failing = createCodexAvailabilityDetector({
    selfPid: 999,
    retryDelayMs: 1,
    listProcesses: () => {
      failedAttempts += 1;
      const error = new Error("token=SUPERSECRET process query failed");
      error.code = "availability_query_timeout";
      throw error;
    }
  });
  const failed = await failing();
  assert.equal(failed.available, false);
  assert.equal(failed.reason, "availability_unverified");
  assert.equal(failed.diagnostics.errorCode, "availability_query_timeout");
  assert.equal(failed.diagnostics.attempts, 2);
  assert.equal(failedAttempts, 2);
  assert.equal(JSON.stringify(failed).includes("SUPERSECRET"), false);
});

test("AB-018: availability_unverified defers without queue, persists compact diagnostics, and explicit retry works", async () => {
  const dataDir = createTempDir("ab018-unverified-");
  let failQueries = true;
  let queryCalls = 0;
  const availability = createCodexAvailabilityDetector({
    selfPid: 999,
    retryDelayMs: 1,
    listProcesses: () => {
      queryCalls += 1;
      if (failQueries) {
        const error = new Error("token=SUPERSECRET raw internals");
        error.code = "availability_query_timeout";
        throw error;
      }
      return [desktopProcess()];
    }
  });

  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: "" })
  });

  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability
  });

  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN,
    codexAdapter: adapter
  });
  await service.listen(0);

  try {
    registerRoute(
      { project: PROJECT, session: "ses_ab018", codexThread: THREAD },
      { stateDir: dataDir, add: true }
    );
    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_ab018", project: PROJECT, prompt: "AB-018 unverified" }
    });
    assert.equal(created.status, 202, created.text);

    const taskId = created.json.taskId;
    const receipt = created.json.resultReceipt;
    const body = { status: "completed", result: "saved while unverified" };

    const submitted = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": receipt },
      body
    });
    assert.equal(submitted.status, 201);

    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${taskId}`);
      return task.json.notificationStatus === "deferred";
    });

    const task = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(task.json.notificationStatus, "deferred");
    assert.equal(task.json.notificationReason, "availability_unverified");
    assert.equal(task.json.notificationResumed, false);
    assert.match(task.json.notificationError, /code=availability_query_timeout/);
    assert.match(task.json.notificationError, /attempts=2/);
    assert.equal(task.json.notificationError.includes("SUPERSECRET"), false);
    assert.equal(task.json.result.result, "saved while unverified");
    assert.equal(runner.calls.length, 0, "no queue call until availability is confirmed live");
    assert.equal(queryCalls, 2, "detector performed one retry");

    const duplicate = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": receipt },
      body
    });
    assert.equal(duplicate.status, 200);
    assert.equal(duplicate.json.duplicate, true);
    assert.equal(duplicate.json.notificationStatus, "deferred");
    assert.equal(duplicate.json.notificationReason, "availability_unverified");
    assert.equal(runner.calls.length, 0);

    const stillUnverified = await retryNotification(
      { task: taskId, receipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(stillUnverified.ok, false);
    assert.equal(stillUnverified.deferred, true);
    assert.equal(stillUnverified.notificationReason, "availability_unverified");
    assert.equal(runner.calls.length, 0);

    failQueries = false;
    const retried = await retryNotification(
      { task: taskId, receipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.delivered, true);
    assert.equal(runner.calls.length, 1);
    const deliveredTask = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(deliveredTask.json.notificationStatus, "delivered");
    assert.equal(deliveredTask.json.notificationReason, null);

    const message = buildNotificationMessage({
      status: "completed",
      notificationStatus: "deferred",
      notificationReason: "availability_unverified",
      taskId
    });
    assert.match(message, /не удалось проверить состояние Codex/);
    assert.doesNotMatch(message, /Codex выключен/);
    assert.match(message, /retry-notification --task/);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("AB-018: CLI/MCP expose availability_unverified honestly and Paperclip reason stays persisted", async () => {
  const dataDir = createTempDir("ab018-mcp-");

  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner: createFakeCodexRunner(),
    availability: {
      available: false,
      kind: null,
      reason: "availability_unverified",
      error: "availability_query_timeout",
      diagnostics: { errorCode: "availability_query_timeout", attempts: 2, timeoutMs: 4000, source: "test" }
    }
  });

  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN,
    codexAdapter: adapter
  });
  await service.listen(0);

  let client;
  let transport;

  try {
    registerRoute(
      { project: PROJECT, session: "ses_ab018_mcp", codexThread: THREAD },
      { stateDir: dataDir, add: true }
    );

    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_ab018_mcp", project: PROJECT, prompt: "AB-018 MCP" }
    });
    assert.equal(created.status, 202, created.text);

    const taskId = created.json.taskId;

    await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": created.json.resultReceipt },
      body: { status: "completed", result: "saved" }
    });

    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${taskId}`);
      return task.json.notificationStatus === "deferred";
    });

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [MCP_SERVER],
      env: {
        ...process.env,
        AGENT_BRIDGE_URL: service.url,
        AGENT_BRIDGE_TOKEN: TEST_TOKEN,
        AGENT_BRIDGE_STATE_DIR: dataDir
      },
      stderr: "pipe"
    });
    client = new Client({ name: "ab-018-test-client", version: "1.0.0" });
    await client.connect(transport);

    const result = await client.callTool({ name: "get_task", arguments: { task_id: taskId } });
    const summary = JSON.parse(result?.content?.map((item) => item.text ?? "").join("") ?? "{}");
    assert.equal(summary.notification_status, "deferred");
    assert.equal(summary.notification_reason, "availability_unverified");
    assert.match(summary.notification_error, /code=availability_query_timeout/);
    assert.equal(JSON.stringify(summary).includes(TEST_TOKEN), false);
  } finally {
    await client?.close().catch(() => {});
    void transport;
    await service.close();
    removeDir(dataDir);
  }
});

test("AB-018: bounded queue timeout marks delivery uncertain and never retries automatically", async () => {
  const runner = createFakeCodexRunner({ onRun: async () => new Promise(() => {}) });

  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    queueTimeoutMs: 40,
    availability: () => ({ available: true, kind: "desktop", reason: "running" })
  });

  const startedAt = Date.now();
  const record = await adapter.deliver({ taskId: "task_timeout", result: "late" }, "result:task_timeout");

  assert.equal(record.status, "uncertain");
  assert.equal(record.reason, "queue_timeout");
  assert.equal(record.resumed, false);
  assert.match(record.error, /timed out after 40 ms/);
  assert.ok(Date.now() - startedAt < 2000);
  assert.equal(runner.calls.length, 1);
});

test("AB-018: concurrent duplicate adapter delivery joins in-flight promise and calls queue once", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });

  let first = true;
  const runner = createFakeCodexRunner({
    onRun: async () => {
      if (first) {
        first = false;
        await gate;
      }
      return { status: 0, stdout: QUEUED_STDOUT, stderr: "" };
    }
  });

  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: () => ({ available: true, kind: "desktop", reason: "running" })
  });

  const p1 = adapter.deliver({ taskId: "task_dup" }, "result:task_dup");
  const p2 = adapter.deliver({ taskId: "task_dup" }, "result:task_dup");
  await sleep(10);

  assert.equal(runner.calls.length, 1, "second concurrent delivery must not start a second queue process");

  release();
  const [r1, r2] = await Promise.all([p1, p2]);

  assert.equal(r1.id, r2.id);
  assert.equal(r1.status, "delivered");
  assert.equal(r2.status, "delivered");
  assert.equal(runner.calls.length, 1);

  const third = await adapter.deliver({ taskId: "task_dup" }, "result:task_dup");
  assert.equal(third, null);
  assert.equal(runner.calls.length, 1);
});

test("AB-018: external availability function gets one explicit retry after a transient error", async () => {
  let calls = 0;

  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: "" })
  });

  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availabilityRetryDelayMs: 1,
    availability: () => {
      calls += 1;
      if (calls === 1) {
        const error = new Error("transient");
        error.code = "availability_query_timeout";
        throw error;
      }
      return { available: true, kind: "desktop", reason: "running" };
    }
  });

  const record = await adapter.deliver({ taskId: "task_retry" }, "result:task_retry");

  assert.equal(record.status, "delivered");
  assert.equal(calls, 2);
  assert.equal(runner.calls.length, 1);
});
