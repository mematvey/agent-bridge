# Architecture

Agent Bridge is a local, manual-start Windows bridge. It connects Codex with MultiTool and, optionally, Paperclip without exposing a network listener beyond loopback.

## Components

| Component | Runtime | Purpose |
|---|---|---|
| Event service | `src/service/event-service.mjs`, `127.0.0.1:47821` | Stores tasks/results, accepts results, streams SSE wake events, and schedules Codex notifications. |
| Supervisor | `src/manager/supervisor.mjs` | Owns the event service, Paperclip adapter, Codex daemon manager, and Desktop watcher; exposes an authenticated loopback control server. |
| MultiTool plugin | `src/plugin/agent-bridge-plugin.mjs` | Subscribes to `/events`, calls `session.promptAsync`, and handles `session.create`. |
| Paperclip adapter | `src/adapter/paperclip-adapter.mjs`, `127.0.0.1:47822` | Receives Paperclip webhooks, creates tasks, long-polls results, and comments status back to Paperclip. |
| Codex daemon manager | `src/manager/codex-daemon.mjs` | Starts, verifies, stops, and recovers the managed Codex daemon for one `CODEX_HOME`. |
| MCP server | `src/mcp/server.mjs` (stdio) | Thin Codex-facing wrapper over the local HTTP API. |
| CLI | `src/cli/agent-bridge.mjs` | Manual lifecycle, routes, credentials, tasks/results, notification retry, and daemon commands. |

There are no Windows services, Scheduled Tasks, Startup shortcuts, or logon autostart entries. The bridge runs only while manually started.

## State and configuration

The default state directory is `%LOCALAPPDATA%\AgentBridge`, overridden by `AGENT_BRIDGE_STATE_DIR` or `--state-dir`. It contains:

- `token` — local bearer token;
- `routes.json` — project/session/thread and Paperclip routes;
- `tasks.jsonl`, `results.jsonl`, `events.jsonl`, `deliveries.jsonl` — append-only task and delivery history;
- `paperclip/credentials.json` — per-agent Paperclip secrets, separated from routes;
- `codex-daemon.json` and `codex-daemon.lock` — daemon lifecycle state and serialization;
- `supervisor.pid`, `supervisor.control.json`, `supervisor.lock`, and `supervisor.shutdown.json` — supervisor coordination and recovery evidence;
- `logs/` — logs without secret values.

On first start, data from a legacy `<project>/.agent-bridge` directory is copied into the state directory without deleting the source. Legacy token-file lookup remains supported for compatibility.

All HTTP routes except `/health` require `Authorization: Bearer <token>`. Task results also require the task-specific `X-Task-Receipt`; wake delivery uses `X-Delivery-Token`. The plugin rereads the token on reconnects and does not write it to logs.

## Task lifecycle

1. `POST /tasks` validates the route, stores a `queued` task, and records its correlation before publishing the wake event.
2. The MultiTool plugin receives the SSE event and calls `client.session.promptAsync` with the selected model, optional `variant`, and `ultraMode` for MoA.
3. The service records `wakeDeliveryStatus`. HTTP `204` means the prompt was accepted, not that the task finished.
4. The prompt contains the `taskId`, working directory, absolute `submit-result.mjs` path, and `--token-file` path with a task-specific receipt so the worker can submit from any current directory.
5. `POST /tasks/:taskId/result` with `X-Task-Receipt` stores the result. Identical retries are idempotent; conflicting rewrites return `409`.
6. Codex notification state is tracked independently from task completion (`completed`, `failed`, or `uncertain`).

The service allows one active task per working tree unless `allowParallel`/`--allow-parallel` is set. It does not isolate file edits. Use separate Git worktrees or project directories for parallel editing tasks.

## MultiTool model selection

The plugin model is the default. A task may override it with `providerID/modelID`; the configured plugin model is not modified. An explicit task `effort` is passed as `variant`; valid values are `medium`, `high`, and `max`. The coordinator chooses the level by complexity:

- Fast (`deepseek/multitool-fast`) with `high` for simple, tightly scoped work;
- Flash 4.1 (`deepseek/deepseek-v4.1-flash`) with `high` as the normal default, `medium` for mechanical work, and `max` rarely;
- MoA (`gigachat/GigaChat-4-MoA`) only for large research or review tasks explicitly selected by the user. The plugin sets `ultraMode: true` because MoA is a MultiTool team mode, not a standalone model.

Model availability, quota, and provider behavior are controlled by MultiTool and its backends; Agent Bridge does not guarantee them.

## Session confirmation mode (new sessions only)

Facts verified against the installed MultiTool desktop application and its SDK surface:

- MultiTool defines session-level `ChatLevel = strict | balanced | permissive` and accepts optional `chatSecurityLevel` in the `session.create` request body. The server applies it only when creating a new session (and returns it on the created session); it is not a `promptAsync` parameter.
- `session.update` can change an existing chat's level, but Agent Bridge never calls it. Existing MultiTool sessions are never modified.
- The `permission` object in `opencode.json` is a separate global permission configuration and is not equivalent to `chatSecurityLevel`. Agent Bridge does not read or write global permissions or `opencode.json`.
- MultiTool has no persistent config key for a default `chatSecurityLevel`; its UI composer draft level is transient and resets per session/directory. Agent Bridge therefore keeps its own persistent default in `<stateDir>/session-access.json` and applies it only when creating new sessions through Agent Bridge.

