import { normalizeKeyDirectory } from "../shared/state.mjs";

const limit = 100;
const active = s => ["busy", "retry"].includes(s.status);
const safe = s => s.status === "idle" && !s.waiting;

async function sdk(api, method, options) {
  if (typeof api?.[method] !== "function") throw new Error("Unsupported SDK method " + method);
  const response = await api[method]({ ...options, throwOnError: method !== "get" });
  if (response?.response?.status === 404) throw Object.assign(new Error("Session missing"), { status: 404 });
  if (response?.error || response?.data == null) throw new Error("MultiTool request failed " + method);
  return response.data;
}

function usage(messages) {
  const tokens = { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0 };
  let found = false;
  for (const { info } of messages.values()) {
    if (info.role !== "assistant") continue;
    const t = info.tokens;
    const values = [t?.input, t?.output, t?.reasoning, t?.cache?.read, t?.cache?.write];
    if (!values.every(Number.isFinite)) return null;
    Object.keys(tokens).forEach((key, index) => tokens[key] += values[index]);
    found = true;
  }
  return found ? tokens : null;
}

export async function manage(client, directory, request, waiting = new Map()) {
  const { op, ids, run } = request;
  function checkDeadline() {
    if (Date.now() >= request.expires) throw new Error("Management request expired");
  }
  const query = { directory };
  const call = (method, id, body, extra) => sdk(client.session, method, {
    query: { ...query, ...extra }, ...(id && { path: { id } }), ...(body && { body })
  });
  const belongs = info => info?.directory && normalizeKeyDirectory(info.directory) === normalizeKeyDirectory(directory);
  async function get(id) {
    const info = await call("get", id);
    if (info.id !== id || !belongs(info)) throw new Error("Session outside project or missing " + id);
    return info;
  }

  // --- Pending task question (get_task_question / reply_task_question) ---
  // The new ops stay bounded to one exact session and to no messages history.
  // Freshness of the run is checked against the exact session only: the latest
  // user message must be run.messageID. No decisions, no history attestation.

  const questionText = (ask) => {
    const text = typeof ask?.text === "string" ? ask.text
      : typeof ask?.question === "string" ? ask.question : "";
    return text.length > 2000 ? text.slice(0, 1999) + "…" : text;
  };

  const questionOptions = (ask) => {
    const raw = Array.isArray(ask?.options) ? ask.options : [];
    const options = [];
    for (const option of raw) {
      let text = "";
      if (typeof option === "string") text = option;
      else if (option && typeof option === "object") {
        if (typeof option.label === "string") text = option.label;
        else if (typeof option.value === "string") text = option.value;
        else if (typeof option.text === "string") text = option.text;
      }
      if (!text) continue;
      options.push(text.length > 200 ? text.slice(0, 200) : text);
      if (options.length >= 10) break;
    }
    return options;
  };

  const questionAnswers = (answers) => {
    if (!Array.isArray(answers) || !answers.length) return false;
    if (answers.length > 50) return false;
    let cells = 0;
    for (const row of answers) {
      if (!Array.isArray(row) || row.length === 0) return false;
      for (const cell of row) {
        if (typeof cell !== "string" || cell.length > 500) return false;
        cells += 1;
      }
    }
    return cells <= 200;
  };

  async function pendingQuestions() {
    const asks = client.question?.list
      ? await sdk(client.question, "list", { query })
      : await sdk(client._client, "get", { query, url: "/question" });
    if (!Array.isArray(asks)) throw new Error("Invalid pending requests");
    return asks;
  }

  async function runIsCurrent(sessionID) {
    if (run === undefined) return false;
    if (!run || typeof run.messageID !== "string" || !run.messageID || !Number.isFinite(run.startedAt)) return false;
    let data;
    try {
      data = await call("messages", sessionID, null, { limit: 501 });
    } catch {
      return false;
    }
    if (!Array.isArray(data) || data.length > 500) return false;
    const messages = new Map(data.map(item => [item?.info?.id, item]));
    const user = [...messages.values()].filter(item => item?.info?.role === "user").at(-1)?.info;
    return user?.id === run.messageID;
  }

  async function handleTaskQuestion() {
    const sessionID = ids?.[0];
    if (typeof sessionID !== "string" || !sessionID) throw new Error("Exact session ID required");
    const taskRequestID = request.requestID !== undefined ? request.requestID : null;
    if (taskRequestID !== null && typeof taskRequestID !== "string") throw new Error("Invalid requestID");
    const isReply = op === "reply_task_question";
    if (isReply && !taskRequestID) throw new Error("requestID required for reply_task_question");
    checkDeadline();
    await get(sessionID);
    if (!(await runIsCurrent(sessionID))) throw new Error("run not current");
    if (isReply && !questionAnswers(request.answers)) throw new Error("Invalid answers");
    const asks = await pendingQuestions();
    const pending = asks.filter(ask => ask && ask.sessionID === sessionID);
    const match = taskRequestID ? pending.filter(ask => ask.id === taskRequestID).at(-1) : pending.at(-1);
    if (!match || typeof match.id !== "string" || !match.id) throw new Error("No pending question");
    if (match.async || !/^[-A-Za-z0-9_]+$/.test(match.id)) throw new Error("Unsupported question");
    const rows = Array.isArray(match.questions) ? match.questions : [match];
    if (!rows.length || rows.length > 50) throw new Error("Invalid question count");
    const questions = rows.map(row => ({
      text: questionText(row), options: questionOptions(row), multiple: row.multiple === true, custom: row.custom !== false
    }));
    if (questions.some(q => !q.text)) throw new Error("Invalid question");
    if (!isReply) {
      return { requestID: match.id, sessionID, text: questions[0].text, options: questions[0].options, questions };
    }
    const answers = request.answers;
    if (answers.length !== questions.length || answers.some((row, i) =>
      (!questions[i].multiple && row.length > 1) || row.some(cell => !cell.trim() ||
        (!questions[i].custom && !questions[i].options.includes(cell))))) throw new Error("Invalid answers");
    checkDeadline();
    if (client.question?.reply) {
      await sdk(client.question, "reply", { path: { requestID: match.id }, body: { answers }, query });
    } else {
      await sdk(client._client, "post", { url: "/question/{requestID}/reply", path: { requestID: match.id }, body: { answers }, query });
    }
    const remaining = (await pendingQuestions()).filter(ask => ask && ask.sessionID === sessionID && ask.id === taskRequestID);
    if (remaining.length) throw new Error("Reply not confirmed");
    return { requestID: taskRequestID, sessionID, replied: true };
  }

  async function snapshot() {
    const tree = ["team", "stop", "delete"].includes(op) && !request.single;
    const roots = op === "list" ? await call("list", null, null, { limit: limit + 1, includeArchived: true }) : await Promise.all(ids.map(get));
    if (!Array.isArray(roots)) throw new Error("Invalid session list");
    const queue = roots.filter(belongs);
    const seen = new Set();
    const sessions = [];
    let complete = roots.length <= limit && queue.length === roots.length;
    const evidence = new Map();
    const pending = new Map(waiting);
    const requestIDs = new Map();
    let knownWaiting = true;
    for (const type of ["permission", "question"]) {
      try {
        // The plugin's v1 client exposes these read endpoints through its configured transport.
        const asks = client[type]?.list
          ? await sdk(client[type], "list", { query })
          : await sdk(client._client, "get", { query, url: "/" + type });
        if (!Array.isArray(asks)) throw new Error("Invalid pending requests");
        for (const [id, value] of pending) if (value === type) pending.delete(id);
        for (const ask of asks) {
          pending.set(ask.sessionID, type);
          requestIDs.set(ask.sessionID, ask.id);
        }
      } catch {
        knownWaiting = false;
        // Endpoint unreachable: drop the plugin's optimistic hints for this
        // type so the session reports "unknown" instead of an unverified type.
        for (const [id, value] of pending) if (value === type) pending.delete(id);
      }
    }
    while (queue.length && sessions.length < limit) {
      const info = queue.shift();
      if (!belongs(info) || seen.has(info.id)) {
        complete = false;
        continue;
      }
      seen.add(info.id);
      if (tree) {
        const children = await call("children", info.id);
        if (!Array.isArray(children)) throw new Error("Invalid children");
        for (const child of children) {
          if (child.parentID !== info.id || !belongs(child) || queue.length >= limit) complete = false;
          else queue.push(child);
        }
      }
      const session = {
        id: info.id, title: info.title, project: directory, parentID: info.parentID ?? null,
        createdAt: info.time?.created, updatedAt: info.time?.updated, archivedAt: info.time?.archived ?? null,
        requestID: requestIDs.get(info.id),
        waiting: pending.get(info.id) ?? (knownWaiting ? null : "unknown"),
        currentRun: run ? false : null, status: "unknown", tokens: null, elapsedMs: null
      };
      sessions.push(session);
      if (op === "list") continue;
      try {
        const data = await call("messages", info.id, null, { limit: 501 });
        if (!Array.isArray(data) || data.length > 500) continue;
        const messages = new Map(data.map(item => [item.info.id, item]));
        const user = [...messages.values()].filter(item => item.info.role === "user").at(-1)?.info;
        const answers = [...messages.values()].filter(item => item.info.role === "assistant");
        session.latestUser = user?.id ?? null;
        const parent = evidence.get(info.parentID);
        const linked = parent?.has(info.id) && info.time?.created >= run?.startedAt &&
          [...messages.values()].filter(item => item.info.role === "user").length === 1;
        session.currentRun = run ? (info.id === ids[0] ? user?.id === run.messageID : Boolean(linked)) : null;
        // messageID selects only this run's assistant answers for the root session.
        // Descendant sessions are separate conversations and keep their full answer set.
        const selected = run && info.id === ids[0]
          ? answers.filter(item => item.info.parentID === run.messageID) : answers;
        const last = selected.at(-1)?.info ?? null;
        session.model = last?.modelID ?? user?.model?.modelID ?? null;
        if (!run || session.currentRun) {
          session.tokens = usage(new Map(selected.map(item => [item.info.id, item])));
          const start = user?.time?.created;
          if (start && last?.time?.completed) session.elapsedMs = Math.max(0, last.time.completed - start);
        }
        if (session.currentRun) {
          const children = new Set();
          for (const answer of selected) {
            for (const part of answer.parts ?? []) {
              if (part.type === "tool" && part.tool === "task" && part.state?.metadata?.sessionId) {
                children.add(part.state.metadata.sessionId);
              }
            }
          }
          evidence.set(info.id, children);
        }
        session.settled = messages.size === 0 || (last?.parentID === user?.id && Boolean(last?.time?.completed) &&
          selected.every(item => item.info.time?.completed));
      } catch {
        session.settled = false;
      }
    }
    const statuses = await call("status");
    if (Array.isArray(statuses) || typeof statuses !== "object") throw new Error("Invalid session status");
    for (const session of sessions) {
      const status = statuses[session.id];
      // session.status is an active-only map; absence never means settled.
      if (["busy", "retry"].includes(status?.type)) session.status = status.type;
      else if ((!status || status.type === "idle") && session.settled && knownWaiting && !session.waiting) {
        session.status = "idle";
      }
      if (active(session)) {
        session.runID = status.runID ?? null;
        session.elapsedMs = session.currentRun && run ? Date.now() - run.startedAt : null;
      }
      delete session.settled;
    }
    const members = sessions.filter(s => !run || s.currentRun);
    const totals = members.length && members.every(s => s.tokens)
      ? Object.fromEntries(Object.keys(members[0].tokens).map(key =>
        [key, members.reduce((sum, s) => sum + s.tokens[key], 0)])) : null;
    return { sessions, complete: complete && !queue.length,
      workers: op === "list" || !complete || queue.length || (run && !sessions[0]?.currentRun)
        ? null : Math.max(0, members.length - 1),
      tokens: totals, elapsedMs: members[0]?.elapsedMs ?? null };
  }

  if (op === "recover_result") {
    const id = ids[0];
    await get(id);
    const history = await call("messages", id, null, { limit: 501 });
    if (!Array.isArray(history) || history.length > 500 || !run?.messageID) return { recovered: false };
    const index = history.findIndex(item => item.info?.role === "user" && item.info.id === run.messageID);
    if (index < 0) return { recovered: false };
    const turn = history.slice(index + 1);
    const next = turn.findIndex(item => item.info?.role === "user");
    const replies = (next < 0 ? turn : turn.slice(0, next)).filter(item =>
      item.info?.role === "assistant" && item.info.parentID === run.messageID);
    const final = replies.at(-1);
    if (!final?.info.time?.completed || final.info.error || final.info.finish !== "stop") return { recovered: false };
    const parts = (final.parts ?? []).filter(part => part.type === "text" && !part.synthetic && !part.ignored);
    const text = parts.map(part => part.text).join("\n").trim();
    if (!text || /(?:--receipt|authorization\s*:|bearer\s+|(?:token|secret|password)\s*[:=])/i.test(text)) {
      return { recovered: false };
    }
    return { recovered: true, messageID: run.messageID, result: text.slice(0, 4000) };
  }
  if (op === "get_task_question" || op === "reply_task_question") return handleTaskQuestion();

  const before = await snapshot();
  if (!["stop", "archive", "restore", "delete"].includes(op)) return before;
  if (!before.complete) throw new Error("Incomplete session tree");
  if (op === "stop") {
    const attempted = [];
    const finished = [];
    const errors = [];
    const rootVerified = !run || before.sessions[0].currentRun;
    for (const session of [...before.sessions].reverse()) {
      if (safe(session)) {
        finished.push(session.id);
        continue;
      }
      if (!rootVerified || !active(session) || !session.runID ||
          (run ? !session.currentRun : request.runID !== session.runID)) continue;
      try {
        if (run) {
          const latest = await call("messages", session.id, null, { limit: 501 });
          if (!session.latestUser || latest.filter(item => item.info.role === "user").at(-1)?.info.id !== session.latestUser) continue;
        }
        checkDeadline();
        if (await call("abort", session.id, { runID: session.runID, source: "agents" }) === true) attempted.push(session.id);
      } catch {
        errors.push(session.id);
      }
    }
    const after = await snapshot();
    const idle = new Set(after.sessions.filter(safe).map(s => s.id));
    const remaining = [...new Set([...before.sessions, ...after.sessions].map(s => s.id))].filter(id => !idle.has(id));
    return { ...after, finished: finished.filter(id => idle.has(id)),
      stopped: attempted.filter(id => idle.has(id)), remaining, errors };
  }
  if (!before.sessions.every(safe)) throw new Error("Active or unknown session");
  if (op === "delete") {
    const version = JSON.stringify(before.sessions.map(s => [s.id, s.title, s.parentID, s.updatedAt, s.archivedAt, s.latestUser]).sort());
    if (version !== request.version) throw new Error("Tree changed, preview again");
    const deleted = [];
    // MultiTool deletes recursively. Never issue a parent delete with remaining children.
    for (const session of [...before.sessions].reverse()) {
      try {
        const current = await get(session.id);
        const children = await call("children", session.id);
        const status = (await call("status"))[session.id];
        if (!Array.isArray(children) || children.length || (status && status.type !== "idle") ||
            current.title !== session.title || current.time?.updated !== session.updatedAt ||
            (current.parentID ?? null) !== session.parentID ||
            (current.time?.archived ?? null) !== session.archivedAt) break;
        checkDeadline();
        await call("delete", session.id);
      } catch {
        break;
      }
    }
    for (const { id } of before.sessions) {
      try {
        await get(id);
      } catch (error) {
        if (error.status === 404 || error.response?.status === 404) deleted.push(id);
      }
    }
    return { deleted, remaining: before.sessions.map(s => s.id).filter(id => !deleted.includes(id)) };
  }
  if (op !== "archive" && op !== "restore") throw new Error("Unsupported management method");
  const archived = op === "archive" ? Date.now() : null;
  checkDeadline();
  await call("update", ids[0], { time: { archived } });
  const after = await snapshot();
  if (after.sessions[0].archivedAt !== archived) throw new Error("Archive state unconfirmed");
  return after;
}
