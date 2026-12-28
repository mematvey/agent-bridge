import test from "node:test";
import assert from "node:assert/strict";
import { manage } from "../src/plugin/team.mjs";
import { assistantMsg, createManageClient, userMsg } from "./helpers.mjs";

const PROJECT_DIR = "C:/tmp/proj-a";

function session(id, parentID = null, { archived = null, created = 1000, updated = 1100 } = {}) {
  return { id, title: `chat ${id}`, parentID, directory: PROJECT_DIR, time: { created, updated, archived } };
}

// --- Scenario 1: multi-level tree with seen-protection and limit ---

test("team tree: root + child + grandchild traversal, complete", async () => {
  const root = session("ses_root", null, { created: 1000, updated: 1200 });
  const child = session("ses_child", "ses_root", { created: 1100, updated: 1300 });
  const grand = session("ses_grand", "ses_child", { created: 1200, updated: 1400 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root, child, grand],
    children: { ses_root: [child], ses_child: [grand], ses_grand: [] },
    statuses: {},
    messages: {
      ses_root: [userMsg("msg_1"), assistantMsg("msg_2", { parentID: "msg_1" })],
      ses_child: [userMsg("msg_3", { created: 1100 }), assistantMsg("msg_4", { parentID: "msg_3", created: 1110, completed: 1150 })],
      ses_grand: [userMsg("msg_5", { created: 1200 }), assistantMsg("msg_6", { parentID: "msg_5", created: 1210, completed: 1250 })]
    }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "team", ids: ["ses_root"] });

  assert.deepEqual(result.sessions.map((s) => s.id), ["ses_root", "ses_child", "ses_grand"]);
  assert.equal(result.complete, true);
  assert.equal(result.workers, 2);
  assert.ok(result.sessions[0].parentID === null);
  assert.equal(result.sessions[1].parentID, "ses_root");
  assert.equal(result.sessions[2].parentID, "ses_child");
  assert.equal(fake.calls.children.filter((id) => id === "ses_root").length, 1);
  assert.ok(fake.calls.messages.includes("ses_root"));
  assert.ok(fake.calls.messages.includes("ses_child"));
  assert.ok(fake.calls.messages.includes("ses_grand"));
});

test("team tree: repeated child reference is detected and reported incomplete", async () => {
  const root = session("ses_root", null);
  const child = session("ses_child", "ses_root");
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root, child],
    // The same child appears twice in root's children list.
    children: { ses_root: [child, child], ses_child: [] },
    statuses: {},
    messages: { ses_root: [], ses_child: [] }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "team", ids: ["ses_root"] });

  assert.equal(result.complete, false, "repeated session must mark the tree incomplete");
  assert.deepEqual(result.sessions.map((s) => s.id), ["ses_root", "ses_child"], "each session is added at most once");
});

test("team tree: children beyond the limit mark the tree incomplete", async () => {
  const root = session("ses_root", null);
  const childrenList = [];
  const sessions = [root];
  const children = { ses_root: [] };
  for (let index = 1; index <= 120; index += 1) {
    const child = session(`ses_child_${index}`, "ses_root");
    childrenList.push(child);
    sessions.push(child);
    children.ses_root.push(child);
  }
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions,
    children,
    statuses: {},
    messages: { ses_root: [] }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "team", ids: ["ses_root"] });

  assert.equal(result.complete, false, "tree over the session limit must not be reported complete");
  assert.equal(result.sessions.length, 100, "sessions are capped at the limit");
  assert.ok(result.sessions[0].id === "ses_root");
});

test("team tree: child of another directory is skipped and the tree is incomplete", async () => {
  const root = session("ses_root", null);
  const foreign = session("ses_foreign", "ses_root");
  foreign.directory = "C:/other-project";
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root, foreign],
    children: { ses_root: [foreign] },
    statuses: {},
    messages: { ses_root: [], ses_foreign: [] }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "team", ids: ["ses_root"] });

  assert.equal(result.complete, false, "out-of-project child must make the tree incomplete");
  assert.equal(result.sessions.some((s) => s.id === "ses_foreign"), false);
});

// --- Scenario 2: root reuse, currentRun for root and descendants ---