Agent Bridge exposes two modes for new sessions:

- `normal` (default) — omit `chatSecurityLevel`; preserves previous MultiTool/plugin behavior.
- `allow-all` — explicitly send `chatSecurityLevel: "permissive"` for that new session only.

Priority for a new session: explicit per-call `accessMode` (`normal` or `allow-all`) → persistent Agent Bridge default → `normal`. The persistent default is managed with `agent-bridge session-access get|set|clear` (or MCP `get_session_access_default` / `set_session_access_default` / `clear_session_access_default`); clearing restores `normal`.

Fail-closed behavior before a task is sent:

- The plugin advertises the `session-access` capability on SSE. If a requested `allow-all` needs that capability and the connected plugin does not advertise it, the service refuses the session request before publishing `session.create`.
- The plugin passes `chatSecurityLevel` to `client.session.create` and verifies that the created session reports the requested level. If the SDK/server does not apply it, the plugin reports failure and the CLI/MCP does not create or send a task. No route is registered for the failed session request.
- `accessMode=allow-all` is refused for an existing `--session` / explicit session argument, both in CLI/MCP validation and in the service `/tasks` API. A persistent default does not affect existing sessions.

Known limitation: if a MultiTool server silently accepted `session.create` but ignored `chatSecurityLevel`, the plugin detects the missing reported level and refuses to register the route or send the task; the orphan MultiTool session may remain in MultiTool. Agent Bridge cannot delete it through the supported API.

## Codex daemon ownership

The manager uses the full npm Codex CLI at `%LOCALAPPDATA%\AgentBridge\codex-cli\node_modules\.bin\codex.cmd` (override: `AGENT_BRIDGE_CODEX_CLI`) and the same `CODEX_HOME` as Codex Desktop. It verifies readiness with both the control socket and `app-server daemon version`.

- `auto` — started while Desktop is open; stops when Desktop fully closes and restarts when Desktop reopens.
- `manual` — started by `agent-bridge daemon start` while Desktop is closed. It remains running until `daemon stop`, bridge stop, or the next Desktop open/close cycle.
- `external` — a daemon not started by the bridge. Desktop close and bridge stop leave it running (`external daemon left running`); an explicit `daemon stop` can stop a verified daemon for this `CODEX_HOME`.

The main daemon is stopped only with the official CLI command. Helper cleanup requires verified PID, executable path, command line, and birth time for the current `CODEX_HOME` run. If a verified helper remains, state is preserved in `pendingHelperCleanup`; `agent-bridge daemon recover` retries cleanup. An incomplete stop writes `supervisor.shutdown.json`, keeps supervisor control/state files, and returns a non-zero exit code.

If `supervisor.pid` points to a live process whose control handshake is not verified, the CLI waits and then fails with `supervisor-handshake-unverified`; it does not bypass the supervisor with a standalone daemon operation.

## Codex availability and delivery

Result delivery is asynchronous and saved before any notification attempt. Before calling `codex queue`, the bridge verifies an interactive Codex process using a targeted, bounded Windows query:

- `Get-Process -Name 'ChatGPT'` with a full-path check for `OpenAI.Codex_*\app\ChatGPT.exe`;
- only when Desktop is absent, a filtered `Get-CimInstance Win32_Process -Filter "Name='codex.exe'"` query;
- managed daemon, helper, and orphan MSIX app-server processes are not considered interactive Codex.

A query timeout or error is distinct from a confirmed absence. The bridge performs one bounded retry; if availability is still unknown, notification becomes `deferred` with `notificationReason=availability_unverified`, compact diagnostics (`code`, attempts, timeout; no secrets) in `notificationError`, and no `codex queue` call. The user-facing meaning is that Codex status could not be verified, not that Codex is off. If Codex is confirmed absent, the notification is `deferred` with `codex_offline` or `codex_unavailable`.

When Codex is confirmed live, the adapter invokes `codex queue --thread <uuid> --message <compact-json> --resume` without a shell and with a bounded timeout:

- exit `0`, queue ID, and target thread without a warning → `delivered`, `notificationResumed=true`;
- exit `0` with a resume warning → `queued`, `notificationQueueId`, `notificationResumed=false`, `notificationReason=resume_failed`; the message is queued but the chat was not resumed;
- missing/mismatched queue ID or thread → `uncertain`;
- non-zero exit with a valid queue ID/thread → `queued` (`queue_nonzero_exit`) to avoid duplicates; without a queue ID → `failed`;
- spawn failure → `failed`; post-launch error or timeout → `uncertain` (`runner_error_after_launch`/`queue_timeout`).

Concurrent duplicate delivery for the same task joins the in-flight attempt. A `pending`/`delivering` notification found after restart becomes `uncertain` (`unknown_after_restart`). Queued and delivered notifications are not sent again. `retry-notification` is allowed only for saved results whose notification is `failed` or `deferred`; it reuses the saved result and original thread without rerunning the LLM task. `uncertain` notifications return `409` and require manual inspection.

## Platform boundaries

- Windows 10/11 is the only supported platform.
- Only loopback HTTP addresses are accepted for the event service, Paperclip adapter, and configured URLs.
- OpenCode integration is a future goal; the current project does not claim OpenCode compatibility.
- Exactly-once LLM execution and delivery are not guaranteed.
