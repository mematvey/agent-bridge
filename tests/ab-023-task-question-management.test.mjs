import test from "node:test";
import assert from "node:assert/strict";
import { sameDirectory } from "../src/shared/state.mjs";
import { registerRoute } from "../src/shared/routes.mjs";
import { createManagementHarness, waitFor } from "./helpers.mjs";

// Service-side tests for the new get_task_question/reply_task_question ops
// (management.mjs execute) against the contract shapes:
//   get:   { ok: true, project, task_id, session_id, request_id, waiting: "question", text, options }
//   reply: { ok: true, project, task_id, session_id, request_id, replied: true }
//          or { ok: true, project, task_id, session_id, request_id, replied: false, stale: true, reason: "question no longer current" }

const THREAD = "11111111-2222-4333-8444-555555555555";
const PROJECT = "C:/tmp/proj-a";
const OTHER_PROJECT = "C:/tmp/proj-b";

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

function pluginGetResult({ requestID = "sreq_q1", sessionID = "ses_a", text = "How should I proceed?", options = ["accept", "decline"] } = {}) {
  return { requestID, sessionID, text, options };
}

// --- Successful get / reply ---

test("get_task_question: returns the plugin-verified question for the task's session", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_get");
    harness.tasks.set(task.id, task);

    const pending = harness.management.execute({ operation: "get_task_question", task_id: task.id, project: PROJECT });
    await waitFor(() => harness.sent.length === 1);
    const event = harness.sent[0];
    assert.equal(event.request.op, "get_task_question");
    assert.deepEqual(event.request.ids, ["ses_a"]);
    assert.equal(event.request.run.messageID, "msg_1");
    assert.ok(Number.isFinite(event.request.run.startedAt));

    harness.respondClaimed(event, pluginGetResult());
    const result = await pending;

    assert.equal(result.ok, true);
    assert.ok(sameDirectory(result.project, PROJECT));
    assert.equal(result.task_id, "task_get");
    assert.equal(result.session_id, "ses_a");
    assert.equal(result.request_id, "sreq_q1");
    assert.equal(result.waiting, "question");
    assert.equal(result.text, "How should I proceed?");
    assert.deepEqual(result.options, ["accept", "decline"]);
  } finally {
    harness.cleanup();
  }
});

test("reply_task_question: replies and reports replied=true", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_reply");
    harness.tasks.set(task.id, task);

    const pending = harness.management.execute({
      operation: "reply_task_question",
      task_id: task.id,
      project: PROJECT,
      request_id: "sreq_q1",
      answers: [["accept", "decline"]]
    });
    // The service first inspects the current question, then posts the reply.
    await waitFor(() => harness.sent.length === 1);
    const getEvent = harness.sent[0];
    assert.equal(getEvent.request.op, "get_task_question");
    assert.deepEqual(getEvent.request.ids, ["ses_a"]);
    assert.equal(getEvent.request.run.messageID, "msg_1");

    harness.respondClaimed(getEvent, { requestID: "sreq_q1", sessionID: "ses_a", text: "How should I proceed?", options: ["accept", "decline"] });
    await waitFor(() => harness.sent.length === 2);
    const replyEvent = harness.sent[1];
    assert.equal(replyEvent.request.op, "reply_task_question");
    assert.deepEqual(replyEvent.request.ids, ["ses_a"]);
    assert.equal(replyEvent.request.run.messageID, "msg_1");
    assert.equal(replyEvent.request.requestID, "sreq_q1");
    assert.deepEqual(replyEvent.request.answers, [["accept", "decline"]]);

    harness.respondClaimed(replyEvent, { requestID: "sreq_q1", sessionID: "ses_a", replied: true });
    const result = await pending;

    assert.equal(result.ok, true);
    assert.ok(sameDirectory(result.project, PROJECT));
    assert.equal(result.task_id, "task_reply");
    assert.equal(result.session_id, "ses_a");
    assert.equal(result.request_id, "sreq_q1");
    assert.equal(result.replied, true);
    assert.equal(result.stale, undefined);
  } finally {
    harness.cleanup();
  }
});

// --- Refusals ---

test("get_task_question: refuses a task from another project", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const foreign = makeTask("task_foreign", { project: OTHER_PROJECT });
    harness.tasks.set(foreign.id, foreign);

    await assert.rejects(
      harness.management.execute({ operation: "get_task_question", task_id: foreign.id, project: PROJECT })
    );
    assert.equal(harness.sent.length, 0, "no plugin rpc for a foreign task");
  } finally {
    harness.cleanup();
  }
});

test("get_task_question: refuses a terminal task (result or cancelled)", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);

    const done = makeTask("task_done", { status: "completed", result: { status: "completed", result: "ok" } });
    const cancelled = makeTask("task_cancelled", { status: "cancelled" });
    harness.tasks.set(done.id, done);
    harness.tasks.set(cancelled.id, cancelled);

    await assert.rejects(harness.management.execute({ operation: "get_task_question", task_id: done.id, project: PROJECT }));
    await assert.rejects(harness.management.execute({ operation: "get_task_question", task_id: cancelled.id, project: PROJECT }));
    assert.equal(harness.sent.length, 0, "no plugin rpc for a terminal task");
  } finally {
    harness.cleanup();
  }
});

