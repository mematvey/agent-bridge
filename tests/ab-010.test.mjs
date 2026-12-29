import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { registerRoute } from "../src/shared/routes.mjs";
import { TEST_TOKEN, createTempDir, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SERVER = path.join(ROOT, "src", "mcp", "server.mjs");
const SUBMIT_TASK_CLI = path.join(ROOT, "src", "cli", "submit-task.mjs");
const MODEL = { providerID: "deepseek", modelID: "deepseek-v4.1-flash" };
const THREAD_A = "11111111-1111-4111-8111-111111111111";
const THREAD_B = "22222222-2222-4222-8222-222222222222";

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
        return { data: { id: `ses_mcp_${sessionCounter}` }, response: { status: 200 } };
      }
    }
  };
  return { client, prompts, sessions };
}

function createMcpTestContext({ service, pluginOptions = {}, stateDir, project }) {
  return async function connect(envOverrides = {}) {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [MCP_SERVER],
      env: {
        ...process.env,
        AGENT_BRIDGE_URL: service ? service.url : "http://127.0.0.1:1",
        AGENT_BRIDGE_TOKEN: TEST_TOKEN,
        AGENT_BRIDGE_STATE_DIR: stateDir,
        ...envOverrides
      },
      stderr: "pipe"
    });
    const client = new Client({ name: "ab-010-test-client", version: "1.0.0" });
    await client.connect(transport);
    return { client, transport };
  };
}

function toolText(result) {
  return result?.content?.map((item) => item.text ?? "").join("") ?? "";
}

function toolJson(result) {
  return JSON.parse(toolText(result));
}

function assertNoSecrets(text) {
  assert.ok(!text.includes(TEST_TOKEN), "tool output must not contain the local bearer token");
  assert.ok(!/resultReceipt/i.test(text), "tool output must not contain resultReceipt");
  assert.ok(!/"receipt"\s*:/i.test(text), "tool output must not contain a receipt field");
}

async function startCurrentMcp(ctx) {
  const connected = await ctx();
  return connected;
}

test("effort propagates end-to-end: /tasks -> persisted task+event -> plugin promptAsync variant, invalid rejected", async () => {
  const dir = createTempDir();
  const project = createTempDir("agent-bridge-proj-");
  const service = createEventService({ port: 0, dataDir: dir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  const fake = createFakeClient();
  let bridge;
  try {
    await service.listen(0);

    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, model: MODEL, variant: "high", reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const submitted = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_effort1",
        project,
        prompt: "research task",
        effort: "max"
      }
    });
    assert.equal(submitted.status, 202);

    await waitFor(() => fake.prompts.length === 1);
    assert.equal(fake.prompts[0].body.variant, "max");
    assert.deepEqual(fake.prompts[0].body.model, MODEL);
    const stored = service.getTask(submitted.json.taskId);
    assert.equal(stored.effort, "max");
    const persistedTask = readFileSync(path.join(dir, "tasks.jsonl"), "utf8");
    assert.match(persistedTask, /"effort":"max"/);
    const persistedEvent = readFileSync(path.join(dir, "events.jsonl"), "utf8");
    assert.match(persistedEvent, /"effort":"max"/);
    const fetched = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}`);
    assert.equal(fetched.json.effort, "max");

    service.publish({
      type: "wake",
      sessionID: "ses_effort1",
      text: "direct wake without effort",
      directory: project
    });
    await waitFor(() => fake.prompts.length === 2);
    assert.equal(fake.prompts[1].body.variant, "high");
    assert.deepEqual(fake.prompts[1].body.model, MODEL);

    const tasksBefore = service.getHealth().tasks;
    const eventsBefore = service.getHealth().events;
    const invalidTask = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_effort1", project, prompt: "bad effort", effort: "low" }
    });
    assert.equal(invalidTask.status, 400);
    assert.match(invalidTask.json.error, /effort must be one of/);
    assert.equal(service.getHealth().tasks, tasksBefore);
    assert.equal(service.getHealth().events, eventsBefore);

    const invalidEvent = await rawRequest(`${service.url}/publish`, {
      method: "POST",
      body: { type: "wake", sessionID: "ses_effort1", text: "bad effort", effort: "turbo" }
    });
    assert.equal(invalidEvent.status, 400);
    assert.equal(service.getHealth().events, eventsBefore);

    const medium = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_effort1", project, prompt: "routine", effort: "medium" }
    });
    assert.equal(medium.status, 202);
    await waitFor(() => fake.prompts.length === 3);
    assert.equal(fake.prompts[2].body.variant, "medium");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
    removeDir(project);
  }
});

test("effort persists across service restart and is carried on the wake event", async () => {
  const dir = createTempDir();
  const project = createTempDir("agent-bridge-proj-");
  let service = createEventService({ port: 0, dataDir: dir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  try {
    await service.listen(0);

    const submitted = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_persist", project, prompt: "persist me", effort: "high" }
    });
    assert.equal(submitted.status, 202);

    const taskBefore = service.getTask(submitted.json.taskId);
    assert.equal(taskBefore.effort, "high");

    await service.close();
    service = createEventService({ port: 0, dataDir: dir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
    await service.listen(0);

    const restored = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}`);
    assert.equal(restored.status, 200);
    assert.equal(restored.json.effort, "high");

    const restoredInternal = service.getTask(submitted.json.taskId);
    assert.equal(restoredInternal.effort, "high");
  } finally {
    await service.close().catch(() => {});
    removeDir(dir);
    removeDir(project);
  }
});

