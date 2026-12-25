import { readLocalToken } from "../shared/auth.mjs";
import { loadRoutes, normalizeRoute, registerRoute } from "../shared/routes.mjs";
import { resolveStateDir, sameDirectory } from "../shared/state.mjs";
import { validateThreadId } from "../shared/routes.mjs";
import { EFFORTS, isValidEffort, isValidModel } from "../shared/task-contract.mjs";
import { ACCESS_MODES, isValidAccessMode } from "../shared/session-access.mjs";
import { createSession } from "./create-session.mjs";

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
  console.log(`Usage: node src/cli/submit-task.mjs --session ses_... --project <path> --prompt "task" [options]

Options:
  --session <ses_...>      target MultiTool session (required for work tasks)
  --project <path>         target project directory (required for work tasks)
  --prompt <text>          task prompt
  --new-session            create a fresh MultiTool session in --project first
                           (does not replace existing routes; adds a new one)
  --allow-parallel         with --new-session: allow the task even if another
                           task is already active in this working tree
  --title <text>           title for --new-session (default "New chat")
  --effort <level>         reasoning effort: medium | high | max (optional; default high)
  --access-mode <mode>     confirmation mode for the NEW session with --new-session:
                           normal (default behavior) | allow-all (explicit full access,
                           MultiTool chatSecurityLevel=permissive for this session only).
                           Omit to use the persistent agent-bridge default (if set).
                           --access-mode allow-all is refused for an existing --session.
  --model <provider/model> optional per-task model override, e.g. deepseek/multitool-fast
  --codex-thread <uuid>    Codex thread for the new route (default: CODEX_THREAD_ID env)
  --idempotency-key <key>  optional client idempotency key (also for the create-session request)
  --source <name>          optional source label
  --url <url>              event service url (default http://127.0.0.1:47821)
  --token <token>          bearer token (default from local state token file)
  --token-file <path>      local token file
  --json                   print machine-readable JSON
  --help                   show this help`);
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

  const newSession = args["new-session"] === true;

  if (!newSession && (!args.session || typeof args.session !== "string")) {
    console.error("--session ses_... is required (or pass --new-session)");
    process.exit(1);
  }

  if (!args.project || typeof args.project !== "string") {
    console.error("--project is required");
    process.exit(1);
  }

  if (!args.prompt || typeof args.prompt !== "string") {
    console.error("--prompt is required");
    process.exit(1);
  }

  let effort;

  if (args.effort !== undefined) {
    if (args.effort === true || !isValidEffort(args.effort)) {
      const error = `--effort must be one of: ${EFFORTS.join(", ")}`;
      console.error(error);
      if (args.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
      process.exit(1);
    }

    effort = args.effort;
  }

  let model;

  if (args.model !== undefined) {
    if (args.model === true || !isValidModel(args.model)) {
      const error = "--model must be in providerID/modelID format (e.g. deepseek/multitool-fast)";
      console.error(error);
      if (args.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
      process.exit(1);
    }

    model = args.model;
  }

  let accessMode;

  if (args["access-mode"] !== undefined) {
    if (args["access-mode"] === true || !isValidAccessMode(args["access-mode"])) {
      const error = `--access-mode must be one of: ${ACCESS_MODES.join(", ")}`;
      console.error(error);
      if (args.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
      process.exit(1);
    }

    accessMode = args["access-mode"];
  }

  if (!newSession && accessMode !== undefined && accessMode !== "normal") {
    const error = `--access-mode ${accessMode} can only be applied to a new session (--new-session); existing sessions are not modified`;
    console.error(error);
    if (args.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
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

  let targetSession = typeof args.session === "string" ? args.session : null;
  let createdSession = null;
  let route = null;

  if (newSession) {
    const stateDir = resolveStateDir({ stateDir: args["state-dir"] });
    let thread = null;

    try {
      const explicitThread = args["codex-thread"] ?? args.thread;

      if (explicitThread !== undefined) {
        thread = validateThreadId(explicitThread);
      } else {
        const existing = loadRoutes({ stateDir }).routes;
        const matching = existing.filter((item) => sameDirectory(item.project, args.project));
        const uniqueThreads = [...new Set(matching.map((item) => item.codexThread).filter((value) => typeof value === "string" && value))];

        if (uniqueThreads.length === 1) {
          thread = uniqueThreads[0];
        } else if (uniqueThreads.length > 1) {
          const error = "cannot determine Codex thread: project routes have multiple threads; pass --codex-thread (CODEX_THREAD_ID env is ignored when routes are ambiguous)";
          console.error(error);
          if (args.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
          process.exit(1);
        } else {
          thread = validateThreadId(process.env.CODEX_THREAD_ID ?? null);
        }
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }

    if (!thread) {
      const error = "cannot determine Codex thread: pass --codex-thread, set CODEX_THREAD_ID, or register a route with a thread for this project";
      console.error(error);
      if (args.json) console.log(JSON.stringify({ ok: false, error }, null, 2));
      process.exit(1);
    }

    const created = await createSession(
      {
        project: args.project,
        title: typeof args.title === "string" && args.title.trim() ? args.title.trim() : "New chat",
        url: serviceUrl,
        token,
        "token-file": args["token-file"],
        "wait-ms": args["wait-ms"],
        "access-mode": accessMode,
        "idempotency-key": typeof args["idempotency-key"] === "string" ? `${args["idempotency-key"]}:session` : undefined
      },
      { fetchImpl: fetch }
    );

    if (!created.ok || !created.sessionID) {
      const error = created.error ?? "session create failed";
      console.error(error);
      if (args.json) console.log(JSON.stringify({ ok: false, stage: "create-session", ...created, error }, null, 2));

      const uncertain = Boolean(created.uncertain) || created.status === "pending" || created.status === "uncertain";
      process.exit(uncertain ? 3 : 1);
    }

    createdSession = created;
    targetSession = created.sessionID;

    const registered = registerRoute(
      {
        project: args.project,
        session: targetSession,
        codexThread: thread,
        label: typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined
      },
      { stateDir, add: true }
    );
    route = registered.route;
  }

  const body = {
    targetSession,
    project: args.project,
    prompt: args.prompt
  };

  if (newSession) body.newSession = true;
  const effectiveAccessMode = newSession ? createdSession?.accessMode : accessMode;
  if (effectiveAccessMode) body.accessMode = effectiveAccessMode;
  if (effort) body.effort = effort;
  if (model) body.model = model;
  if (args["allow-parallel"] === true) body.allowParallel = true;
  if (typeof args.source === "string") body.source = args.source;
  if (typeof args["idempotency-key"] === "string") body.idempotencyKey = args["idempotency-key"];
  if (route?.codexThread) body.codexThread = route.codexThread;

  let response;

  try {
    response = await fetch(new URL("/tasks", parsedUrl), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        Authorization: `Bearer ${token}`
      },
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

  if (args.json) {
    console.log(
      JSON.stringify(
        {
          ...json,
          ...(createdSession
            ? {
                sessionCreated: true,
                sessionRequestId: createdSession.requestId,
                accessMode: createdSession.accessMode,
                chatSecurityLevel: createdSession.chatSecurityLevel ?? null
              }
            : accessMode
              ? { accessMode }
              : {}),
          targetSession,
          ...(route ? { route: { project: route.project, session: route.session, codexThread: route.codexThread ?? null } } : {})
        },
        null,
        2
      )
    );
  } else {
    console.log(`Task ${json.taskId} queued (event=${json.eventId}${json.reused ? ", reused" : ""})`);
    if (createdSession) console.log(`New session: ${targetSession} (route saved${route?.codexThread ? `, thread ${route.codexThread}` : ""})`);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
