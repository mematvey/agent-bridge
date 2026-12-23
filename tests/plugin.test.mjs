import test from "node:test";
import assert from "node:assert/strict";
import plugin, {
  DEFAULT_SERVICE_URL,
  createAgentBridge,
  createWakeHandler,
  normalizeDirectory
} from "../src/plugin/agent-bridge-plugin.mjs";
import { isLoopbackUrl } from "../src/shared/http.mjs";
import { createEventService } from "../src/service/event-service.mjs";
import { TEST_TOKEN, createTempDir, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

function createFakeClient(handler) {
  const calls = [];

  const client = {
    session: {
      promptAsync: async (options) => {
        calls.push(options);
        if (handler) return handler(options);
        return { response: { status: 204 } };
      }
    }
  };

  return { client, calls };
}

async function listenWithRetry(service, port, attempts = 30) {
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await service.listen(port);
    } catch (error) {
      if (error?.code !== "EADDRINUSE" || attempt === attempts - 1) throw error;
      await sleep(60);
    }
  }
}

async function startService({ dataDir, port = 0 } = {}) {
  const dir = dataDir ?? createTempDir();
  const service = createEventService({
    port,
    dataDir: dir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  await listenWithRetry(service, port);
  return { service, dir };
}

test("plugin module satisfies MultiTool file-plugin export contract and dispose hook stops it", async () => {
  assert.equal(plugin.id, "agent-bridge");
  assert.equal(typeof plugin.server, "function");
  assert.equal(DEFAULT_SERVICE_URL, "http://127.0.0.1:47821");

  const { service, dir } = await startService();
  const fake = createFakeClient();
  let hooks;

  try {
    hooks = await plugin.server(
      { client: fake.client, directory: "C:\\work\\agent-bridge", worktree: "C:\\work\\agent-bridge" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    assert.equal(typeof hooks.event, "function");

    await waitFor(() => service.getHealth().subscribers === 1);
    hooks.event({ event: { type: "server.instance.disposed" } });
    await waitFor(() => service.getHealth().subscribers === 0);
    assert.equal(fake.calls.length, 0);
  } finally {
    hooks?.event?.({ event: { type: "global.disposed" } });
    await service.close();
    removeDir(dir);
  }
});

test("plugin wakes an idle session through the injected client and registers delivery", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient();
  let bridge;
  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\agent-bridge" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);

    const published = await rawRequest(`${service.url}/publish`, {
      method: "POST",
      body: {
        type: "wake",
        sessionID: "ses_test123",
        text: "Привет из внешнего события",
        directory: "c:/work/agent-bridge/"
      }
    });
    assert.equal(published.status, 201);

    await waitFor(() => fake.calls.length === 1);
    assert.deepEqual(fake.calls[0], {
      path: { id: "ses_test123" },
      body: { parts: [{ type: "text", text: "Привет из внешнего события" }] },
      throwOnError: true
    });

    await waitFor(() => service.getDeliveries(published.json.id).length === 1);
    const delivery = service.getDeliveries(published.json.id)[0];
    assert.equal(delivery.status, "delivered");
    assert.equal(delivery.sessionID, "ses_test123");
    assert.equal(delivery.responseStatus, 204);
    assert.equal(delivery.eventId, published.json.id);
    assert.equal(typeof delivery.durationMs, "number");
    assert.ok(bridge.getLastSeq() >= published.json.seq);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
  }
});

test("plugin forwards the configured model and reasoning variant to promptAsync", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient();
  const model = { providerID: "deepseek", modelID: "deepseek-v4.1-flash" };

  const bridge = createAgentBridge(
    { client: fake.client, directory: "C:\\work\\agent-bridge" },
    { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, model, variant: "high" }
  );

  try {
    await waitFor(() => service.getHealth().subscribers === 1);

    const event = service.publish({ type: "wake", sessionID: "ses_model", text: "test", directory: "C:\\work\\agent-bridge" });
    await waitFor(() => service.getDeliveries(event.id).length === 1);

    assert.deepEqual(fake.calls[0].body.model, model);
    assert.equal(fake.calls[0].body.variant, "high");
  } finally {
    bridge.stop();
    await service.close();
    removeDir(dir);
  }
});

test("fresh plugin connection starts at the tail and does not replay old events", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient();
  let bridge;
  try {
    const old = service.publish({ type: "wake", sessionID: "ses_old", text: "old wake" });
    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\agent-bridge" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);
    await sleep(150);
    assert.equal(fake.calls.length, 0);
    assert.equal(service.getDeliveries(old.id).length, 0);

    const fresh = service.publish({ type: "wake", sessionID: "ses_fresh", text: "fresh wake" });
    await waitFor(() => fake.calls.length === 1);
    assert.deepEqual(fake.calls[0].path, { id: "ses_fresh" });
    await waitFor(() => service.getDeliveries(fresh.id).length === 1);
    assert.equal(service.getDeliveries(fresh.id)[0].status, "delivered");
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
  }
});

