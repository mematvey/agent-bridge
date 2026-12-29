# Troubleshooting

Run `agent-bridge status` first. It reports supervisor ownership, `/health` for both local services, and Codex daemon state (`daemon=... owner=... desktop=... watcher=...`). Use `--json` for diagnostics. Never kill arbitrary PIDs or print tokens, receipts, or API keys.

## Installation and startup

| Symptom | Cause and resolution |
|---|---|
| `agent-bridge` is not recognized | Open a new terminal after running the installer, check that `%LOCALAPPDATA%\AgentBridge\bin` is on the user `PATH`, or run `node src\cli\agent-bridge.mjs`. |
| `start` or `stop` exits with code `2` | Confirmation requires an interactive console and typing `yes`. Headless mode and `--non-interactive` always deny; `--yes` is not supported. |
| `plugin is not connected to project ...` (409) | Run `node src\cli\provision-plugin.mjs`, restart MultiTool, open the project directory there, and do not use `--safe-mode`. Remove duplicate local plugin entries in `opencode.json`. |
| `Codex CLI not found` | Install the local CLI: `npm install --prefix "$env:LOCALAPPDATA\AgentBridge\codex-cli" @openai/codex@0.179.0`, or set `AGENT_BRIDGE_CODEX_CLI`. |
| Port `47821` or `47822` is occupied | Run `agent-bridge status`, stop an old bridge or the process using the port, then start again. The supervisor does not loop on port conflicts. |
| `401` / token not found | Make sure CLI, plugin, and MCP use the same state directory (`AGENT_BRIDGE_STATE_DIR`) and that `agent-bridge start` created the token at least once. |
| MCP tools say the service is offline | Start the bridge with `agent-bridge start`. The MCP server does not start or stop the service. |

## Codex daemon and shutdown

| Symptom | Cause and resolution |
|---|---|
| `tracked daemon process is alive but socket/version is not ready` | Check `codex.cmd app-server daemon version` using the full CLI path and matching `CODEX_HOME`. Windows Node.js may not see the AF_UNIX socket (`EACCES`), so readiness is confirmed by the daemon version response. Restart the bridge after an update. |
| `supervisor-handshake-unverified` | `supervisor.pid` points to a live process whose control handshake is not verified. The CLI refuses standalone fallback. Inspect `%LOCALAPPDATA%\AgentBridge\logs\`, run `agent-bridge daemon status`, and do not kill arbitrary PIDs. |
| `stop` exits with code `1` or `pendingHelperCleanup` remains | The main daemon may be stopped while a verified helper remains. Run `agent-bridge daemon recover`, then `agent-bridge daemon status`. State and `supervisor.shutdown.json` are kept until cleanup is confirmed. |
| Daemon stays running as `external` | The bridge did not start it and will not stop it on Desktop close or bridge stop (`external daemon left running`). Stop it explicitly with `agent-bridge daemon stop` if appropriate. |
| Manual daemon start with Codex Desktop open | `owner=auto`: the daemon follows Desktop closure. When Desktop is closed, `owner=manual` persists until explicit stop, bridge stop, or the next Desktop open/close cycle. |
| Desktop is closed and later reopened | Deferred messages are not sent automatically. After Codex is verified available, run `agent-bridge retry-notification --task <taskId> --receipt <receipt>`. |

## Result delivery

| Notification state | Meaning and action |
|---|---|
| `delivered` | Message queued and thread resume confirmed. |
| `queued` | Message is in the Codex queue, but the original chat was not resumed (`notificationResumed=false`, for example `resume_failed`). Do not submit again. Check for an active writer or Desktop/daemon state. |
| `deferred` with `codex_offline`/`codex_unavailable` | Codex is not available; the result is saved and `codex queue` was not called. Start Codex, then explicitly retry. |
| `deferred` with `availability_unverified` | The process query timed out or failed after one bounded retry. This means Codex status could not be verified, not that Codex is off. The result is saved, `codex queue` was not called, and diagnostics contain compact non-secret details. Verify Codex manually, then explicitly retry. |
| `uncertain` (`queue_timeout`, `queue_unconfirmed`, `unknown_after_restart`, etc.) | Delivery outcome is unknown. Inspect the Codex queue/chat manually. Automatic retry does not run; `retry-notification` returns `409`. |
| `failed` | Known delivery failure. Fix the cause and retry explicitly. |

Explicit retry for a saved result (the LLM task is not rerun):

```powershell
agent-bridge retry-notification --task task_... --receipt '<receipt>'
```

Retries are accepted only for notification states `failed` and `deferred`. Retrying `queued`, `delivered`, or `uncertain` returns `409`.

## Configuration and tests

| Symptom | Cause and resolution |
|---|---|
| Wrong Paperclip agent route or missing credentials | Run `agent-bridge credentials list` (redacted), then `agent-bridge credentials set ...`. Paperclip URLs and webhooks must be loopback; set `PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST=http://127.0.0.1:47822` if Paperclip blocks private endpoints. |
| `mandatory allow-all is enabled: mode=normal is refused for new sessions` (409) | New-session requests with `normal` are refused while the mandatory allow-all flag is on. Disable it with `agent-bridge session-access mandatory off`, or create the session with `mode=allow-all`. Existing sessions are not affected. |
| `bridge_help` / `agent-bridge help` seem stale | They render from the live code; re-run the command and check `session-access.json` state. No tokens, receipts or secrets are ever printed. |
| Duplicate tasks or session confusion | Each task should use its own idempotency key. Check `agent-bridge list` / `list_routes`. Do not hardcode a Codex thread for another chat. |
| Tests fail after updating | Verify Node.js `>= 20`, then run `npm ci` and `npm test` in a clean temporary copy. Tests use temporary directories, but run them outside production config to be safe. Do not delete a live repository's `node_modules` to repair tests. |
| Need more detail | See [`architecture.md`](architecture.md), [`bridge-protocol.md`](bridge-protocol.md), and the repository issue tracker. |
