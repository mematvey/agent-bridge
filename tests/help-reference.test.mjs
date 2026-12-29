import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "src", "cli", "agent-bridge.mjs");
const MCP_SERVER = path.join(ROOT, "src", "mcp", "server.mjs");
const TESTS_DIR = path.join(ROOT, "tests");
const TMP_ROOT = path.join(TESTS_DIR, "tmp");
const TEST_TOKEN = "test-local-token-0123456789abcdef";

function mkTmp(prefix = "ab-help-") {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  return fs.mkdtempSync(path.join(TMP_ROOT, prefix));
}

function rmTmp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* ignore */
  }
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: ROOT, windowsHide: true });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function toolText(result) {
  return result?.content?.map((item) => item?.text ?? "").join("") ?? "";
}

// Commands documented in the справочник (CLI + session-management operations).
const EXPECTED_COMMANDS = [
  "start",
  "status",
  "stop",
  "daemon start",
  "daemon stop",
  "daemon recover",
  "daemon status",
  "register",
  "register-project",
  "list",
  "routes",
  "credentials",
  "submit-result",
  "submit-task",
  "create-session",
  "session-access",
  "retry-notification",
  "list-sessions",
  "get-session",
  "get-task-team",
  "cancel-task",
  "stop-session",
  "archive-session",
  "restore-session",
  "preview-archive",
  "preview-delete",
  "confirm-delete",
  "help"
];

function writePersistenceFile(stateDir, file) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(path.join(stateDir, "session-access.json"), `${JSON.stringify(file, null, 2)}\n`, "utf8");
}

test("agent-bridge help prints every documented CLI command and session-management operation", async () => {
  const { code, stdout } = await runCli(["help"]);
  assert.equal(code, 0, "help exits 0");

  for (const command of EXPECTED_COMMANDS) {
    assert.ok(stdout.includes(command), `help output must list "${command}"`);
  }
});

test("справочник lists parameters, defaults, limitations and examples for key commands", async () => {
  const { code, stdout } = await runCli(["help"]);
  assert.equal(code, 0);

  const needles = [
    "--project",
    "--state-dir",
    "--json",
    "--non-interactive",
    "--wait-ms",
    "--ids",
    "--run-id",
    "--access-mode",
    "--new-session"
  ];
  for (const needle of needles) {
    assert.ok(stdout.includes(needle), `help must document parameter ${needle}`);
  }

  assert.match(stdout, /default/i, "help must document defaults (e.g. --wait-ms default)");
  assert.match(stdout, /30000/, "help must document the wait_ms default (30000)");
  assert.match(stdout, /example/i, "help must document examples");
  assert.match(stdout, /limitation/i, "help must document limitations");
});

test("справочник has an effective-mode summary that reflects the persistent setting", async () => {
  // No persistent file: the default effective mode is normal.
  const emptyDir = mkTmp("ab-help-state-");
  try {
    const { code, stdout } = await runCli(["help", "--state-dir", emptyDir]);
    assert.equal(code, 0);
    assert.match(stdout, /effective/i, "help must show an effective-mode summary");
    assert.match(stdout, /normal/i, "default effective mode must be normal");
  } finally {
    rmTmp(emptyDir);
  }

  // Persistent allow-all: the effective mode must switch to allow-all/permissive.
  const allowDir = mkTmp("ab-help-state-");
  try {
    writePersistenceFile(allowDir, { mode: "allow-all", updatedAt: "2026-12-29T00:00:00.000Z" });
    const { code, stdout } = await runCli(["help", "--state-dir", allowDir]);
    assert.equal(code, 0);
    assert.match(stdout, /allow-all/i, "effective mode must follow the persistent allow-all setting");
    assert.match(stdout, /permissive/i, "effective mode summary must mention chatSecurityLevel=permissive");
  } finally {
    rmTmp(allowDir);
  }
});

test("справочник never leaks secrets (no tokens, no receipts, no Bearer values)", async () => {
  const stateDir = mkTmp("ab-help-state-");
  try {
    writePersistenceFile(stateDir, { mode: "allow-all", updatedAt: "2026-12-29T00:00:00.000Z" });

    const { code, stdout, stderr } = await runCli(["help", "--state-dir", stateDir]);
    assert.equal(code, 0);
    const mixed = `${stdout}\n${stderr}`;

    assert.equal(mixed.includes(TEST_TOKEN), false, "help must not print the local token");
    assert.equal(/Bearer\s+\S+/i.test(mixed), false, "help must not print Bearer tokens");
    // No receipt/session-id-like values (UUID shaped) may appear.
    assert.equal(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i.test(mixed),
      false,
      "help must not print receipt/UUID values"
    );
    assert.equal(/ses_[A-Za-z0-9_-]{8,}/i.test(mixed), false, "help must not print session ids");
  } finally {
    rmTmp(stateDir);
  }
});

test("bridge_help MCP tool exists and returns the same справочник", async (t) => {
  // The MCP client SDK is lazy-imported: it is not guaranteed to be installed in
  // this working tree (no node_modules), and the rest of this file must not die
  // because of it.
  let Client, StdioClientTransport;
  try {
    ({ Client } = await import("@modelcontextprotocol/sdk/client/index.js"));
    ({ StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js"));
  } catch (error) {
    t.skip(`MCP SDK not available (${error instanceof Error ? error.message : String(error)}); run npm install/ci to enable the bridge_help tool test`);
    return;
  }

  const stateDir = mkTmp("ab-help-state-");
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [MCP_SERVER],
    env: { ...process.env, AGENT_BRIDGE_STATE_DIR: stateDir },
    stderr: "pipe"
  });
  const client = new Client({ name: "help-reference-test-client", version: "1.0.0" });

  try {
    await client.connect(transport);
    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);

    assert.ok(names.includes("bridge_help"), `bridge_help tool missing; available: ${names.join(", ")}`);

    const result = await client.callTool({ name: "bridge_help", arguments: {} });
    const text = toolText(result);
    assert.ok(text.length > 0, "bridge_help must return a non-empty справочник");

    for (const command of EXPECTED_COMMANDS) {
      assert.ok(text.includes(command), `bridge_help must list "${command}"`);
    }
    assert.match(text, /effective/i, "bridge_help must include the effective-mode summary");

    // The MCP справочник must agree with the CLI help (same command list).
    const cliHelp = await runCli(["help", "--state-dir", stateDir]);
    for (const command of EXPECTED_COMMANDS) {
      assert.ok(cliHelp.stdout.includes(command), `CLI help must list "${command}"`);
    }
  } finally {
    await client?.close().catch(() => {});
    rmTmp(stateDir);
  }
});
