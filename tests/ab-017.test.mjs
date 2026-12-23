import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge, deliverEvent } from "../src/plugin/agent-bridge-plugin.mjs";
import { registerRoute } from "../src/shared/routes.mjs";
import { isValidModel, parseModel } from "../src/shared/task-contract.mjs";
import { TEST_TOKEN, createTempDir, openSse, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SERVER = path.join(ROOT, "src", "mcp", "server.mjs");
const SUBMIT_TASK_CLI = path.join(ROOT, "src", "cli", "submit-task.mjs");
const FLASH_MODEL_STRING = "deepseek/deepseek-v4.1-flash";
const FAST_MODEL_STRING = "deepseek/multitool-fast";
const FLASH_MODEL = { providerID: "deepseek", modelID: "deepseek-v4.1-flash" };
const FAST_MODEL = { providerID: "deepseek", modelID: "multitool-fast" };
const THREAD_A = "11111111-1111-4111-8111-111111111111";
const INVALID_MODEL_ERROR = /providerID\/modelID/;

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

function createFakeClient() {
  const prompts = [];
  const sessions = [];
  let sessionCounter = 0;
  const client = {
    session: {
      promptAsync: async (options) => {
        prompts.push(options);
        return { response: { status: 204 } };
      },
      create: async (options) => {
        sessions.push(options);
        sessionCounter += 1;
        return { data: { id: `ses_ab017_${sessionCounter}` }, response: { status: 200 } };
      }
    }
  };
  return { client, prompts, sessions };
}

function toolText(result) {
  return result?.content?.map((item) => item.text ?? "").join("") ?? "";
}

function toolJson(result) {
  return JSON.parse(toolText(result));
}

function assertNoSecrets(text) {
  assert.ok(!text.includes(TEST_TOKEN), "output must not contain the local bearer token");
  assert.ok(!/resultReceipt/i.test(text), "output must not contain resultReceipt");
  assert.ok(!/"receipt"\s*:/i.test(text), "output must not contain a receipt field");
}

async function startService() {
  const dir = createTempDir();
  const service = createEventService({
    port: 0,
    dataDir: dir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });
  await service.listen(0);
  return { service, dir };
}

function connectMcp({ service, stateDir }) {
  const transport = new StdioClientTransport({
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
  const client = new Client({ name: "ab-017-test-client", version: "1.0.0" });
  return client.connect(transport).then(() => ({ client, transport }));
}

test("AB-017: model format is validated strictly as providerID/modelID without a whitelist", () => {
  assert.equal(isValidModel(FAST_MODEL_STRING), true);
  assert.equal(isValidModel(FLASH_MODEL_STRING), true);
  assert.equal(isValidModel("future-provider/Some_Model-2.0:free"), true);
  assert.deepEqual(parseModel(FAST_MODEL_STRING), FAST_MODEL);
  assert.deepEqual(parseModel(FLASH_MODEL_STRING), FLASH_MODEL);

  for (const invalid of [
    "",
    "deepseek",
    "/multitool-fast",
    "deepseek/",
    "deepseek//multitool-fast",
    "deepseek/multitool-fast/extra",
    "deep seek/multitool-fast",
    "deepseek/multitool fast",
    "deepseek/../multitool-fast",
    "../../etc/passwd",
    "deepseek\\multitool-fast",
    `deepseek/${"a".repeat(200)}`,
    "deepseek/multitool-fast\n",
    null,
    undefined,
    123,
    { providerID: "deepseek", modelID: "multitool-fast" }
  ]) {
    assert.equal(isValidModel(invalid), false, `must reject ${JSON.stringify(invalid)}`);
    assert.equal(parseModel(invalid), null, `parseModel must reject ${JSON.stringify(invalid)}`);
  }
});

test("MoA selection activates MultiTool team mode through promptAsync", async () => {
  const fake = createFakeClient();
  await deliverEvent(
    fake.client,
    {
      sessionID: "ses_moa", text: "Read only", model: "gigachat/GigaChat-4-MoA", effort: "high"
    },
    { logger: silentLogger, model: FLASH_MODEL }
  );
  assert.deepEqual(fake.prompts[0].body.model, { providerID: "gigachat", modelID: "GigaChat-4-MoA" });
  assert.equal(fake.prompts[0].body.ultraMode, true);

  await deliverEvent(
    fake.client,
    {
      sessionID: "ses_fast", text: "Read only", model: FAST_MODEL_STRING, effort: "high"
    },
    { logger: silentLogger, model: FLASH_MODEL }
  );
  assert.equal(fake.prompts[1].body.ultraMode, undefined);
});

test("AB-017: existing Flash keeps Medium/High/Max; explicit Fast High overrides only that task", async () => {
  const { service, dir } = await startService();
  const project = createTempDir("agent-bridge-proj-");
  const fake = createFakeClient();
  let bridge;
  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      {
        serviceUrl: service.url,
        token: TEST_TOKEN,
        logger: silentLogger,
        model: FLASH_MODEL,
        variant: "high",
        reconnectBaseMs: 50,
        reconnectMaxMs: 100
      }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    // Existing Flash model works with all supported efforts and keeps the global config.
    const flashIds = [];
    for (const [index, effort] of ["medium", "high", "max"].entries()) {
      const submitted = await rawRequest(`${service.url}/tasks`, {
        method: "POST",
        body: { targetSession: `ses_flash_${index}`, project, prompt: `flash ${effort}`, effort }
      });
      assert.equal(submitted.status, 202);
      flashIds.push(submitted.json.taskId);
      await waitFor(() => fake.prompts.length === index + 1);
      assert.deepEqual(fake.prompts[index].body.model, FLASH_MODEL);
      assert.equal(fake.prompts[index].body.variant, effort);
      const task = service.getTask(submitted.json.taskId);
      assert.equal(task.model, undefined);
      assert.equal(task.effort, effort);
    }

    // Explicit per-task Fast High override.
    const fast = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_fast",
        project,
        prompt: "fast task",
        effort: "high",
        model: FAST_MODEL_STRING,
        idempotencyKey: "fast-idem-1"
      }
    });
    assert.equal(fast.status, 202);
    assert.equal(fast.json.model, FAST_MODEL_STRING);
    await waitFor(() => fake.prompts.length === 4);
    assert.deepEqual(fake.prompts[3].body.model, FAST_MODEL);
    assert.equal(fake.prompts[3].body.variant, "high");

    const stored = service.getTask(fast.json.taskId);
    assert.equal(stored.model, FAST_MODEL_STRING);
    assert.equal(stored.effort, "high");
    const fetched = await rawRequest(`${service.url}/tasks/${fast.json.taskId}`);
    assert.equal(fetched.json.model, FAST_MODEL_STRING);
    const resultBefore = await rawRequest(`${service.url}/tasks/${fast.json.taskId}/result`);
    assert.equal(resultBefore.json.model, FAST_MODEL_STRING);

    const tasksFile = readFileSync(path.join(dir, "tasks.jsonl"), "utf8");
    assert.match(tasksFile, /"model":"deepseek\/multitool-fast"/);

    const eventsFile = readFileSync(path.join(dir, "events.jsonl"), "utf8");
    assert.match(eventsFile, /"model":"deepseek\/multitool-fast"/);

    // Idempotent retry returns the persisted task/model and does not wake again.
    const retry = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_fast",
        project,
        prompt: "changed prompt must be ignored",
        effort: "medium",
        model: FLASH_MODEL_STRING,
        idempotencyKey: "fast-idem-1"
      }
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.reused, true);
    assert.equal(retry.json.taskId, fast.json.taskId);
    assert.equal(retry.json.model, FAST_MODEL_STRING);
    await sleep(100);
    assert.equal(fake.prompts.length, 4);

    // Explicit Flash override still works, and a later default event keeps global Flash High.
    const explicitFlash = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_flash_override",
        project,
        prompt: "flash explicit",
        effort: "medium",
        model: FLASH_MODEL_STRING
      }
    });
    assert.equal(explicitFlash.status, 202);
    await waitFor(() => fake.prompts.length === 5);
    assert.deepEqual(fake.prompts[4].body.model, FLASH_MODEL);
    assert.equal(fake.prompts[4].body.variant, "medium");
    assert.equal(service.getTask(explicitFlash.json.taskId).model, FLASH_MODEL_STRING);

    service.publish({ type: "wake", sessionID: "ses_after_fast", text: "default wake", directory: project });
    await waitFor(() => fake.prompts.length === 6);
    assert.deepEqual(fake.prompts[5].body.model, FLASH_MODEL);
    assert.equal(fake.prompts[5].body.variant, "high");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
    removeDir(project);
  }
});

