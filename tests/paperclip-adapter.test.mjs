import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import path from "node:path";
import { createPaperclipAdapter, DEFAULT_PORT } from "../src/adapter/paperclip-adapter.mjs";
import { createTempDir, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

const WEBHOOK_TOKEN = "paperclip-webhook-test-token";
const TEST_STATE_DIRS = [];

function createTestAdapter(options = {}) {
  const stateDir = options.stateDir ?? createTempDir("agent-bridge-paperclip-state-");
  if (!options.stateDir) TEST_STATE_DIRS.push(stateDir);

  let dataDir = options.dataDir;
  if (!dataDir) {
    dataDir = createTempDir("agent-bridge-paperclip-data-");
    TEST_STATE_DIRS.push(dataDir);
  }

  return createPaperclipAdapter({ env: {}, ...options, stateDir, dataDir });
}

test.after(() => {
  for (const dir of TEST_STATE_DIRS.splice(0)) removeDir(dir);
});

function send(res, status, body) {
  if (res.writableEnded || res.destroyed) return;

  const payload = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(payload) });
  res.end(payload);
}

function createFakePaperclip() {
  const calls = [];
  const issues = new Map([
    [
      "issue-1",
      {
        id: "issue-1",
        companyId: "company-1",
        projectId: "project-1",
        assigneeAgentId: "agent-1",
        title: "First paperclip issue",
        description: "Do the work",
        status: "todo"
      }
    ],
    [
      "issue-2",
      {
        id: "issue-2",
        companyId: "company-1",
        projectId: "project-1",
        assigneeAgentId: "agent-2",
        title: "Someone else's card",
        description: "Not ours",
        status: "todo"
      }
    ]
  ]);
  const comments = new Map();

  const control = { getIssueStatus: 200, checkoutConflict: false, patchStatuses: [] };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);

    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? JSON.parse(text) : null;
    const url = new URL(req.url, "http://127.0.0.1");

    calls.push({ method: req.method, path: url.pathname, headers: req.headers, body });

    const issueMatch = /^\/api\/issues\/([^/]+)$/.exec(url.pathname);
    const checkoutMatch = /^\/api\/issues\/([^/]+)\/checkout$/.exec(url.pathname);
    const commentMatch = /^\/api\/issues\/([^/]+)\/comments\/([^/]+)$/.exec(url.pathname);
    const commentsListMatch = /^\/api\/issues\/([^/]+)\/comments$/.exec(url.pathname);

    if (req.method === "GET" && commentMatch) {
      const comment = comments.get(commentMatch[2]);
      if (!comment) return send(res, 404, { error: "comment not found" });
      return send(res, 200, comment);
    }

    if (req.method === "GET" && commentsListMatch) {
      const list = issues.get(commentsListMatch[1])?.comments ?? [];
      return send(res, 200, list);
    }

    if (req.method === "GET" && issueMatch) {
      if (control.getIssueStatus !== 200) return send(res, control.getIssueStatus, { error: "get issue failed" });
      return send(res, 200, issues.get(issueMatch[1]) ?? null);
    }

    if (req.method === "POST" && checkoutMatch) {
      if (control.checkoutConflict) return send(res, 409, { error: "conflict" });
      const issue = issues.get(checkoutMatch[1]);
      issue.status = "in_progress";
      return send(res, 200, issue);
    }

    if (req.method === "PATCH" && issueMatch) {
      const status = control.patchStatuses.shift();
      if (status) return send(res, status, { error: "patch failed" });

      const issue = issues.get(issueMatch[1]);
      if (body?.status) issue.status = body.status;
      if (body?.comment) issue.lastComment = body.comment;
      return send(res, 200, issue);
    }

    if (req.method === "POST" && url.pathname.endsWith("/comments")) {
      return send(res, 201, { id: "comment-1" });
    }

    return send(res, 404, { error: "not_found" });
  });

  return { server, calls, issues, comments, control };
}

