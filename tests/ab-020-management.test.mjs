import test from "node:test";
import assert from "node:assert/strict";
import { createCodexAdapter } from "../src/adapter/codex-adapter.mjs";
import { registerRoute, loadRoutes } from "../src/shared/routes.mjs";
import { TEST_TOKEN, createManagementHarness, createTempDir, removeDir, rawRequest, silentLogger, waitFor } from "./helpers.mjs";
import { createEventService } from "../src/service/event-service.mjs";

const THREAD = "11111111-2222-4333-8444-555555555555";
const PROJECT = "C:/tmp/proj-a";
const OTHER_PROJECT = "C:/tmp/proj-b";

function treeSession(id, { title = "chat " + id, status = "idle", waiting = null, updatedAt = 1700000000000, currentRun = false, requestID = null, parentID = null, latestUser = null } = {}) {
  return { id, title, project: PROJECT, parentID, updatedAt, archivedAt: null, latestUser, waiting, currentRun, status, requestID };
}

function verifiedStopResult({ remaining = [], sessions = [treeSession("ses_a", { currentRun: true })] } = {}) {
  return { complete: true, remaining, sessions: sessions.map(s => ({ ...s })), finished: [], stopped: [], errors: [] };
}

function addTaskRoute(stateDir, project, sessions) {
  for (const session of sessions) {
    registerRoute({ project, session, codexThread: THREAD }, { stateDir, add: true });
  }
}

function makeTask(id, { targetSession = "ses_a", status = "accepted", dispatched = true, messageID = "msg_1", wakeDeliveryStatus = "delivered", blocks = null, result = null, cancellation = null, project = PROJECT, createdAt = "2026-12-28T00:00:00.000Z" } = {}) {
  const task = {
    id, status, targetSession, project, createdAt, updatedAt: createdAt,
    dispatched, messageID, wakeDeliveryStatus, codexThread: THREAD, result: result ?? null, cancellation: cancellation ?? null
  };
  if (blocks) task.blocks = blocks;
  return task;
}

// --- Scenario 4: concurrent completion during cancel_task ---

test("cancel_task: concurrent completion wins over the stop attempt, summary reflects the terminal task", async () => {
  const harness = createManagementHarness();
  const { management, tasks, sent, notifyCalls } = harness;
  try {
    const project = harness.stateDir && PROJECT;
    addTaskRoute(harness.stateDir, project, ["ses_a"]);
    harness.addPlugin(project);

    const task = makeTask("task_1", { project });
    tasks.set(task.id, task);

    const pending = management.execute({ operation: "cancel_task", task_id: task.id, project });
    assert.ok(sent.length >= 1, "the stop rpc is dispatched");
    // Simulate the task completing while cancel_task is in flight.
    task.result = { status: "completed", result: "done", recordedAt: new Date().toISOString() };
    task.status = "completed";

    harness.respondClaimed(sent[0], verifiedStopResult());
    const summary = await pending;

    assert.equal(summary.task_id, "task_1");
    assert.equal(summary.status, "completed", "terminal task wins the race");
    assert.notEqual(summary.status, "cancelled");
    assert.notEqual(summary.status, "cancelling");
    // The concurrent terminal task does not fire duplicate settle calls.
    assert.equal(harness.settleCalls.length, 0);
  } finally {
    harness.cleanup();
  }
});

// --- Scenarios 6 + 7: idempotent cancel, unverified stop ---

test("cancel_task: queued undispatched task cancels immediately without any rpc", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_q", { status: "queued", dispatched: false });
    harness.tasks.set(task.id, task);

    const summary = await harness.management.execute({ operation: "cancel_task", task_id: task.id, project: PROJECT });

    assert.equal(summary.status, "cancelled");
    assert.equal(summary.cancellation.queued, true);
    assert.equal(harness.sent.length, 0, "no plugin rpc is dispatched for a queued task");
    assert.equal(harness.settleCalls.length, 1);
    assert.deepEqual(harness.appendCalls.at(-1).status, "cancelled");
  } finally {
    harness.cleanup();
  }
});

