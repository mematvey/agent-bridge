import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { registerRoute } from "../src/shared/routes.mjs";
import {
  TEST_TOKEN,
  createTempDir,
  removeDir,
  silentLogger,
  waitFor,
  rawRequest,
  createManageClient,
  userMsg,
  assistantMsg
} from "./helpers.mjs";

// E2E for get_task_question/reply_task_question: real event service + real
// plugin + CLI/MCP subprocess, plus the foreign-task refusal.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "src", "cli", "agent-bridge.mjs");
const MCP_SERVER = path.join(ROOT, "src", "mcp", "server.mjs");
const THREAD = "11111111-2222-4333-8444-555555555555";
const SESSION = "ses_a";

function sessionRecord(id, directory) {
  return { id, title: `chat ${id}`, parentID: null, directory, time: { created: 1000, updated: 1100 } };
}

function questionAsk({ sessionID = SESSION, id = "sreq_q1", text = "How should I proceed?", options = ["accept", "decline"] } = {}) {
  return { sessionID, id, questions: [{ question: text, options: options.map(label => ({ label })) }] };
}

function runCli(args, { timeoutMs = 90000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, windowsHide: true });
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error(`CLI timed out after ${timeoutMs} ms`));
    }, timeoutMs);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", (error) => { clearTimeout(timer); reject(error); });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function startStack({ questionAsks = [questionAsk()], sessionDirectory = null } = {}) {
  const stateDir = createTempDir("agent-bridge-e2e-state-");
  const project = createTempDir("agent-bridge-e2e-proj-");
  const tokenFile = path.join(stateDir, "token");
  writeFileSync(tokenFile, TEST_TOKEN);
  const service = createEventService({
    port: 0,
    dataDir: stateDir,
    stateDir,
    token: TEST_TOKEN,
    logger: silentLogger,
    heartbeatMs: 0
  });
  const messages = { [SESSION]: [] };
  const pending = {
    question: { asks: [...questionAsks] },
    permission: { asks: [] }
  };
  const sessions = [sessionRecord(SESSION, sessionDirectory ?? project)];
  const fake = createManageClient({ directory: project, sessions, messages, statuses: {}, pendingLists: pending });
  fake.client.session.promptAsync = async () => ({ response: { status: 204 } });
  fake.client.question.reply = async () => {
    pending.question.asks = [];
    return { data: true, response: { status: 200 } };
  };
  await service.listen(0);
  const plugin = createAgentBridge(
    { client: fake.client, directory: project },
    { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
  );

  async function cleanup() {
    try { plugin.stop(); } catch { /* ignore */ }
    try { await service.close(); } catch { /* ignore */ }
    removeDir(stateDir);
    removeDir(project);
  }

  await waitFor(() => service.getHealth().subscribers === 1, { timeout: 10000 });
  registerRoute({ project, session: SESSION, codexThread: THREAD }, { stateDir });

  return { service, stateDir, project, tokenFile, plugin, fake, messages, pending, cleanup };
}

function setMessagesForTask(messages, task) {
  messages[SESSION] = [
    userMsg(task.messageID, { created: Date.parse(task.createdAt) || 1000 }),
    assistantMsg("msg_asst", { parentID: task.messageID, created: 1100, completed: 1200 })
  ];
}

// --- E2E: CLI register/submit/get-task-question ---

test("E2E CLI: register → submit-task → get-task-question through the real service and plugin", async () => {
  const stack = await startStack({ questionAsks: [questionAsk()] });
  try {
    const register = await runCli(["register", "--codex-thread", THREAD, "--project", stack.project, "--session", SESSION, "--state-dir", stack.stateDir, "--json"]);
    assert.equal(register.code, 0, register.stderr);

    const submit = await runCli([
      "submit-task", "--project", stack.project, "--session", SESSION, "--prompt", "do the task",
      "--url", stack.service.url, "--token-file", stack.tokenFile, "--state-dir", stack.stateDir, "--json"
    ]);
    assert.equal(submit.code, 0, submit.stderr);
    const submitJson = JSON.parse(submit.stdout);
    assert.ok(submitJson.taskId, "submit-task returns a task id");

    const task = stack.service.getTask(submitJson.taskId);
    assert.ok(task.messageID, "the task has a messageID when a management-capable plugin is connected");
    setMessagesForTask(stack.messages, task);

    const get = await runCli([
      "get-task-question", "--project", stack.project, "--task", task.id,
      "--url", stack.service.url, "--token-file", stack.tokenFile, "--json"
    ]);
    assert.equal(get.code, 0, get.stderr);
    const getJson = JSON.parse(get.stdout);
    assert.equal(getJson.ok, true);
    assert.equal(getJson.waiting, "question");
    assert.equal(getJson.request_id, "sreq_q1");
    assert.equal(getJson.session_id, SESSION);
    assert.equal(getJson.task_id, task.id);
  } finally {
    await stack.cleanup();
  }
});

// --- E2E: MCP tool list + call ---