function createFakeBridge() {
  const calls = [];
  const tasks = new Map();
  let seq = 0;

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);

    const text = Buffer.concat(chunks).toString("utf8");
    const body = text ? JSON.parse(text) : null;
    const url = new URL(req.url, "http://127.0.0.1");

    calls.push({ method: req.method, path: url.pathname, query: url.search, headers: req.headers, body });

    if (req.method === "POST" && url.pathname === "/tasks") {
      const taskId = `task_${++seq}`;
      const task = { taskId, status: "accepted", settled: false, result: null, waiters: [], waitCalls: 0 };
      tasks.set(taskId, task);
      return send(res, 202, { taskId, status: "queued", eventId: `evt_${seq}`, resultReceipt: `receipt-secret-${seq}` });
    }

    const resultMatch = /^\/tasks\/([^/]+)\/result$/.exec(url.pathname);
    if (req.method === "GET" && resultMatch) {
      const task = tasks.get(decodeURIComponent(resultMatch[1]));
      if (!task) return send(res, 404, { error: "not found" });

      const waitMs = Number.parseInt(url.searchParams.get("waitMs") ?? "0", 10);
      task.waitCalls += 1;

      if (task.settled) {
        return send(res, 200, { taskId: task.taskId, status: task.status, settled: true, result: task.result });
      }

      if (!waitMs || waitMs <= 0) {
        return send(res, 200, { taskId: task.taskId, status: task.status, settled: false, result: null });
      }

      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        send(res, 200, { taskId: task.taskId, status: task.status, settled: false, result: null });
      }, waitMs);

      const waiter = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        send(res, 200, { taskId: task.taskId, status: task.status, settled: true, result: task.result });
      };

      task.waiters.push(waiter);
      req.on("close", () => clearTimeout(timer));
      return;
    }

    return send(res, 404, { error: "not_found" });
  });

  return {
    server,
    calls,
    tasks,
    complete(taskId, status, payload) {
      const task = tasks.get(taskId);
      task.status = status;
      task.settled = true;
      task.result = { status, ...payload };

      for (const waiter of task.waiters.splice(0)) waiter();
    }
  };
}

function startServer(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections?.();
  });
}

const MAPPING = {
  agentId: "agent-1",
  companyId: "company-1",
  projectId: "project-1",
  targetSession: "ses_paperclip",
  project: "C:\\work\\paperclip"
};

function webhook(adapter, body, token = WEBHOOK_TOKEN) {
  return rawRequest(`${adapter.url}/paperclip/heartbeat`, {
    method: "POST",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    body
  });
}

function assignedBody(overrides = {}) {
  return {
    runId: "run-1",
    agentId: "agent-1",
    context: { issueId: "issue-1", wakeReason: "issue_assigned" },
    ...overrides
  };
}

test("paperclip adapter defaults to loopback port and rejects non-loopback host", () => {
  assert.equal(DEFAULT_PORT, 47822);
  assert.throws(() => createTestAdapter({ host: "0.0.0.0", logger: silentLogger }), /loopback/);
});

