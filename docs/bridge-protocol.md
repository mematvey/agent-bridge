# Agent Bridge Protocol

The local HTTP/SSE contract between harness clients, MultiTool, Codex, and the event service.

## Transport and security

- The event service listens on loopback only (`127.0.0.1:47821` or `::1`).
- All operational HTTP routes require `Authorization: Bearer <token>`.
- State defaults to `%LOCALAPPDATA%\AgentBridge` (`AGENT_BRIDGE_STATE_DIR` overrides): `token`, `events.jsonl`, `deliveries.jsonl`, `tasks.jsonl`, `results.jsonl`, `routes.json`, `paperclip/`, and logs. Legacy `<project>/.agent-bridge` data is copied on first start without deleting the source.
- Legacy token lookup order is `--token-file`/`tokenFile`, then `AGENT_BRIDGE_TOKEN_FILE`, then `--data-dir <dir>/token`. A project plugin may use `<project>/.agent-bridge/token` if present, otherwise the shared state token.
- The plugin rereads the token on connect/reconnect and sends its `directory` with `GET /events`.
- The task prompt contains the absolute `submit-result.mjs` path and `--token-file <absolute path>` so the worker can submit from any cwd. Secrets are not inserted into the prompt.
- `/health` is public and contains no token.
- Wake delivery (`POST /deliveries`) requires a task-specific `X-Delivery-Token`. Results require `X-Task-Receipt`; the general bearer token cannot overwrite another task's result. Unknown or foreign `deliveryId` values are rejected.
- Loopback URLs are enforced for service configuration. Paperclip API URLs and webhooks are also loopback-only.

## Task lifecycle

1. `POST /tasks` stores a `queued` task and its correlation before publishing the wake event.
2. The plugin receives `GET /events` (SSE) and calls `client.session.promptAsync`.
3. The service records `accepted` and `wakeDeliveryStatus`; HTTP `204` confirms prompt acceptance, not completion.
4. The prompt includes `taskId`, working directory, and both result commands with the task-specific receipt:
   `node src/cli/submit-result.mjs --task <taskId> --status completed --receipt <receipt> --result "<summary>"` and the matching `--status failed --error "<reason>"` form.
5. The worker sends `POST /tasks/:taskId/result` with `X-Task-Receipt`.
6. The task becomes `completed`, `failed`, or `uncertain`. Codex notification state is stored separately as `notificationStatus`.

## HTTP contract

- `GET /health` — public health response.
- `POST /tasks` — requires `targetSession` and `project`; `idempotencyKey` provides idempotency. Optional `model` (`providerID/modelID`) and `effort` (`medium`, `high`, `max`) are stored in the task and wake event. Optional `accessMode` (`normal` | `allow-all`): `normal` is a no-op for an existing session; `allow-all` requires `newSession: true` AND a `targetSession` actually created through `/session-requests` with `allow-all`, otherwise the request returns `409` before a task is created (existing/unknown sessions are never modified). Without `model`, the plugin model is used. Returns `202`/`200 reused` with `taskId`, `eventId`, `seq`, `accessMode`, `chatSecurityLevel`, and `resultReceipt`.
- `POST /session-requests` — creates a new MultiTool session through the connected plugin. Optional `accessMode` (`normal` | `allow-all`, omitted = persistent Agent Bridge default or `normal`). Response includes `accessMode`, `accessSource` (`explicit` | `persistent` | `default`), and `chatSecurityLevel` (`permissive` for `allow-all`, otherwise `null`). `allow-all` requires a connected plugin advertising the `session-access` capability; otherwise the request fails with `409` before any event is published. Reusing an idempotency key with a different effective mode returns `409`.
- `GET /session-requests/:requestId` — session request status plus effective `accessMode`, `accessSource`, and `chatSecurityLevel`.
- `GET /events` — SSE stream; accepts `since`, `sessionID`, `directory`, and `capabilities` (or `X-Agent-Bridge-Capabilities`). The current plugin advertises `capabilities=session-access` and performs `client.session.create({ body: { title, chatSecurityLevel? }, query: { directory } })`, verifying that the created session reports the requested `chatSecurityLevel` before reporting success.
- `GET /tasks/:taskId` — task record, `wakeDeliveryStatus`, `notificationStatus`, and result.
- `POST /tasks/:taskId/result` — requires `X-Task-Receipt`. An identical retry returns `200 duplicate:true`; a conflict returns `409`; an invalid receipt or foreign `deliveryId` returns `403`. The persisted result includes `taskId`.
- `GET /tasks/:taskId/result` — `{ taskId, status, settled, result }`; `waitMs` enables bounded waiting.

