import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadCredentials, redactCredential, removeCredential, resolveCredentialsFile, setCredential } from "../shared/paperclip-config.mjs";

function parseArgs(argv) {
  const args = { _: [] };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }

    if (!arg.startsWith("--")) {
      args._.push(arg);
      continue;
    }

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
  console.log(`Usage: node src/cli/credentials.mjs <set|list|remove> [options]

Per-agent Paperclip credentials stored in <state>/paperclip/credentials.json
(outside routes.json; values are never printed by list).

Commands:
  set      Store/update credentials for one agentId
  list     List configured agents and whether secrets are configured (redacted)
  remove   Remove credentials for one agentId

Options:
  --agent-id <id>            Paperclip agent id
  --api-key <key>            Paperclip API key (set only)
  --webhook-token <token>    Paperclip webhook token (set only)
  --company-id <id>          optional Paperclip company id
  --paperclip-project <id>   optional Paperclip project id
  --project-id <id>          alias for --paperclip-project
  --session <ses_...>        optional MultiTool session route
  --project <path>           optional project route directory
  --codex-thread <uuid>      optional Codex thread route
  --state-dir <path>         state dir (default %LOCALAPPDATA%/AgentBridge)
  --json                     machine-readable output
  --help                     show this help`);
}

function parseOptions(args) {
  const options = {};

  if (typeof args["state-dir"] === "string" && args["state-dir"].trim()) options.stateDir = path.resolve(args["state-dir"].trim());

  return options;
}

function publicCredential(agentId, credential) {
  const source = credential && typeof credential === "object" ? credential : {};
  const route = source.route && typeof source.route === "object" ? source.route : {};
  const merged = { ...source, ...route };

  return {
    agentId,
    companyId: merged.companyId ?? null,
    paperclipProjectId: merged.paperclipProjectId ?? merged.projectId ?? null,
    session: merged.targetSession ?? merged.session ?? null,
    project: merged.project ?? null,
    codexThread: merged.codexThread ?? null,
    apiKey: redactCredential(merged).apiKey,
    webhookToken: redactCredential(merged).webhookToken
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  const command = args._[0] ?? "list";
  const options = parseOptions(args);

  if (command === "set") {
    const agentId = typeof args["agent-id"] === "string" ? args["agent-id"].trim() : "";

    if (!agentId) {
      console.error("set requires --agent-id");
      process.exit(1);
    }

    const patch = {};

    if (typeof args["api-key"] === "string") patch.apiKey = args["api-key"];
    if (typeof args["webhook-token"] === "string") patch.webhookToken = args["webhook-token"];
    if (typeof args["company-id"] === "string") patch.companyId = args["company-id"];

    const projectId = args["paperclip-project"] ?? args["project-id"];

    if (typeof projectId === "string") {
      patch.projectId = projectId;
      patch.paperclipProjectId = projectId;
    }

    if (typeof args.session === "string") patch.session = args.session;
    if (typeof args.project === "string") patch.project = args.project;
    if (typeof args["codex-thread"] === "string") patch.codexThread = args["codex-thread"];

    if (Object.keys(patch).length === 0) {
      console.error("set requires at least one credential/route field");
      process.exit(1);
    }

    const result = setCredential(agentId, patch, options);

    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(`Credentials saved for agentId=${result.agentId} fields=${result.fields.join(",")}`);

    return;
  }

  if (command === "list") {
    const { file, credentials } = loadCredentials(options);
    const list = Object.entries(credentials).map(([agentId, credential]) => publicCredential(agentId, credential));

    if (args.json) console.log(JSON.stringify({ file, credentials: list }, null, 2));
    else if (list.length === 0) console.log("No Paperclip credentials configured");
    else for (const item of list) console.log(`${item.agentId} | session=${item.session ?? "-"} | project=${item.project ?? "-"} | paperclipProject=${item.paperclipProjectId ?? "-"} | apiKey=${item.apiKey} | webhookToken=${item.webhookToken}`);

    return;
  }

  if (command === "remove") {
    const agentId = typeof args["agent-id"] === "string" ? args["agent-id"].trim() : "";

    if (!agentId) {
      console.error("remove requires --agent-id");
      process.exit(1);
    }

    const result = removeCredential(agentId, options);

    if (args.json) console.log(JSON.stringify(result, null, 2));
    else console.log(result.removed ? `Removed credentials for agentId=${agentId}` : "No credentials for that agentId");

    return;
  }

  console.error(`Unknown command: ${command}`);
  process.exit(1);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
