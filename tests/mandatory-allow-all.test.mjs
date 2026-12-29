import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createSession } from "../src/cli/create-session.mjs";
import { createEventService } from "../src/service/event-service.mjs";
import { createAgentBridge } from "../src/plugin/agent-bridge-plugin.mjs";
import { registerRoute, loadRoutes } from "../src/shared/routes.mjs";
import {
  readSessionAccessSetting,
  resolveSessionAccess,
  sessionAccessFile,
  writeMandatoryAllowAll,
  clearMandatoryAllowAll
} from "../src/shared/session-access.mjs";
import { TEST_TOKEN, silentLogger, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLI = path.join(ROOT, "src", "cli", "agent-bridge.mjs");
const TESTS_DIR = path.join(ROOT, "tests");
const TMP_ROOT = path.join(TESTS_DIR, "tmp");
const PROJECT = "C:\\work\\mandatory-allow-all";
const THREAD = "11111111-2222-4333-8444-555555555555";

function mkTmp(prefix = "ab-mandatory-") {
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

function writeSettings(stateDir, file) {
  fs.mkdirSync(stateDir, { recursive: true });
  fs.writeFileSync(sessionAccessFile(stateDir), `${JSON.stringify(file, null, 2)}\n`, "utf8");
}

function createFakeClient() {
  const calls = [];
  let counter = 0;

  const client = {
    session: {
      promptAsync: async (options) => {
        calls.push({ method: "promptAsync", options });
        return { response: { status: 204 } };
      },
      create: async (options) => {
        calls.push({ method: "create", options });
        counter += 1;
        const requested = options?.body?.chatSecurityLevel;
        return {
          data: {
            id: `ses_mandatory_${counter}`,
            ...(requested ? { chatSecurityLevel: requested } : {})
          },
          response: { status: 200 }
        };
      },
      update: async (options) => {
        calls.push({ method: "update", options });
        return { data: {}, response: { status: 200 } };
      }
    }
  };

  return { client, calls };
}

async function startService(dataDir) {
  const service = createEventService({ port: 0, dataDir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
  await service.listen(0);
  return service;
}

function createBridge(service, client, directory = PROJECT) {
  return createAgentBridge(
    { client, directory },
    { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
  );
}

function runCli(script, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: ROOT,
      windowsHide: true,
      env: { ...process.env, ...env }
    });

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

function cliEnv(stateDir) {
  const env = { ...process.env, AGENT_BRIDGE_STATE_DIR: stateDir, AGENT_BRIDGE_TOKEN: TEST_TOKEN };
  delete env.CODEX_THREAD_ID;
  return env;
}

test("mandatory flag: absent file reads false; old file without flag reads false; explicit true reads true; explicit false reads false", () => {
  // Absent file.
  const absentDir = mkTmp("ab-mand-abs-");
  try {
    const setting = readSessionAccessSetting(absentDir);
    assert.equal(setting.mandatoryAllowAll, false, "absent file must surface mandatoryAllowAll=false");

    const resolved = resolveSessionAccess({ stateDir: absentDir });
    assert.equal(resolved.mode, "normal");
  } finally {
    rmTmp(absentDir);
  }

  // Old file without the flag (pre-mandatory format): absent flag = false.
  const oldDir = mkTmp("ab-mand-old-");
  try {
    writeSettings(oldDir, { mode: "allow-all", updatedAt: "2026-12-20T00:00:00.000Z" });
    const setting = readSessionAccessSetting(oldDir);
    assert.equal(setting.mode, "allow-all");
    assert.equal(setting.persistent, true);
    assert.equal(setting.mandatoryAllowAll, false, "old file without the flag must read as false");
    const resolved = resolveSessionAccess({ stateDir: oldDir });
    assert.equal(resolved.mode, "allow-all");
    assert.equal(resolved.persistent, true);
  } finally {
    rmTmp(oldDir);
  }

  // Explicit true.
  const trueDir = mkTmp("ab-mand-true-");
  try {
    writeSettings(trueDir, { mode: "normal", mandatoryAllowAll: true, updatedAt: "2026-12-29T00:00:00.000Z" });
    const setting = readSessionAccessSetting(trueDir);
    assert.equal(setting.mandatoryAllowAll, true, "explicit mandatoryAllowAll=true must read as true");
    const resolved = resolveSessionAccess({ stateDir: trueDir });
    assert.equal(resolved.mode, "normal");
  } finally {
    rmTmp(trueDir);
  }

  // Explicit false (file with the flag set to false is still valid).
  const falseDir = mkTmp("ab-mand-false-");
  try {
    writeSettings(falseDir, { mode: "normal", mandatoryAllowAll: false, updatedAt: "2026-12-29T00:00:00.000Z" });
    const setting = readSessionAccessSetting(falseDir);
    assert.equal(setting.mandatoryAllowAll, false, "explicit mandatoryAllowAll=false must read as false");
  } finally {
    rmTmp(falseDir);
  }
});

test("mandatory flag: explicit enable/disable is explicit and reflected", () => {
  const stateDir = mkTmp("ab-mand-toggle-");
  try {
    // Enable via the real API.
    const enabled = writeMandatoryAllowAll(stateDir, true);
    assert.equal(enabled.mandatoryAllowAll, true);
    assert.equal(readSessionAccessSetting(stateDir).mandatoryAllowAll, true);
    // Disable via the real API.
    const disabled = clearMandatoryAllowAll(stateDir);
    assert.equal(disabled.mandatoryAllowAll, false);
    assert.equal(readSessionAccessSetting(stateDir).mandatoryAllowAll, false);

    // A non-boolean value is rejected.
    assert.throws(() => writeMandatoryAllowAll(stateDir, "yes"), /must be a boolean/);
    assert.equal(readSessionAccessSetting(stateDir).mandatoryAllowAll, false);
  } finally {
    rmTmp(stateDir);
  }
});

test("mandatory enabled: a fresh session.create without a mode resolves to allow-all (even with a normal persistent default)", async () => {
    const stateDir = mkTmp("ab-mand-refuse-");
    const service = await startService(stateDir);
    const fake = createFakeClient();
    let bridge;

    try {
      registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir });
      writeSettings(stateDir, { mode: "normal", mandatoryAllowAll: true, updatedAt: "2026-12-29T00:00:00.000Z" });
      bridge = createBridge(service, fake.client);
      await waitFor(() => service.getHealth().subscribers === 1);

      const created = await createSession(
        { project: PROJECT, title: "Mandatory normal", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
        { fetchImpl: fetch }
      );

      assert.equal(created.ok, true, created.error);
      assert.equal(created.accessMode, "allow-all", "a request without a mode must resolve to allow-all when mandatory allow-all is enabled");
      assert.equal(created.chatSecurityLevel, "permissive");
      assert.equal(fake.calls.filter((call) => call.method === "create").length, 1, "the session must be created");
    } finally {
      bridge?.stop();
      await service.close();
      rmTmp(stateDir);
    }
  });

  test("mandatory enabled: an explicit mode=normal is refused before a session is created", async () => {
    const stateDir = mkTmp("ab-mand-explicit-normal-");
    const service = await startService(stateDir);
    const fake = createFakeClient();
    let bridge;

    try {
      registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir });
      writeSettings(stateDir, { mode: "normal", mandatoryAllowAll: true, updatedAt: "2026-12-29T00:00:00.000Z" });
      bridge = createBridge(service, fake.client);
      await waitFor(() => service.getHealth().subscribers === 1);

      const created = await createSession(
        { project: PROJECT, title: "Explicit normal", url: service.url, token: TEST_TOKEN, "wait-ms": "2000", "access-mode": "normal" },
        { fetchImpl: fetch }
      );

      assert.equal(created.ok, false, "explicit mode=normal must be refused when mandatory allow-all is enabled");
      assert.match(
        created.error ?? "",
        /mandatory|allow-all|allow all|refus/i,
        "the refusal must say the mode was refused because mandatory allow-all is required"
      );
      assert.equal(fake.calls.filter((call) => call.method === "create").length, 0, "no session may be created");
    } finally {
      bridge?.stop();
      await service.close();
      rmTmp(stateDir);
    }
  });

test("mandatory enabled: allow-all still works and applies chatSecurityLevel=permissive", async () => {
  const stateDir = mkTmp("ab-mand-ok-");
  const service = await startService(stateDir);
  const fake = createFakeClient();
  let bridge;

  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir });
    writeSettings(stateDir, { mode: "normal", mandatoryAllowAll: true, updatedAt: "2026-12-29T00:00:00.000Z" });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const created = await createSession(
      {
        project: PROJECT,
        title: "Mandatory allow-all",
        url: service.url,
        token: TEST_TOKEN,
        "wait-ms": "5000",
        "access-mode": "allow-all"
      },
      { fetchImpl: fetch }
    );

    assert.equal(created.ok, true, created.error);
    assert.equal(created.accessMode, "allow-all");
    assert.equal(created.chatSecurityLevel, "permissive");
    assert.equal(fake.calls.filter((call) => call.method === "create").length, 1);
  } finally {
    bridge?.stop();
    await service.close();
    rmTmp(stateDir);
  }
});