Session confirmation mode (verified against installed MultiTool: `ChatLevel` is `strict | balanced | permissive`; `session.create` accepts `chatSecurityLevel` and applies it to the new session only; `permission` in `opencode.json` is a separate global setting; existing sessions are never modified):

- `normal` omits `chatSecurityLevel` (previous behavior); `allow-all` sends `permissive` for that new session only.
- Priority: explicit per-call `accessMode` → persistent Agent Bridge default stored in `<stateDir>/session-access.json` → `normal`.
- `accessMode=allow-all` is refused for existing sessions before a task is sent; a persistent default applies only to new sessions created through Agent Bridge.
- Persistent default commands: `agent-bridge session-access get`, `agent-bridge session-access set allow-all`, `agent-bridge session-access clear` (`set normal` also clears). MCP tools: `get_session_access_default`, `set_session_access_default`, `clear_session_access_default`.
- `create-session` and `submit-task --new-session` accept `--access-mode normal|allow-all`; MCP `create_session` and `submit_task` accept `access_mode`.

## CLI

```powershell
node src/cli/submit-task.mjs --session ses_... --project "C:\work\project" --prompt "Task" --idempotency-key key-1
node src/cli/submit-result.mjs --task task_... --status completed --receipt <receipt> --result "Summary"
node src/cli/registry.mjs register --project "C:\work\project" --session ses_... --codex-thread <uuid> [--agent-id <id> --company-id <id> --paperclip-project <id>]
node src/cli/registry.mjs list
node src/cli/provision-plugin.mjs [--dry-run]
node src/cli/install-command.mjs [--dry-run]
node src/cli/agent-bridge.mjs start|status|stop
```

Primary command forms:

```powershell
agent-bridge register-project --project "C:\work\project" --codex-thread <uuid>
agent-bridge submit-task --new-session --project "C:\work\project" --codex-thread <uuid> --prompt "Task" --effort high --model deepseek/multitool-fast
agent-bridge create-session --project "C:\work\project" --title "New chat"
agent-bridge daemon start|stop|status|recover
agent-bridge credentials set --agent-id <id> --api-key <key> --webhook-token <token> --session ses_... --project "C:\work\project" --paperclip-project <id>
agent-bridge retry-notification --task task_... --receipt <receipt>
```

`submit-task` creates a fresh session with `--new-session`; `--allow-parallel` permits a second task in the same working tree. Without it, the service guard rejects an active task in the same tree. Use separate Git worktrees or project directories for parallel editing.

## Routes and adapters

