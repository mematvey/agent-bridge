import test from "node:test";
import assert from "node:assert/strict";
import { manage } from "../src/plugin/team.mjs";
import { createManageClient, userMsg, assistantMsg } from "./helpers.mjs";

// Plugin-side tests for the new get_task_question/reply_task_question ops.
// The mock client mirrors the contract: question.list/reply (or the
// _client.get/_client.post fallback) plus the exact-session read, latest
// user message and current-run check.

const PROJECT_DIR = "C:/tmp/proj-a";
const SESSION = "ses_a";
const RUN = { messageID: "msg_root", startedAt: 1000 };

function session(id, parentID = null, { archived = null, created = 1000, updated = 1100 } = {}) {
  return { id, title: `chat ${id}`, parentID, directory: PROJECT_DIR, time: { created, updated, archived } };
}

function questionAsk({ sessionID = SESSION, id = "sreq_q1", text = "How should I proceed?", options = ["accept", "decline"] } = {}) {
  return { sessionID, id, text, options };
}

function messagesFor(userID = RUN.messageID) {
  return {
    [SESSION]: [userMsg(userID, { created: 1000 }), assistantMsg("msg_asst", { parentID: userID, created: 1100, completed: 1200 })]
  };
}

function createQuestionMock({ sessions = [], messages = {}, questionAsks = [], permissionAsks = [], replyRemovesQuestion = true, replyFails = false } = {}) {
  const pending = {
    question: { asks: [...questionAsks] },
    permission: { asks: [...permissionAsks] }
  };
  const fake = createManageClient({
    directory: PROJECT_DIR,
    sessions,
    messages,
    statuses: {},
    pendingLists: pending
  });
  const calls = { reply: [] };
  fake.client.question.reply = async (options) => {
    calls.reply.push(options);
    if (replyFails) throw Object.assign(new Error("question reply failed"), { response: { status: 500 } });
    if (replyRemovesQuestion) pending.question.asks = [];
    return { data: true, response: { status: 200 } };
  };
  return { fake, calls, pending };
}

function createFallbackMock({ sessions = [], messages = {}, questionAsks = [], replyRemovesQuestion = true } = {}) {
  let currentAsks = [...questionAsks];
  const store = new Map(sessions.map((s) => [s.id, { ...s, time: { ...(s.time ?? {}) } }]));
  const calls = { get: [], post: [] };
  const client = {
    session: {
      get: async (options) => {
        const id = options?.path?.id;
        const item = store.get(id);
        if (!item) return { data: null, response: { status: 404 } };
        return { data: { ...item, time: { ...(item.time ?? {}) } }, response: { status: 200 } };
      },
      messages: async (options) => {
        const id = options?.path?.id;
        if (!store.has(id)) return { data: null, response: { status: 404 } };
        return { data: (messages[id] ?? []).map((item) => structuredClone(item)), response: { status: 200 } };
      },
      status: async () => ({ data: {}, response: { status: 200 } })
    },
    _client: {
      get: async (options) => {
        calls.get.push(options);
        const url = String(options?.url ?? "");
        if (url.endsWith("/question")) return { data: currentAsks.map((ask) => ({ ...ask })), response: { status: 200 } };
        if (url.endsWith("/permission")) return { data: [], response: { status: 200 } };
        throw new Error("unexpected _client.get " + url);
      },
      post: async (options) => {
        calls.post.push(options);
        const url = String(options?.url ?? "");
        if (/\/question\/(.+\/)?reply$/.test(url)) {
          if (replyRemovesQuestion) currentAsks = [];
          return { data: true, response: { status: 200 } };
        }
        throw new Error("unexpected _client.post " + url);
      }
    }
  };
  return { client, calls };
}

// --- get_task_question ---

test("get_task_question: reads the exact session, requestID and verifies the current run", async () => {
  const ask = questionAsk({ sessionID: SESSION, id: "sreq_q1" });
  const { fake } = createQuestionMock({ sessions: [session(SESSION)], messages: messagesFor(), questionAsks: [ask] });

  const result = await manage(fake.client, PROJECT_DIR, { op: "get_task_question", ids: [SESSION], run: RUN });

  assert.equal(result.requestID, "sreq_q1");
  assert.equal(result.sessionID, SESSION);
  assert.equal(result.text, ask.text);
  assert.deepEqual(result.options, ask.options);
  assert.deepEqual(Object.keys(result).sort(), ["options", "questions", "requestID", "sessionID", "text"]);
  assert.equal(result.sessions, undefined, "no history/secrets in the response");
});

