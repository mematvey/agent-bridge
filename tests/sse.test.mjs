import test from "node:test";
import assert from "node:assert/strict";
import { createSseParser, formatSseEvent } from "../src/shared/sse.mjs";

test("SSE parser handles comments, split frames, CRLF and multiline data", () => {
  const events = [];
  const parser = createSseParser((event) => events.push(event));

  parser.push(": connected\r\n\r\nid: 7\r\nevent: wake\r\ndata: {\"a\":");
  parser.push("1}\r\n\r\n");
  parser.push("id: 8\revent: ready\r\ndata: line1\ndata: line2\n\n");

  assert.equal(events.length, 2);
  assert.deepEqual(events[0], { id: "7", event: "wake", data: "{\"a\":1}" });
  assert.equal(events[1].id, "8");
  assert.equal(events[1].event, "ready");
  assert.equal(events[1].data, "line1\nline2");
});

test("SSE parser handles CRLF split between chunks and flushes final frame on end", () => {
  const events = [];
  const parser = createSseParser((event) => events.push(event));

  parser.push("data: one\r");
  parser.push("\n\r");
  parser.push("\ndata: two");
  parser.end();

  assert.equal(events.length, 2);
  assert.equal(events[0].data, "one");
  assert.equal(events[1].data, "two");
});

test("SSE parser ignores frames without data and keeps default event name", () => {
  const events = [];
  const parser = createSseParser((event) => events.push(event));

  parser.push("retry: 1000\n\n");
  parser.push("data: plain\n\n");

  assert.equal(events.length, 1);
  assert.equal(events[0].event, "message");
  assert.equal(events[0].data, "plain");
});

test("formatSseEvent round-trips through the parser", () => {
  const parserEvents = [];
  const parser = createSseParser((event) => parserEvents.push(event));

  parser.push(formatSseEvent({ id: 42, event: "wake", data: { type: "wake", text: "a\nb" } }));
  parser.end();

  assert.equal(parserEvents.length, 1);
  assert.equal(parserEvents[0].id, "42");
  assert.equal(parserEvents[0].event, "wake");
  assert.equal(parserEvents[0].data, "{\"type\":\"wake\",\"text\":\"a\\nb\"}");
});
