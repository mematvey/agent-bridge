import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { installPlugin } from "../install/plugin-provisioning.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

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
  console.log(`Usage: node src/cli/provision-plugin.mjs [options]

Idempotently registers agent-bridge plugin in MultiTool global config.
Does not start the service. Restart MultiTool after changing plugin config.

Options:
  --config <path>          default %USERPROFILE%\\.config\\gigatool\\opencode.json
  --project-config <path>  optional legacy project config to inspect (default <project>/opencode.json)
  --project <dir>          project directory (used only to warn about local opencode.json)
  --service-url <url>      default http://127.0.0.1:47821
  --dry-run                show planned change without writing
  --json                   print machine-readable JSON
  --help                   show this help`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return;
  }

  const project = typeof args.project === "string" ? path.resolve(args.project) : path.dirname(ROOT);
  const home = process.env.USERPROFILE || process.env.HOME || "";
  const defaultConfig = path.join(home, ".config", "gigatool", "opencode.json");
  const configFile = args.config ? path.resolve(args.config) : defaultConfig;
  const projectConfig = args["project-config"] ? path.resolve(args["project-config"]) : path.join(project, "opencode.json");
  const serviceUrl = typeof args["service-url"] === "string" ? args["service-url"] : "http://127.0.0.1:47821";

  if (!["127.0.0.1", "localhost", "::1", "[::1]"].includes(new URL(serviceUrl).hostname)) {
    console.error("service-url must be loopback");
    process.exit(1);
  }

  const plan = installPlugin({
    configFile,
    projectDir: project,
    serviceUrl,
    write: !args["dry-run"]
  });
  const localPlan = plan.projectDir && plan.projectConfigWarning === null
    ? installPlugin({ configFile: projectConfig, projectDir: project, serviceUrl, write: false })
    : null;
  const output = { ...plan, projectConfig };

  if (args.json) console.log(JSON.stringify(output, null, 2));
  else {
    console.log(`Plugin config: ${plan.configFile}`);
    console.log(`Action: ${plan.action} (entries matched: ${plan.matched}, written: ${plan.changed})`);
    if (plan.projectConfigWarning) console.log(`Warning: ${plan.projectConfigWarning}`);
    if (localPlan?.matched > 0) console.log(`Warning: local plugin is also present in ${projectConfig}; remove it to avoid duplicate registration`);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === pathToFileURL(path.join(ROOT, "src", "cli", "provision-plugin.mjs")).href) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