test("E2E MCP: get_task_question and reply_task_question are listed and callable", async () => {
  const stack = await startStack({ questionAsks: [questionAsk()] });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER],
    env: {
      ...process.env,
      AGENT_BRIDGE_URL: stack.service.url,
      AGENT_BRIDGE_STATE_DIR: stack.stateDir,
      AGENT_BRIDGE_TOKEN: TEST_TOKEN,
      AGENT_BRIDGE_TOKEN_FILE: stack.tokenFile
    },
    stderr: "pipe"
  });
  const mcp = new Client({ name: "test", version: "1.0.0" });
  try {
    await mcp.connect(transport);

    const tools = await mcp.listTools();
    const names = tools.tools.map((tool) => tool.name);
    assert.ok(names.includes("get_task_question"), "tool list contains get_task_question");
    assert.ok(names.includes("reply_task_question"), "tool list contains reply_task_question");

    const getTool = tools.tools.find((tool) => tool.name === "get_task_question");
    assert.ok(getTool.inputSchema, "get_task_question exposes an inputSchema");
    const getProps = getTool.inputSchema.properties ?? {};
    assert.ok(getProps.project, "get_task_question requires project");
    assert.ok(getProps.task_id, "get_task_question requires task_id");
    assert.ok(getTool.description);

    const replyTool = tools.tools.find((tool) => tool.name === "reply_task_question");
    assert.ok(replyTool.inputSchema, "reply_task_question exposes an inputSchema");
    const replyProps = replyTool.inputSchema.properties ?? {};
    assert.ok(replyProps.project && replyProps.task_id && replyProps.request_id && replyProps.answers, "reply_task_question exposes project/task_id/request_id/answers");
    assert.ok(replyTool.description);

    const { task } = stack.service.createTask({ project: stack.project, targetSession: SESSION, prompt: "do it" });
    setMessagesForTask(stack.messages, task);

    const get = await mcp.callTool({ name: "get_task_question", arguments: { project: stack.project, task_id: task.id } });
    assert.ok(!get.isError, get.content?.[0]?.text);
    const getJson = JSON.parse(get.content[0].text);
    assert.equal(getJson.ok, true);
    assert.equal(getJson.waiting, "question");
    assert.equal(getJson.request_id, "sreq_q1");
    assert.equal(getJson.session_id, SESSION);
    assert.equal(getJson.text, "How should I proceed?");

    const reply = await mcp.callTool({
      name: "reply_task_question",
      arguments: { project: stack.project, task_id: task.id, request_id: "sreq_q1", answers: [["accept"]] }
    });
    assert.ok(!reply.isError, reply.content?.[0]?.text);
    const replyJson = JSON.parse(reply.content[0].text);
    assert.equal(replyJson.ok, true);
    assert.equal(replyJson.replied, true);
    assert.equal(replyJson.request_id, "sreq_q1");
  } finally {
    await mcp.close().catch(() => {});
    await stack.cleanup();
  }
});

// --- E2E: SSE session.manage reaches the plugin ---

test("SSE: session.manage get_task_question/reply_task_question reaches the plugin and is answered", async () => {
  const stack = await startStack({ questionAsks: [questionAsk()] });
  try {
    const { task } = stack.service.createTask({ project: stack.project, targetSession: SESSION, prompt: "do it" });
    setMessagesForTask(stack.messages, task);

    const getResponse = await rawRequest(`${stack.service.url}/management`, {
      method: "POST",
      body: { operation: "get_task_question", project: stack.project, task_id: task.id }
    });
    assert.equal(getResponse.status, 200, getResponse.text);
    assert.equal(getResponse.json.waiting, "question");
    assert.equal(getResponse.json.request_id, "sreq_q1");
    assert.equal(getResponse.json.session_id, SESSION);
    assert.equal(getResponse.json.text, "How should I proceed?");

    const replyResponse = await rawRequest(`${stack.service.url}/management`, {
      method: "POST",
      body: { operation: "reply_task_question", project: stack.project, task_id: task.id, request_id: "sreq_q1", answers: [["accept"]] }
    });
    assert.equal(replyResponse.status, 200, replyResponse.text);
    assert.equal(replyResponse.json.replied, true);
    assert.equal(replyResponse.json.request_id, "sreq_q1");
  } finally {
    await stack.cleanup();
  }
});

// --- E2E: foreign tasks are refused ---

test("E2E: a task from another project is refused", async () => {
  const stack = await startStack({ questionAsks: [questionAsk()] });
  const foreignProject = createTempDir("agent-bridge-e2e-foreign-");
  try {
    registerRoute({ project: foreignProject, session: "ses_foreign", codexThread: THREAD }, { stateDir: stack.stateDir });
    const { task: foreignTask } = stack.service.createTask({ project: foreignProject, targetSession: "ses_foreign", prompt: "foreign task" });

    const response = await rawRequest(`${stack.service.url}/management`, {
      method: "POST",
      body: { operation: "get_task_question", project: stack.project, task_id: foreignTask.id }
    });
    assert.notEqual(response.status, 200, "a foreign task must be refused");
    assert.match(response.json?.error ?? response.text, /another project|not registered|Unexpected|Unknown|refus/i);
    assert.equal(stack.fake.calls.asks.length, 0, "no plugin question read for a foreign task");
  } finally {
    removeDir(foreignProject);
    await stack.cleanup();
  }
});

test("E2E: a session outside the project is refused by the plugin", async () => {
  const foreignDirectory = createTempDir("agent-bridge-e2e-foreign-");
  const stack = await startStack({ questionAsks: [questionAsk()], sessionDirectory: foreignDirectory });
  try {
    const { task } = stack.service.createTask({ project: stack.project, targetSession: SESSION, prompt: "do it" });
    setMessagesForTask(stack.messages, task);

    const response = await rawRequest(`${stack.service.url}/management`, {
      method: "POST",
      body: { operation: "get_task_question", project: stack.project, task_id: task.id }
    });
    assert.notEqual(response.status, 200, "a session outside the project must be refused");
    assert.match(response.json?.error ?? response.text, /outside project|missing/i);
  } finally {
    removeDir(foreignDirectory);
    await stack.cleanup();
  }
});
