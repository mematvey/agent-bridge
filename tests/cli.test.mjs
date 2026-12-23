import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { TEST_TOKEN, createTempDir, removeDir, silentLogger, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "src", "cli", "publish-event.mjs");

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

test("publish-event CLI prints help and rejects non-loopback URLs", async () => {
  const help = await runCli(["--help"]);
  assert.equal(help.code, 0);
  assert.match(help.stdout, /Usage:/);

  const refused = await runCli(["--session", "ses_cli0", "--text", "x", "--url", "http://example.com:47821"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /non-loopback/);
});

test("publish-event CLI publishes wake event over local HTTP", async () => {
  const dir = createTempDir();
  const service = createEventService({
    port: 0,
    dataDir: dir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  try {
    await service.listen(0);
    const result = await runCli([
      "--session",
      "ses_cli1",
      "--text",
      "cli wake",
      "--url",
      service.url,
      "--token",
      TEST_TOKEN,
      "--json"
    ]);
    assert.equal(result.code, 0, result.stderr);

    const output = JSON.parse(result.stdout);
    assert.equal(output.event.type, "wake");
    assert.equal(output.event.sessionID, "ses_cli1");
    assert.equal(output.event.text, "cli wake");
    assert.equal(output.delivery, null);
    assert.equal(service.getHealth().events, 1);
  } finally {
    await service.close();
    removeDir(dir);
  }
});

test("publish-event CLI blocks for delivery result while plugin wakes session", async () => {
  const dir = createTempDir();
  const service = createEventService({
    port: 0,
    dataDir: dir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  const calls = [];
  const client = {
    session: {
      promptAsync: async (options) => {
        calls.push(options);
        return { response: { status: 204 } };
      }
    }
  };

  let bridge;

  try {
    await service.listen(0);
    bridge = createAgentBridge(
      { client, directory: ROOT },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const result = await runCli([
      "--session",
      "ses_cli2",
      "--text",
      "wake through cli",
      "--url",
      service.url,
      "--token",
      TEST_TOKEN,
      "--wait-delivery",
      "4000",
      "--json"
    ]);
    assert.equal(result.code, 0, result.stderr);

    const output = JSON.parse(result.stdout);
    assert.equal(output.event.sessionID, "ses_cli2");
    assert.equal(output.timedOut, false);
    assert.equal(output.delivery.status, "delivered");
    assert.equal(output.delivery.responseStatus, 204);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path.id, "ses_cli2");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
  }
});