- `routes.json` stores normalized Windows project paths, sessions, optional `codexThread`, `agentId`, `companyId`, and `paperclipProjectId`. One session cannot bind to two projects.
- At task creation, Codex routing is fixed in the task: explicit `codexThread` → registry match by session/project → legacy `AGENT_BRIDGE_CODEX_TARGET` (only when the registry is empty). A later request cannot change an existing task's route.
- The Paperclip adapter serves multiple routes on one loopback port, selecting by `agentId` plus `projectId`/`companyId` (or the agent's single route). Each route has its own API key and session/project. Legacy `options.mapping`/environment mapping remains supported.
- `provision-plugin.mjs` idempotently adds `[<absolute plugin path>, { serviceUrl }]` to `%USERPROFILE%\.config\gigatool\opencode.json` (or `--config`), preserves other settings, removes duplicates, and warns about local `opencode.json` entries. Restart MultiTool after changes.

## Manual Windows lifecycle

- `scripts/install-agent-bridge.ps1` creates `%LOCALAPPDATA%\AgentBridge\bin\agent-bridge.cmd` and adds `bin` to the user PATH without admin rights. No autostart, service, Scheduled Task, or Startup entry is created.
- `agent-bridge start|stop` require physical confirmation (`yes`) in an interactive console; headless mode fails by default. The hidden supervisor restarts failed child services until `stop`. `stop` affects only its own supervisor and owned daemon/helper.
- Logs are written under `%LOCALAPPDATA%\AgentBridge\logs\*.log` without secrets. Processes and thread IDs are resolved at runtime, not hardcoded.

## Codex adapter and delivery

The result and task record are saved before any availability check or delivery attempt. Codex availability uses a targeted asynchronous Windows query with a bounded timeout:

- `Get-Process -Name 'ChatGPT'` with a full-path check for the `OpenAI.Codex_*` package;
- if Desktop is absent, filtered `Get-CimInstance Win32_Process -Filter "Name='codex.exe'"`;
- managed daemon, helper, and orphan MSIX app-server processes are not interactive Codex.

A confirmed absence (`codex_not_running`/`daemon_only`) differs from a query failure. A transient failure gets one bounded retry; a persistent failure produces `deferred` with `notificationReason=availability_unverified`, compact non-secret diagnostics, and no `codex queue` call. If Codex is off, notification is `deferred` (`codex_offline`/`codex_unavailable`) and `queue` is not called. `availability_unverified` means "could not verify Codex status", not "Codex is off".

When available, the adapter runs `queue --thread <uuid> --message <compact-json> --resume` without a shell and with a bounded timeout. Output classification:

- exit `0` with `Queued message <queue-id> for thread <thread>.` and a resume warning → `queued`, `notificationQueueId`, `notificationResumed=false`, `notificationReason=resume_failed`, `notificationResumeError`;
- exit `0` with the same queue output and no warning → `delivered`, `notificationResumed=true`;
- exit `0` without a recognizable queue ID/thread → `uncertain` (`queue_unconfirmed`); mismatched thread → `uncertain` (`queue_output_thread_mismatch`); warning without queue ID → `uncertain` (`queue_id_unparsed`);
- non-zero exit with a valid queue ID and target thread → `queued` (`queue_nonzero_exit`), no retry to avoid duplicates; non-zero without a queue ID → `failed`;
- spawn failure (`spawned=false`/`definiteSpawnFailure`) → `failed`; an error after possible launch or unknown spawn state → `uncertain` (`runner_error_after_launch`); CLI timeout after launch → `uncertain` (`queue_timeout`).

`pending`/`delivering` notifications found after restart become `uncertain` (`unknown_after_restart`) without changing the saved task result. `queued`/`delivered` notifications are not sent again. Concurrent delivery for the same task joins the in-flight attempt. `retry-notification` is allowed only when the saved task result exists (`completed`/`failed`/`uncertain`) and the notification is `failed`/`deferred`; `uncertain` returns `409` with manual-check guidance. Retry reuses only the saved result and original `codexThread`; it does not rerun the LLM task. Notification fields do not overwrite wake-delivery fields (`wakeDeliveryId`, `deliveryId`).

## Limitations and recovery

- Exactly-once delivery to an LLM is not guaranteed. `pending`/`delivering` notifications after restart become `uncertain`, with no automatic retry.
- Codex delivery is asynchronous; inspect `GET /tasks/:taskId`.
- Already-running MultiTool clients may need a manual restart to reread the token after rotation; the current chat is not stopped by the bridge.
- The bridge is Windows-only. OpenCode integration is a future goal and is not currently supported.

## Session management

Send authenticated JSON to `POST /management` with `operation`, an absolute registered `project` and the target fields below. MCP uses the same keys. CLI names use hyphens and return JSON.

| Operation | Target |
| --- | --- |
| list_sessions | Project only |
| get_session, archive_session, restore_session | session_id |
| get_task_team | task_id or session_id |
| cancel_task | task_id |
| stop_session | session_id and run_id from get_session |
| preview_archive, preview_delete | ids array |
| confirm_delete | Same ids and project, token from preview_delete, confirmed true after user approval |

The service selects a project subscriber advertising `session-management-v1`. Its ephemeral `session.manage` event carries a request ID, expiry and private delivery token. The plugin claims and answers `POST /management/<id>` using the bearer and `X-Delivery-Token`. Requests expire after 12 seconds and bypass the event log. Disconnects and timeouts require a fresh inspection. A missing chat or disconnected plugin requires checking the project in MultiTool and reconnecting before reconciliation.

The plugin reads at most 100 sessions per tree and up to 501 messages per chat to detect truncation. List results use the active status map. Detailed inspections use terminal message evidence and pending request lists to infer idle. A missing active entry alone is insufficient. A task's user message and linked task tool metadata identify current workers. Older or ambiguous descendants can appear with `currentRun: false`. Token fields sum distinct assistant messages, with cache reads and writes separate. They describe model usage, not subscription charges. Missing evidence yields null metrics or unknown states. Session titles and IDs are returned without messages or tool arguments.

A queued task can be cancelled before dispatch. After dispatch, `cancelling` locks the project until a verified stop or a task result. Retry `cancel_task` to reconcile. The plugin passes the SDK run ID to abort and checks the tree again. A reconnect performs read-only reconciliation. Permission and question signals trigger a fresh inspection and the service deduplicates notifications by request ID. The bridge cannot approve requests or inject coordination messages without starting another turn.

Use archive for reversible cleanup. Deletion previews expire after five minutes, are single-use and bind the project, ordered roots and tree revision. Follow the preview instruction and obtain explicit confirmation each time. MultiTool deletes recursively. The plugin checks for remaining children before deleting a parent and verifies each disappearance by SDK 404. Concurrent external activity can still race the final SDK call because MultiTool has no atomic conditional delete. Inspect remaining IDs after partial deletion. Only verified session routes are removed. Project registrations, results and files are retained.
