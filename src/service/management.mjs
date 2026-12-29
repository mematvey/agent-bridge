import { randomUUID } from "node:crypto";
import { operations, managementCapability, deletionRule } from "../shared/management.mjs";
import { loadRoutes, removeRoute } from "../shared/routes.mjs";
import { sameDirectory, normalizeKeyDirectory } from "../shared/state.mjs";
import { tokenEquals } from "../shared/auth.mjs";

const version = sessions => JSON.stringify(sessions.map(s =>
  [s.id, s.title, s.parentID, s.updatedAt, s.archivedAt, s.latestUser]).sort());
const terminal = task => task.result || task.status === "cancelled";
const idle = session => session.status === "idle" && !session.waiting;
const stopped = (tree, task) => tree.complete && tree.sessions.every(idle) &&
  tree.sessions.some(s => s.id === task.targetSession && s.currentRun);
const TASK_QUESTION_OPS = new Set(["get_task_question", "reply_task_question"]);
const MAX_QUESTION_ROWS = 50;
const MAX_QUESTION_CELLS = 200;
const MAX_QUESTION_CELL_CHARS = 500;

function readTaskQuestion(response) {
  if (!response || typeof response !== "object" || Array.isArray(response)) return null;
  const entry = Array.isArray(response.sessions) ? response.sessions[0] : response;
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  const pick = (...values) => {
    for (const value of values) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return null;
  };
  const requestId = pick(entry.request_id, entry.requestID, entry.requestId, response.request_id, response.requestID, response.requestId);
  const waiting = typeof entry.waiting === "string" ? entry.waiting : (typeof response.waiting === "string" ? response.waiting : null);
  const text = pick(entry.text, entry.question, response.text, response.question);
  const options = entry.options ?? entry.choices ?? (Array.isArray(response.options) ? response.options : undefined);
  return { requestId, waiting, text, options };
}

function isValidAnswers(answers) {
  if (!Array.isArray(answers) || !answers.length || answers.length > MAX_QUESTION_ROWS) return false;
  let cells = 0;
  for (const row of answers) {
    if (!Array.isArray(row) || row.length === 0) return false;
    for (const cell of row) {
      if (typeof cell !== "string" || cell.length > MAX_QUESTION_CELL_CHARS) return false;
      cells += 1;
    }
  }
  return cells <= MAX_QUESTION_CELLS;
}