test("team tree: run links root by messageID and child via tool evidence", async () => {
  const root = session("ses_root", null, { created: 1000, updated: 1500 });
  const child = session("ses_child", "ses_root", { created: Date.now() - 5000, updated: Date.now() - 4000 });
  const startedAt = Date.now() - 10000;
  const run = { messageID: "msg_root", startedAt };
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root, child],
    children: { ses_root: [child], ses_child: [] },
    statuses: { ses_root: { type: "busy", runID: "run_1" } },
    messages: {
      ses_root: [
        userMsg("msg_root", { created: startedAt }),
        assistantMsg("msg_asst_root", { parentID: "msg_root", created: startedAt + 10, completed: startedAt + 50, parts: [{ type: "tool", tool: "task", state: { metadata: { sessionId: "ses_child" } } }] })
      ],
      ses_child: [
        userMsg("msg_user_child", { created: startedAt + 100 }),
        assistantMsg("msg_asst_child", { parentID: "msg_user_child", created: startedAt + 200, completed: startedAt + 300, tokens: { input: 20, output: 10, reasoning: 2, cache: { read: 4, write: 6 } } })
      ]
    }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "team", ids: ["ses_root"], run });

  assert.equal(result.sessions[0].id, "ses_root");
  assert.equal(result.sessions[0].currentRun, true, "root user message id must match run.messageID");
  assert.equal(result.sessions[1].currentRun, true, "child is linked via the root's task tool part");
  assert.equal(result.sessions[0].status, "busy");
  assert.equal(result.sessions[0].runID, "run_1");
  assert.equal(result.sessions[1].status, "idle");
  assert.ok(result.sessions[0].elapsedMs > 0, "busy root reports elapsed time since the run started");
  assert.deepEqual(result.sessions[0].tokens, { input: 10, output: 5, reasoning: 1, cacheRead: 2, cacheWrite: 3 });
  assert.deepEqual(result.sessions[1].tokens, { input: 20, output: 10, reasoning: 2, cacheRead: 4, cacheWrite: 6 });
  assert.deepEqual(result.tokens, { input: 30, output: 15, reasoning: 3, cacheRead: 6, cacheWrite: 9 });
  assert.equal(result.workers, 1);
  assert.ok(result.complete);
});

test("team tree: child not linked to the run is not currentRun", async () => {
  const root = session("ses_root", null, { created: 1000, updated: 1500 });
  const child = session("ses_child", "ses_root", { created: 2000, updated: 2100 });
  const startedAt = Date.now() - 10000;
  const run = { messageID: "msg_root", startedAt };
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root, child],
    children: { ses_root: [child], ses_child: [] },
    statuses: { ses_root: { type: "busy", runID: "run_1" } },
    messages: {
      ses_root: [
        userMsg("msg_root", { created: startedAt }),
        assistantMsg("msg_asst_root", { parentID: "msg_root", parts: [{ type: "tool", tool: "task", state: { metadata: { sessionId: "ses_child" } } }] })
      ],
      // Child is older than the run started, and has no task tool link in the root.
      ses_child: [userMsg("msg_user_child", { created: startedAt - 60000 }), assistantMsg("msg_asst_child", { parentID: "msg_user_child" })]
    }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "team", ids: ["ses_root"], run });

  assert.equal(result.sessions[0].currentRun, true);
  assert.equal(result.sessions[1].currentRun, false, "child created before the run must not be currentRun");
  // Only current-run members count as workers and tokens.
  assert.equal(result.workers, 0);
  assert.equal(result.tokens.input, 10);
});

// --- Scenario 3: waiting display and knownWaiting ---

test("team tree: optimistic waiting hint is discarded when permission list succeeds, knownWaiting=false reports unknown", async () => {
  const root = session("ses_a", null, { created: 1000, updated: 1100 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: {},
    messages: { ses_a: [userMsg("msg_a"), assistantMsg("msg_b", { parentID: "msg_a" })] },
    pendingLists: {
      // permission list succeeds with no asks: any optimistic hint is discarded
      permission: { asks: [] },
      // question list fails: knownWaiting=false
      question: { error: new Error("question endpoint unreachable") }
    }
  });
  const waiting = new Map([["ses_a", "permission"]]);

  const result = await manage(fake.client, PROJECT_DIR, { op: "get", ids: ["ses_a"], run: null }, waiting);

  assert.equal(result.sessions[0].waiting, "unknown", "unknown waiting must not be reported as a real type");
  assert.equal(result.sessions[0].status, "unknown", "session is not idle while waiting state is unverified");
});