test("AB-017: invalid model is rejected before session creation or task persistence", async () => {
  const { service, dir } = await startService();
  const project = createTempDir("agent-bridge-proj-");
  const fake = createFakeClient();
  let bridge;
  let client;
  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      {
        serviceUrl: service.url,
        token: TEST_TOKEN,
        logger: silentLogger,
        model: FLASH_MODEL,
        variant: "high",
        reconnectBaseMs: 50,
        reconnectMaxMs: 100
      }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const cliInvalid = await runNode(SUBMIT_TASK_CLI, [
      "--new-session",
      "--project",
      project,
      "--prompt",
      "invalid model",
      "--model",
      "deepseek",
      "--codex-thread",
      THREAD_A,
      "--url",
      service.url,
      "--token",
      TEST_TOKEN,
      "--json"
    ]);
    assert.equal(cliInvalid.code, 1);
    assert.match(cliInvalid.stderr, INVALID_MODEL_ERROR);
    assert.equal(service.getHealth().tasks, 0);
    assert.equal(service.getHealth().events, 0);
    assert.equal(fake.sessions.length, 0);
    assert.equal(fake.prompts.length, 0);

    const httpInvalid = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_invalid", project, prompt: "bad model", model: "deepseek/multitool fast" }
    });
    assert.equal(httpInvalid.status, 400);
    assert.match(httpInvalid.json.error, INVALID_MODEL_ERROR);
    assert.equal(service.getHealth().tasks, 0);
    assert.equal(service.getHealth().events, 0);

    const publishInvalid = await rawRequest(`${service.url}/publish`, {
      method: "POST",
      body: { type: "wake", sessionID: "ses_invalid", text: "bad model", directory: project, model: "no-slash" }
    });
    assert.equal(publishInvalid.status, 400);
    assert.match(publishInvalid.json.error, INVALID_MODEL_ERROR);
    assert.equal(service.getHealth().events, 0);

    ({ client } = await connectMcp({ service, stateDir: dir }));
    const mcpInvalid = await client.callTool({
      name: "submit_task",
      arguments: { project, prompt: "bad model", model: "deepseek/multitool-fast/extra", title: "must not be created" }
    });
    assert.equal(mcpInvalid.isError, true);
    assert.match(toolText(mcpInvalid), INVALID_MODEL_ERROR);
    assert.equal(service.getHealth().tasks, 0);
    assert.equal(service.getHealth().events, 0);
    assert.equal(fake.sessions.length, 0);
    assert.equal(fake.prompts.length, 0);
    assertNoSecrets(toolText(mcpInvalid));
  } finally {
    await client?.close().catch(() => {});
    bridge?.stop();
    await service.close();
    removeDir(dir);
    removeDir(project);
  }
});