export function createManagement({ tasks, getTask, append, connected, send, stateDir, fail, settle, notify, recover }) {
  const requests = new Map();
  const previews = new Map();
  const locks = new Set();

  function rpc(project, request) {
    const subscriber = connected(project).find(s => !s.sessionID && s.capabilities.has(managementCapability));
    if (!subscriber) throw fail("No compatible plugin connected. Open this project in MultiTool and reload the updated plugin.");
    const id = randomUUID();
    const deliveryToken = randomUUID();
    const expires = Date.now() + 12000;
    return new Promise((resolve, reject) => {
      const finish = (error, value) => {
        clearTimeout(timer);
        requests.delete(id);
        if (error) reject(fail(error));
        else resolve(value);
      };
      const timer = setTimeout(() => finish("Plugin timeout. Check session state before retrying."), 12000);
      requests.set(id, { subscriber, deliveryToken, finish });
      send(subscriber, { id, type: "session.manage", directory: project, request, deliveryToken, expires });
    });
  }

  function respond(id, token, body) {
    const entry = requests.get(id);
    if (!entry || !tokenEquals(entry.deliveryToken, token)) throw fail("Invalid or expired request");
    if (body.claim === true && !entry.claimed) {
      entry.claimed = true;
      return;
    }
    if (!entry.claimed || body.claim || (!body.result && !body.error)) throw fail("Invalid management response");
    entry.finish(body.error, body.result);
  }

  function disconnect(subscriber) {
    for (const entry of requests.values()) {
      if (!subscriber || entry.subscriber === subscriber) entry.finish("Plugin disconnected. Reconcile before retrying.");
    }
  }

  async function execute(input) {
    const { operation, task_id, session_id, project, run_id } = input;
    if (typeof operation !== "string" || !Object.hasOwn(operations, operation)) throw fail("Unknown management operation");
    const isTaskQuestionOp = TASK_QUESTION_OPS.has(operation);
    const task = task_id ? getTask(task_id) : null;
    if (typeof project !== "string" || !project.trim()) throw fail("Project required");
    if (task && !["cancel_task", "get_task_team", "get_task_question", "reply_task_question"].includes(operation)) throw fail("Unexpected task_id");
    if (operation === "cancel_task" && !task) throw fail("task_id required");
    if (isTaskQuestionOp && (!task_id || !task)) throw fail("task_id required");
    if (isTaskQuestionOp && task && session_id && session_id !== task.targetSession) throw fail("Session mismatch");
    if (!isTaskQuestionOp && task && session_id) throw fail("Choose one target");
    const key = normalizeKeyDirectory(project);
    const routes = () => loadRoutes({ stateDir }).routes;
    if (!key || !routes().some(r => sameDirectory(r.project, key)) || (task && !sameDirectory(task.project, key))) {
      throw fail("Project is not registered or task belongs to another project");
    }
    if (isTaskQuestionOp) {
      if (terminal(task)) throw fail("Task is terminal");
      if (!task.messageID) throw fail("Run unverified");
    }
    const batch = ["preview_archive", "preview_delete", "confirm_delete"].includes(operation);
    const ids = batch ? input.ids : operation === "list_sessions" ? [] : [task?.targetSession ?? session_id];
    if (!Array.isArray(ids) || (operation !== "list_sessions" && !ids.length) || ids.length > 100 ||
        new Set(ids).size !== ids.length || ids.some(id => typeof id !== "string" || !/^ses_[A-Za-z0-9_-]+$/.test(id))) {
      throw fail("Exact session IDs required");
    }
    if (operation === "stop_session" && (typeof run_id !== "string" || !run_id.trim())) throw fail("Use run_id from get_session");
    if (locks.has(key)) throw fail("Another management operation is in progress");
    locks.add(key);
    try {
      const run = task?.messageID ? { messageID: task.messageID, startedAt: Date.parse(task.createdAt) } : undefined;
      const inspect = op => rpc(project, { op, ids, run });
      if (operation === "cancel_task") {
        if (task.status === "cancelled") {
          return { task_id: task.id, status: "cancelled", duplicate: true, cancellation: task.cancellation ?? null };
        }
        if (terminal(task)) return summary(task);
        if (task.status === "queued" && !task.dispatched) {
          task.cancellation = { queued: true, stopped: [], remaining: [] };
          return finish(task);
        }
        task.status = "cancelling";
        append(task);
        try {
          if (!run || task.wakeDeliveryStatus !== "delivered") throw fail("Delivery or run unverified. Reconcile after delivery.");
          if ([...tasks.values()].some(t => t !== task && t.targetSession === task.targetSession && !terminal(t))) {
            throw fail("Overlapping runs. Check MultiTool before retrying.");
          }
          const result = await inspect("stop");
          if (terminal(task)) return summary(task);
          task.cancellation = result;
          if (result.remaining?.length === 0 && stopped(result, task)) {
            return finish(task);
          }
          task.cancellation.reason = "Team stop unverified. Inspect get_task_team and retry cancel_task.";
        } catch (error) {
          if (terminal(task)) return summary(task);
          task.cancellation = { reason: error.message };
        }
        append(task);
        return summary(task);
      }
      if (operation === "stop_session") return rpc(project, { op: "stop", ids, single: true, runID: run_id });
      if (operation === "list_sessions") return inspect("list");
      if (operation === "get_session") return inspect("get");
      if (operation === "get_task_team") {
        const result = await inspect("team");
        return { ...result, ...(task && { task_id, task_status: task.status, runVerified: result.sessions[0]?.currentRun === true }) };
      }
      if (operation === "get_task_question") {
        const session = task.targetSession;
        const result = await rpc(project, { op: "get_task_question", ids: [session], run });
        const question = readTaskQuestion(result);
        if (!question || !question.requestId || !question.text || (question.waiting && question.waiting !== "question")) {
          throw fail("No pending question");
        }
        return { ok: true, project: key, task_id: task.id, session_id: session, request_id: question.requestId, waiting: "question", text: question.text, options: question.options, questions: result.questions };
      }
      if (operation === "reply_task_question") {
        const session = task.targetSession;
        if (typeof input.request_id !== "string" || !input.request_id.trim()) throw fail("request_id required");
        if (!isValidAnswers(input.answers)) throw fail("Invalid answers");
        const requestId = input.request_id.trim();
        let current = null;
        try {
          const result = await rpc(project, { op: "get_task_question", ids: [session], run });
          current = readTaskQuestion(result);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          // Infrastructure failures are not "question no longer current": they must surface.
          if (message !== "No pending question") throw error;
          return { ok: true, replied: false, stale: true, reason: "question no longer current" };
        }
        if (!current || !current.requestId) {
          return { ok: true, replied: false, stale: true, reason: "question no longer current" };
        }
        if (current.requestId !== requestId) {
          return { ok: true, replied: false, stale: true, reason: "question no longer current" };
        }
        if (current.waiting === "permission") throw fail("permission requests are never answered");
        if (current.waiting !== null && current.waiting !== "question") {
          return { ok: true, replied: false, stale: true, reason: "question no longer current" };
        }
        if (terminal(task) || task.status === "cancelling") throw fail("Task is no longer active");
        const replyResult = await rpc(project, { op: "reply_task_question", ids: [session], requestID: requestId, answers: input.answers, run });
        if (!replyResult || (replyResult.replied !== true && replyResult.replied !== "true")) {
          throw fail("Reply not confirmed");
        }
        return { ok: true, project: key, task_id: task.id, session_id: session, request_id: requestId, replied: true };
      }
      if (operation === "preview_archive") return inspect("get");
      if (operation === "archive_session" || operation === "restore_session") {
        ensureInactive(key, ids);
        return inspect(operation === "archive_session" ? "archive" : "restore");
      }
      const now = Date.now();
      for (const [token, preview] of previews) if (preview.expires < now) previews.delete(token);
      const preview = previews.get(input.token);
      if (operation === "confirm_delete") {
        if (input.confirmed !== true || !preview || preview.key !== key || JSON.stringify(ids) !== preview.ids) {
          throw fail("Fresh preview and explicit user confirmation required");
        }
        previews.delete(input.token);
      }
      const tree = await inspect("team");
      const all = tree.sessions.map(s => s.id);
      if (!tree.complete || !ids.every(id => all.includes(id)) || !tree.sessions.every(s =>
        idle(s) && sameDirectory(s.project, key) && Number.isFinite(s.updatedAt) && typeof s.title === "string")) {
        throw fail("Incomplete, active or unknown tree. Check MultiTool before retrying.");
      }
      ensureInactive(key, all);
      const revision = version(tree.sessions);
      if (operation === "preview_delete") {
        const token = randomUUID();
        previews.set(token, { key, ids: JSON.stringify(ids), revision, expires: now + 300000 });
        return { project: key, ids, ...tree, token, instruction: deletionRule,
          consequences: "История этих чатов и дочерних сессий будет удалена. Результаты Bridge и файлы сохранятся." };
      }
      if (revision !== preview.revision) throw fail("Tree changed. Preview and confirm again.");
      const result = await rpc(project, { op: "delete", ids, version: revision });
      const deleted = all.filter(id => result.deleted?.includes(id));
      for (const session of deleted) {
        const matches = routes().filter(r => r.session === session);
        if (matches.length && matches.every(r => sameDirectory(r.project, key))) removeRoute({ session }, { stateDir });
      }
      return { deleted, remaining: all.filter(id => !deleted.includes(id)) };
    } finally {
      locks.delete(key);
    }
  }

  async function reconcile(project, sessionID, checkResult = false) {
    const key = normalizeKeyDirectory(project);
    const report = { checked: 0, errors: [] };
    for (const task of tasks.values()) {
      if (terminal(task) || !task.messageID || !sameDirectory(key, task.project)) continue;
      report.checked += 1;
      try {
        const run = { messageID: task.messageID, startedAt: Date.parse(task.createdAt) };
        if (recover && checkResult && task.status === "accepted" && task.wakeDeliveryStatus === "delivered" &&
            (!sessionID || sessionID === task.targetSession)) {
          const result = await rpc(project, { op: "recover_result", ids: [task.targetSession], run });
          if (terminal(task)) continue;
          if (result.recovered && result.messageID === task.messageID && task.status === "accepted") {
            await recover(task, result.result);
            continue;
          }
        }
        const tree = await rpc(project, { op: "team", ids: [task.targetSession], run });
        if (terminal(task) || !tree.complete || !tree.sessions[0]?.currentRun) continue;
        if (task.status === "cancelling" && !locks.has(key) && task.wakeDeliveryStatus === "delivered" && stopped(tree, task)) {
          task.cancellation = { ...tree, remaining: [], stopped: [], finished: tree.sessions.map(s => s.id) };
          finish(task);
          continue;
        }
        const blocks = tree.sessions.filter(s => s.currentRun && ["permission", "question"].includes(s.waiting));
        const previous = task.blocks ?? [];
        if (sessionID && !blocks.some(s => s.id === sessionID) && !previous.some(s => s.id === sessionID)) continue;
        task.blocks = blocks.map(s => ({ id: s.id, waiting: s.waiting, requestID: s.requestID }));
        if (JSON.stringify(task.blocks) === JSON.stringify(previous)) continue;
        append(task);
        for (const block of task.blocks) {
          if (!block.requestID || previous.some(s => s.requestID === block.requestID)) continue;
          notify(task, block);
        }
      } catch (error) {
        report.errors.push({ task_id: task.id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return report;
  }

  function ensureInactive(key, ids) {
    if ([...tasks.values()].some(t => sameDirectory(t.project, key) && ids.includes(t.targetSession) && !terminal(t))) {
      throw fail("Active Bridge task");
    }
  }

  function summary(task) {
    return { task_id: task.id, status: task.status, cancellation: task.cancellation };
  }

  function finish(task) {
    task.status = "cancelled";
    task.updatedAt = new Date().toISOString();
    task.blocks = [];
    append(task);
    settle(task);
    return summary(task);
  }

  return { execute, respond, disconnect, reconcile, locked: project => locks.has(normalizeKeyDirectory(project)) };
}
