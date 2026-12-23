import test from "node:test";
import assert from "node:assert/strict";
import { createEventService } from "../src/service/event-service.mjs";
import { TEST_TOKEN, authHeaders, createTempDir, openSse, rawRequest, removeDir, silentLogger, sleep, waitFor } from "./helpers.mjs";

test("event service binds loopback only, exposes health and rejects foreign Host", async () => {
  const dataDir = createTempDir();

  assert.throws(
    () => createEventService({ host: "0.0.0.0", port: 0, logger: silentLogger, dataDir }),
    /loopback/
  );

  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  try {
    const { url, port } = await service.listen(0);
    assert.equal(service.server.address().address, "127.0.0.1");
    assert.ok(port > 0);

    const health = await rawRequest(`${url}/health`, { auth: false });
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.host, "127.0.0.1");
    assert.equal(health.json.subscribers, 0);

    const unauthorized = await rawRequest(`${url}/events`, { auth: false });
    assert.equal(unauthorized.status, 401);

    const foreign = await rawRequest(`${url}/health`, { auth: false, headers: { Host: "evil.example" } });
    assert.equal(foreign.status, 403);

    const unknown = await rawRequest(`${url}/missing`);
    assert.equal(unknown.status, 404);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("SSE fresh connection does not replay old events and receives live event immediately", async () => {
  const dataDir = createTempDir();
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  let sse;

  try {
    const { url } = await service.listen(0);
    const old = service.publish({ type: "wake", sessionID: "ses_old", text: "old" });

    sse = openSse(`${url}/events`);
    await sse.connected;

    const ready = await sse.waitForEvent((entry) => entry.payload?.type === "ready");
    assert.equal(ready.payload.seq, old.seq);
    assert.equal(sse.messages.filter((entry) => entry.payload?.type === "wake").length, 0);

    const published = await rawRequest(`${url}/publish`, {
      method: "POST",
      body: { type: "wake", sessionID: "ses_live", text: "live event" }
    });
    assert.equal(published.status, 201);

    const wake = await sse.waitForEvent((entry) => entry.payload?.id === published.json.id);
    assert.equal(wake.message.event, "wake");
    assert.equal(wake.message.id, String(published.json.seq));
    assert.equal(wake.payload.sessionID, "ses_live");
    assert.equal(wake.payload.text, "live event");
  } finally {
    sse?.close();
    await service.close();
    removeDir(dataDir);
  }
});

test("SSE since and Last-Event-ID replay only missed events", async () => {
  const dataDir = createTempDir();
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  let first;
  let second;

  try {
    const { url } = await service.listen(0);
    const ev1 = service.publish({ type: "wake", sessionID: "ses_1", text: "first" });
    const ev2 = service.publish({ type: "wake", sessionID: "ses_2", text: "second" });

    first = openSse(`${url}/events?since=0`);
    await first.connected;

    const ready = await first.waitForEvent((entry) => entry.payload?.type === "ready");
    await waitFor(() => first.messages.filter((entry) => entry.payload?.type === "wake").length === 2);

    const replayed = first.messages
      .filter((entry) => entry.payload?.type === "wake")
      .map((entry) => entry.payload.id);
    assert.deepEqual(replayed, [ev1.id, ev2.id]);
    assert.equal(ready.payload.seq, ev2.seq);

    first.close();

    second = openSse(`${url}/events`, { headers: { "Last-Event-ID": String(ev1.seq) } });
    await second.connected;
    await second.waitForEvent((entry) => entry.payload?.type === "ready");

    const afterCursor = second.messages
      .filter((entry) => entry.payload?.type === "wake")
      .map((entry) => entry.payload.id);
    assert.deepEqual(afterCursor, [ev2.id]);
  } finally {
    first?.close();
    second?.close();
    await service.close();
    removeDir(dataDir);
  }
});

test("delivery registration resolves blocking wait without polling", async () => {
  const dataDir = createTempDir();
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  try {
    const { url } = await service.listen(0);
    const event = service.publish({ type: "wake", sessionID: "ses_wait", text: "wait" });

    let settled = false;
    const waitPromise = rawRequest(`${url}/deliveries/wait?eventId=${event.id}&timeoutMs=5000`).then((response) => {
      settled = true;
      return response;
    });

    await sleep(60);
    assert.equal(settled, false);

    const registered = await rawRequest(`${url}/deliveries`, {
      method: "POST",
      body: {
        eventId: event.id,
        sessionID: "ses_wait",
        status: "delivered",
        responseStatus: 204,
        durationMs: 12
      }
    });
    assert.equal(registered.status, 201);
    assert.equal(registered.json.status, "delivered");

    const waited = await waitPromise;
    assert.equal(waited.status, 200);
    assert.equal(waited.json.timedOut, false);
    assert.equal(waited.json.delivery.eventId, event.id);
    assert.equal(waited.json.delivery.sessionID, "ses_wait");
    assert.equal(waited.json.delivery.responseStatus, 204);

    const list = await rawRequest(`${url}/deliveries?eventId=${event.id}`);
    assert.equal(list.status, 200);
    assert.equal(list.json.length, 1);
    assert.equal(list.json[0].eventId, event.id);

    const timedOut = await rawRequest(`${url}/deliveries/wait?eventId=evt_missing&timeoutMs=80`);
    assert.equal(timedOut.status, 200);
    assert.equal(timedOut.json.timedOut, true);
    assert.equal(timedOut.json.delivery, null);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("event and delivery validation rejects malformed input", async () => {
  const dataDir = createTempDir();
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  try {
    const { url } = await service.listen(0);
    const event = service.publish({ type: "wake", sessionID: "ses_valid", text: "ok" });

    assert.equal(
      (await rawRequest(`${url}/publish`, { method: "POST", body: { type: "wake", sessionID: "ses_x" } })).status,
      400
    );
    assert.equal(
      (await rawRequest(`${url}/publish`, { method: "POST", body: { type: "wake", sessionID: "bad", text: "x" } })).status,
      400
    );
    assert.equal(
      (await rawRequest(`${url}/publish`, { method: "POST", body: { type: "wake", sessionID: "ses_x", text: "   " } })).status,
      400
    );
    assert.equal((await rawRequest(`${url}/publish`, { method: "POST", body: "{broken" })).status, 400);
    assert.equal(
      (await rawRequest(`${url}/deliveries`, { method: "POST", body: { eventId: event.id, status: "unknown" } })).status,
      400
    );
    assert.equal(
      (await rawRequest(`${url}/deliveries`, { method: "POST", body: { eventId: event.id, status: "delivered", detail: 5 } })).status,
      400
    );
    assert.equal(
      (await rawRequest(`${url}/deliveries`, { method: "POST", body: { eventId: "evt_forged", status: "delivered" } })).status,
      404
    );
    assert.equal(
      (await rawRequest(`${url}/deliveries`, { method: "POST", body: { eventId: event.id, status: "delivered", sessionID: "ses_other" } })).status,
      403
    );
    assert.equal(
      (await rawRequest(`${url}/deliveries`, { auth: false, method: "POST", body: { eventId: event.id, status: "delivered" } })).status,
      401
    );
    assert.equal((await rawRequest(`${url}/deliveries/wait`)).status, 400);
  } finally {
    await service.close();
    removeDir(dataDir);
  }
});

test("multiple SSE subscribers receive the same event and disconnect is tracked", async () => {
  const dataDir = createTempDir();
  const service = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  let first;
  let second;

  try {
    const { url } = await service.listen(0);

    first = openSse(`${url}/events`);
    second = openSse(`${url}/events`);
    await Promise.all([first.connected, second.connected]);

    await Promise.all([
      first.waitForEvent((entry) => entry.payload?.type === "ready"),
      second.waitForEvent((entry) => entry.payload?.type === "ready")
    ]);

    assert.equal(service.getHealth().subscribers, 2);

    const event = service.publish({ type: "wake", sessionID: "ses_multi", text: "both" });
    const [a, b] = await Promise.all([
      first.waitForEvent((entry) => entry.payload?.id === event.id),
      second.waitForEvent((entry) => entry.payload?.id === event.id)
    ]);

    assert.equal(a.payload.id, event.id);
    assert.equal(b.payload.id, event.id);

    first.close();
    await waitFor(() => service.getHealth().subscribers === 1);
  } finally {
    first?.close();
    second?.close();
    await service.close();
    removeDir(dataDir);
  }
});

test("events and deliveries persist across service restart and seq continues", async () => {
  const dataDir = createTempDir();
  let first = createEventService({
    port: 0,
    dataDir,
    logger: silentLogger,
    heartbeatMs: 0,
    token: TEST_TOKEN
  });

  let second;

  try {
    await first.listen(0);
    const event = first.publish({ type: "wake", sessionID: "ses_persist", text: "persist" });
    const delivery = first.registerDelivery({ eventId: event.id, sessionID: "ses_persist", status: "delivered" });

    await first.close();

    second = createEventService({
      port: 0,
      dataDir,
      logger: silentLogger,
      heartbeatMs: 0,
      token: TEST_TOKEN
    });
    await second.listen(0);

    const health = second.getHealth();
    assert.equal(health.lastSeq, event.seq);
    assert.equal(health.events, 1);

    const next = second.publish({ type: "wake", sessionID: "ses_persist", text: "next" });
    assert.equal(next.seq, event.seq + 1);

    const deliveries = second.getDeliveries(event.id);
    assert.equal(deliveries.length, 1);
    assert.equal(deliveries[0].id, delivery.id);
  } finally {
    if (second) await second.close();
    removeDir(dataDir);
  }
});