test("get_task_question: truncates long text to 2000 chars with an ellipsis", async () => {
  const { fake } = createQuestionMock({
    sessions: [session(SESSION)],
    messages: messagesFor(),
    questionAsks: [questionAsk({ sessionID: SESSION, text: "x".repeat(3000) })]
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "get_task_question", ids: [SESSION], run: RUN });

  assert.ok(result.text.length <= 2000, "text must fit within 2000 chars");
  assert.ok(result.text.endsWith("…"), "truncated text must end with an ellipsis");
  assert.notEqual(result.text, "x".repeat(3000));
});

test("get_task_question: caps options at 10 and truncates each to 200 chars", async () => {
  const options = [];
  for (let index = 0; index < 15; index += 1) options.push(`opt-${index}-${"y".repeat(300)}`);
  const { fake } = createQuestionMock({
    sessions: [session(SESSION)],
    messages: messagesFor(),
    questionAsks: [questionAsk({ sessionID: SESSION, options })]
  });

  const result = await manage(fake.client, PROJECT_DIR, { op: "get_task_question", ids: [SESSION], run: RUN });

  assert.ok(result.options.length <= 10, "at most 10 options");
  assert.equal(result.options.length, 10);
  for (const option of result.options) assert.ok(option.length <= 200, "each option must fit within 200 chars");
});

test("get_task_question: a session without a pending question throws", async () => {
  const { fake } = createQuestionMock({ sessions: [session(SESSION)], messages: messagesFor(), questionAsks: [] });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "get_task_question", ids: [SESSION], run: RUN }),
    /question/i
  );
});

test("get_task_question: refuses a run that is not the session's current run", async () => {
  const { fake } = createQuestionMock({
    sessions: [session(SESSION)],
    messages: messagesFor(),
    questionAsks: [questionAsk({ sessionID: SESSION })]
  });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "get_task_question", ids: [SESSION], run: { messageID: "msg_other", startedAt: 1000 } }),
    /run|current|session/i
  );
});

test("get_task_question: uses the _client.get fallback when question.list is unavailable", async () => {
  const ask = questionAsk({ sessionID: SESSION, id: "sreq_q9", text: "Pick one", options: ["a", "b"] });
  const { client, calls } = createFallbackMock({ sessions: [session(SESSION)], messages: messagesFor(), questionAsks: [ask] });

  const result = await manage(client, PROJECT_DIR, { op: "get_task_question", ids: [SESSION], run: RUN });

  assert.equal(result.requestID, "sreq_q9");
  assert.equal(result.text, "Pick one");
  assert.deepEqual(result.options, ["a", "b"]);
  assert.ok(calls.get.some((call) => String(call?.url ?? "").endsWith("/question")), "the plugin falls back to _client.get /question");
});

// --- reply_task_question ---

test("reply_task_question: replies and verifies the question is gone", async () => {
  const ask = questionAsk({ sessionID: SESSION, id: "sreq_q1" });
  const { fake, calls } = createQuestionMock({ sessions: [session(SESSION)], messages: messagesFor(), questionAsks: [ask] });

  ask.questions = [{ question: "Choose", multiple: true }, { question: "Second" }];
  const answers = [["accept", "decline"], ["one"]];
  const result = await manage(fake.client, PROJECT_DIR, {
    op: "reply_task_question",
    ids: [SESSION],
    run: RUN,
    requestID: "sreq_q1",
    answers
  });

  assert.equal(result.requestID, "sreq_q1");
  assert.equal(result.sessionID, SESSION);
  assert.equal(result.replied, true);
  assert.deepEqual(Object.keys(result).sort(), ["replied", "requestID", "sessionID"]);
  assert.equal(calls.reply.length, 1, "the reply is posted exactly once");
});