test("AB-017: explicit model persists across service restart and SSE replay", async () => {
  const dir = createTempDir();
  const project = createTempDir("agent-bridge-proj-");
  let service = createEventService({
    port: 0,
    dataDir: dir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });
  let sse;
  try {
    await service.listen(0);
    const submitted = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_persist_model",
        project,
        prompt: "persist model",
        effort: "high",
        model: FAST_MODEL_STRING,
        idempotencyKey: "model-idem-restart"
      }
    });
    assert.equal(submitted.status, 202);
    await service.close();

    service = createEventService({
      port: 0,
      dataDir: dir,
      logger: silentLogger,
      heartbeatMs: 0,
      token: TEST_TOKEN
    });
    await service.listen(0);
    const restored = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}`);
    assert.equal(restored.status, 200);
    assert.equal(restored.json.model, FAST_MODEL_STRING);
    assert.equal(restored.json.effort, "high");
    assert.equal(service.getTask(submitted.json.taskId).model, FAST_MODEL_STRING);

    const restoredResult = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}/result`);
    assert.equal(restoredResult.json.model, FAST_MODEL_STRING);

    sse = openSse(`${service.url}/events?since=0&sessionID=ses_persist_model&directory=${encodeURIComponent(project)}`);
    await sse.connected;
    await sse.waitForEvent((entry) => entry.payload?.id === submitted.json.eventId);
    const replayed = sse.messages.find((entry) => entry.payload?.id === submitted.json.eventId);
    assert.equal(replayed.payload.type, "wake");
    assert.equal(replayed.payload.model, FAST_MODEL_STRING);
    assert.equal(replayed.payload.effort, "high");

    const reused = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_persist_model",
        project,
        prompt: "persist model",
        model: FAST_MODEL_STRING,
        idempotencyKey: "model-idem-restart"
      }
    });
    assert.equal(reused.status, 200);
    assert.equal(reused.json.reused, true);
    assert.equal(reused.json.taskId, submitted.json.taskId);
    assert.equal(reused.json.model, FAST_MODEL_STRING);
  } finally {
    sse?.close();
    await service.close().catch(() => {});
    removeDir(dir);
    removeDir(project);
  }
});

