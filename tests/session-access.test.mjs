import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { loadRoutes, registerRoute } from "../src/shared/routes.mjs";
import { createSession } from "../src/cli/create-session.mjs";
import { clearSessionAccess, getSessionAccess, setSessionAccess } from "../src/cli/session-access.mjs";
import {
  clearSessionAccessSetting,
  readSessionAccessSetting,
  resolveSessionAccess,
  sessionAccessFile,
  writeSessionAccessSetting
} from "../src/shared/session-access.mjs";
import { TEST_TOKEN, createTempDir, openSse, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MCP_SERVER = path.join(ROOT, "src", "mcp", "server.mjs");
const PROJECT = "C:\\work\\session-access";
const THREAD = "11111111-2222-4333-8444-555555555555";

function runNode(script, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, ...env }
    });

    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function createFakeClient({ echoLevel = true } = {}) {
  const calls = [];
  let counter = 0;

  const client = {
    session: {
      promptAsync: async (options) => {
        calls.push({ method: "promptAsync", options });
        return { response: { status: 204 } };
      },
      create: async (options) => {
        calls.push({ method: "create", options });
        counter += 1;
        const requested = options?.body?.chatSecurityLevel;
        return {
          data: {
            id: `ses_access_${counter}`,
            ...(echoLevel && requested ? { chatSecurityLevel: requested } : {})
          },
          response: { status: 200 }
        };
      },
      update: async (options) => {
        calls.push({ method: "update", options });
        return { data: {}, response: { status: 200 } };
      }
    }
  };

  return { client, calls };
}

