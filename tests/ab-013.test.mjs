import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  classifyCodexProcess,
  createCodexAdapter,
  createCodexAvailabilityDetector,
  createFakeCodexRunner,
  parseQueueOutput
} from "../src/adapter/codex-adapter.mjs";
import { createEventService } from "../src/service/event-service.mjs";
import { registerRoute } from "../src/shared/routes.mjs";
import { TEST_TOKEN, createTempDir, rawRequest, removeDir, silentLogger, waitFor } from "./helpers.mjs";
import { retryNotification } from "../src/cli/retry-notification.mjs";

const PROJECT = "C:\\work\\ab-013";
const THREAD = "11111111-2222-4333-8444-555555555555";
const QUEUE_ID = "01a29e09-06df-7f63-bbbf-a6c7d22ec6ad";
const QUEUED_STDOUT = `Queued message ${QUEUE_ID} for thread ${THREAD}.\n`;
const DAEMON_PACKAGE = "C:\\Users\\example\\ab012\\home4\\packages\\app-server-daemon\\current\\bin\\codex.exe";
const DAEMON_RELEASE =
  "\\\\?\\C:\\Users\\example\\ab013\\home-msix\\packages\\app-server-daemon\\releases\\0.179.0-x86_64-pc-windows-msvc\\bin\\codex.exe";

function daemonProcess(pid = 301) {
  return {
    ProcessId: pid,
    Name: "codex.exe",
    ExecutablePath: DAEMON_PACKAGE,
    CommandLine: `"${DAEMON_PACKAGE}" app-server --listen unix:// --analytics-default-enabled --managed-daemon`
  };
}

function daemonProcessReleasePath(pid = 302) {
  return {
    ProcessId: pid,
    Name: "codex.exe",
    ExecutablePath: DAEMON_PACKAGE,
    CommandLine: `"\\\\?\\${DAEMON_RELEASE}" app-server --listen unix:// --analytics-default-enabled --managed-daemon`
  };
}

function helperProcess(pid = 303) {
  return {
    ProcessId: pid,
    Name: "codex.exe",
    ExecutablePath: DAEMON_PACKAGE,
    CommandLine: `"${DAEMON_PACKAGE}" app-server daemon pid-update-loop`
  };
}

function desktopProcess(pid = 100) {
  return {
    ProcessId: pid,
    Name: "ChatGPT.exe",
    ExecutablePath:
      "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe",
    CommandLine:
      '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\ChatGPT.exe"'
  };
}

function interactiveAppServer(pid = 200) {
  return {
    ProcessId: pid,
    Name: "codex.exe",
    ExecutablePath:
      "C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe",
    CommandLine:
      '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1215.9514.0_x64__2p2nqsd0c76g0\\app\\resources\\codex.exe" app-server --analytics-default-enabled'
  };
}

function independentCliAppServer(pid = 210) {
  return {
    ProcessId: pid,
    Name: "codex.exe",
    ExecutablePath: "C:\\Users\\example\\AppData\\Local\\AgentBridge\\codex-cli\\node_modules\\@openai\\codex\\codex.exe",
    CommandLine:
      '"C:\\Users\\example\\AppData\\Local\\AgentBridge\\codex-cli\\node_modules\\@openai\\codex\\codex.exe" app-server --analytics-default-enabled'
  };
}

test("AB-013: classifyCodexProcess distinguishes managed daemon and pid-update-loop from interactive app-server", () => {
  const daemon = classifyCodexProcess(daemonProcess(), { selfPid: 999 });
  assert.equal(daemon.kind, "managed-daemon");

  const helper = classifyCodexProcess(helperProcess(), { selfPid: 999 });
  assert.equal(helper.kind, "daemon-helper");

  const interactive = classifyCodexProcess(interactiveAppServer(), { selfPid: 999 });
  assert.equal(interactive.kind, "app-server");

  const desktop = classifyCodexProcess(desktopProcess(), { selfPid: 999 });
  assert.equal(desktop.kind, "desktop");

  // The `--managed-daemon` flag must never be mistaken for an interactive app-server,
  // and other daemon subcommands must stay unclassified.
  assert.equal(
    classifyCodexProcess(
      {
        ProcessId: 304,
        Name: "codex.exe",
        ExecutablePath: DAEMON_PACKAGE,
        CommandLine: `"${DAEMON_PACKAGE}" app-server daemon version`
      },
      { selfPid: 999 }
    ),
    null
  );
});