test("AB-017: legacy /publish wake accepts optional model and keeps configured Flash High by default", async () => {
  const { service, dir } = await startService();
  const project = createTempDir("agent-bridge-proj-");
  const fake = createFakeClient();
  let bridge;
  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      {
        serviceUrl: service.url,
        token: TEST_TOKEN,
        logger: silentLogger,
        model: FLASH_MODEL,
        variant: "high",
        reconnectBaseMs: 50,
        reconnectMaxMs: 100
      }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const withModel = await rawRequest(`${service.url}/publish`, {
      method: "POST",
      body: {
        type: "wake",
        sessionID: "ses_legacy_model",
        text: "legacy explicit model",
        directory: project,
        effort: "high",
        model: FAST_MODEL_STRING
      }
    });
    assert.equal(withModel.status, 201);
    assert.equal(withModel.json.model, FAST_MODEL_STRING);
    await waitFor(() => fake.prompts.length === 1);
    assert.deepEqual(fake.prompts[0].body.model, FAST_MODEL);
    assert.equal(fake.prompts[0].body.variant, "high");

    const withoutModel = await rawRequest(`${service.url}/publish`, {
      method: "POST",
      body: { type: "wake", sessionID: "ses_legacy_default", text: "legacy default", directory: project, effort: "max" }
    });
    assert.equal(withoutModel.status, 201);
    assert.equal(withoutModel.json.model, undefined);
    await waitFor(() => fake.prompts.length === 2);
    assert.deepEqual(fake.prompts[1].body.model, FLASH_MODEL);
    assert.equal(fake.prompts[1].body.variant, "max");

    // Invalid direct event model is ignored by the plugin and falls back to global config.
    await deliverEvent(
      fake.client,
      { id: "evt_manual_invalid", sessionID: "ses_manual", text: "manual", model: "not-a-model", effort: "medium" },
      { serviceUrl: service.url, logger: silentLogger, authToken: TEST_TOKEN, model: FLASH_MODEL, variant: "high" }
    );
    assert.deepEqual(fake.prompts[2].body.model, FLASH_MODEL);
    assert.equal(fake.prompts[2].body.variant, "medium");

    const persistedEvents = readFileSync(path.join(dir, "events.jsonl"), "utf8");
    assert.match(persistedEvents, /"model":"deepseek\/multitool-fast"/);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
    removeDir(project);
  }
});