test("cancel_task: duplicate call for an already cancelled task is a no-op", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_dup", { status: "cancelled", cancellation: { queued: true, stopped: [], remaining: [] } });
    harness.tasks.set(task.id, task);

    const summary = await harness.management.execute({ operation: "cancel_task", task_id: task.id, project: PROJECT });

    assert.equal(summary.status, "cancelled");
    assert.equal(summary.duplicate, true);
    assert.deepEqual(summary.cancellation, { queued: true, stopped: [], remaining: [] });
    assert.equal(harness.sent.length, 0, "duplicate call must not dispatch a plugin rpc");
  } finally {
    harness.cleanup();
  }
});

test("cancel_task: verified stop finishes the task and settles it", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_ok");
    harness.tasks.set(task.id, task);

    const pending = harness.management.execute({ operation: "cancel_task", task_id: task.id, project: PROJECT });
    harness.respondClaimed(harness.sent[0], verifiedStopResult());
    const summary = await pending;

    assert.equal(summary.status, "cancelled");
    assert.ok(summary.cancellation, "cancellation record is saved");
    assert.equal(harness.settleCalls.length, 1, "waiting clients are settled exactly once");
    assert.equal(harness.appendCalls.at(-1).status, "cancelled");
  } finally {
    harness.cleanup();
  }
});

test("cancel_task: remaining sessions keep the task cancelling, with a reason, not cancelled", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_partial");
    harness.tasks.set(task.id, task);

    const pending = harness.management.execute({ operation: "cancel_task", task_id: task.id, project: PROJECT });
    const unverified = {
      complete: true,
      remaining: ["ses_child"],
      sessions: [
        treeSession("ses_a", { currentRun: true }),
        treeSession("ses_child", { title: "child", status: "busy", currentRun: false, parentID: "ses_a" })
      ],
      finished: ["ses_child"], stopped: [], errors: []
    };
    harness.respondClaimed(harness.sent[0], unverified);
    const summary = await pending;

    assert.equal(summary.status, "cancelling", "an unverified stop must not mark the task cancelled");
    assert.equal(summary.cancellation.reason, "Team stop unverified. Inspect get_task_team and retry cancel_task.");
    assert.equal(summary.cancellation.remaining.length, 1);
    assert.equal(harness.settleCalls.length, 0, "unverified cancellation must not settle waiters");
  } finally {
    harness.cleanup();
  }
});

test("cancel_task: an errored stop keeps the task cancelling with the error reason", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_err");
    harness.tasks.set(task.id, task);

    const pending = harness.management.execute({ operation: "cancel_task", task_id: task.id, project: PROJECT });
    harness.management.respond(harness.sent[0].id, harness.sent[0].deliveryToken, { claim: true });
    harness.management.respond(harness.sent[0].id, harness.sent[0].deliveryToken, { error: "stop aborted by harness" });
    const summary = await pending;

    assert.equal(summary.status, "cancelling");
    assert.match(summary.cancellation.reason, /stop aborted by harness/);
    assert.equal(harness.settleCalls.length, 0);
  } finally {
    harness.cleanup();
  }
});

test("cancel_task: delivery unverified and overlapping runs are both refused honestly", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);

    const unverified = makeTask("task_unverified", { wakeDeliveryStatus: "failed" });
    harness.tasks.set(unverified.id, unverified);
    const summaryUnverified = await harness.management.execute({ operation: "cancel_task", task_id: unverified.id, project: PROJECT });
    assert.match(summaryUnverified.cancellation.reason, /Delivery or run unverified/);
    assert.equal(summaryUnverified.status, "cancelling");
    assert.equal(harness.sent.length, 0, "no plugin rpc when delivery is unverified");

    const overlapping = makeTask("task_overlap");
    const other = makeTask("task_overlap_other");
    harness.tasks.set(overlapping.id, overlapping);
    harness.tasks.set(other.id, other);
    const summaryOverlap = await harness.management.execute({ operation: "cancel_task", task_id: overlapping.id, project: PROJECT });
    assert.match(summaryOverlap.cancellation.reason, /Overlapping runs/);
    assert.equal(summaryOverlap.status, "cancelling");
  } finally {
    harness.cleanup();
  }
});

// --- Scenario 5: plugin disconnect, timeout guard, wrong token ---