test("reply_task_question: rejects invalid answers before posting", async () => {
  const cases = [
    ["not-an-array"],
    ["a", "b"],                                    // rows are not arrays
    [["ok"], [123]],                               // non-string cell
    Array.from({ length: 51 }, () => ["a"]),       // more than 50 rows
    [[Array.from({ length: 201 }, () => "x")]],     // more than 200 cells
    [["x".repeat(501)]]                            // cell over 500 chars
  ];

  for (const answers of cases) {
    const { fake, calls } = createQuestionMock({ sessions: [session(SESSION)], messages: messagesFor(), questionAsks: [questionAsk({ sessionID: SESSION })] });
    await assert.rejects(
      manage(fake.client, PROJECT_DIR, { op: "reply_task_question", ids: [SESSION], run: RUN, requestID: "sreq_q1", answers }),
      /.*/,
      "invalid answers must be refused"
    );
    assert.equal(calls.reply.length, 0, "no reply may be posted for invalid answers");
  }
});

test("reply_task_question: refuses when the question is still pending after reply", async () => {
  const { fake } = createQuestionMock({
    sessions: [session(SESSION)],
    messages: messagesFor(),
    questionAsks: [questionAsk({ sessionID: SESSION })],
    replyRemovesQuestion: false
  });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "reply_task_question", ids: [SESSION], run: RUN, requestID: "sreq_q1", answers: [["accept"]] }),
    /.*/,
    "a still-pending question must not be reported replied"
  );
});

test("reply_task_question: refuses when the session has no pending question", async () => {
  const { fake, calls } = createQuestionMock({ sessions: [session(SESSION)], messages: messagesFor(), questionAsks: [] });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "reply_task_question", ids: [SESSION], run: RUN, requestID: "sreq_q1", answers: [["accept"]] }),
    /question/i
  );
  assert.equal(calls.reply.length, 0, "no reply may be posted when the question is missing");
});

test("reply_task_question: refuses when the run is not the session's current run", async () => {
  const { fake, calls } = createQuestionMock({
    sessions: [session(SESSION)],
    messages: messagesFor(),
    questionAsks: [questionAsk({ sessionID: SESSION })]
  });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, {
      op: "reply_task_question",
      ids: [SESSION],
      run: { messageID: "msg_other", startedAt: 1000 },
      requestID: "sreq_q1",
      answers: [["accept"]]
    }),
    /run|current|session/i
  );
  assert.equal(calls.reply.length, 0);
});

test("reply_task_question: refuses to answer a permission wait", async () => {
  const { fake, calls } = createQuestionMock({
    sessions: [session(SESSION)],
    messages: messagesFor(),
    questionAsks: [],
    permissionAsks: [{ sessionID: SESSION, id: "sreq_p1" }]
  });

  await assert.rejects(
    manage(fake.client, PROJECT_DIR, { op: "reply_task_question", ids: [SESSION], run: RUN, requestID: "sreq_p1", answers: [["accept"]] }),
    /.*/
  );
  assert.equal(calls.reply.length, 0, "a permission ask must not be answered");
});

test("reply_task_question: refuses (or reports stale) when the request id is not the current one", async () => {
  const ask = questionAsk({ sessionID: SESSION, id: "sreq_current" });
  const { fake, calls } = createQuestionMock({ sessions: [session(SESSION)], messages: messagesFor(), questionAsks: [ask] });

  let result = null;
  try {
    result = await manage(fake.client, PROJECT_DIR, {
      op: "reply_task_question",
      ids: [SESSION],
      run: RUN,
      requestID: "sreq_old",
      answers: [["accept"]]
    });
  } catch {
    // a refusal is a valid outcome for a stale request id
  }

  if (result !== null) {
    assert.notEqual(result.replied, true, "a stale request id must not be treated as replied");
  }
  assert.equal(calls.reply.length, 0, "the stale request id must not post a reply");
});

test("reply_task_question: uses the _client.post fallback when question.reply is unavailable", async () => {
  const ask = questionAsk({ sessionID: SESSION, id: "sreq_q7" });
  const { client, calls } = createFallbackMock({ sessions: [session(SESSION)], messages: messagesFor(), questionAsks: [ask] });

  const result = await manage(client, PROJECT_DIR, {
    op: "reply_task_question",
    ids: [SESSION],
    run: RUN,
    requestID: "sreq_q7",
    answers: [["accept"]]
  });

  assert.equal(result.replied, true);
  assert.equal(result.requestID, "sreq_q7");
  assert.ok(calls.post.some((call) => /\/question\/(.+\/)?reply$/.test(String(call?.url ?? ""))), "the plugin falls back to _client.post /question/reply");
});
