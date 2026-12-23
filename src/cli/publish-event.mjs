import { isLoopbackUrl, postJson, requestJson } from "../shared/http.mjs";
import { DEFAULT_SERVICE_URL } from "../plugin/agent-bridge-plugin.mjs";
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
  console.log(`Usage: node src/cli/publish-event.mjs --session ses_... --text "message" [options]

Options:
  --session <ses_...>      target MultiTool session id
  --text <text>            text of the new user message
  --directory <path>       optional project directory filter
  --source <name>          optional event source label
  --url <url>              event service url (default ${DEFAULT_SERVICE_URL})
  --token <token>          bearer token (default from local .agent-bridge/token)
  --token-file <path>      local token file (default .agent-bridge/token)
  --wait-delivery <ms>     wait for delivery result (default 30000 when flag is set without value)
  --json                   print machine-readable JSON
  --help                   show this help`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  const serviceUrl = String(args.url ?? process.env.AGENT_BRIDGE_URL ?? DEFAULT_SERVICE_URL);

  if (!isLoopbackUrl(serviceUrl)) {
    console.error("Refusing non-loopback event service url");
    process.exit(1);
  }

  const token = args.token ?? process.env.AGENT_BRIDGE_TOKEN ?? readLocalToken({ tokenFile: args["token-file"] });

  if (!token) {
    console.error("No local token found; pass --token or --token-file");
    process.exit(1);
  }

  const authHeaders = { Authorization: `Bearer ${token}` };
  const type = String(args.type ?? "wake");

  if (type === "wake") {
    if (!args.session || typeof args.session !== "string") {
      console.error("--session ses_... is required for wake events");
      process.exit(1);
    }

    if (!args.text || typeof args.text !== "string") {
      console.error("--text is required for wake events");
      process.exit(1);
    }
  }

  const body = { type };

  if (type === "wake") {
    body.sessionID = args.session;
    body.text = args.text;
  }

  if (typeof args.directory === "string") body.directory = args.directory;
  if (typeof args.source === "string") body.source = args.source;

  let event;

  try {
    const response = await postJson(new URL("/publish", serviceUrl), body, { timeoutMs: 10000, headers: authHeaders });
    event = response.json;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  let delivery = null;
  let timedOut = false;
  let waitRequested = false;
  let waitMs = 30000;

  if (args["wait-delivery"] !== undefined) {
    waitRequested = true;

    if (args["wait-delivery"] !== true) {
      const parsed = Number.parseInt(String(args["wait-delivery"]), 10);

      if (Number.isFinite(parsed) && parsed >= 0) waitMs = parsed;
    }

    try {
      const url = new URL("/deliveries/wait", serviceUrl);
      url.searchParams.set("eventId", event.id);
      url.searchParams.set("timeoutMs", String(waitMs));

      const response = await requestJson(url, { timeoutMs: waitMs + 5000, headers: authHeaders });
      delivery = response.json?.delivery ?? null;
      timedOut = Boolean(response.json?.timedOut);
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ event, delivery, timedOut }, null, 2));
  } else {
    console.log(`Published ${event.id} seq=${event.seq} type=${event.type}${event.sessionID ? ` session=${event.sessionID}` : ""}`);

    if (waitRequested) {
      if (delivery) {
        console.log(`Delivery: ${delivery.status} event=${delivery.eventId}${delivery.sessionID ? ` session=${delivery.sessionID}` : ""}${delivery.responseStatus ? ` http=${delivery.responseStatus}` : ""}${delivery.detail ? ` detail=${delivery.detail}` : ""}`);
      } else if (timedOut) {
        console.log(`Delivery: timed out after ${waitMs} ms`);
      }
    }
  }

  if (waitRequested && (!delivery || delivery.status !== "delivered")) {
    process.exit(2);
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