test("management: wrong delivery token is rejected", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const pending = harness.management.execute({ operation: "get_session", session_id: "ses_a", project: PROJECT }).then(
      () => "resolved",
      (error) => error
    );
    assert.equal(harness.sent.length, 1, "the get rpc is dispatched");
    assert.throws(
      () => harness.management.respond(harness.sent[0].id, "wrong-token", { claim: true }),
      /Invalid or expired request/
    );
    await harness.management.disconnect();
  } finally {
    harness.cleanup();
  }
});

test("management: a plugin disconnect while a request is in flight rejects cleanly", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const pending = harness.management.execute({ operation: "get_session", session_id: "ses_a", project: PROJECT });
    assert.equal(harness.sent.length, 1);
    harness.management.disconnect();
    await assert.rejects(pending, /Plugin disconnected/);
  } finally {
    harness.cleanup();
  }
});

test("management: handshake validation rejects claims and body-less responses after claim", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const pending = harness.management.execute({ operation: "get_session", session_id: "ses_a", project: PROJECT }).then(
      () => "resolved",
      (error) => error
    );
    assert.equal(harness.sent.length, 1);
    harness.management.respond(harness.sent[0].id, harness.sent[0].deliveryToken, { claim: true });
    assert.throws(
      () => harness.management.respond(harness.sent[0].id, harness.sent[0].deliveryToken, { claim: true }),
      /Invalid management response/
    );
    assert.throws(
      () => harness.management.respond(harness.sent[0].id, harness.sent[0].deliveryToken, {}),
      /Invalid management response/
    );
    await harness.management.disconnect();
  } finally {
    harness.cleanup();
  }
});

// --- Scenario 8: archive / restore gating ---

test("archive_session: active Bridge task on the session is refused", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    harness.tasks.set("task_active", makeTask("task_active"));
    await assert.rejects(
      harness.management.execute({ operation: "archive_session", session_id: "ses_a", project: PROJECT }),
      /Active Bridge task/
    );
    assert.equal(harness.sent.length, 0, "no plugin rpc is dispatched");
  } finally {
    harness.cleanup();
  }
});

test("archive_session and restore_session: confirmations come from the snapshot result", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);

    const archived = treeSession("ses_a", { updatedAt: 1700000000000 });
    archived.archivedAt = 1700000000500;
    const pending = harness.management.execute({ operation: "archive_session", session_id: "ses_a", project: PROJECT });
    harness.respondClaimed(harness.sent[0], { sessions: [archived], complete: true, workers: 0, tokens: null, elapsedMs: null });
    const archiveResult = await pending;
    assert.equal(archiveResult.sessions[0].archivedAt, 1700000000500);
    assert.ok(harness.sent[0].request.op === "archive", "archive dispatches the archive op");

    const restored = treeSession("ses_a", { updatedAt: 1700000100000 });
    restored.archivedAt = null;
    const pending2 = harness.management.execute({ operation: "restore_session", session_id: "ses_a", project: PROJECT });
    harness.respondClaimed(harness.sent[1], { sessions: [restored], complete: true, workers: 0, tokens: null, elapsedMs: null });
    const restoreResult = await pending2;
    assert.equal(restoreResult.sessions[0].archivedAt, null);
    assert.ok(harness.sent[1].request.op === "restore", "restore dispatches the restore op");
  } finally {
    harness.cleanup();
  }
});

// --- Scenario 9 + 10: preview_delete / confirm_delete / tree changed ---

test("preview_delete: yields a tokenized preview, confirm_delete: refuses without fresh confirmation", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);

    const pending = harness.management.execute({ operation: "preview_delete", ids: ["ses_a"], project: PROJECT });
    const tree = { complete: true, sessions: [treeSession("ses_a")], workers: 0, tokens: null, elapsedMs: null };
    harness.respondClaimed(harness.sent[0], tree);
    const preview = await pending;
    assert.ok(preview.token, "preview issues a token");
    assert.deepEqual(preview.ids, ["ses_a"]);
    assert.match(preview.instruction, /Перед каждым удалением/);
    assert.equal(preview.project, PROJECT.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase());

    // Confirm without explicit user confirmation must fail.
    await assert.rejects(
      harness.management.execute({ operation: "confirm_delete", ids: ["ses_a"], project: PROJECT, token: preview.token }),
      /Fresh preview and explicit user confirmation required/
    );
    // Confirm with confirmed=true but a bogus token must fail.
    await assert.rejects(
      harness.management.execute({ operation: "confirm_delete", ids: ["ses_a"], project: PROJECT, token: "bogus", confirmed: true }),
      /Fresh preview and explicit user confirmation required/
    );
  } finally {
    harness.cleanup();
  }
});

