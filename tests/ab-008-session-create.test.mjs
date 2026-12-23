import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn } from "node:child_process";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { loadRoutes, registerRoute } from "../src/shared/routes.mjs";
import { createSession } from "../src/cli/create-session.mjs";
import { migrateLegacyState, resolveStateDir } from "../src/shared/state.mjs";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { TEST_TOKEN, createTempDir, openSse, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const PROJECT = "C:\\work\\fresh-chat";
const OTHER_PROJECT = "C:\\work\\other";
const THREAD = "11111111-2222-4333-8444-555555555555";
const THREAD2 = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function cliEnv(dataDir, extra = {}) {
  const env = { ...process.env, AGENT_BRIDGE_STATE_DIR: dataDir, AGENT_BRIDGE_TOKEN: TEST_TOKEN, ...extra };

  if (!Object.prototype.hasOwnProperty.call(extra, "CODEX_THREAD_ID")) delete env.CODEX_THREAD_ID;

  return env;
}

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

function createFakeClient({ createImpl } = {}) {
  const calls = [];

  const client = {
    session: {
      promptAsync: async (options) => {
        calls.push({ method: "promptAsync", options });
        return { response: { status: 204 } };
      },
      create: async (options) => {
        calls.push({ method: "create", options });
        if (createImpl) return createImpl(options);
        return { data: { id: "ses_fresh123" }, response: { status: 200 } };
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

test("create-session -> session.create -> id -> wake -> result for registered project", async () => {
  const dataDir = createTempDir("ab008-state-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const created = await createSession(
      { project: PROJECT, title: "Fresh chat", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(created.ok, true);
    assert.equal(created.sessionID, "ses_fresh123");
    assert.equal(fake.calls.filter((call) => call.method === "create").length, 1);
    const createCall = fake.calls.find((call) => call.method === "create");
    assert.deepEqual(createCall.options, {
      body: { title: "Fresh chat" },
      query: { directory: PROJECT },
      throwOnError: true
    });
    assert.equal(fake.calls.filter((call) => call.method === "promptAsync").length, 0);

    const routes = loadRoutes({ stateDir: dataDir }).routes;
    assert.equal(routes.length, 2);
    assert.ok(routes.some((route) => route.session === "ses_old"));
    const freshRoute = routes.find((route) => route.session === "ses_fresh123");
    assert.equal(freshRoute.project, "c:/work/fresh-chat");

    const submitted = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_fresh123", project: PROJECT, prompt: "do the work", codexThread: THREAD }
    });
    assert.equal(submitted.status, 202);

    await waitFor(() => fake.calls.filter((call) => call.method === "promptAsync").length === 1);
    const wake = fake.calls.find((call) => call.method === "promptAsync");
    assert.equal(wake.options.path.id, "ses_fresh123");
    assert.match(wake.options.body.parts[0].text, /do the work/);

    const submittedResult = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": submitted.json.resultReceipt },
      body: { status: "completed", result: "all good" }
    });
    assert.equal(submittedResult.status, 201);
    const settled = await rawRequest(`${service.url}/tasks/${submitted.json.taskId}/result?waitMs=100`);
    assert.equal(settled.json.settled, true);
    assert.equal(settled.json.result.result, "all good");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("create-session rejects unregistered project and wrong directory; duplicate is idempotent", async () => {
  const dataDir = createTempDir("ab008-state-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old" }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client, OTHER_PROJECT);
    await waitFor(() => service.getHealth().subscribers === 1);

    const notRegistered = await rawRequest(`${service.url}/session-requests`, {
      method: "POST",
      body: { project: "C:\\work\\never-registered", title: "x" }
    });
    assert.equal(notRegistered.status, 409);
    assert.match(notRegistered.json.error, /not registered|not connected/);

    const wrongDirectory = await createSession(
      { project: PROJECT, title: "wrong dir", url: service.url, token: TEST_TOKEN, "wait-ms": "50" },
      { fetchImpl: fetch }
    );
    assert.equal(wrongDirectory.ok, false);
    assert.equal(wrongDirectory.status, 409);
    assert.match(wrongDirectory.error, /plugin is not connected to project/);
    assert.equal(fake.calls.length, 0);

    const sessionRequestsFile = path.join(dataDir, "session-requests.jsonl");
    assert.ok(!existsSync(sessionRequestsFile) || readFileSync(sessionRequestsFile, "utf8").trim() === "");

    bridge.stop();
    bridge = createBridge(service, createFakeClient().client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const first = await rawRequest(`${service.url}/session-requests`, {
      method: "POST",
      body: { project: PROJECT, title: "dup", idempotencyKey: "same-key" }
    });
    assert.equal(first.status, 202);

    const second = await rawRequest(`${service.url}/session-requests`, {
      method: "POST",
      body: { project: PROJECT, title: "dup", idempotencyKey: "same-key" }
    });
    assert.equal(second.status, 200);
    assert.equal(second.json.reused, true);
    assert.equal(second.json.requestId, first.json.requestId);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("create-session auth, unsupported SDK and SDK error failure", async () => {
  const dataDir = createTempDir("ab008-state-");
  const service = await startService(dataDir);
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old" }, { stateDir: dataDir });

    const noAuth = await rawRequest(`${service.url}/session-requests`, {
      method: "POST",
      body: { project: PROJECT, title: "x" },
      auth: false
    });
    assert.equal(noAuth.status, 401);

    const clientNoCreate = { session: { promptAsync: async () => ({ response: { status: 204 } }) } };
    bridge = createBridge(service, clientNoCreate);
    await waitFor(() => service.getHealth().subscribers === 1);
    const unsupported = await createSession(
      { project: PROJECT, title: "unsupported", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(unsupported.ok, false);
    assert.equal(unsupported.status, "failed");
    assert.match(unsupported.error, /unsupported SDK/);

    bridge.stop();
    await waitFor(() => service.getHealth().subscribers === 0);
    const failing = createFakeClient({ createImpl: async () => { throw new Error("sidecar down"); } });
    bridge = createBridge(service, failing.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    await sleep(50);
    const failed = await createSession(
      { project: PROJECT, title: "failure", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(failed.ok, false);
    assert.equal(failed.status, "failed");
    assert.match(failed.error, /sidecar down/);
    assert.equal(loadRoutes({ stateDir: dataDir }).routes.length, 1);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("create-session timeout is uncertain and does not auto-retry", async () => {
  const dataDir = createTempDir("ab008-state-");
  const service = await startService(dataDir);
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old" }, { stateDir: dataDir });

    const slow = createFakeClient({
      createImpl: async () => {
        await sleep(400);
        return { data: { id: "ses_late" }, response: { status: 200 } };
      }
    });
    bridge = createBridge(service, slow.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const timedOut = await createSession(
      { project: PROJECT, title: "slow", url: service.url, token: TEST_TOKEN, "wait-ms": "50" },
      { fetchImpl: fetch }
    );
    assert.equal(timedOut.ok, false);
    assert.equal(timedOut.status, "pending");
    assert.equal(timedOut.uncertain, true);
    assert.equal(slow.calls.filter((call) => call.method === "create").length, 1);
    assert.equal(loadRoutes({ stateDir: dataDir }).routes.length, 1);

    await sleep(500);
    const check = await rawRequest(`${service.url}/session-requests/${timedOut.requestId}`);
    assert.equal(check.json.status, "created");
    assert.equal(check.json.sessionID, "ses_late");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("submit-task --new-session creates session, registers route with thread, sends task", async () => {
  const dataDir = createTempDir("ab008-state-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD, agentId: "agent-1", paperclipProjectId: "pc-1" }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const env = { ...process.env, AGENT_BRIDGE_STATE_DIR: dataDir, AGENT_BRIDGE_TOKEN: TEST_TOKEN };
    delete env.CODEX_THREAD_ID;

    const result = await runNode(
      [
        path.join(process.cwd(), "src", "cli", "agent-bridge.mjs"),
        "submit-task",
        "--new-session",
        "--project",
        PROJECT,
        "--prompt",
        "fresh work",
        "--title",
        "Fresh",
        "--url",
        service.url,
        "--json"
      ],
      { env }
    );
    assert.equal(result.code, 0, result.stderr);

    const json = JSON.parse(result.stdout);
    assert.equal(json.guests ?? false, false);
    assert.equal(json.targetSession, "ses_fresh123");
    assert.equal(json.route.codexThread, THREAD);
    assert.equal(json.ok, undefined);
    assert.equal(json.taskId.startsWith("task_"), true);

    const routes = loadRoutes({ stateDir: dataDir }).routes;
    assert.equal(routes.length, 2);
    assert.ok(routes.some((route) => route.session === "ses_old" && route.agentId === "agent-1"));
    const fresh = routes.find((route) => route.session === "ses_fresh123");
    assert.equal(fresh.codexThread, THREAD);
    assert.equal(fresh.project, "c:/work/fresh-chat");

    await waitFor(() => fake.calls.filter((call) => call.method === "promptAsync").length === 1);
    const wake = fake.calls.find((call) => call.method === "promptAsync");
    assert.equal(wake.options.path.id, "ses_fresh123");
    assert.match(wake.options.body.parts[0].text, /fresh work/);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("submit-task --new-session fails without a Codex thread and does not create a session", async () => {
  const dataDir = createTempDir("ab008-state-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old" }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const env = { ...process.env, AGENT_BRIDGE_STATE_DIR: dataDir, AGENT_BRIDGE_TOKEN: TEST_TOKEN, CODEX_THREAD_ID: "" };
    const result = await runNode(
      [
        path.join(process.cwd(), "src", "cli", "agent-bridge.mjs"),
        "submit-task",
        "--new-session",
        "--project",
        PROJECT,
        "--prompt",
        "no thread",
        "--url",
        service.url,
        "--json"
      ],
      { env }
    );
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /Codex thread|codex-thread|CODEX_THREAD_ID/);
    assert.equal(fake.calls.filter((call) => call.method === "create").length, 0);
    assert.equal(loadRoutes({ stateDir: dataDir }).routes.length, 1);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("old and new session routes coexist; other project route is untouched", async () => {
  const dataDir = createTempDir("ab008-state-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD, agentId: "agent-1", paperclipProjectId: "pc-1" }, { stateDir: dataDir });
    registerRoute({ project: OTHER_PROJECT, session: "ses_other", codexThread: "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee", agentId: "agent-2", paperclipProjectId: "pc-2" }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const created = await createSession(
      { project: PROJECT, title: "second session", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(created.ok, true);

    const routes = loadRoutes({ stateDir: dataDir }).routes;
    assert.equal(routes.length, 3);
    assert.ok(routes.some((route) => route.session === "ses_old" && route.agentId === "agent-1" && route.paperclipProjectId === "pc-1"));
    assert.ok(routes.some((route) => route.session === "ses_other" && route.agentId === "agent-2"));
    assert.ok(routes.some((route) => route.session === "ses_fresh123" && route.project === "c:/work/fresh-chat"));

    const submitted = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_fresh123", project: OTHER_PROJECT, prompt: "wrong project" }
    });
    assert.equal(submitted.status, 409);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("submit-task --new-session sends newSession=true and allowParallel only with explicit --allow-parallel", async () => {
  const dataDir = createTempDir("ab008-guard-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const busy = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_old", project: PROJECT, prompt: "busy work", codexThread: THREAD }
    });
    assert.equal(busy.status, 202);
    await waitFor(() => fake.calls.filter((call) => call.method === "promptAsync").length === 1);

    const baseArgs = [
      path.join(process.cwd(), "src", "cli", "agent-bridge.mjs"),
      "submit-task",
      "--new-session",
      "--project",
      PROJECT,
      "--prompt",
      "parallel work",
      "--url",
      service.url,
      "--json"
    ];
    const env = cliEnv(dataDir);
    const blocked = await runNode(baseArgs, { env });
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /another task is already active/);
    assert.match(blocked.stderr, /--allow-parallel/);

    const allowed = await runNode([...baseArgs, "--allow-parallel"], { env });
    assert.equal(allowed.code, 0, allowed.stderr);
    const json = JSON.parse(allowed.stdout);
    assert.equal(json.targetSession, "ses_fresh123");
    assert.ok(json.taskId.startsWith("task_"));
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("submit-task --new-session treats multiple route threads as ambiguous even with CODEX_THREAD_ID", async () => {
  const dataDir = createTempDir("ab008-thread-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old_a", codexThread: THREAD }, { stateDir: dataDir });
    registerRoute({ project: PROJECT, session: "ses_old_b", codexThread: THREAD2 }, { stateDir: dataDir, add: true });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const ambiguous = await runNode(
      [
        path.join(process.cwd(), "src", "cli", "agent-bridge.mjs"),
        "submit-task",
        "--new-session",
        "--project",
        PROJECT,
        "--prompt",
        "ambiguous",
        "--url",
        service.url,
        "--json"
      ],
      { env: cliEnv(dataDir, { CODEX_THREAD_ID: THREAD }) }
    );
    assert.notEqual(ambiguous.code, 0);
    assert.match(ambiguous.stderr, /multiple threads/);
    assert.equal(fake.calls.filter((call) => call.method === "create").length, 0);
    assert.equal(loadRoutes({ stateDir: dataDir }).routes.length, 2);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("submit-task --new-session uses CODEX_THREAD_ID only when routes have no thread", async () => {
  const dataDir = createTempDir("ab008-envthread-");
  const service = await startService(dataDir);
  const fake = createFakeClient();
  let bridge;
  try {
    registerRoute({ project: PROJECT, session: "ses_old" }, { stateDir: dataDir });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const result = await runNode(
      [
        path.join(process.cwd(), "src", "cli", "agent-bridge.mjs"),
        "submit-task",
        "--new-session",
        "--project",
        PROJECT,
        "--prompt",
        "env thread",
        "--url",
        service.url,
        "--json"
      ],
      { env: cliEnv(dataDir, { CODEX_THREAD_ID: THREAD2 }) }
    );
    assert.equal(result.code, 0, result.stderr);
    const json = JSON.parse(result.stdout);
    assert.equal(json.route.codexThread, THREAD2);
    const routes = loadRoutes({ stateDir: dataDir }).routes;
    assert.equal(routes.find((route) => route.session === "ses_fresh123").codexThread, THREAD2);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("session.create is delivered to one subscriber and is not replayed on reconnect", async () => {
  const dataDir = createTempDir("ab008-single-");
  const service = await startService(dataDir);
  const fakeA = createFakeClient();
  const fakeB = createFakeClient();
  let bridgeA;
  let bridgeB;
  let replay;
  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir: dataDir });
    bridgeA = createBridge(service, fakeA.client);
    bridgeB = createBridge(service, fakeB.client);
    await waitFor(() => service.getHealth().subscribers === 2);

    const created = await createSession(
      { project: PROJECT, title: "single", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );
    assert.equal(created.ok, true);
    assert.equal(created.sessionID, "ses_fresh123");
    const totalCreates =
      fakeA.calls.filter((call) => call.method === "create").length +
      fakeB.calls.filter((call) => call.method === "create").length;
    assert.equal(totalCreates, 1);

    replay = openSse(`${service.url}/events?directory=${encodeURIComponent(PROJECT)}&since=0`);
    await replay.connected;
    await replay.waitForEvent((entry) => entry.payload?.type === "ready");
    await sleep(100);
    assert.equal(replay.messages.filter((entry) => entry.payload?.type === "session.create").length, 0);
  } finally {
    replay?.close();
    bridgeA?.stop();
    bridgeB?.stop();
    await service.close();
    removeDir(dataDir);
  }
});

test("legacy paperclip run is preserved during migration even when global runs file exists, idempotently", () => {
  const project = createTempDir("ab008-pcruns-project-");
  const state = createTempDir("ab008-pcruns-state-");
  try {
    const legacy = path.join(project, ".agent-bridge");
    mkdirSync(path.join(legacy, "paperclip"), { recursive: true });
    mkdirSync(path.join(state, "paperclip"), { recursive: true });
    const legacyLines = [
      JSON.stringify({ key: "real-run:issue-real", runId: "real-run", issueId: "issue-real", agentId: "agent-real", status: "queued" }),
      JSON.stringify({ key: "real-run:issue-real", runId: "real-run", issueId: "issue-real", agentId: "agent-real", status: "completed" })
    ].join("\n");
    writeFileSync(path.join(legacy, "paperclip", "paperclip-runs.jsonl"), `${legacyLines}\n`, "utf8");
    const globalFile = path.join(state, "paperclip", "paperclip-runs.jsonl");
    writeFileSync(
      globalFile,
      `${JSON.stringify({ key: "fake-run:issue-fake", runId: "fake-run", issueId: "issue-fake", agentId: "agent-fake", status: "queued" })}\n`,
      "utf8"
    );

    const first = migrateLegacyState({ legacyDataDir: legacy, stateDir: state });
    assert.equal(first.migrated, true);
    const text = readFileSync(globalFile, "utf8");
    assert.match(text, /fake-run/);
    assert.equal((text.match(/real-run/g) ?? []).length, 2);

    const second = migrateLegacyState({ legacyDataDir: legacy, stateDir: state });
    assert.equal(second.copied.length, 0);
    assert.equal(readFileSync(globalFile, "utf8"), text);
  } finally {
    removeDir(project);
    removeDir(state);
  }
});

test("test process env is isolated from the live global AgentBridge state dir", () => {
  const live = path.join(process.env.LOCALAPPDATA || "", "AgentBridge");
  assert.notEqual(path.resolve(resolveStateDir()).toLowerCase(), path.resolve(live).toLowerCase());
});