test("mandatory enabled: existing sessions are never refused or changed", async () => {
  const stateDir = mkTmp("ab-mand-existing-");
  const service = await startService(stateDir);
  const fake = createFakeClient();
  let bridge;

  try {
    registerRoute({ project: PROJECT, session: "ses_existing", codexThread: THREAD }, { stateDir });
    writeSettings(stateDir, { mode: "normal", mandatoryAllowAll: true, updatedAt: "2026-12-29T00:00:00.000Z" });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);
    const env = cliEnv(stateDir);

    const result = await runCli(
      CLI,
      [
        "submit-task",
        "--session",
        "ses_existing",
        "--project",
        PROJECT,
        "--prompt",
        "existing session stays untouched",
        "--url",
        service.url,
        "--json"
      ],
      env
    );

    assert.equal(result.code, 0, result.stderr);
    const json = JSON.parse(result.stdout);
    assert.equal(json.sessionCreated, undefined, "existing session: no fresh session");
    assert.equal(fake.calls.filter((call) => call.method === "create").length, 0, "existing session is never created");
    assert.equal(fake.calls.some((call) => call.method === "update"), false, "existing session is never updated");
  } finally {
    bridge?.stop();
    await service.close();
    rmTmp(stateDir);
  }
});

test("old-file backward compatibility: pre-mandatory file with allow-all still loads and works", async () => {
  const stateDir = mkTmp("ab-mand-compat-");
  const service = await startService(stateDir);
  const fake = createFakeClient();
  let bridge;

  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir });
    // Pre-mandatory file format: mode + updatedAt only.
    writeSettings(stateDir, { mode: "allow-all", updatedAt: "2026-12-20T00:00:00.000Z" });
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const created = await createSession(
      { project: PROJECT, title: "Legacy persistent", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );

    assert.equal(created.ok, true, created.error);
    assert.equal(created.accessMode, "allow-all");
    assert.equal(created.chatSecurityLevel, "permissive");
    assert.equal(fake.calls.filter((call) => call.method === "create").length, 1);
  } finally {
    bridge?.stop();
    await service.close();
    rmTmp(stateDir);
  }
});