test("webhook and /runs require authorization and /runs hides sensitive fields", async () => {
  const paperclip = createFakePaperclip();
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const noAuth = await webhook(adapter, assignedBody(), null);
    assert.equal(noAuth.status, 401);
    const wrong = await webhook(adapter, assignedBody(), "wrong");
    assert.equal(wrong.status, 401);

    const runsNoAuth = await rawRequest(`${adapter.url}/runs`);
    assert.equal(runsNoAuth.status, 401);
    const runsWrong = await rawRequest(`${adapter.url}/runs`, { headers: { Authorization: "Bearer wrong" } });
    assert.equal(runsWrong.status, 401);

    const responsePromise = webhook(adapter, assignedBody({
      connectionInstructions: { text: "SECRET-CONNECTION-INSTRUCTIONS" }
    }));
    await waitFor(() => bridge.tasks.size === 1);
    const [task] = [...bridge.tasks.values()];
    bridge.complete(task.taskId, "completed", { result: "ok" });
    const response = await responsePromise;
    assert.equal(response.status, 200);

    const runsAuth = await rawRequest(`${adapter.url}/runs`, { headers: { Authorization: `Bearer ${WEBHOOK_TOKEN}` } });
    assert.equal(runsAuth.status, 200);
    assert.equal(runsAuth.json.runs.length, 1);
    const serialized = JSON.stringify(runsAuth.json);
    assert.equal(serialized.includes("receipt-secret"), false);
    assert.equal(serialized.includes("SECRET-CONNECTION-INSTRUCTIONS"), false);
    assert.equal(serialized.includes("paperclip-secret"), false);
    assert.equal(serialized.includes("bridge-secret"), false);
    const single = await rawRequest(`${adapter.url}/runs/run-1`, { headers: { Authorization: `Bearer ${WEBHOOK_TOKEN}` } });
    assert.equal(single.status, 200);
    assert.equal(single.json.runId, "run-1");
    assert.equal(single.json.taskId, task.taskId);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("webhook stays open until result and writes one PATCH with status+comment; wait uses waitMs", async () => {
  const paperclip = createFakePaperclip();
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 30,
    retryDelayMs: 10,
    maxWaitMs: 5000
  });
  try {
    await adapter.listen(0);
    let settled = false;
    const responsePromise = webhook(adapter, assignedBody()).then((response) => {
      settled = true;
      return response;
    });
    await waitFor(() => bridge.tasks.size === 1);
    const [task] = [...bridge.tasks.values()];
    await waitFor(() => task.waitCalls >= 2);
    assert.equal(settled, false);
    assert.equal(paperclip.calls.filter((call) => call.method === "PATCH").length, 0);

    bridge.complete(task.taskId, "completed", { result: "Ð“Ð¾Ñ‚Ð¾Ð²Ð¾ Ð¸Ð· Paperclip" });
    const response = await responsePromise;
    assert.equal(response.status, 200);
    assert.equal(response.json.status, "completed");
    assert.equal(response.json.issueStatus, "done");

    const checkout = paperclip.calls.find((call) => call.method === "POST" && call.path === "/api/issues/issue-1/checkout");
    assert.ok(checkout);
    assert.equal(checkout.body.agentId, "agent-1");
    assert.equal(checkout.headers["x-paperclip-run-id"], "run-1");
    assert.equal(checkout.headers.authorization, "Bearer paperclip-secret");
    const patches = paperclip.calls.filter((call) => call.method === "PATCH" && call.path === "/api/issues/issue-1");
    assert.equal(patches.length, 1);
    assert.equal(patches[0].body.status, "done");
    assert.match(patches[0].body.comment, /Ð“Ð¾Ñ‚Ð¾Ð²Ð¾ Ð¸Ð· Paperclip/);
    assert.equal(paperclip.calls.filter((call) => call.method === "POST" && call.path.endsWith("/comments")).length, 0);
    assert.equal(paperclip.issues.get("issue-1").status, "done");
    assert.equal(bridge.calls.filter((call) => call.method === "POST" && call.path === "/tasks").length, 1);
    const waitCall = bridge.calls.find((call) => call.method === "GET" && call.path.includes("/result"));
    assert.match(waitCall.query, /waitMs=\d+/);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("human comment follow-up accepted; own comment ignored", async () => {
  const paperclip = createFakePaperclip();
  paperclip.comments.set("c-human", { id: "c-human", authorAgentId: null, authorType: "user", body: "Please continue" });
  paperclip.comments.set("c-own", { id: "c-own", authorAgentId: "agent-1", authorType: "agent", body: "my own comment" });
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const ownPromise = webhook(adapter, {
      runId: "run-own",
      agentId: "agent-1",
      context: { issueId: "issue-1", wakeReason: "issue_commented", wakeCommentId: "c-own" }
    });
    const own = await ownPromise;
    assert.equal(own.status, 200);
    assert.equal(own.json.ignored, true);
    assert.equal(paperclip.calls.filter((call) => call.path.endsWith("/checkout")).length, 0);
    assert.equal(bridge.tasks.size, 0);

    const humanPromise = webhook(adapter, {
      runId: "run-human",
      agentId: "agent-1",
      context: {
        issueId: "issue-1",
        wakeReason: "issue_comment",
        wakeCommentId: "c-human",
        wakeComment: { authorType: "user", authorAgentId: null, body: "Please continue" }
      }
    });
    await waitFor(() => bridge.tasks.size === 1);
    const [task] = [...bridge.tasks.values()];
    bridge.complete(task.taskId, "completed", { result: "follow-up done" });
    const human = await humanPromise;
    assert.equal(human.status, 200);
    assert.equal(human.json.status, "completed");
    const createdTask = bridge.calls.find((call) => call.method === "POST" && call.path === "/tasks").body;
    assert.match(createdTask.prompt, /Wake reason: issue_comment/);
    assert.match(createdTask.prompt, /Please continue/);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("foreign card, mapping mismatch and GET issue failure abort before checkout", async () => {
  const paperclip = createFakePaperclip();
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const foreign = await webhook(adapter, {
      runId: "run-foreign",
      agentId: "agent-1",
      context: { issueId: "issue-2", wakeReason: "issue_assigned" }
    });
    assert.equal(foreign.status, 403);
    assert.equal(paperclip.calls.filter((call) => call.path.endsWith("/checkout")).length, 0);
    assert.equal(paperclip.calls.filter((call) => call.method === "PATCH").length, 0);
    assert.equal(bridge.tasks.size, 0);

    paperclip.issues.get("issue-1").companyId = "other-company";
    const wrongCompany = await webhook(adapter, {
      runId: "run-company",
      agentId: "agent-1",
      context: { issueId: "issue-1", wakeReason: "issue_assigned" }
    });
    assert.equal(wrongCompany.status, 403);
    paperclip.issues.get("issue-1").companyId = "company-1";

    paperclip.issues.get("issue-1").projectId = "other-project";
    const wrongProject = await webhook(adapter, {
      runId: "run-project",
      agentId: "agent-1",
      context: { issueId: "issue-1", wakeReason: "issue_assigned" }
    });
    assert.equal(wrongProject.status, 403);
    paperclip.issues.get("issue-1").projectId = "project-1";

    const wrongAgent = await webhook(adapter, {
      runId: "run-agent",
      agentId: "agent-2",
      context: { issueId: "issue-1", wakeReason: "issue_assigned" }
    });
    assert.equal(wrongAgent.status, 403);
    assert.equal(bridge.tasks.size, 0);

    paperclip.control.getIssueStatus = 500;
    const getFail = await webhook(adapter, {
      runId: "run-getfail",
      agentId: "agent-1",
      context: { issueId: "issue-1", wakeReason: "issue_assigned" }
    });
    assert.equal(getFail.status, 502);
    assert.equal(paperclip.calls.filter((call) => call.path.endsWith("/checkout")).length, 0);
    assert.equal(paperclip.calls.filter((call) => call.method === "PATCH").length, 0);
    assert.equal(bridge.tasks.size, 0);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("checkout conflict does not create task or modify the card", async () => {
  const paperclip = createFakePaperclip();
  paperclip.control.checkoutConflict = true;
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const response = await webhook(adapter, assignedBody());
    assert.equal(response.status, 409);
    assert.equal(bridge.tasks.size, 0);
    assert.equal(paperclip.calls.filter((call) => call.method === "PATCH").length, 0);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("failed task is reflected as blocked; duplicate webhook shares promise", async () => {
  const paperclip = createFakePaperclip();
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 25,
    retryDelayMs: 5,
    maxWaitMs: 5000
  });
  try {
    await adapter.listen(0);
    const firstPromise = webhook(adapter, assignedBody());
    await waitFor(() => bridge.tasks.size === 1);
    const secondPromise = webhook(adapter, assignedBody());
    await sleep(50);
    assert.equal(bridge.tasks.size, 1);
    const [task] = [...bridge.tasks.values()];
    bridge.complete(task.taskId, "failed", { error: "Ð½Ðµ ÑƒÐ´Ð°Ð»Ð¾ÑÑŒ Ð²Ñ‹Ð¿Ð¾Ð»Ð½Ð¸Ñ‚ÑŒ" });
    const [first, second] = await Promise.all([firstPromise, secondPromise]);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.equal(second.json.duplicate, true);
    const patches = paperclip.calls.filter((call) => call.method === "PATCH");
    assert.equal(patches.length, 1);
    assert.equal(patches[0].body.status, "blocked");
    assert.match(patches[0].body.comment, /Ð½Ðµ ÑƒÐ´Ð°Ð»Ð¾ÑÑŒ Ð²Ñ‹Ð¿Ð¾Ð»Ð½Ð¸Ñ‚ÑŒ/);
    assert.equal(bridge.calls.filter((call) => call.method === "POST" && call.path === "/tasks").length, 1);

    const repeat = await webhook(adapter, assignedBody());
    assert.equal(repeat.status, 200);
    assert.equal(repeat.json.duplicate, true);
    assert.equal(bridge.calls.filter((call) => call.method === "POST" && call.path === "/tasks").length, 1);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("writeback failure returns non-2xx and retry completes without duplicate task", async () => {
  const paperclip = createFakePaperclip();
  paperclip.control.patchStatuses.push(500);
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const firstPromise = webhook(adapter, assignedBody());
    await waitFor(() => bridge.tasks.size === 1);
    const [task] = [...bridge.tasks.values()];
    bridge.complete(task.taskId, "completed", { result: "done" });
    const first = await firstPromise;
    assert.equal(first.status, 502);
    assert.equal(adapter.runs.get("run-1:issue-1").status, "writeback_failed");
    assert.equal(adapter.runs.get("run-1:issue-1").paperclipNotified, false);

    const retry = await webhook(adapter, assignedBody());
    assert.equal(retry.status, 200);
    assert.equal(retry.json.status, "completed");
    assert.equal(bridge.calls.filter((call) => call.method === "POST" && call.path === "/tasks").length, 1);
    const patches = paperclip.calls.filter((call) => call.method === "PATCH");
    assert.equal(patches.length, 2);
    assert.equal(paperclip.issues.get("issue-1").status, "done");
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("adapter timeout returns 504, restart resumes persisted task without duplicate or secrets", async () => {
  const paperclip = createFakePaperclip();
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const dataDir = createTempDir();
  let adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    dataDir,
    resultWaitMs: 15,
    retryDelayMs: 5,
    maxWaitMs: 60
  });
  let second;
  try {
    await adapter.listen(0);
    const body = {
      runId: "run-restart",
      agentId: "agent-1",
      context: { issueId: "issue-1", wakeReason: "issue_assigned" },
      connectionInstructions: { text: "SECRET-CONNECTION-INSTRUCTIONS" }
    };
    const first = await webhook(adapter, body);
    assert.equal(first.status, 504);
    assert.equal(first.json.timedOut, true);
    assert.equal(bridge.tasks.size, 1);
    const [task] = [...bridge.tasks.values()];
    const persisted = readFileSync(path.join(dataDir, "paperclip-runs.jsonl"), "utf8");
    assert.match(persisted, /run-restart/);
    assert.equal(persisted.includes("receipt-secret"), false);
    assert.equal(persisted.includes("SECRET-CONNECTION-INSTRUCTIONS"), false);
    assert.equal(persisted.includes("resultReceipt"), false);
    assert.equal(persisted.includes("paperclip-secret"), false);
    assert.equal(persisted.includes("bridge-secret"), false);
    await adapter.close();

    second = createTestAdapter({
      port: 0,
      logger: silentLogger,
      webhookToken: WEBHOOK_TOKEN,
      paperclipApiUrl: paperclipUrl,
      paperclipApiKey: "paperclip-secret",
      bridgeUrl,
      bridgeToken: "bridge-secret",
      mapping: MAPPING,
      dataDir,
      resultWaitMs: 15,
      retryDelayMs: 5,
      maxWaitMs: 2000
    });
    await second.listen(0);
    const retryPromise = webhook(second, body);
    await waitFor(() => bridge.tasks.size === 1);
    await sleep(40);
    bridge.complete(task.taskId, "completed", { result: "Ð¿Ð¾ÑÐ»Ðµ Ñ€ÐµÑÑ‚Ð°Ñ€Ñ‚Ð°" });
    const retry = await retryPromise;
    assert.equal(retry.status, 200);
    assert.equal(retry.json.status, "completed");
    assert.equal(bridge.calls.filter((call) => call.method === "POST" && call.path === "/tasks").length, 1);
    const patches = paperclip.calls.filter((call) => call.method === "PATCH");
    assert.equal(patches.length, 1);
    assert.equal(patches[0].body.status, "done");
  } finally {
    await adapter.close();
    if (second) await second.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
    removeDir(dataDir);
  }
});

test("HEAD /paperclip/heartbeat returns 204 without auth and does not start a run", async () => {
  const paperclip = createFakePaperclip();
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING
  });
  try {
    await adapter.listen(0);
    const response = await rawRequest(`${adapter.url}/paperclip/heartbeat`, { method: "HEAD", auth: false });
    assert.equal(response.status, 204);
    assert.equal(response.text, "");
    assert.equal(adapter.runs.size, 0);
    assert.equal(bridge.tasks.size, 0);
    assert.equal(paperclip.calls.length, 0);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("connectionInstructions are excluded from the bridge prompt", async () => {
  const paperclip = createFakePaperclip();
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const responsePromise = webhook(adapter, assignedBody({
      connectionInstructions: { text: "SECRET-ACCESS-TOKEN-INSIDE-INSTRUCTIONS" },
      context: {
        issueId: "issue-1",
        wakeReason: "issue_assigned",
        wakeComment: { authorType: "user", body: "Human comment body" }
      }
    }));
    await waitFor(() => bridge.tasks.size === 1);
    const createdTask = bridge.calls.find((call) => call.method === "POST" && call.path === "/tasks").body;
    assert.equal(createdTask.prompt.includes("SECRET-ACCESS-TOKEN-INSIDE-INSTRUCTIONS"), false);
    assert.match(createdTask.prompt, /Title: First paperclip issue/);
    assert.match(createdTask.prompt, /Do the work/);
    assert.match(createdTask.prompt, /Human comment body/);
    const [task] = [...bridge.tasks.values()];
    bridge.complete(task.taskId, "completed", { result: "ok" });
    const response = await responsePromise;
    assert.equal(response.status, 200);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("final PATCH re-checks ownership and refuses to overwrite a foreign or closed card", async () => {
  const paperclip = createFakePaperclip();
  const bridge = createFakeBridge();
  const paperclipUrl = await startServer(paperclip.server);
  const bridgeUrl = await startServer(bridge.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const responsePromise = webhook(adapter, assignedBody());
    await waitFor(() => bridge.tasks.size === 1);
    const [task] = [...bridge.tasks.values()];
    paperclip.issues.get("issue-1").assigneeAgentId = "agent-foreign";
    bridge.complete(task.taskId, "completed", { result: "done" });
    const response = await responsePromise;
    assert.equal(response.status, 409);
    assert.equal(paperclip.calls.filter((call) => call.method === "PATCH").length, 0);
    assert.equal(adapter.runs.get("run-1:issue-1").status, "ownership_conflict");

    paperclip.issues.get("issue-1").assigneeAgentId = "agent-1";
    paperclip.issues.get("issue-1").status = "cancelled";
    const closedRun = await webhook(adapter, {
      runId: "run-closed",
      agentId: "agent-1",
      context: { issueId: "issue-1", wakeReason: "issue_assigned" }
    });
    assert.equal(closedRun.status, 409);
    assert.equal(paperclip.calls.filter((call) => call.method === "PATCH").length, 0);
    assert.equal(paperclip.calls.filter((call) => call.path === "/api/issues/issue-1/checkout").length, 1);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});

test("retry after applied PATCH detects runId marker and does not rewrite", async () => {
  const paperclip = createFakePaperclip();
  paperclip.issues.get("issue-1").status = "done";
  paperclip.calls.length = 0;
  paperclip.issues.get("issue-1").comments = [
    { id: "c-1", body: "MultiTool result (completed):\nÐ“Ð¾Ñ‚Ð¾Ð²Ð¾\n\nbridge task: task_1\npaperclip run: marker-run" }
  ];
  const bridge = createFakeBridge();
  const bridgeUrl = await startServer(bridge.server);
  const paperclipUrl = await startServer(paperclip.server);
  const adapter = createTestAdapter({
    port: 0,
    logger: silentLogger,
    webhookToken: WEBHOOK_TOKEN,
    paperclipApiUrl: paperclipUrl,
    paperclipApiKey: "paperclip-secret",
    bridgeUrl,
    bridgeToken: "bridge-secret",
    mapping: MAPPING,
    resultWaitMs: 20,
    retryDelayMs: 5
  });
  try {
    await adapter.listen(0);
    const response = await webhook(adapter, {
      runId: "marker-run",
      agentId: "agent-1",
      context: { issueId: "issue-1", wakeReason: "issue_assigned" }
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.duplicate, true);
    assert.equal(paperclip.calls.filter((call) => call.method === "PATCH").length, 0);
    assert.equal(paperclip.calls.filter((call) => call.path.endsWith("/checkout")).length, 0);
    assert.equal(bridge.tasks.size, 0);
  } finally {
    await adapter.close();
    await closeServer(paperclip.server);
    await closeServer(bridge.server);
  }
});
