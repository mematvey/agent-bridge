import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadRoutes, registerRoute, removeRoute } from "../shared/routes.mjs";
import { resolveRoutesFile } from "../shared/routes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

function parseArgs(argv) {
  const args = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === "--help" || arg === "-h") {
      args.help = true;
      continue;
    }

    if (!arg.startsWith("--")) {
      if (!args.command) args.command = arg;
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
  console.log(`Usage: node src/cli/registry.mjs <command> [options]

Commands:
  register   Register or update project route
  list       List registered routes (no secrets)
  remove     Remove route by --project or --session
  file       Print routes file path

Options:
  --project <path>         project directory
  --session <ses_...>      MultiTool session id
  --codex-thread <uuid>    optional Codex thread id
  --agent-id <id>          optional Paperclip agent id
  --company-id <id>        optional Paperclip company id
  --paperclip-project <id> optional Paperclip project id
  --label <text>           optional label
  --add                    add another session route for an existing project (keep existing routes)
  --state-dir <path>       state dir (default %LOCALAPPDATA%/AgentBridge)
  --json                   print machine-readable JSON
  --help                   show this help`);
}

function selector(args) {
  const options = {};

  if (typeof args["state-dir"] === "string" && args["state-dir"].trim()) options.stateDir = path.resolve(args["state-dir"].trim());

  return options;
}

function routeInput(args) {
  return {
    project: args.project,
    session: args.session,
    codexThread: args["codex-thread"] ?? args.thread ?? null,
    agentId: args["agent-id"] ?? args.agentId,
    companyId: args["company-id"] ?? args.companyId,
    projectId: args["paperclip-project-id"],
    paperclipProjectId: args["paperclip-project"] ?? args["paperclip-project-id"],
    label: args.label
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  const command = args.command || "list";
  const options = selector(args);

  if (args.add === true) options.add = true;

  if (command === "register") {
    if (!args.project || !args.session) {
      console.error("register requires --project and --session");
      process.exit(1);
    }

    const result = registerRoute(routeInput(args), options);

    if (args.json) console.log(JSON.stringify({ route: result.route, replaced: result.replaced, file: result.file }, null, 2));
    else console.log(`${result.replaced ? "Updated" : "Registered"} ${result.route.project} -> ${result.route.session}${result.route.codexThread ? ` (thread ${result.route.codexThread})` : ""}`);

    return;
  }

  if (command === "list") {
    const routes = loadRoutes(options).routes;

    if (args.json) console.log(JSON.stringify({ file: resolveRoutesFile(options), routes }, null, 2));
    else if (routes.length === 0) console.log("No routes registered");
    else for (const route of routes) console.log(`${route.project} | ${route.session} | thread=${route.codexThread ?? "-"} | agent=${route.agentId ?? "-"} | paperclipProject=${route.paperclipProjectId ?? route.projectId ?? "-"}`);

    return;
  }

  if (command === "remove") {
    if (!args.project && !args.session) {
      console.error("remove requires --project or --session");
      process.exit(1);
    }

    const result = removeRoute({ project: args.project, session: args.session }, options);

    if (args.json) console.log(JSON.stringify({ removed: result.removed }, null, 2));
    else console.log(result.removed ? `Removed ${result.removed} route(s)` : "No matching route");

    return;
  }

  if (command === "file") {
    console.log(resolveRoutesFile(options));
    return;
  }

  console.error(`Unknown command: ${command}`);
  process.exit(1);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === pathToFileURL(path.join(ROOT, "src", "cli", "registry.mjs")).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