test("team tree: waiting comes from the actual ask list, not the optimistic hint", async () => {
  const root = session("ses_a", null, { created: 1000, updated: 1100 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: {},
    messages: { ses_a: [userMsg("msg_a"), assistantMsg("msg_b", { parentID: "msg_a" })] },
    pendingLists: {
      permission: { asks: [] },
      question: { asks: [{ sessionID: "ses_a", id: "sreq_1" }] }
    }
  });
  const waiting = new Map([["ses_a", "permission"]]);

  const result = await manage(fake.client, PROJECT_DIR, { op: "get", ids: ["ses_a"], run: null }, waiting);

  assert.equal(result.sessions[0].waiting, "question");
  assert.equal(result.sessions[0].requestID, "sreq_1");
  assert.equal(result.sessions[0].status, "unknown", "session with a pending ask is not idle");
});

test("team tree: no asks reported means null waiting and settled status", async () => {
  const root = session("ses_a", null, { created: 1000, updated: 1100 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: {},
    messages: { ses_a: [userMsg("msg_a"), assistantMsg("msg_b", { parentID: "msg_a" })] },
    pendingLists: { permission: { asks: [] }, question: { asks: [] } }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "get", ids: ["ses_a"], run: null });

  assert.equal(result.sessions[0].waiting, null);
  assert.equal(result.sessions[0].status, "idle");
});

// --- Archive and restore flows (confirmation via snapshot) ---

test("team archive: session is archived and the archived state is verified by the snapshot", async () => {
  const root = session("ses_a", null, { created: 1000, updated: 1100 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: {},
    messages: { ses_a: [userMsg("msg_a"), assistantMsg("msg_b", { parentID: "msg_a" })] }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "archive", ids: ["ses_a"], run: null });

  assert.equal(typeof result.sessions[0].archivedAt, "number");
  assert.ok(result.sessions[0].archivedAt > 0);
  assert.ok(fake.calls.update.some((c) => c.id === "ses_a" && typeof c.body?.time?.archived === "number"));
});

test("team archive: unconfirmed archive state throws instead of reporting success", async () => {
  const root = session("ses_a", null, { created: 1000, updated: 1100 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: {},
    messages: { ses_a: [userMsg("msg_a"), assistantMsg("msg_b", { parentID: "msg_a" })] },
    updateMode: "ignore" // MultiTool never applies the archive
  });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "archive", ids: ["ses_a"], run: null }),
    /Archive state unconfirmed/
  );
});

test("team restore: archived session is restored to archived=null and verified", async () => {
  const root = session("ses_a", null, { created: 1000, updated: 1100, archived: 1234 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: {},
    messages: { ses_a: [userMsg("msg_a"), assistantMsg("msg_b", { parentID: "msg_a" })] }
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "restore", ids: ["ses_a"], run: null });

  assert.equal(result.sessions[0].archivedAt, null);
  assert.ok(fake.calls.update.some((c) => c.id === "ses_a" && c.body?.time?.archived === null));
});

test("team archive: active session is refused", async () => {
  const root = session("ses_a", null, { created: 1000, updated: 1100 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: { ses_a: { type: "busy", runID: "run_1" } },
    messages: { ses_a: [userMsg("msg_a"), assistantMsg("msg_b", { parentID: "msg_a" })] }
  });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "archive", ids: ["ses_a"], run: null }),
    /Active or unknown session/
  );
});

// --- Stop flow (team side) ---