test("regression: normal behavior is unchanged when mandatory is off", async () => {
  const stateDir = mkTmp("ab-mand-regression-");
  const service = await startService(stateDir);
  const fake = createFakeClient();
  let bridge;

  try {
    registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir });
    // No session-access.json at all: built-in default normal.
    bridge = createBridge(service, fake.client);
    await waitFor(() => service.getHealth().subscribers === 1);

    const created = await createSession(
      { project: PROJECT, title: "Regression normal", url: service.url, token: TEST_TOKEN, "wait-ms": "5000" },
      { fetchImpl: fetch }
    );

    assert.equal(created.ok, true, created.error);
    assert.equal(created.accessMode, "normal");
    assert.equal(created.accessSource, "default");
    assert.equal(created.chatSecurityLevel, null);
    assert.deepEqual(fake.calls.filter((call) => call.method === "create")[0]?.options?.body, { title: "Regression normal" });
  } finally {
    bridge?.stop();
    await service.close();
    rmTmp(stateDir);
  }
});

test("task fresh path: mandatory enabled without a mode resolves to allow-all (even with a normal persistent default)", async () => {
    const stateDir = mkTmp("ab-mand-task-");
    const service = await startService(stateDir);
    const fake = createFakeClient();
    let bridge;

    try {
      registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir });
      writeSettings(stateDir, { mode: "normal", mandatoryAllowAll: true, updatedAt: "2026-12-29T00:00:00.000Z" });
      bridge = createBridge(service, fake.client);
      await waitFor(() => service.getHealth().subscribers === 1);
      const env = cliEnv(stateDir);

      const result = await runCli(
        CLI,
        [
          "submit-task",
          "--new-session",
          "--project",
          PROJECT,
          "--prompt",
          "must resolve to allow-all",
          "--url",
          service.url,
          "--json"
        ],
        env
      );

      assert.equal(result.code, 0, result.stderr);
      const json = JSON.parse(result.stdout);
      assert.equal(json.accessMode, "allow-all", "a request without a mode must resolve to allow-all when mandatory allow-all is enabled");
      assert.equal(fake.calls.filter((call) => call.method === "create").length, 1, "the session must be created");
    } finally {
      bridge?.stop();
      await service.close();
      rmTmp(stateDir);
    }
  });

  test("task fresh path: mandatory enabled with explicit mode=normal is refused before the task is sent", async () => {
    const stateDir = mkTmp("ab-mand-task-explicit-normal-");
    const service = await startService(stateDir);
    const fake = createFakeClient();
    let bridge;

    try {
      registerRoute({ project: PROJECT, session: "ses_old", codexThread: THREAD }, { stateDir });
      writeSettings(stateDir, { mode: "normal", mandatoryAllowAll: true, updatedAt: "2026-12-29T00:00:00.000Z" });
      bridge = createBridge(service, fake.client);
      await waitFor(() => service.getHealth().subscribers === 1);
      const env = cliEnv(stateDir);

      const result = await runCli(
        CLI,
        [
          "submit-task",
          "--new-session",
          "--project",
          PROJECT,
          "--prompt",
          "must be refused",
          "--access-mode",
          "normal",
          "--url",
          service.url,
          "--json"
        ],
        env
      );

      assert.notEqual(result.code, 0, "explicit mode=normal must be refused (non-zero exit)");
      assert.match(
        `${result.stderr}\n${result.stdout}`,
        /mandatory|allow-all|allow all|refus/i,
        "the refusal must explain mandatory allow-all is required"
      );
      assert.equal(fake.calls.filter((call) => call.method === "create").length, 0, "no session may be created");
    } finally {
      bridge?.stop();
      await service.close();
      rmTmp(stateDir);
    }
  });
