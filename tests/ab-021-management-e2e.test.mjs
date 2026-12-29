import { writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { createEventService } from "../src/service/event-service.mjs";
import { registerProjectRoute, registerRoute, loadRoutes } from "../src/shared/routes.mjs";
import { createCodexAdapter } from "../src/adapter/codex-adapter.mjs";
import { runCommand } from "../src/cli/agent-bridge.mjs";
import {
  createTempDir, removeDir, createManageClient, waitFor, silentLogger, TEST_TOKEN, userMsg, assistantMsg
} from "./helpers.mjs";

const thread = "11111111-2222-4333-8444-555555555555";

test("CLI and MCP use the same live HTTP/SSE contract with an isolated SDK", async t => {
  const stateDir = createTempDir();
  const project = createTempDir();
  const tokenFile = path.join(stateDir, "token");
  writeFileSync(tokenFile, TEST_TOKEN);
  const options = { stateDir, add: true };
  registerProjectRoute({ project, codexThread: thread }, options);
  for (const session of ["ses_a", "ses_b"]) registerRoute({ project, session, codexThread: thread }, options);
  const start = () => createEventService({ port: 0, dataDir: stateDir, token: TEST_TOKEN, logger: silentLogger });
  let service = start();
  await service.listen(0);
  const history = {};
  const fake = createManageClient({
    messages: history,
    sessions: ["ses_a", "ses_b"].map(id => ({ id, title: id, directory: project, time: { created: 1, updated: 2 } }))
  });
  const messages = [];
  fake.client.session.promptAsync = async ({ body }) => {
    messages.push(body.messageID);
    return { response: { status: 204 } };
  };
  const connect = () => createAgentBridge({ client: fake.client, directory: project },
    { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger });
  let plugin = connect();
  const mcp = new Client({ name: "test", version: "1.0.0" });
  t.after(async () => {
    await mcp.close();
    plugin.stop();
    await service.close();
    removeDir(stateDir);
    removeDir(project);
  });
  await waitFor(() => plugin.isConnected());
  await mcp.connect(new StdioClientTransport({
    command: process.execPath, args: ["src/mcp/server.mjs"],
    env: { ...process.env, AGENT_BRIDGE_URL: service.url, AGENT_BRIDGE_STATE_DIR: stateDir, AGENT_BRIDGE_TOKEN: TEST_TOKEN, AGENT_BRIDGE_TOKEN_FILE: tokenFile }
  }));
  async function tool(name, args = {}) {
    const response = await mcp.callTool({ name, arguments: { project, ...args } });
    assert.ok(!response.isError, response.content[0].text);
    return JSON.parse(response.content[0].text);
  }
  async function cli(command, ...args) {
    let output = "";
    const stream = { write: text => { output += text; } };
    const result = await runCommand([command, "--project", project, "--url", service.url, "--token-file", tokenFile, "--json", ...args],
      { stateDir, stdout: stream, stderr: stream });
    assert.equal(result.code, 0, output);
    return JSON.parse(output);
  }
  assert.equal((await cli("list-sessions")).sessions.length, 2);
  assert.equal((await tool("archive_session", { session_id: "ses_a" })).sessions[0].archivedAt > 0, true);
  assert.equal((await cli("restore-session", "--session", "ses_a")).sessions[0].archivedAt, null);
  const preview = await tool("preview_delete", { ids: ["ses_a"] });
  assert.match(preview.instruction, /подтверждения/);
  const deleted = await cli("confirm-delete", "--ids", "ses_a", "--token", preview.token, "--confirmed");
  assert.deepEqual(deleted.deleted, ["ses_a"]);
  assert.deepEqual(loadRoutes(options).routes.map(r => r.session ?? null), [null, "ses_b"]);
  const { task } = service.createTask({ project, targetSession: "ses_b", prompt: "test" });
  await waitFor(() => task.wakeDeliveryStatus === "delivered");
  assert.deepEqual(messages, [task.messageID]);
  assert.match(task.messageID, /^msg_/);
  fake.statuses.ses_b = { type: "busy", runID: "run_1" };
  const state = await tool("get_session", { session_id: "ses_b" });
  assert.equal(state.sessions[0].runID, "run_1");
  const stop = await tool("stop_session", { session_id: "ses_b", run_id: "old" });
  assert.deepEqual(stop.remaining, ["ses_b"]);
  assert.deepEqual(fake.calls.abort, []);
  const cancelled = await tool("cancel_task", { task_id: task.id });
  assert.equal(cancelled.status, "cancelling");
  assert.throws(() => service.createTask({ project, targetSession: "ses_b", prompt: "next" }), /locked/);
  plugin.stop();
  await service.close();
  service = start();
  await service.listen(0);
  assert.equal(service.getTask(task.id).status, "cancelling");
  history.ses_b = [userMsg(task.messageID), assistantMsg("msg_reply", { parentID: task.messageID })];
  delete fake.statuses.ses_b;
  plugin = connect();
  await waitFor(() => service.getTask(task.id).status === "cancelled");
  assert.deepEqual(messages, [task.messageID]);
  assert.deepEqual(fake.calls.abort, []);
  const next = service.createTask({ project, targetSession: "ses_b", prompt: "next" }).task;
  await waitFor(() => next.wakeDeliveryStatus === "delivered");
  const reply = assistantMsg("msg_final", { parentID: next.messageID, parts: [{ type: "text", text: "Original report" }] });
  reply.info.finish = "stop";
  history.ses_b.push(userMsg(next.messageID), reply, userMsg("msg_followup"),
    assistantMsg("msg_other", { parentID: "msg_followup", parts: [{ type: "text", text: "Private follow-up" }] }));
  plugin.hooks.event({ event: { type: "session.idle", properties: { sessionID: "ses_b" } } });
  await waitFor(() => next.result);
  assert.equal(next.status, "uncertain");
  assert.equal(next.result.result, "Original report");
  assert.equal(service.getTask(task.id).status, "cancelled");
});

test("closing the service interrupts a pending availability check before Codex queueing", async () => {
  let release;
  let sent = 0;
  const adapter = createCodexAdapter({
    enabled: true, codexPath: "test", codexTarget: thread,
    availability: () => new Promise(resolve => { release = resolve; }),
    runner: { run: () => { sent++; } }
  });
  const service = createEventService({ port: 0, token: TEST_TOKEN, logger: silentLogger, codexAdapter: adapter });
  await service.listen(0);
  const pending = adapter.deliver({ type: "test" });
  await waitFor(() => release);
  await service.close();
  release({ available: true });
  await pending;
  await adapter.deliver({ type: "test" });
  assert.equal(sent, 0);
});
