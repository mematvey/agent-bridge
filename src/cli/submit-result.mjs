import { readLocalToken } from "../shared/auth.mjs";

function parseArgs(argv) {
  const args = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }

    if (!arg.startsWith("--")) continue;

    const equals = arg.indexOf("=");

    if (equals !== -1) {
      args[arg.slice(2, equals)] = arg.slice(equals + 1);
      continue;
    }

    const next = argv[index + 1];

    if (next !== undefined && !next.startsWith("--")) {
      args[arg.slice(2)] = next;
      index += 1;
    } else {
      args[arg.slice(2)] = true;
    }
  }

  return args;
}

function printHelp() {
  console.log(`Usage: node src/cli/submit-result.mjs --task <task_...> --status completed|failed|uncertain [options]

Options:
  --task <task_...>        task id returned by POST /tasks
  --status <status>        completed, failed or uncertain
  --result <text>          compact result text (max 20000 chars)
  --error <text>           error text for failed/uncertain status
  --receipt <token>        task-specific receipt from the task prompt / POST /tasks response
  --delivery-id <id>       optional delivery id returned by POST /deliveries for this task
  --notify-wait-ms <ms>    bounded wait for Codex notification outcome (default 5000, max 30000)
  --url <url>              event service url (default http://127.0.0.1:47821)
  --token <token>          bearer token (default from local .agent-bridge/token)
  --token-file <path>      local token file (default .agent-bridge/token)
  --project <dir>          project directory used to resolve .agent-bridge/token
  --json                   print machine-readable JSON
  --help                   show this help`);
}

export function buildNotificationMessage(payload) {
  const status = payload?.notificationStatus;

  if (!status || status === "not_requested") return "";

  const retryHint = payload?.taskId
    ? ` Ручной повтор (без повторного запуска LLM, только сохранённый результат): retry-notification --task ${payload.taskId} --receipt <receipt>.`
    : " Ручной повтор: retry-notification --task <taskId> --receipt <receipt> (без повторного запуска LLM).";

  if (status === "deferred") {
    const done = payload.status === "completed" ? "Задача выполнена" : `Задача завершена (${payload.status})`;

    if (payload.notificationReason === "availability_unverified") {
      return `${done}, результат сохранён: не удалось проверить состояние Codex — уведомление в Codex отложено (deferred/availability_unverified). По команде пользователя результат будет отправлен позже без повторной работы.${retryHint}`;
    }

    return `${done}, результат сохранён. Codex выключен — уведомление в Codex отложено (deferred/offline). По команде пользователя результат будет отправлен позже без повторной работы.${retryHint}`;
  }

  if (status === "queued") {
    const reason = payload.notificationResumeError || payload.notificationReason || payload.notificationError || "resume failed";

    return `Результат поставлен в очередь Codex (queued)${payload.notificationQueueId ? `, queueId=${payload.notificationQueueId}` : ""}, но исходный чат не возобновлён (resume failed): ${reason}. Доставка не подтверждена; повторно не отправляется.`;
  }

  if (status === "delivered") {
    return `Уведомление Codex доставлено${payload.notificationResumed === true ? " (thread resumed)" : ""}.`;
  }

  if (status === "failed") {
    return `Уведомление Codex не доставлено (failed): ${payload.notificationError ?? "unknown error"}. Результат сохранён;${retryHint}`;
  }

  if (status === "uncertain") {
    return `Статус уведомления Codex неизвестен (uncertain): результат сохранён, требуется ручная проверка очереди/чата Codex, автоматический повтор не выполняется.${retryHint}`;
  }

  if (status === "delivering" || status === "pending") {
    return `Уведомление Codex ещё обрабатывается (${status}); итог не подтверждён.`;
  }

  return `Codex notification: ${status}`;
}

