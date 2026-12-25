import { readLocalToken } from "../shared/auth.mjs";
import { ACCESS_MODES, isValidAccessMode } from "../shared/session-access.mjs";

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
  console.log(`Usage: node src/cli/create-session.mjs --project <abs> --title "<title>" [options]

Creates a new empty MultiTool session in the given working tree via the connected
MultiTool plugin (SSE session.create -> client.session.create). Does not spend LLM
tokens and does not require an existing session.

Options:
  --project <path>          registered working tree directory (required)
  --title <text>            chat title (default: "New chat")
  --access-mode <mode>      confirmation mode for the NEW session:
                            normal (default behavior) | allow-all (explicit full access,
                            MultiTool chatSecurityLevel=permissive for this session only).
                            Omit to use the persistent agent-bridge default (if set).
                            Existing sessions are never modified.
  --url <url>               event service url (default http://127.0.0.1:47821)
  --token <token>           bearer token (default from local state token file)
  --token-file <path>       local token file
  --wait-ms <ms>            long-poll wait for the technical result (default 30000)
  --idempotency-key <key>   optional client idempotency key
  --json                    print machine-readable JSON
  --help                    show this help`);
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export async function createSession(args, { fetchImpl = fetch } = {}) {
  const serviceUrl = String(args.url ?? process.env.AGENT_BRIDGE_URL ?? "http://127.0.0.1:47821");
  let parsedUrl;

  try {
    parsedUrl = new URL(serviceUrl);
  } catch {
    return { ok: false, error: "Invalid service url" };
  }

  if (!LOOPBACK.has(parsedUrl.hostname)) {
    return { ok: false, error: "Refusing non-loopback event service url" };
  }

  if (!args.project || typeof args.project !== "string" || !args.project.trim()) {
    return { ok: false, error: "--project is required" };
  }

  let accessMode;
  if (args["access-mode"] !== undefined) {
    if (!isValidAccessMode(args["access-mode"])) {
      return { ok: false, error: `--access-mode must be one of: ${ACCESS_MODES.join(", ")}` };
    }
    accessMode = args["access-mode"];
  }

  const token = args.token ?? process.env.AGENT_BRIDGE_TOKEN ?? readLocalToken({
    tokenFile: args["token-file"],
    projectDir: args.project
  });

  if (!token) return { ok: false, error: "No local token found; pass --token or --token-file" };

  const waitMs = Number.parseInt(args["wait-ms"] ?? "30000", 10);
  const body = { project: args.project.trim(), title: typeof args.title === "string" && args.title.trim() ? args.title.trim() : "New chat" };

  if (accessMode) body.accessMode = accessMode;
  if (typeof args["idempotency-key"] === "string") body.idempotencyKey = args["idempotency-key"];

  let created;

  try {
    const response = await fetchImpl(new URL("/session-requests", parsedUrl), {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body)
    });

    created = await response.json().catch(() => null);

    if (!response.ok) {
      return { ok: false, error: created?.error ?? `HTTP ${response.status}`, status: response.status };
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }

  if (!created?.requestId) return { ok: false, error: "service returned no requestId" };

  const boundedWait = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : 0;
  let settled;

  try {
    const waited = await fetchImpl(new URL(`/session-requests/${encodeURIComponent(created.requestId)}?waitMs=${boundedWait}`, parsedUrl), {
      headers: { Accept: "application/json", Authorization: `Bearer ${token}` }
    });

    settled = await waited.json().catch(() => null);

    if (!waited.ok) return { ok: false, error: settled?.error ?? `HTTP ${waited.status}`, requestId: created.requestId };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error), requestId: created.requestId, uncertain: true };
  }

  const base = {
    requestId: created.requestId,
    reused: Boolean(created.reused ?? created.reused),
    eventId: created.eventId ?? null,
    accessMode: settled?.accessMode ?? created?.accessMode ?? "normal",
    accessSource: settled?.accessSource ?? created?.accessSource ?? "default",
    chatSecurityLevel: settled ? (settled.chatSecurityLevel ?? null) : (created?.chatSecurityLevel ?? null)
  };

  if (settled?.status === "created" && settled.sessionID) {
    if (base.accessMode === "allow-all" && base.chatSecurityLevel !== "permissive") {
      return {
        ok: false,
        ...base,
        status: "failed",
        error: "MultiTool did not apply chatSecurityLevel=permissive for allow-all; session not accepted"
      };
    }

    return {
      ok: true,
      ...base,
      status: "created",
      sessionID: settled.sessionID,
      project: settled.project,
      title: settled.title
    };
  }

  if (settled?.status === "failed") {
    return { ok: false, ...base, status: "failed", error: settled.error ?? "session create failed" };
  }

  if (settled?.status === "pending") {
    return { ok: false, ...base, status: "pending", timedOut: true, uncertain: true, error: "session create timed out; do not retry automatically" };
  }

  return { ok: false, ...base, status: settled?.status ?? "uncertain", uncertain: true, error: settled?.error ?? "session create result is uncertain" };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  const result = await createSession(args);

  if (args.json) console.log(JSON.stringify(result, null, 2));
  else if (result.ok)
    console.log(
      `Created session ${result.sessionID} in ${result.project} (request=${result.requestId}, access=${result.accessMode}${
        result.chatSecurityLevel ? `/${result.chatSecurityLevel}` : ""
      })`
    );
  else console.error(result.error ?? "session create failed");

  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && new URL(import.meta.url).href === new URL(`file:///${process.argv[1].replace(/\\/g, "/")}`).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