test("AB-017: CLI --model and MCP submit_task forward model and compact views expose it", async () => {
  const { service, dir } = await startService();
  const project = createTempDir("agent-bridge-proj-");
  const fake = createFakeClient();
  let bridge;
  let client;
  try {
    registerRoute({ project, session: "ses_cli_model", codexThread: THREAD_A }, { stateDir: dir, add: true });
    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      {
        serviceUrl: service.url,
        token: TEST_TOKEN,
        logger: silentLogger,
        model: FLASH_MODEL,
        variant: "high",
        reconnectBaseMs: 50,
        reconnectMaxMs: 100
      }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const cli = await runNode(SUBMIT_TASK_CLI, [
      "--session",
      "ses_cli_model",
      "--project",
      project,
      "--prompt",
      "cli fast task",
      "--effort",
      "high",
      "--model",
      FAST_MODEL_STRING,
      "--url",
      service.url,
      "--token",
      TEST_TOKEN,
      "--json"
    ]);
    assert.equal(cli.code, 0, cli.stderr);
    const cliOutput = JSON.parse(cli.stdout);
    assert.equal(cliOutput.model, FAST_MODEL_STRING);
    await waitFor(() => fake.prompts.length === 1);
    assert.deepEqual(fake.prompts[0].body.model, FAST_MODEL);
    assert.equal(fake.prompts[0].body.variant, "high");
    assert.equal(service.getTask(cliOutput.taskId).model, FAST_MODEL_STRING);

    ({ client } = await connectMcp({ service, stateDir: dir }));
    const tools = await client.listTools();
    const submitTool = tools.tools.find((tool) => tool.name === "submit_task");
    assert.ok(submitTool.inputSchema.properties.model, "submit_task must expose optional model");
    assert.equal(submitTool.inputSchema.required?.includes("model") ?? false, false);

    const submitted = toolJson(
      await client.callTool({
        name: "submit_task",
        arguments: {
          project,
          prompt: "mcp fast task",
          effort: "high",
          model: FAST_MODEL_STRING,
          session: "ses_cli_model"
        }
      })
    );
    assert.equal(submitted.model, FAST_MODEL_STRING);
    assert.equal(submitted.effort, "high");
    assertNoSecrets(JSON.stringify(submitted));
    await waitFor(() => fake.prompts.length === 2);
    assert.deepEqual(fake.prompts[1].body.model, FAST_MODEL);
    assert.equal(fake.prompts[1].body.variant, "high");

    const summary = toolJson(
      await client.callTool({ name: "get_task", arguments: { task_id: submitted.task_id } })
    );
    assert.equal(summary.model, FAST_MODEL_STRING);
    assert.equal(summary.effort, "high");
    assertNoSecrets(JSON.stringify(summary));

    const pendingResult = toolJson(
      await client.callTool({ name: "get_result", arguments: { task_id: submitted.task_id, wait_ms: 0 } })
    );
    assert.equal(pendingResult.model, FAST_MODEL_STRING);
    assertNoSecrets(JSON.stringify(pendingResult));

    const stored = service.getTask(submitted.task_id);
    await rawRequest(`${service.url}/tasks/${submitted.task_id}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": stored.resultReceipt },
      body: { status: "completed", result: "fast result" }
    });
    const finalResult = toolJson(
      await client.callTool({ name: "get_result", arguments: { task_id: submitted.task_id } })
    );
    assert.equal(finalResult.model, FAST_MODEL_STRING);
    assert.equal(finalResult.text, "fast result");
    assertNoSecrets(JSON.stringify(finalResult));

    const defaultTask = toolJson(
      await client.callTool({
        name: "submit_task",
        arguments: { project, prompt: "mcp default task", session: "ses_cli_model" }
      })
    );
    assert.equal(defaultTask.model, null);
    assert.equal(defaultTask.effort, "high");
    await waitFor(() => fake.prompts.length === 3);
    assert.deepEqual(fake.prompts[2].body.model, FLASH_MODEL);
    assert.equal(fake.prompts[2].body.variant, "high");
    const defaultSummary = toolJson(
      await client.callTool({ name: "get_task", arguments: { task_id: defaultTask.task_id } })
    );
    assert.equal(defaultSummary.model, null);
  } finally {
    await client?.close().catch(() => {});
    bridge?.stop();
    await service.close();
    removeDir(dir);
    removeDir(project);
  }
});