function withNotificationFields(base, task) {
  const payload = { ...base };

  if (task && typeof task === "object") {
    for (const field of [
      "notificationStatus",
      "notificationId",
      "notificationQueueId",
      "notificationResumed",
      "notificationReason",
      "notificationError",
      "notificationResumeError",
      "notificationSettled"
    ]) {
      if (task[field] !== undefined) payload[field] = task[field];
    }
  }

  return payload;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  const serviceUrl = String(args.url ?? process.env.AGENT_BRIDGE_URL ?? "http://127.0.0.1:47821");
  let parsedUrl;

  try {
    parsedUrl = new URL(serviceUrl);
  } catch {
    console.error("Invalid service url");
    process.exit(1);
  }

  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsedUrl.hostname)) {
    console.error("Refusing non-loopback event service url");
    process.exit(1);
  }

  if (!args.task || typeof args.task !== "string") {
    console.error("--task task_... is required");
    process.exit(1);
  }

  if (!["completed", "failed", "uncertain"].includes(args.status)) {
    console.error("--status must be completed, failed or uncertain");
    process.exit(1);
  }

  const token = args.token ?? process.env.AGENT_BRIDGE_TOKEN ?? readLocalToken({
    tokenFile: args["token-file"],
    projectDir: typeof args.project === "string" ? args.project : undefined
  });

  if (!token) {
    console.error("No local token found; pass --token or --token-file");
    process.exit(1);
  }

  const body = { status: args.status };

  if (typeof args.result === "string") body.result = args.result;
  if (typeof args.error === "string") body.error = args.error;
  if (typeof args["delivery-id"] === "string") body.deliveryId = args["delivery-id"];
  if (typeof args.receipt === "string") body.receipt = args.receipt;

  const target = new URL(`/tasks/${encodeURIComponent(args.task)}/result`, parsedUrl);
  const headers = {
    "Content-Type": "application/json",
    Accept: "application/json",
    Authorization: `Bearer ${token}`
  };

  if (typeof args.receipt === "string") headers["X-Task-Receipt"] = args.receipt;

  let response;

  try {
    response = await fetch(target, {
      method: "POST",
      headers,
      body: JSON.stringify(body)
    });
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  const text = await response.text();
  let json = null;

  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!response.ok) {
    console.error(json?.error ?? `HTTP ${response.status}`);
    process.exit(1);
  }

  let payload = json ?? {};
  const waitMsRaw = args["notify-wait-ms"] !== undefined ? Number.parseInt(String(args["notify-wait-ms"]), 10) : 5000;
  const waitMs = Number.isFinite(waitMsRaw) ? Math.max(0, Math.min(waitMsRaw, 30000)) : 5000;

  if (
    waitMs > 0 &&
    (payload.notificationStatus === "pending" || payload.notificationStatus === "delivering")
  ) {
    try {
      const taskUrl = new URL(`/tasks/${encodeURIComponent(args.task)}`, parsedUrl);
      taskUrl.searchParams.set("waitNotificationMs", String(waitMs));

      const taskResponse = await fetch(taskUrl, {
        method: "GET",
        headers: { Accept: "application/json", Authorization: `Bearer ${token}` }
      });

      if (taskResponse.ok) {
        const taskJson = await taskResponse.json();
        payload = withNotificationFields(payload, taskJson);
      }
    } catch {
    }
  }

  const message = buildNotificationMessage(payload);

  if (message) payload.notificationMessage = message;

  if (args.json) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    let line = `Result ${payload.status} task=${payload.taskId}${payload.duplicate ? " (already recorded)" : ""}`;

    if (payload.notificationStatus) {
      line += `; codex-notification=${payload.notificationStatus}`;
      if (payload.notificationQueueId) line += ` queueId=${payload.notificationQueueId}`;
      if (payload.notificationResumed === true) line += " resumed=true";
      else if (payload.notificationResumed === false) line += " resumed=false";
    }

    console.log(line);
    if (message) console.log(message);
  }
}

if (process.argv[1] && new URL(import.meta.url).href === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
