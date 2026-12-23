import path from "node:path";
import { registerProjectRoute } from "../shared/routes.mjs";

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
  console.log(`Usage: agent-bridge register-project --project <abs> --codex-thread <uuid> [options]

Registers a project-only route: binds a working tree to a Codex thread without
requiring an existing MultiTool session (ses_...). create-session then allows this
project and the plugin with the matching directory; the created session is
registered as a normal project + session route afterwards.

Options:
  --project <path>       absolute working tree directory (required)
  --codex-thread <uuid>  Codex thread id (required)
  --label <text>         optional label
  --state-dir <path>     state dir (default %LOCALAPPDATA%/AgentBridge)
  --json                 print machine-readable JSON
  --help                 show this help`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  if (!args.project || typeof args.project !== "string" || !args.project.trim()) {
    console.error("register-project requires --project <abs>");
    process.exit(1);
  }

  const thread = args["codex-thread"] ?? args.thread;

  if (!thread || typeof thread !== "string") {
    console.error("register-project requires --codex-thread <uuid>");
    process.exit(1);
  }

  const options = {};

  if (typeof args["state-dir"] === "string" && args["state-dir"].trim()) {
    options.stateDir = path.resolve(args["state-dir"].trim());
  }

  let result;

  try {
    result = registerProjectRoute({ project: args.project, codexThread: thread, label: args.label }, options);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }

  if (args.json) {
    console.log(JSON.stringify({ route: result.route, replaced: result.replaced, file: result.file }, null, 2));
  } else {
    console.log(
      `${result.replaced ? "Updated" : "Registered"} project ${result.route.project} (thread ${result.route.codexThread}, project-only route, no session yet)`
    );
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