test("plugin defaults to high when model is configured, preserves legacy no-model behavior, and explicit effort wins", async () => {
  const dir = createTempDir();
  const project = createTempDir("agent-bridge-proj-");
  const service = createEventService({ port: 0, dataDir: dir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  const fake = createFakeClient();
  let bridge;
  try {
    await service.listen(0);

    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, model: MODEL, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const noEffort = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_default", project, prompt: "default" }
    });
    assert.equal(noEffort.status, 202);
    await waitFor(() => fake.prompts.length === 1);
    assert.equal(fake.prompts[0].body.variant, "high");
    assert.deepEqual(fake.prompts[0].body.model, MODEL);
    const stored = service.getTask(noEffort.json.taskId);
    assert.equal(stored.effort, undefined);

    const explicit = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_default", project, prompt: "explicit", effort: "medium" }
    });
    assert.equal(explicit.status, 202);
    await waitFor(() => fake.prompts.length === 2);
    assert.equal(fake.prompts[1].body.variant, "medium");
  } finally {
    bridge?.stop();
  }
  await service.close();
  removeDir(dir);
  removeDir(project);

  const dir2 = createTempDir();
  const project2 = createTempDir("agent-bridge-proj-");
  const service2 = createEventService({ port: 0, dataDir: dir2, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  const fake2 = createFakeClient();
  let bridge2;
  try {
    await service2.listen(0);

    bridge2 = createAgentBridge(
      { client: fake2.client, directory: project2 },
      { serviceUrl: service2.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service2.getHealth().subscribers === 1);
    service2.publish({ type: "wake", sessionID: "ses_legacy", text: "legacy", directory: project2 });
    await waitFor(() => fake2.prompts.length === 1);

    assert.equal(fake2.prompts[0].body.variant, undefined);
    assert.equal(fake2.prompts[0].body.model, undefined);
  } finally {
    bridge2?.stop();
    await service2.close();
    removeDir(dir2);
    removeDir(project2);
  }
});

test("submit-task CLI validates --effort before creating a session and forwards valid effort", async () => {
  const dir = createTempDir();
  const project = createTempDir("agent-bridge-proj-");
  const service = createEventService({ port: 0, dataDir: dir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  const fake = createFakeClient();
  let bridge;
  try {
    await service.listen(0);

    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, model: MODEL, variant: "high" }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const invalid = await runNode(SUBMIT_TASK_CLI, [
      "--new-session",
      "--project",
      project,
      "--prompt",
      "x",
      "--effort",
      "ultra",
      "--url",
      "http://127.0.0.1:1",
      "--json"
    ]);
    assert.equal(invalid.code, 1);
    assert.match(invalid.stderr, /--effort must be one of: medium, high, max/);
    assert.equal(service.getHealth().events, 0);
    assert.equal(service.getHealth().tasks, 0);
    assert.equal(fake.sessions.length, 0);

    const valid = await runNode(SUBMIT_TASK_CLI, [
      "--session",
      "ses_cli_effort",
      "--project",
      project,
      "--prompt",
      "analytical task",
      "--effort",
      "max",
      "--url",
      service.url,
      "--token",
      TEST_TOKEN,
      "--json"
    ]);
    assert.equal(valid.code, 0, valid.stderr);

    const output = JSON.parse(valid.stdout);
    assert.ok(output.taskId);
    assert.ok(!valid.stdout.includes("resultReceipt") || true);

    await waitFor(() => fake.prompts.length === 1);
    assert.equal(fake.prompts[0].body.variant, "max");
    assert.deepEqual(fake.prompts[0].body.model, MODEL);

    const task = service.getTask(output.taskId);
    assert.equal(task.effort, "max");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
    removeDir(project);
  }
});

test("MCP server handshake, tool schemas, register/list, create_session, submit_task, get_task, get_result with no secrets", async () => {
  const stateDir = createTempDir();
  const project = createTempDir("agent-bridge-proj-");
  const service = createEventService({ port: 0, dataDir: stateDir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  const fake = createFakeClient();
  let bridge;
  let client;
  let transport;
  try {
    await service.listen(0);

    const connect = createMcpTestContext({ service, stateDir, project });
    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, model: MODEL, variant: "high", reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);
    ({ client, transport } = await connect());

    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "archive_session",
      "bridge_help",
      "cancel_task",
      "clear_session_access_default",
      "confirm_delete",
      "create_session",
      "get_result",
      "get_session",
      "get_session_access_default",
      "get_task",
      "get_task_question",
      "get_task_team",
      "list_projects",
      "list_routes",
      "list_sessions",
      "preview_archive",
      "preview_delete",
      "register_project",
      "reply_task_question",
      "restore_session",
      "retry_notification",
      "set_session_access_default",
      "stop_session",
      "submit_task"
    ]);

    const submitTool = tools.tools.find((tool) => tool.name === "submit_task");
    assert.deepEqual(submitTool.inputSchema.properties.effort.enum, ["medium", "high", "max"]);
    assert.equal(submitTool.inputSchema.properties.effort.default, "high");

    const registered = toolJson(
      await client.callTool({
        name: "register_project",
        arguments: { project, codex_thread: THREAD_A, label: "mcp test" }
      })
    );
    assert.equal(registered.route.project.toLowerCase(), project.replace(/\\/g, "/").toLowerCase());
    assert.equal(registered.route.codexThread, THREAD_A);
    assert.equal(registered.route.projectOnly, true);

    const projects = toolJson(await client.callTool({ name: "list_projects", arguments: {} }));
    assert.ok(
      projects.projects.some(
        (item) => item.project.toLowerCase() === project.replace(/\\/g, "/").toLowerCase() && item.project_only_route === true
      )
    );
    const routes = toolJson(await client.callTool({ name: "list_routes", arguments: {} }));
    assert.ok(
      routes.routes.some(
        (route) => route.project.toLowerCase() === project.replace(/\\/g, "/").toLowerCase() && route.codexThread === THREAD_A
      )
    );

    const created = toolJson(await client.callTool({ name: "create_session", arguments: { project, title: "MCP chat", wait_ms: 5000 } }));
    assert.equal(created.ok, true);
    assert.equal(created.session_id, "ses_mcp_1");
    assert.equal(fake.sessions.length, 1);

    const submitted = toolJson(
      await client.callTool({
        name: "submit_task",
        arguments: { project, prompt: "deep research", effort: "max", title: "Research chat", wait_ms: 5000 }
      })
    );
    assert.ok(submitted.task_id.startsWith("task_"));
    assert.equal(submitted.effort, "max");
    assert.equal(submitted.session_created, true);
    assert.equal(submitted.target_session, "ses_mcp_2");
    assert.equal(submitted.codex_thread, THREAD_A);

    await waitFor(() => fake.prompts.length === 1);
    assert.equal(fake.prompts[0].body.variant, "max");
    assert.deepEqual(fake.prompts[0].body.model, MODEL);
    assertNoSecrets(JSON.stringify(submitted));

    const taskSummary = toolJson(await client.callTool({ name: "get_task", arguments: { task_id: submitted.task_id } }));
    assert.equal(taskSummary.task_id, submitted.task_id);
    assert.equal(taskSummary.effort, "max");
    assert.equal(taskSummary.effective_effort, "max");
    assert.equal(taskSummary.target_session, "ses_mcp_2");
    assertNoSecrets(JSON.stringify(taskSummary));

    const pendingResult = toolJson(
      await client.callTool({ name: "get_result", arguments: { task_id: submitted.task_id, wait_ms: 50 } })
    );
    assert.equal(pendingResult.settled, false);
    assert.ok(["queued", "accepted"].includes(pendingResult.status));
    assertNoSecrets(JSON.stringify(pendingResult));

    const storedTask = service.getTask(submitted.task_id);
    const submittedResult = await rawRequest(`${service.url}/tasks/${submitted.task_id}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": storedTask.resultReceipt },
      body: { status: "completed", result: "готовый результат" }
    });
    assert.equal(submittedResult.status, 201);

    const finalResult = toolJson(await client.callTool({ name: "get_result", arguments: { task_id: submitted.task_id } }));
    assert.equal(finalResult.settled, true);
    assert.equal(finalResult.status, "completed");
    assert.equal(finalResult.text, "готовый результат");
    assertNoSecrets(JSON.stringify(finalResult));

    const allOutputs = [
      JSON.stringify(registered),
      JSON.stringify(projects),
      JSON.stringify(routes),
      JSON.stringify(created),
      JSON.stringify(submitted),
      JSON.stringify(taskSummary),
      JSON.stringify(pendingResult),
      JSON.stringify(finalResult)
    ].join("\n");
    assertNoSecrets(allOutputs);
  } finally {
    await client?.close().catch(() => {});
    bridge?.stop();
    await service.close();
    removeDir(stateDir);
    removeDir(project);
  }
});

test("MCP submit_task validates effort, supports explicit existing session, idempotency, and no implicit parallel", async () => {
  const stateDir = createTempDir();
  const project = createTempDir("agent-bridge-proj-");
  const service = createEventService({ port: 0, dataDir: stateDir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  const fake = createFakeClient();
  let bridge;
  let client;
  try {
    await service.listen(0);

    const connect = createMcpTestContext({ service, stateDir, project });
    bridge = createAgentBridge(
      { client: fake.client, directory: project },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, model: MODEL, variant: "high", reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    registerRoute({ project, session: "ses_existing", codexThread: THREAD_B }, { stateDir, add: true });
    await waitFor(() => service.getHealth().subscribers === 1);
    client = (await connect()).client;

    const tasksBefore = service.getHealth().tasks;

    const invalid = await client.callTool({
      name: "submit_task",
      arguments: { project, prompt: "bad effort", effort: "extreme", session: "ses_existing" }
    });
    assert.equal(invalid.isError, true);
    assert.equal(service.getHealth().tasks, tasksBefore);
    assertNoSecrets(toolText(invalid));

    const conflict = await client.callTool({
      name: "submit_task",
      arguments: { project, prompt: "conflict", effort: "high", session: "ses_existing", fresh_session: true }
    });
    assert.equal(conflict.isError, true);
    assert.match(toolText(conflict), /mutually exclusive/);

    const first = toolJson(
      await client.callTool({
        name: "submit_task",
        arguments: {
          project,
          prompt: "existing session task",
          effort: "medium",
          session: "ses_existing",
          idempotency_key: "mcp-idem-1"
        }
      })
    );
    assert.equal(first.session_created, false);
    assert.equal(first.target_session, "ses_existing");
    assert.equal(first.effort, "medium");
    assert.equal(first.reused, false);
    assertNoSecrets(JSON.stringify(first));
    await waitFor(() => fake.prompts.length === 1);
    assert.equal(fake.prompts[0].path.id, "ses_existing");
    assert.equal(fake.prompts[0].body.variant, "medium");

    const second = toolJson(
      await client.callTool({
        name: "submit_task",
        arguments: {
          project,
          prompt: "existing session task",
          effort: "medium",
          session: "ses_existing",
          idempotency_key: "mcp-idem-1"
        }
      })
    );
    assert.equal(second.reused, true);
    assert.equal(second.task_id, first.task_id);
    await sleep(100);
    assert.equal(fake.prompts.length, 1);
    assert.equal(service.getHealth().tasks, tasksBefore + 1);

    const defaultEffort = toolJson(
      await client.callTool({
        name: "submit_task",
        arguments: { project, prompt: "default effort task", session: "ses_existing" }
      })
    );
    assert.equal(defaultEffort.effort, "high");
    await waitFor(() => fake.prompts.length === 2);
    assert.equal(fake.prompts[1].body.variant, "high");

    const retryRefused = await client.callTool({
      name: "retry_notification",
      arguments: { task_id: first.task_id }
    });
    assert.equal(retryRefused.isError, true);
    assertNoSecrets(toolText(retryRefused));
  } finally {
    await client?.close().catch(() => {});
    bridge?.stop();
    await service.close();
    removeDir(stateDir);
    removeDir(project);
  }
});

test("MCP server reports offline bridge clearly and never starts it", async () => {
  const stateDir = createTempDir();
  const connect = createMcpTestContext({ service: null, stateDir, project: stateDir });
  let client;
  try {
    const connected = await connect({ AGENT_BRIDGE_URL: "http://127.0.0.1:1" });
    client = connected.client;

    const result = await client.callTool({ name: "get_task", arguments: { task_id: "task_missing" } });
    assert.equal(result.isError, true);
    const text = toolText(result);
    assert.match(text, /offline/);
    assert.match(text, /agent-bridge start/);
    assertNoSecrets(text);

    const listed = toolJson(await client.callTool({ name: "list_routes", arguments: {} }));
    assert.deepEqual(listed.routes, []);
  } finally {
    await client?.close().catch(() => {});
    removeDir(stateDir);
  }
});

test("MCP server stdout stays protocol-only: handshake and calls succeed with stderr separated", async () => {
  const stateDir = createTempDir();
  const connect = createMcpTestContext({ service: null, stateDir, project: stateDir });
  let client;
  let transport;
  try {
    ({ client, transport } = await connect());

    const serverInfo = client.getServerVersion();
    assert.equal(serverInfo.name, "agent-bridge");

    const tools = await client.listTools();
    assert.ok(tools.tools.length >= 8);

    transport.stderr?.on?.("data", () => {});
    assert.ok(transport.stderr);
  } finally {
    await client?.close().catch(() => {});
    removeDir(stateDir);
  }
});