test("AB-013: availability daemon-only stays deferred and never calls queue; retry stays deferred while only daemon/helper is up", async () => {
  const dataDir = createTempDir("ab013-daemon-only-");
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: "" })
  });
  const processes = [daemonProcess(), helperProcess()];

  const availability = createCodexAvailabilityDetector({
    listProcesses: () => processes,
    selfPid: 999
  });
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability
  });
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN,
    codexAdapter: adapter
  });
  await service.listen(0);
  try {
    registerRoute(
      { project: PROJECT, session: "ses_ab013", codexThread: THREAD },
      { stateDir: dataDir, add: true }
    );
    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_ab013", project: PROJECT, prompt: "AB-013 daemon-only" }
    });
    assert.equal(created.status, 202, created.text);

    const taskId = created.json.taskId;
    const receipt = created.json.resultReceipt;

    const submitted = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": receipt },
      body: { status: "completed", result: "saved result" }
    });
    assert.equal(submitted.status, 201);
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${taskId}`);
      return task.json.notificationStatus === "deferred";
    });

    const task = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(task.json.notificationStatus, "deferred");
    assert.equal(task.json.notificationReason, "codex_offline");
    assert.equal(task.json.notificationResumed, false);
    assert.match(task.json.notificationError, /daemon_only/);
    assert.equal(runner.calls.length, 0, "managed daemon alone must not trigger codex queue");

    const retry = await retryNotification(
      { task: taskId, receipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retry.ok, false);
    assert.equal(retry.deferred, true);
    assert.equal(retry.notificationStatus, "deferred");
    assert.equal(runner.calls.length, 0, "retry while only daemon is up must stay deferred");
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("AB-013: availability helper-only (pid-update-loop) is not available", async () => {
  const detect = await createCodexAvailabilityDetector({
    listProcesses: () => [helperProcess()],
    selfPid: 999
  });
  const result = await detect();

  assert.equal(result.available, false);
  assert.equal(result.reason, "daemon_only");
  assert.deepEqual(
    result.matches.map((item) => item.kind),
    ["daemon-helper"]
  );
});

test("AB-013: availability desktop+daemon and interactive app-server+daemon are available", async () => {
  const withDesktop = await createCodexAvailabilityDetector({
    listProcesses: () => [daemonProcess(), helperProcess(), desktopProcess(), interactiveAppServer()],
    selfPid: 999
  })();

  assert.equal(withDesktop.available, true);
  assert.equal(withDesktop.kind, "desktop");
  assert.equal(withDesktop.reason, "running");

  const appServerWithDaemon = await createCodexAvailabilityDetector({
    listProcesses: () => [daemonProcess(), helperProcess(), independentCliAppServer()],
    selfPid: 999
  })();

  assert.equal(appServerWithDaemon.available, true);
  assert.equal(appServerWithDaemon.kind, "app-server");
  assert.equal(appServerWithDaemon.reason, "running");
});

test("AB-013: desktop+daemon delivers and clears deferred only after manual retry; daemon stays non-interactive", async () => {
  const dataDir = createTempDir("ab013-desktop-plus-daemon-");
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: "" })
  });
  let processes = [daemonProcess(), helperProcess()];
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: createCodexAvailabilityDetector({ listProcesses: () => processes, selfPid: 999 })
  });
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN,
    codexAdapter: adapter
  });
  await service.listen(0);
  try {
    registerRoute(
      { project: PROJECT, session: "ses_ab013", codexThread: THREAD },
      { stateDir: dataDir, add: true }
    );
    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_ab013", project: PROJECT, prompt: "AB-013 desktop+daemon" }
    });
    assert.equal(created.status, 202, created.text);

    const taskId = created.json.taskId;
    const receipt = created.json.resultReceipt;
    const submitted = await rawRequest(`${service.url}/tasks/${taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": receipt },
      body: { status: "completed", result: "saved result" }
    });
    assert.equal(submitted.status, 201);
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${taskId}`);
      return task.json.notificationStatus === "deferred";
    });
    assert.equal(runner.calls.length, 0);

    processes = [daemonProcess(), helperProcess(), desktopProcess()];
    const retried = await retryNotification(
      { task: taskId, receipt, url: service.url, token: TEST_TOKEN },
      { fetchImpl: fetch }
    );
    assert.equal(retried.ok, true, retried.error);
    assert.equal(retried.delivered, true);
    assert.equal(retried.notificationStatus, "delivered");
    assert.equal(runner.calls.length, 1);

    const task = await rawRequest(`${service.url}/tasks/${taskId}`);
    assert.equal(task.json.notificationStatus, "delivered");
    assert.equal(task.json.notificationResumed, true);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("AB-013: normal interactive app-server delivers even when managed daemon is present", async () => {
  const dataDir = createTempDir("ab013-appserver-");
  const runner = createFakeCodexRunner({
    onRun: async () => ({ status: 0, stdout: QUEUED_STDOUT, stderr: "" })
  });
  const adapter = createCodexAdapter({
    codexPath: "C:\\fake\\codex.exe",
    codexTarget: THREAD,
    runner,
    availability: createCodexAvailabilityDetector({
      listProcesses: () => [daemonProcess(), helperProcess(), independentCliAppServer()],
      selfPid: 999
    })
  });
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN,
    codexAdapter: adapter
  });
  await service.listen(0);
  try {
    registerRoute(
      { project: PROJECT, session: "ses_ab013", codexThread: THREAD },
      { stateDir: dataDir, add: true }
    );

    const created = await rawRequest(`${service.url}/tasks`, {
      method: "POST",
      body: { targetSession: "ses_ab013", project: PROJECT, prompt: "AB-013 app-server" }
    });
    assert.equal(created.status, 202, created.text);

    const submitted = await rawRequest(`${service.url}/tasks/${created.json.taskId}/result`, {
      method: "POST",
      headers: { "X-Task-Receipt": created.json.resultReceipt },
      body: { status: "completed", result: "saved result" }
    });
    assert.equal(submitted.status, 201);
    await waitFor(async () => {
      const task = await rawRequest(`${service.url}/tasks/${created.json.taskId}`);
      return task.json.notificationStatus === "delivered";
    });

    const task = await rawRequest(`${service.url}/tasks/${created.json.taskId}`);
    assert.equal(task.json.notificationStatus, "delivered");
    assert.equal(task.json.notificationResumed, true);
    assert.equal(runner.calls.length, 1);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("AB-013: parseQueueOutput handles active-writer warning as resume_failed", () => {
  const parsed = parseQueueOutput({
    status: 0,
    stdout: QUEUED_STDOUT,
    stderr: `Warning: message was queued, but could not resume thread ${THREAD}: thread/resume failed: thread ${THREAD} already has an active writer (code -32600)\n`
  });
  assert.equal(parsed.queueId, QUEUE_ID);
  assert.equal(parsed.thread, THREAD);

  assert.match(parsed.resumeWarning, /already has an active writer/);
  assert.match(parsed.resumeError, /already has an active writer/);
});

test("Codex CLI 0.179.0 install instructions are portable and documented in README", () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const readme = readFileSync(path.join(root, "README.md"), "utf8");

  assert.match(readme, /@openai\/codex@0\.179\.0/);
  assert.match(readme, /npm install --prefix/);
  assert.match(readme, /app-server daemon start/);
  assert.match(readme, /app-server daemon version/);
  assert.match(readme, /app-server daemon stop/);
  assert.match(readme, /CODEX_HOME/);
  assert.match(readme, /manual-only/i);
  assert.match(readme, /does not create Windows services, scheduled tasks, or logon autostart/i);
});