test("get_task_question: refuses an unknown task_id and a session_id mismatch", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_mismatch", { targetSession: "ses_a" });
    harness.tasks.set(task.id, task);

    await assert.rejects(
      harness.management.execute({ operation: "get_task_question", task_id: "task_nonexistent", project: PROJECT })
    );
    await assert.rejects(
      harness.management.execute({ operation: "get_task_question", task_id: task.id, session_id: "ses_b", project: PROJECT })
    );
    assert.equal(harness.sent.length, 0);
  } finally {
    harness.cleanup();
  }
});

test("get_task_question: refuses a task without a messageID (non-current run)", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const noRun = makeTask("task_norun", { messageID: null });
    harness.tasks.set(noRun.id, noRun);

    await assert.rejects(
      harness.management.execute({ operation: "get_task_question", task_id: noRun.id, project: PROJECT })
    );
    assert.equal(harness.sent.length, 0, "no plugin rpc for a non-current run");
  } finally {
    harness.cleanup();
  }
});

test("reply_task_question: refuses invalid answers before any plugin rpc", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const invalid = [
      "nope",
      [["ok"], "b"],
      Array.from({ length: 51 }, () => ["a"]),
      [[Array.from({ length: 201 }, () => "x")]],
      [["x".repeat(501)]]
    ];

    for (let index = 0; index < invalid.length; index += 1) {
      const task = makeTask(`task_invalid_${index}`);
      harness.tasks.set(task.id, task);
      await assert.rejects(
        harness.management.execute({
          operation: "reply_task_question",
          task_id: task.id,
          project: PROJECT,
          request_id: "sreq_q1",
          answers: invalid[index]
        }),
        /.*/,
        `invalid answers case ${index} must be refused`
      );
    }
    assert.equal(harness.sent.length, 0, "no plugin rpc may be dispatched for invalid answers");
  } finally {
    harness.cleanup();
  }
});

test("reply_task_question: a permission wait is never answered", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_permission");
    harness.tasks.set(task.id, task);

    const pending = harness.management.execute({
      operation: "reply_task_question",
      task_id: task.id,
      project: PROJECT,
      request_id: "sreq_q1",
      answers: [["accept"]]
    });
    await waitFor(() => harness.sent.length === 1);
    harness.respondClaimed(harness.sent[0], { requestID: "sreq_q1", sessionID: "ses_a", text: "Allow?", options: ["allow", "deny"], waiting: "permission" });

    await assert.rejects(pending, /permission/i);
    assert.equal(harness.sent.length, 1, "no reply rpc for a permission wait");
  } finally {
    harness.cleanup();
  }
});

test("reply_task_question: a plugin infrastructure failure propagates as refusal", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_err");
    harness.tasks.set(task.id, task);

    const pending = harness.management.execute({
      operation: "get_task_question",
      task_id: task.id,
      project: PROJECT
    });
    await waitFor(() => harness.sent.length === 1);
    harness.management.respond(harness.sent[0].id, harness.sent[0].deliveryToken, { claim: true });
    harness.management.respond(harness.sent[0].id, harness.sent[0].deliveryToken, { error: "No compatible plugin connected" });

    await assert.rejects(pending, /No compatible plugin connected/i);
  } finally {
    harness.cleanup();
  }
});

// --- Idempotency: a double reply is stale without re-posting ---

test("reply_task_question: a duplicate reply is stale and does not re-post", async () => {
  const harness = createManagementHarness();
  try {
    addTaskRoute(harness.stateDir, PROJECT, ["ses_a"]);
    harness.addPlugin(PROJECT);
    const task = makeTask("task_dup");
    harness.tasks.set(task.id, task);

    const first = harness.management.execute({
      operation: "reply_task_question",
      task_id: task.id,
      project: PROJECT,
      request_id: "sreq_q1",
      answers: [["accept"]]
    });
    await waitFor(() => harness.sent.length === 1);
    harness.respondClaimed(harness.sent[0], { requestID: "sreq_q1", sessionID: "ses_a", text: "How should I proceed?", options: ["accept"] });
    await waitFor(() => harness.sent.length === 2);
    harness.respondClaimed(harness.sent[1], { requestID: "sreq_q1", sessionID: "ses_a", replied: true });
    const firstResult = await first;
    assert.equal(firstResult.replied, true);

    // The question is gone after the first reply; the second attempt must
    // become a stale answer without posting the reply again.
    const second = harness.management.execute({
      operation: "reply_task_question",
      task_id: task.id,
      project: PROJECT,
      request_id: "sreq_q1",
      answers: [["accept"]]
    });
    await waitFor(() => harness.sent.length === 3);
    harness.management.respond(harness.sent[2].id, harness.sent[2].deliveryToken, { claim: true });
    harness.management.respond(harness.sent[2].id, harness.sent[2].deliveryToken, { error: "No pending question" });
    const secondResult = await second;
    assert.equal(secondResult.ok, true);
    assert.equal(secondResult.replied, false);
    assert.equal(secondResult.stale, true);
    assert.equal(secondResult.reason, "question no longer current");
    const replyEvents = harness.sent.filter((event) => event.request.op === "reply_task_question");
    assert.equal(replyEvents.length, 1, "the duplicate reply must not be posted again");
  } finally {
    harness.cleanup();
  }
});