test("plugin reconnects with cursor and catches events missed during service restart", async () => {
  const { service: first, dir } = await startService();
  const port = first.port;
  const fake = createFakeClient();
  let second;
  let bridge;
  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\agent-bridge" },
      { serviceUrl: first.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 400, reconnectMaxMs: 800 }
    );
    await waitFor(() => first.getHealth().subscribers === 1);
    const ev1 = first.publish({ type: "wake", sessionID: "ses_r1", text: "first" });
    await waitFor(() => fake.calls.length === 1);
    await waitFor(() => first.getDeliveries(ev1.id).length === 1);
    await first.close();

    second = createEventService({ port, dataDir: dir, logger: silentLogger, heartbeatMs: 0, token: TEST_TOKEN });
    await listenWithRetry(second, port);
    const ev2 = second.publish({ type: "wake", sessionID: "ses_r2", text: "second" });

    await waitFor(() => second.getHealth().subscribers === 1, { timeout: 5000 });
    await waitFor(() => fake.calls.length === 2, { timeout: 5000 });
    assert.deepEqual(fake.calls.map((call) => call.path.id), ["ses_r1", "ses_r2"]);
    await waitFor(() => second.getDeliveries(ev2.id).length === 1, { timeout: 5000 });
    assert.equal(second.getDeliveries(ev2.id)[0].status, "delivered");
    assert.equal(second.getDeliveries(ev1.id).length, 1);
  } finally {
    bridge?.stop();
    await second?.close();
    removeDir(dir);
  }
});

test("failed promptAsync call is recorded as failed delivery", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient(() => {
    throw new Error("session not found");
  });
  let bridge;
  try {
    bridge = createAgentBridge(
      { client: fake.client, directory: "C:\\work\\agent-bridge" },
      { serviceUrl: service.url, token: TEST_TOKEN, logger: silentLogger, reconnectBaseMs: 50, reconnectMaxMs: 100 }
    );
    await waitFor(() => service.getHealth().subscribers === 1);
    const event = service.publish({ type: "wake", sessionID: "ses_missing", text: "will fail" });
    await waitFor(() => service.getDeliveries(event.id).length === 1);
    const delivery = service.getDeliveries(event.id)[0];
    assert.equal(delivery.status, "failed");
    assert.match(delivery.detail, /session not found/);
    assert.equal(delivery.sessionID, "ses_missing");
    assert.equal(fake.calls.length, 1);
  } finally {
    bridge?.stop();
    await service.close();
    removeDir(dir);
  }
});

test("wake handler filters other directories and suppresses duplicate event ids", async () => {
  const { service, dir } = await startService();
  const fake = createFakeClient();
  try {
    const handler = createWakeHandler({
      client: fake.client,
      directory: "C:\\work\\proj",
      serviceUrl: service.url,
      authToken: TEST_TOKEN,
      logger: silentLogger
    });
    const duplicate = service.publish({
      type: "wake",
      sessionID: "ses_dup",
      text: "dup",
      directory: "c:/work/proj/"
    });
    await handler.handleEvent(duplicate);
    await handler.handleEvent(duplicate);
    assert.equal(fake.calls.length, 1);
    await waitFor(() => service.getDeliveries(duplicate.id).length === 1);

    await handler.handleEvent({
      id: "evt_other",
      seq: duplicate.seq + 1,
      type: "wake",
      sessionID: "ses_other",
      text: "other",
      directory: "C:\\work\\other"
    });
    assert.equal(fake.calls.length, 1);
    assert.equal(service.getDeliveries("evt_other").length, 0);

    const nodir = service.publish({ type: "wake", sessionID: "ses_nodir", text: "nodir" });
    await handler.handleEvent(nodir);
    assert.equal(fake.calls.length, 2);
    await waitFor(() => service.getDeliveries(nodir.id).length === 1);
    assert.equal(handler.seenCount(), 2);
    assert.equal(normalizeDirectory("C:\\Work\\Proj\\"), "c:/work/proj");
    assert.equal(normalizeDirectory("/tmp/proj/"), "/tmp/proj");
  } finally {
    await service.close();
    removeDir(dir);
  }
});

test("plugin refuses non-loopback URLs and validates loopback helper", async () => {
  assert.equal(isLoopbackUrl("http://127.0.0.1:47821"), true);
  assert.equal(isLoopbackUrl("http://localhost:47821"), true);
  assert.equal(isLoopbackUrl("http://[::1]:47821"), true);
  assert.equal(isLoopbackUrl("http://example.com:47821"), false);
  assert.equal(isLoopbackUrl("http://127.0.0.1.evil.example:47821"), false);
  assert.equal(isLoopbackUrl("http://user:pass@127.0.0.1:47821"), false);
  assert.equal(isLoopbackUrl("ftp://127.0.0.1:47821"), false);

  const fake = createFakeClient();
  const bridge = createAgentBridge(
    { client: fake.client, directory: "C:\\work\\proj" },
    { serviceUrl: "http://192.168.1.50:47821", logger: silentLogger }
  );
  await sleep(80);
  assert.equal(fake.calls.length, 0);
  assert.equal(bridge.isConnected(), false);
  bridge.stop();
});
