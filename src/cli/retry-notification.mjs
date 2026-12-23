import path from "node:path";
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
  console.log(`Usage: agent-bridge retry-notification --task <task_...> --receipt <token> [options]

Safe explicit retry of Codex result delivery for a task whose execution result
is already saved (status=completed, failed or uncertain) and whose
notificationStatus is failed or deferred (offline/availability_unverified/deferred). Uses the persisted
result and the same persisted Codex thread; does not re-run the task/LLM.
Refuses delivered/queued/delivering/pending/uncertain/not_requested notifications
to avoid duplicates (uncertain requires manual inspection of the Codex queue/thread).
Concurrent retries for the same task are rejected (in-progress lock).

Options:
  --task <task_...>       task id
  --receipt <token>       task-specific receipt (resultReceipt from POST /tasks)
  --url <url>             event service url (default http://127.0.0.1:47821)
  --token <token>         bearer token (default from local token file)
  --token-file <path>     local token file
  --json                  print machine-readable JSON
  --help                  show this help`);
}

export async function retryNotification(args, { fetchImpl = fetch } = {}) {
  const serviceUrl = String(args.url ?? process.env.AGENT_BRIDGE_URL ?? "http://127.0.0.1:47821");
  let parsedUrl;

  try {
    parsedUrl = new URL(serviceUrl);
  } catch {
    return { ok: false, error: "Invalid service url" };
  }

  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(parsedUrl.hostname)) {
    return { ok: false, error: "Refusing non-loopback event service url" };
  }

  if (typeof args.task !== "string" || !args.task.trim()) return { ok: false, error: "--task task_... is required" };

  if (typeof args.receipt !== "string" || !args.receipt.trim()) {
    return { ok: false, error: "--receipt is required (task resultReceipt)" };
  }

  const token =
    args.token ??
    process.env.AGENT_BRIDGE_TOKEN ??
    readLocalToken({
      tokenFile: args["token-file"],
      projectDir: typeof args.project === "string" ? args.project : undefined
    });

  if (!token) return { ok: false, error: "No local token found; pass --token or --token-file" };

  const target = new URL(`/tasks/${encodeURIComponent(args.task.trim())}/retry-notification`, parsedUrl);
  let response;

  try {
    response = await fetchImpl(target, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "X-Task-Receipt": args.receipt.trim()
      },
      body: JSON.stringify({ receipt: args.receipt.trim() })
    });
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), uncertain: true };
  }

  const text = await response.text();
  let json = null;

  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = null;
  }

  if (!response.ok) {
    return { ok: false, error: json?.error ?? `HTTP ${response.status}`, status: response.status };
  }

  const delivered = Boolean(json?.delivered);
  const queued = Boolean(json?.queued) || json?.notificationStatus === "queued";
  const deferred = Boolean(json?.deferred) || json?.notificationStatus === "deferred";
  const uncertain = Boolean(json?.uncertain) || json?.notificationStatus === "uncertain";
  const ok = delivered || queued;

  const result = {
    ok,
    delivered,
    queued,
    deferred,
    uncertain,
    taskId: json?.taskId ?? args.task.trim(),
    status: json?.status ?? null,
    notificationStatus: json?.notificationStatus ?? null,
    notificationId: json?.notificationId ?? null,
    notificationQueueId: json?.notificationQueueId ?? null,
    notificationResumed: json?.notificationResumed ?? null,
    notificationReason: json?.notificationReason ?? null,
    notificationResumeError: json?.notificationResumeError ?? null,
    notificationError: json?.notificationError ?? null
  };
  if (!ok) {
    if (uncertain) {
      result.error =
        json?.notificationError ??
        "Codex notification outcome is uncertain; saved result preserved, manual inspection of Codex queue/thread required, automatic retry refused";
    } else {
      result.error =
        json?.notificationError ??
        (deferred ? "Codex is still offline; notification remains deferred" : "codex notification retry failed");
    }
  }

  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  const result = await retryNotification(args);

  if (args.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (result.ok) {
    if (result.notificationStatus === "queued") {
      console.log(
        `Notification queued (not resumed) for task ${result.taskId}${result.notificationQueueId ? ` queueId=${result.notificationQueueId}` : ""}: ${result.notificationResumeError || result.notificationError || "resume failed"}`
      );
    } else {
      console.log(`Notification ${result.notificationStatus} for task ${result.taskId}`);
    }
  } else {
    console.error(result.error ?? "retry-notification failed");
  }

  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && new URL(import.meta.url).href === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}

void path;