async function startService(dataDir) {
  const service = createEventService({ port: 0, dataDir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  await service.listen(0);
  return service;
}

function createBridge(service, client, directory = PROJECT) {
  return createAgentBridge(
    { client, directory },
    { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
  );
}

function cliEnv(dataDir) {
  const env = { ...process.env, AGENT_BRIDGE_STATE_DIR: dataDir, AGENT_BRIDGE_TOKEN: TEST_TOKEN };
  delete env.CODEX_THREAD_ID;
  return env;
}

function toolText(result) {
  return result?.content?.map((item) => item.text ?? "").join("") ?? "";
}

function toolJson(result) {
  return JSON.parse(toolText(result));
}

test("session access shared module: validation, persistence, clear and precedence", () => {
  const stateDir = createTempDir("ab-access-state-");
  try {
    assert.deepEqual(resolveSessionAccess({ stateDir }), {
      mode: "normal",
      source: "default",
      persistent: false,
      updatedAt: null,
      chatSecurityLevel: undefined
    });

    const written = writeSessionAccessSetting(stateDir, "allow-all", { now: new Date("2026-12-25T10:00:00.000Z") });
    assert.equal(written.mode, "allow-all");
    assert.equal(readSessionAccessSetting(stateDir).persistent, true);
    assert.equal(resolveSessionAccess({ stateDir }).mode, "allow-all");
    assert.equal(resolveSessionAccess({ stateDir }).source, "persistent");
    assert.equal(resolveSessionAccess({ stateDir }).chatSecurityLevel, "permissive");

    // Explicit per-call normal overrides the persistent allow-all for one session.
    const explicitNormal = resolveSessionAccess({ requestedMode: "normal", stateDir });
    assert.equal(explicitNormal.mode, "normal");
    assert.equal(explicitNormal.source, "explicit");
    assert.equal(explicitNormal.chatSecurityLevel, undefined);

    // CLI helpers set/get/clear the same persistent file.
    const set = setSessionAccess({ stateDir, mode: "allow-all" });
    assert.equal(set.ok, true);
    assert.equal(getSessionAccess({ stateDir }).mode, "allow-all");
    const cleared = clearSessionAccess(stateDir);
    assert.equal(cleared.ok, true);
    assert.equal(cleared.persistent, false);
    assert.equal(getSessionAccess({ stateDir }).mode, "normal");
    assert.equal(resolveSessionAccess({ stateDir }).source, "default");
    assert.equal(clearSessionAccessSetting(stateDir).mode, "normal");

    assert.throws(() => writeSessionAccessSetting(stateDir, "all"), /must be one of/);
    assert.throws(() => resolveSessionAccess({ requestedMode: "all", stateDir }), /must be one of/);
    assert.equal(sessionAccessFile(stateDir).endsWith("session-access.json"), true);
  } finally {
    removeDir(stateDir);
  }
});

test("new sessions: default unchanged, allow-all applies chatSecurityLevel=permissive, persistent setting and explicit normal priority", async () => {
  const dataDir = createTempDir("ab-access-state-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const normal = await createSession(
      { project: PROJECT, title: "Normal", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(normal.ok, true, normal.error);
    assert.equal(normal.accessMode, "normal");
    assert.equal(normal.accessSource, "default");
    assert.equal(normal.chatSecurityLevel, null);
    assert.deepEqual(fake.calls.find((call) => call.method === "create").options.body, { title: "Normal" });

    const allowAll = await createSession(
      {
        project: PROJECT,
        title: "Allow all",
        url: service.url,
        token: TEST_TOKEN,
        "wait-ms": "5000",
        "access-mode": "allow-all"
      },
      { fetchImpl: fetch }
    );
    assert.equal(allowAll.ok, true, allowAll.error);
    assert.equal(allowAll.accessMode, "allow-all");
    assert.equal(allowAll.accessSource, "explicit");
    assert.equal(allowAll.chatSecurityLevel, "permissive");
    const allowCreate = fake.calls.filter((call) => call.method === "create")[1];
    assert.deepEqual(allowCreate.options.body, { title: "Allow all", chatSecurityLevel: "permissive" });
    assert.equal(allowCreate.options.query.directory, PROJECT);

    setSessionAccess({ stateDir: dataDir, mode: "allow-all" });
    const persistent = await createSession(
      { project: PROJECT, title: "Persistent", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(persistent.ok, true, persistent.error);
    assert.equal(persistent.accessMode, "allow-all");
    assert.equal(persistent.accessSource, "persistent");
    assert.equal(persistent.chatSecurityLevel, "permissive");

    const overrideNormal = await createSession(
      {
        project: PROJECT,
        title: "Override normal",
        url: service.url,
        token: TEST_TOKEN,
        "wait-ms": "5000",
        "access-mode": "normal"
      },
      { fetchImpl: fetch }
    );
    assert.equal(overrideNormal.ok, true, overrideNormal.error);
    assert.equal(overrideNormal.accessMode, "normal");
    assert.equal(overrideNormal.accessSource, "explicit");
    assert.equal(overrideNormal.chatSecurityLevel, null);
    const overrideCreate = fake.calls.filter((call) => call.method === "create")[3];
    assert.deepEqual(overrideCreate.options.body, { title: "Override normal" });

    // Existing session route is preserved; no existing session was updated or prompted.
    const routes = loadRoutes({ stateDir: dataDir }).routes;
    assert.equal(routes.length, 5);
    assert.ok(routes.some((route) => route.session === "ses_old" && route.codexThread === THREAD));
    assert.equal(fake.calls.some((call) => call.method === "update"), false);
    assert.equal(fake.calls.some((call) => call.method === "promptAsync"), false);

    clearSessionAccess(dataDir);
    const afterClear = await createSession(
      { project: PROJECT, title: "After clear", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(afterClear.ok, true, afterClear.error);
    assert.equal(afterClear.accessMode, "normal");
    assert.equal(afterClear.chatSecurityLevel, null);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("explicit refusal before task: missing plugin capability and MultiTool not applying chatSecurityLevel", async () => {
  const dataDir = createTempDir("ab-access-refuse-");
  const service = await startService(dataDir);
  let bridge;
  let raw;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir: dataDir });

    // A subscriber without the session-access capability must be refused before any event is published.
    raw = openSse(`${service.url}/events?directory=${encodeURIComponent(PROJECT)}`);
    await raw.connected;
    await raw.waitForEvent((entry) => entry.payload?.type === "ready");
    await waitFor(() => service.getHealth().subscribers === 1);

    const refusedCapability = await createSession(
      {
        project: PROJECT,
        title: "No capability",
        url: service.url,
        token: TEST_TOKEN,
        "wait-ms": "200",
        "access-mode": "allow-all"
      },
      { fetchImpl: fetch }
    );
    assert.equal(refusedCapability.ok, false);
    assert.equal(refusedCapability.status, 409);
    assert.match(refusedCapability.error, /capability|does not support session access/i);
    assert.equal(raw.messages.filter((entry) => entry.payload?.type === "session.create").length, 0);
    assert.equal(loadRoutes({ stateDir: dataDir }).routes.length, 1);
    raw.close();
    raw = null;
    await waitFor(() => service.getHealth().subscribers === 0);

    // Plugin with the capability, but an older/unsupported SDK response that does not echo chatSecurityLevel.
    const fake = createFakeClient({ echoLevel: false });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const notApplied = await createSession(
      {
        project: PROJECT,
        title: "Old SDK",
        url: service.url,
        token: TEST_TOKEN,
        "wait-ms": "5000",
        "access-mode": "allow-all"
      },
      { fetchImpl: fetch }
    );
    assert.equal(notApplied.ok, false);
    assert.equal(notApplied.status, "failed");
    assert.equal(notApplied.chatSecurityLevel, null);
    assert.match(notApplied.error, /chatSecurityLevel/);
    assert.equal(fake.calls.filter((call) => call.method === "create").length, 1);
    assert.equal(loadRoutes({ stateDir: dataDir }).routes.length, 1);

    // Direct HTTP also refuses allow-all for an existing session before creating a task.
    const taskRefused = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_old",
        project: PROJECT,
        prompt: "work",
        accessMode: "allow-all"
      }
    });
    assert.equal(taskRefused.status, 409);
    assert.match(taskRefused.json.error, /existing sessions are not modified|only be applied to a new session/i);
    assert.equal(service.getHealth().tasks, 0);
  } finally {
    raw?.close();
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("multiple SSE subscribers: capable plugin is chosen; direct task bypass and corrupt persistent file are refused", async () => {
  const dataDir = createTempDir("ab-access-guard-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  let raw;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir: dataDir });
    raw = openSse(`${service.url}/events?directory=${encodeURIComponent(PROJECT)}`);
    await raw.connected;
    await raw.waitForEvent((entry) => entry.payload?.type === "ready");
    await waitFor(() => service.getHealth().subscribers === 1);

    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 2);

    // Even though the first subscriber lacks the capability, the capable plugin receives allow-all.
    const created = await createSession(
      {
        project: PROJECT,
        title: "Capable subscriber",
        url: service.url,
        token: TEST_TOKEN,
        "wait-ms": "5000",
        "access-mode": "allow-all"
      },
      { fetchImpl: fetch }
    );
    assert.equal(created.ok, true, created.error);
    assert.equal(created.chatSecurityLevel, "permissive");
    assert.equal(raw.messages.filter((entry) => entry.payload?.type === "session.create").length, 0);
    assert.equal(fake.calls.filter((call) => call.method === "create").length, 1);

    // Direct task API cannot bypass the new-session guard by sending newSession:true for an existing session.
    const bypass = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: {
        targetSession: "ses_old",
        project: PROJECT,
        prompt: "bypass",
        newSession: true,
        accessMode: "allow-all"
      }
    });
    assert.equal(bypass.status, 409);
    assert.match(bypass.json.error, /created through \/session-requests|existing or unknown sessions/i);
    assert.equal(service.getHealth().tasks, 0);

    // Corrupt persistent setting fails closed for implicit use, but explicit mode still wins.
    writeFileSync(sessionAccessFile(dataDir), "{broken json", "utf8");
    const implicit = await createSession(
      { project: PROJECT, title: "Implicit broken", url: service.url, token: TEST_TOKEN, "wait-ms": "500" },
      { fetchImpl: fetch }
    );
    assert.equal(implicit.ok, false);
    assert.match(implicit.error, /session access setting is invalid/i);

    const explicit = await createSession(
      {
        project: PROJECT,
        title: "Explicit normal",
        url: service.url,
        token: TEST_TOKEN,
        "wait-ms": "5000",
        "access-mode": "normal"
      },
      { fetchImpl: fetch }
    );
    assert.equal(explicit.ok, true, explicit.error);
    assert.equal(explicit.accessMode, "normal");
    const lastCreate = fake.calls.filter((call) => call.method === "create").at(-1);
    assert.deepEqual(lastCreate.options.body, { title: "Explicit normal" });
  } finally {
    raw?.close();
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("CLI submit-task --new-session --access-mode allow-all sends task only after permissive session; existing sessions stay untouched", async () => {
  const dataDir = createTempDir("ab-access-cli-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);
    const env = cliEnv(dataDir);

    const created = await runNode(
      path.join(ROOT, "src", "cli", "agent-bridge.mjs"),
      [
        "submit-task",
        "--new-session",
        "--project",
        PROJECT,
        "--prompt",
        "run with full access",
        "--access-mode",
        "allow-all",
        "--url",
        service.url,
        "--json"
      ],
      env
    );
    assert.equal(created.code, 0, created.stderr);
    const createdJson = JSON.parse(created.stdout);
    assert.equal(createdJson.sessionCreated, true);
    assert.equal(createdJson.accessMode, "allow-all");
    assert.equal(createdJson.chatSecurityLevel, "permissive");

    const createCall = fake.calls.find((call) => call.method === "create");
    assert.equal(createCall.options.body.chatSecurityLevel, "permissive");
    await waitFor(() => fake.calls.filter((call) => call.method === "promptAsync").length === 1);
    const task = service.getTask(createdJson.taskId);
    assert.equal(task.accessMode, "allow-all");
    assert.equal(task.chatSecurityLevel, "permissive");

    // Explicit allow-all for an existing session is refused before any POST /tasks or prompt.
    const beforeTasks = service.getHealth().tasks;
    const beforeCreates = fake.calls.filter((call) => call.method === "create").length;
    const refused = await runNode(
      path.join(ROOT, "src", "cli", "agent-bridge.mjs"),
      [
        "submit-task",
        "--session",
        "ses_old",
        "--project",
        PROJECT,
        "--prompt",
        "must refuse",
        "--access-mode",
        "allow-all",
        "--url",
        service.url,
        "--json"
      ],
      env
    );
    assert.notEqual(refused.code, 0);
    assert.match(refused.stderr, /existing sessions are not modified|only be applied to a new session/i);
    assert.equal(service.getHealth().tasks, beforeTasks);
    assert.equal(fake.calls.filter((call) => call.method === "create").length, beforeCreates);

    // Persistent allow-all does not change an existing session task.
    setSessionAccess({ stateDir: dataDir, mode: "allow-all" });
    const existing = await runNode(
      path.join(ROOT, "src", "cli", "agent-bridge.mjs"),
      [
        "submit-task",
        "--session",
        "ses_old",
        "--project",
        PROJECT,
        "--prompt",
        "existing session stays normal",
        "--url",
        service.url,
        "--json"
      ],
      env
    );
    assert.equal(existing.code, 0, existing.stderr);
    const existingJson = JSON.parse(existing.stdout);
    assert.equal(existingJson.sessionCreated, undefined);
    assert.equal(service.getTask(existingJson.taskId).accessMode ?? null, null);
    assert.equal(fake.calls.filter((call) => call.method === "create").length, beforeCreates);
    assert.equal(fake.calls.some((call) => call.method === "update"), false);
    await waitFor(() => fake.calls.filter((call) => call.method === "promptAsync").length === 2);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("MCP: access_mode and persistent default tools; existing-session allow-all refused before task", async () => {
  const stateDir = createTempDir("ab-access-mcp-");
  const service = await startService(stateDir);
  const fake = createFakeClient();
  let bridge;
  let client;
  try {
    registerRoute({ project: PROJECT, session: "ses_existing", codexThread: THREAD }, { stateDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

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
    client = new Client({ name: "session-access-test-client", version: "1.0.0" });
    await client.connect(transport);

    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    for (const name of [
      "get_session_access_default",
      "set_session_access_default",
      "clear_session_access_default",
      "create_session",
      "submit_task"
    ]) {
      assert.ok(names.includes(name), `missing MCP tool ${name}`);
    }
    assert.ok(tools.tools.find((tool) => tool.name === "create_session").inputSchema.properties.access_mode);
    assert.ok(tools.tools.find((tool) => tool.name === "submit_task").inputSchema.properties.access_mode);
    assert.deepEqual(
      tools.tools.find((tool) => tool.name === "submit_task").inputSchema.properties.access_mode.enum,
      ["normal", "allow-all"]
    );

    const set = toolJson(
      await client.callTool({ name: "set_session_access_default", arguments: { mode: "allow-all" } })
    );
    assert.equal(set.persistent, true);
    assert.equal(set.chat_security_level, "permissive");

    const got = toolJson(await client.callTool({ name: "get_session_access_default", arguments: {} }));
    assert.equal(got.mode, "allow-all");
    assert.equal(got.persistent, true);

    const created = toolJson(
      await client.callTool({ name: "create_session", arguments: { project: PROJECT, title: "MCP persistent", wait_ms: 5000 } })
    );
    assert.equal(created.ok, true);
    assert.equal(created.access_mode, "allow-all");
    assert.equal(created.access_source, "persistent");
    assert.equal(created.chat_security_level, "permissive");

    const submitted = toolJson(
      await client.callTool({
        name: "submit_task",
        arguments: { project: PROJECT, prompt: "mcp fresh task", title: "MCP fresh", wait_ms: 5000 }
      })
    );
    assert.equal(submitted.access_mode, "allow-all");
    assert.equal(submitted.chat_security_level, "permissive");
    await waitFor(() => fake.calls.filter((call) => call.method === "promptAsync").length === 1);

    const beforeTasks = service.getHealth().tasks;
    const refused = await client.callTool({
      name: "submit_task",
      arguments: {
        project: PROJECT,
        prompt: "must not be sent",
        session: "ses_existing",
        access_mode: "allow-all"
      }
    });
    assert.equal(refused.isError, true);
    assert.match(toolText(refused), /existing sessions are not modified|only be applied to a fresh session/i);
    assert.equal(service.getHealth().tasks, beforeTasks);

    const cleared = toolJson(await client.callTool({ name: "clear_session_access_default", arguments: {} }));
    assert.equal(cleared.persistent, false);
    assert.equal(cleared.mode, "normal");

    const afterClear = toolJson(
      await client.callTool({ name: "create_session", arguments: { project: PROJECT, title: "MCP normal", wait_ms: 5000 } })
    );
    assert.equal(afterClear.access_mode, "normal");
    assert.equal(afterClear.chat_security_level, null);
    const lastCreate = fake.calls.filter((call) => call.method === "create").at(-1);
    assert.deepEqual(lastCreate.options.body, { title: "MCP normal" });

    // Invalid mode over HTTP is rejected with 400.
    const invalid = await rawRequest(`${service.url}/session-requests`, {
      method: "POST",
      body: { project: PROJECT, title: "bad", accessMode: "everything" }
    });
    assert.equal(invalid.status, 400);
    assert.match(invalid.json.error, /accessMode/);
  } finally {
    await client?.close().catch(() => {});
    bridge?.stop();
    await service.close();
    await sleep(20);
    removeDir(stateDir);
  }
});