test("confirm_delete: happy path deletes the tree and removes only the deleted session's route", async () => {
  const harness = createManagementHarness();
  try {
    const child = treeSession("ses_child", { parentID: "ses_a", title: "child chat" });
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a", "ses_b"]);
    harness.addPlugin(PROJECT);

    // Preview the tree with a child session.
    const pendingPreview = harness.management.execute({ operation: "preview_delete", ids: ["ses_a"], project: PROJECT });
    harness.respondClaimed(harness.sent[0], { complete: true, sessions: [treeSession("ses_a"), child], workers: 1, tokens: null, elapsedMs: null });
    const preview = await pendingPreview;

    // Confirm: first the re-inspection rpc, then the delete rpc.
    const pendingConfirm = harness.management.execute({ operation: "confirm_delete", ids: ["ses_a"], project: PROJECT, token: preview.token, confirmed: true });
    harness.respondClaimed(harness.sent[1], { complete: true, sessions: [treeSession("ses_a"), child], workers: 1, tokens: null, elapsedMs: null });
    await waitFor(() => harness.sent.length >= 3);
    const deleted = ["ses_a", "ses_child"];
    harness.respondClaimed(harness.sent[2], { deleted, remaining: [] });
    const result = await pendingConfirm;

    assert.deepEqual(result.deleted, ["ses_a", "ses_child"]);
    assert.deepEqual(result.remaining, []);

    const routes = loadRoutes({ stateDir: harness.stateDir }).routes;
    assert.equal(routes.filter(r => r.session === "ses_a").length, 0, "the deleted session's route is removed");
    assert.equal(routes.filter(r => r.session === "ses_child").length, 0);
    assert.equal(routes.filter(r => r.session === "ses_b").length, 1, "the other session's route is preserved");
    assert.equal(routes.filter(r => r.project === PROJECT.toLowerCase()).length, 1, "the project registry is preserved");
  } finally {
    harness.cleanup();
  }
});

test("confirm_delete: partial deletion keeps the undeleted session in remaining and preserves routes", async () => {
  const harness = createManagementHarness();
  try {
    const child = treeSession("ses_child", { parentID: "ses_a", title: "child chat" });
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a", "ses_b"]);
    harness.addPlugin(PROJECT);

    const pendingPreview = harness.management.execute({ operation: "preview_delete", ids: ["ses_a"], project: PROJECT });
    harness.respondClaimed(harness.sent[0], { complete: true, sessions: [treeSession("ses_a"), child], workers: 1, tokens: null, elapsedMs: null });
    const preview = await pendingPreview;

    const pendingConfirm = harness.management.execute({ operation: "confirm_delete", ids: ["ses_a"], project: PROJECT, token: preview.token, confirmed: true });
    harness.respondClaimed(harness.sent[1], { complete: true, sessions: [treeSession("ses_a"), child], workers: 1, tokens: null, elapsedMs: null });
    await waitFor(() => harness.sent.length >= 3);
    // Only ses_a was confirmed deleted; ses_child could not be deleted.
    harness.respondClaimed(harness.sent[2], { deleted: ["ses_a"], remaining: ["ses_child"] });
    const result = await pendingConfirm;

    assert.deepEqual(result.deleted, ["ses_a"]);
    assert.deepEqual(result.remaining, ["ses_child"]);

    const routes = loadRoutes({ stateDir: harness.stateDir }).routes;
    assert.equal(routes.filter(r => r.session === "ses_a").length, 0, "the deleted session's route is removed");
    assert.equal(routes.filter(r => r.session === "ses_b").length, 1, "another session's route is preserved");
    assert.equal(routes.filter(r => r.project === PROJECT.toLowerCase()).length, 1, "the project registry is preserved");
  } finally {
    harness.cleanup();
  }
});

