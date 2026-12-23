export function formatSseEvent({ id, event, data } = {}) {
  const lines = [];

  if (id !== undefined && id !== null) {
    lines.push(`id: ${String(id).replace(/[\r\n]+/g, "")}`);
  }

  if (event) {
    lines.push(`event: ${String(event).replace(/[\r\n]+/g, "")}`);
  }

  const payload = typeof data === "string" ? data : JSON.stringify(data);

  for (const line of String(payload).split(/\r\n|\r|\n/)) {
    lines.push(`data: ${line}`);
  }

  return `${lines.join("\n")}\n\n`;
}

export function createSseParser(onEvent) {
  let buffer = "";
  let pendingCr = false;

  function dispatchFrame(frame) {
    const lines = frame.split("\n");
    const data = [];
    let event = null;
    let id = null;

    for (const line of lines) {
      if (!line || line.startsWith(":")) continue;

      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);

      if (field === "data") data.push(value);
      else if (field === "event") event = value;
      else if (field === "id") id = value;
    }

    if (data.length === 0) return;

    onEvent({ id, event: event || "message", data: data.join("\n") });
  }

  function drainFrames() {
    let separator = buffer.indexOf("\n\n");

    while (separator !== -1) {
      const frame = buffer.slice(0, separator);
      buffer = buffer.slice(separator + 2);
      dispatchFrame(frame);
      separator = buffer.indexOf("\n\n");
    }
  }

  function push(chunk) {
    if (chunk === undefined || chunk === null) return;

    let text = String(chunk);

    if (pendingCr) {
      text = `\r${text}`;
      pendingCr = false;
    }

    if (text.endsWith("\r")) {
      pendingCr = true;
      text = text.slice(0, -1);
    }

    text = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    buffer += text;
    drainFrames();
  }

  function end() {
    if (pendingCr) {
      buffer += "\n";
      pendingCr = false;
      drainFrames();
    }

    if (buffer.trim()) {
      dispatchFrame(buffer);
    }

    buffer = "";
  }

  return { push, end };
}