test("team stop: active root is aborted and verified, idle child is finished", async () => {
  const root = session("ses_root", null, { created: 1000, updated: 1500 });
  const child = session("ses_child", "ses_root", { created: 1100, updated: 1200 });
  const startedAt = Date.now() - 10000;
  const run = { messageID: "msg_root", startedAt };
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root, child],
    children: { ses_root: [child], ses_child: [] },
    statuses: { ses_root: { type: "busy", runID: "run_1" } },
    messages: {
      ses_root: [userMsg("msg_root", { created: startedAt }), assistantMsg("msg_asst_root", { parentID: "msg_root", parts: [{ type: "tool", tool: "task", state: { metadata: { sessionId: "ses_child" } } }] })],
      ses_child: [userMsg("msg_user_child", { created: startedAt + 100 }), assistantMsg("msg_asst_child", { parentID: "msg_user_child", created: startedAt + 200, completed: startedAt + 300 })]
    },
    abortRemovesStatus: true
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "stop", ids: ["ses_root"], run });

  assert.deepEqual(result.finished, ["ses_child"]);
  assert.deepEqual(result.stopped, ["ses_root"]);
  assert.deepEqual(result.remaining, []);
  assert.deepEqual(result.errors, []);
  assert.ok(result.complete);
});

test("team stop: unverifiable root (not the run's current session) aborts nothing", async () => {
  const root = session("ses_root", null, { created: 1000, updated: 1500 });
  const child = session("ses_child", "ses_root", { created: 1100, updated: 1200 });
  const startedAt = Date.now() - 10000;
  const run = { messageID: "msg_root", startedAt };
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root, child],
    children: { ses_root: [child], ses_child: [] },
    statuses: { ses_root: { type: "busy", runID: "run_1" } },
    messages: {
      // Root's user message does not match the run -> not currentRun for the root.
      ses_root: [userMsg("msg_other_root", { created: startedAt }), assistantMsg("msg_asst_root", { parentID: "msg_other_root" })],
      ses_child: [userMsg("msg_user_child", { created: startedAt + 100 }), assistantMsg("msg_asst_child", { parentID: "msg_user_child", created: startedAt + 200, completed: startedAt + 300 })]
    },
    abortRemovesStatus: true
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "stop", ids: ["ses_root"], run });

  assert.deepEqual(result.stopped, []);
  assert.deepEqual(result.remaining, ["ses_root"], "unverified root stays busy after the stop attempt");
  assert.equal(fake.calls.abort.length, 0, "no abort is attempted when the root is not verified as current");
});

// --- Delete flow with version check (tree-changed protection) ---

test("team delete: matching version deletes children first, then root, and verifies each", async () => {
  const root = session("ses_root", null, { created: 1000, updated: 1500 });
  const child = session("ses_child", "ses_root", { created: 1100, updated: 1200 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root, child],
    children: { ses_root: [child], ses_child: [] },
    statuses: {},
    messages: {
      ses_root: [userMsg("msg_root"), assistantMsg("msg_asst_root", { parentID: "msg_root" })],
      ses_child: [userMsg("msg_user_child", { created: 1100 }), assistantMsg("msg_asst_child", { parentID: "msg_user_child", created: 1110, completed: 1150 })]
    }
  });

  const preview = await manage(fake.client, PROJECT_DIR, { op: "team", ids: ["ses_root"], run: null });
  const version = JSON.stringify(preview.sessions.map((s) => [s.id, s.title, s.parentID, s.updatedAt, s.archivedAt, s.latestUser]).sort());

  const result = await manage(fake.client, PROJECT_DIR, { op: "delete", ids: ["ses_root"], run: null, version });

  assert.deepEqual(result.deleted, ["ses_root", "ses_child"], "each confirmed session is reported exactly once");
  assert.deepEqual(result.remaining, []);
  assert.ok(fake.calls.delete.indexOf("ses_child") < fake.calls.delete.indexOf("ses_root"), "children deleted before roots");
});

test("team delete: a changed tree is refused with a clear error", async () => {
  const root = session("ses_root", null, { created: 1000, updated: 1500 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: {},
    messages: { ses_root: [userMsg("msg_root"), assistantMsg("msg_asst_root", { parentID: "msg_root" })] }
  });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "delete", ids: ["ses_root"], run: null, version: "stale-version" }),
    /Tree changed, preview again/
  );
});

test("team delete: active session is refused", async () => {
  const root = session("ses_root", null, { created: 1000, updated: 1500 });
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions: [root],
    statuses: { ses_root: { type: "busy", runID: "run_1" } },
    messages: { ses_root: [userMsg("msg_root"), assistantMsg("msg_asst_root", { parentID: "msg_root" })] }
  });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "delete", ids: ["ses_root"], run: null, version: "any" }),
    /Active or unknown session/
  );
});