test("confirm_delete: tree changed between preview and confirm is refused and re-preview is required", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);

    const pendingPreview = harness.management.execute({ operation: "preview_delete", ids: ["ses_a"], project: PROJECT });
    harness.respondClaimed(harness.sent[0], { complete: true, sessions: [treeSession("ses_a", { updatedAt: 1700000000000 })], workers: 0, tokens: null, elapsedMs: null });
    const preview = await pendingPreview;

    // The tree changes between preview and confirm (updatedAt bumped).
    const pendingConfirm = harness.management.execute({ operation: "confirm_delete", ids: ["ses_a"], project: PROJECT, token: preview.token, confirmed: true });
    harness.respondClaimed(harness.sent[1], { complete: true, sessions: [treeSession("ses_a", { updatedAt: 1700000001000 })], workers: 0, tokens: null, elapsedMs: null });
    await assert.rejects(pendingConfirm, /Tree changed. Preview and confirm again/);

    // The token was consumed; re-previewing must issue a fresh one.
    const pendingPreview2 = harness.management.execute({ operation: "preview_delete", ids: ["ses_a"], project: PROJECT });
    harness.respondClaimed(harness.sent[2], { complete: true, sessions: [treeSession("ses_a", { updatedAt: 1700000001000 })], workers: 0, tokens: null, elapsedMs: null });
    const preview2 = await pendingPreview2;
    assert.ok(preview2.token);
    assert.notEqual(preview2.token, preview.token);
  } finally {
    harness.cleanup();
  }
});

test("confirm_delete: repeated confirmation with an already-consumed token is refused", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a", "ses_b"]);
    harness.addPlugin(PROJECT);

    const pendingPreview = harness.management.execute({ operation: "preview_delete", ids: ["ses_a"], project: PROJECT });
    harness.respondClaimed(harness.sent[0], { complete: true, sessions: [treeSession("ses_a")], workers: 0, tokens: null, elapsedMs: null });
    const preview = await pendingPreview;

    const pendingConfirm = harness.management.execute({ operation: "confirm_delete", ids: ["ses_a"], project: PROJECT, token: preview.token, confirmed: true });
    harness.respondClaimed(harness.sent[1], { complete: true, sessions: [treeSession("ses_a")], workers: 0, tokens: null, elapsedMs: null });
    await waitFor(() => harness.sent.length >= 3);
    harness.respondClaimed(harness.sent[2], { deleted: ["ses_a"], remaining: [] });
    await pendingConfirm;

    await assert.rejects(
      harness.management.execute({ operation: "confirm_delete", ids: ["ses_a"], project: PROJECT, token: preview.token, confirmed: true }),
      /Fresh preview and explicit user confirmation required/
    );
  } finally {
    harness.cleanup();
  }
});

// --- Scenario 12: two chats in one project and separate project registration ---

test("two chats in one project: separate sessions and separate tasks", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a", "ses_b"]);
    harness.addPlugin(PROJECT);
    const taskA = makeTask("task_1", { targetSession: "ses_a", messageID: "msg_a" });
    const taskB = makeTask("task_2", { targetSession: "ses_b", messageID: "msg_b" });
    harness.tasks.set(taskA.id, taskA);
    harness.tasks.set(taskB.id, taskB);

    // get_task_team targets only the task's session chain.
    const pending = harness.management.execute({ operation: "get_task_team", task_id: taskA.id, project: PROJECT });
    assert.deepEqual(harness.sent[0].request.ids, ["ses_a"]);
    harness.respondClaimed(harness.sent[0], {
      complete: true, sessions: [treeSession("ses_a", { currentRun: true })], workers: 0, tokens: null, elapsedMs: null
    });
    const result = await pending;
    assert.equal(result.task_id, "task_1");
    assert.equal(result.runVerified, true);
    assert.deepEqual(result.sessions.map(s => s.id), ["ses_a"]);

    // list_sessions reports the project-wide tree.
    const pendingList = harness.management.execute({ operation: "list_sessions", project: PROJECT });
    assert.deepEqual(harness.sent[1].request.ids, []);
    harness.respondClaimed(harness.sent[1], {
      complete: true,
      sessions: [treeSession("ses_a", { currentRun: true }), treeSession("ses_b", { title: "second chat" })],
      workers: 0, tokens: null, elapsedMs: null
    });
    const listed = await pendingList;
    assert.deepEqual(listed.sessions.map(s => s.id), ["ses_a", "ses_b"]);
    assert.equal(listed.sessions[1].title, "second chat");
  } finally {
    harness.cleanup();
  }
});

test("project registration is enforced per project", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    harness.addPlugin(OTHER_PROJECT);
    const task = makeTask("task_1", { project: PROJECT });
    harness.tasks.set(task.id, task);

    await assert.rejects(
      harness.management.execute({ operation: "list_sessions", project: OTHER_PROJECT }),
      /Project is not registered/
    );
    await assert.rejects(
      harness.management.execute({ operation: "get_task_team", task_id: task.id, project: OTHER_PROJECT }),
      /Project is not registered/
    );
    assert.equal(harness.sent.length, 0, "no plugin rpc is dispatched for an unregistered project");
  } finally {
    harness.cleanup();
  }
});

// --- Scenario 14: reconcile, no duplicates after restart ---

test("reconcile: skips finished or terminal tasks without any rpc", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);

    const done = makeTask("task_done", { result: { status: "completed", result: "ok" }, status: "completed" });
    const cancelled = makeTask("task_cancelled", { status: "cancelled" });
    const noMessage = makeTask("task_nomsg", { messageID: null });
    harness.tasks.set(done.id, done);
    harness.tasks.set(cancelled.id, cancelled);
    harness.tasks.set(noMessage.id, noMessage);

    const report = await harness.management.reconcile(PROJECT);
    assert.equal(report.checked, 0);
    assert.equal(report.errors.length, 0);
    assert.equal(harness.sent.length, 0, "no plugin rpc is dispatched for terminal or messageless tasks");
  } finally {
    harness.cleanup();
  }
});

test("reconcile: a completed team finishes the cancelling task with a finished record", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_finishes", { status: "cancelling" });
    harness.tasks.set(task.id, task);

    const reconcile = harness.management.reconcile(PROJECT);
    harness.respondClaimed(harness.sent[0], {
      complete: true, sessions: [treeSession("ses_a", { currentRun: true })], workers: 0, tokens: null, elapsedMs: null
    });
    const report = await reconcile;

    assert.equal(report.checked, 1);
    assert.equal(report.errors.length, 0);
    assert.equal(task.status, "cancelled", "cancelling task with all sessions idle is finished");
    assert.equal(task.cancellation.remaining.length, 0);
    assert.equal(harness.settleCalls.length, 1);
    assert.equal(harness.appendCalls.at(-1).status, "cancelled");
  } finally {
    harness.cleanup();
  }
});

test("reconcile: blocks are not re-notified when unchanged, new requestID is notified once", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_blocks", { status: "accepted" });
    harness.tasks.set(task.id, task);

    const waiting = treeSession("ses_a", { currentRun: true, waiting: "permission", requestID: "sreq_1" });
    const reconcile = harness.management.reconcile(PROJECT);
    harness.respondClaimed(harness.sent[0], { complete: true, sessions: [waiting], workers: 0, tokens: null, elapsedMs: null });
    await reconcile;

    assert.equal(task.blocks.length, 1);
    assert.deepEqual(task.blocks[0], { id: "ses_a", waiting: "permission", requestID: "sreq_1" });
    assert.equal(harness.notifyCalls.length, 1, "the new block is notified once");

    // Re-run with an unchanged waiting state: no new notifications.
    const pending2 = harness.management.reconcile(PROJECT);
    harness.respondClaimed(harness.sent[1], { complete: true, sessions: [waiting], workers: 0, tokens: null, elapsedMs: null });
    await pending2;
    assert.equal(harness.notifyCalls.length, 1, "unchanged blocks must not be re-notified");

    // A new waiting request is notified only for the new requestID.
    const newer = treeSession("ses_a", { currentRun: true, waiting: "question", requestID: "sreq_2" });
    const pending3 = harness.management.reconcile(PROJECT);
    harness.respondClaimed(harness.sent[2], { complete: true, sessions: [newer], workers: 0, tokens: null, elapsedMs: null });
    await pending3;
    assert.equal(harness.notifyCalls.length, 2);
    assert.deepEqual(harness.notifyCalls[1].block, { id: "ses_a", waiting: "question", requestID: "sreq_2" });
  } finally {
    harness.cleanup();
  }
});

test("reconcile: a task filtered out by session signal is not notified", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_signal", { status: "accepted" });
    harness.tasks.set(task.id, task);

    const waiting = treeSession("ses_a", { currentRun: true, waiting: "permission", requestID: "sreq_1" });
    const reconcile = harness.management.reconcile(PROJECT, "ses_unrelated");
    harness.respondClaimed(harness.sent[0], { complete: true, sessions: [waiting], workers: 0, tokens: null, elapsedMs: null });
    await reconcile;

    assert.equal(harness.notifyCalls.length, 0, "session-signal must not notify for an unrelated session");
    assert.equal(task.blocks, undefined, "session-signal with no matching block must leave blocks untouched");
  } finally {
    harness.cleanup();
  }
});

test("reconcile: tasks whose run did not reappear are left alone", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_stale", { status: "accepted" });
    harness.tasks.set(task.id, task);

    const reconcile = harness.management.reconcile(PROJECT);
    harness.respondClaimed(harness.sent[0], { complete: true, sessions: [treeSession("ses_a", { currentRun: false })], workers: 0, tokens: null, elapsedMs: null });
    await reconcile;

    assert.equal(harness.notifyCalls.length, 0);
    assert.equal(task.blocks, undefined);
  } finally {
    harness.cleanup();
  }
});

// --- Scenario 13: no notifications when the service is disabled ---

test("codex adapter deliver is a no-op when disabled, returns null, and never duplicates", async () => {
  const adapter = createCodexAdapter({ enabled: false });
  const first = await adapter.deliver({ taskId: "task_1", result: "x" }, "result:task_1");
  assert.equal(first, null, "disabled adapter must not deliver");

  const enabled = createCodexAdapter({
    enabled: true,
    runner: { run: async () => ({ status: 0, stdout: "Queued message 01a29e09-06df-7f63-bbbf-a6c7d22ec6ad for thread 11111111-2222-4333-8444-555555555555.\n", stderr: "" }) },
    availability: () => ({ available: true, kind: "injected", reason: "runner_injected" }),
    codexTarget: THREAD
  });
  const key = "block:task_1:sreq_1";
  const record = await enabled.deliver({ taskId: "task_1", waiting: "permission" }, key);
  assert.ok(record, "enabled adapter delivers");
  const duplicate = await enabled.deliver({ taskId: "task_1", waiting: "permission" }, key);
  assert.equal(duplicate, null, "the same delivery key is not re-delivered");
});

// --- Scenario 5 (HTTP): endpoint wiring through a real service ---

test("HTTP /management: no plugin connected and unknown id both fail honestly", async () => {
  const dir = createTempDir("agent-bridge-mgmt-http-");
  const project = createTempDir("agent-bridge-proj-");
  const service = createEventService({ port: 0, dataDir: dir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  try {
    await service.listen(0);
    registerRoute({ project, session: "ses_a", codexThread: THREAD }, { stateDir: dir, add: true });

    const unknown = await rawRequest(`${service.url}/management`, {
      method: "POST",
      body: { operation: "list_sessions", project }
    });
    assert.equal(unknown.status, 409);
    assert.match(unknown.json.error, /No compatible plugin connected/);

    const noPlugin = await rawRequest(`${service.url}/management/nonexistent`, {
      method: "POST",
      headers: { "X-Delivery-Token": "wrong" },
      body: { claim: true }
    });
    assert.equal(noPlugin.status, 409);
    assert.match(noPlugin.json.error, /Invalid or expired request/);

    const unknownOperation = await rawRequest(`${service.url}/management`, {
      method: "POST",
      body: { operation: "delete_everything", project }
    });
    assert.equal(unknownOperation.status, 409);
    assert.match(unknownOperation.json.error, /Unknown management operation/);
  } finally {
    await service.close();
    removeDir(dir);
    removeDir(project);
  }
});
