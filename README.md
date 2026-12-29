# Agent Bridge

[![CI](https://github.com/mematvey/agent-bridge/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/mematvey/agent-bridge/actions/workflows/ci.yml)
[![Latest release](https://img.shields.io/github/v/release/mematvey/agent-bridge?display_name=tag&sort=semver)](https://github.com/mematvey/agent-bridge/releases/latest)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)
[![Node.js >=20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![Windows](https://img.shields.io/badge/platform-Windows-0078D6?logo=windows&logoColor=white)](https://www.microsoft.com/windows/)

Event-driven bridge for AI coding agents. Delegate tasks from Codex to [MultiTool](https://multitool.works), receive results automatically, and coordinate work via MCP and [Paperclip](https://github.com/paperclipai/paperclip).

Agent Bridge runs locally on Windows. Codex sends a task through MCP or the CLI, MultiTool executes it in a registered project session, and the bridge saves the result and notifies the originating Codex thread. The bridge can create fresh chats and manage its Codex daemon while Codex Desktop is open.

Services bind to loopback only. Startup is manual-only; Agent Bridge does not create Windows services, scheduled tasks, or logon autostart entries. Credentials and task history live outside the repository in `%LOCALAPPDATA%\AgentBridge`.

## Quick start

**Requires:** Windows 10/11, PowerShell 5.1+, Git, Node.js 20+ with npm, MultiTool with custom plugin support, and Codex Desktop or CLI.

1. Clone the repository and install dependencies:

   ```powershell
   git clone https://github.com/mematvey/agent-bridge.git
   cd agent-bridge
   npm ci
   ```

   Alternatively, download the source ZIP and its SHA256 checksum from [Releases](https://github.com/mematvey/agent-bridge/releases), extract the archive, and run `npm ci` in the extracted directory.

2. Install the user-level bridge command and register the MultiTool plugin:

   ```powershell
   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-agent-bridge.ps1 --with-plugin
   ```

   Set the default model in MultiTool's plugin configuration using [this example](examples/opencode.example.json), then restart MultiTool and open the project you want to delegate from.

3. Install the full Codex CLI locally and add the MCP server to Codex:

   ```powershell
   npm install --prefix "$env:LOCALAPPDATA\AgentBridge\codex-cli" @openai/codex@0.179.0
   $codex = "$env:LOCALAPPDATA\AgentBridge\codex-cli\node_modules\.bin\codex.cmd"
   & $codex mcp add agent-bridge -- node (Resolve-Path src\mcp\server.mjs).Path
   ```

   Use the same `CODEX_HOME` as Codex Desktop (normally `%USERPROFILE%\.codex`). Restart Codex to load the MCP server.

4. Open a new PowerShell terminal and start the bridge:

   ```powershell
   agent-bridge start
   agent-bridge status
   ```

   Enter `yes` when prompted. With Codex Desktop open, the bridge starts its own daemon. To shut everything down, close Codex Desktop and run `agent-bridge stop` in the terminal.

5. In Codex, call `register_project` with the absolute project directory and this chat's thread UUID, then `submit_task` with a task prompt. The bridge creates a fresh MultiTool session and routes the result back to that thread.

For detailed configuration, the optional Codex skill and AGENTS snippet, manual daemon controls, and Paperclip setup, see the [setup guide](docs/setup.md).

## Usage

### For operators

Start the bridge, check its state, and stop it:

```powershell
agent-bridge start
agent-bridge status
agent-bridge stop
```

Daemon control:

```powershell
agent-bridge daemon status
agent-bridge daemon start
agent-bridge daemon stop
agent-bridge daemon recover
```

The bridge stops its own daemon and verified helper processes. An external daemon is left running. If `pendingHelperCleanup` or `supervisor-handshake-unverified` occurs, see [troubleshooting](docs/troubleshooting.md). Low-level `app-server daemon start`, `app-server daemon version`, and `app-server daemon stop` commands are described in the [setup guide](docs/setup.md).

### For agents: delegate a task

MCP tools: `register_project`, `list_projects`, `list_routes`, `create_session`, `submit_task`, `get_task`, `get_result`, `retry_notification`, `bridge_help`, and session management: `list_sessions`, `get_session`, `get_task_team`, `get_task_question`, `reply_task_question`, `cancel_task`, `stop_session`, `archive_session`, `restore_session`, `preview_archive`, `preview_delete`, `confirm_delete`. The `bridge_help` tool and `agent-bridge help` print the same справочник generated from the live code: every command and tool, parameter defaults/limitations/examples, and the effective access mode with the mandatory flag — never tokens, receipts or secrets.

Session access: `normal` omits MultiTool `chatSecurityLevel` (previous/default behavior); `allow-all` explicitly requests `permissive` for a NEW session only. Set the persistent default with `agent-bridge session-access set <normal|allow-all>` (MCP `set_session_access_default`); it is read live by `agent-bridge session-access get` and `get_session_access_default`, which also reports the `mandatory_allow_all` flag. When the mandatory allow-all flag is enabled (`session-access mandatory on`), a new session requested WITHOUT an explicit mode is created with `allow-all` (`permissive`) even when the persistent default is `normal`; an explicit `mode=normal` is refused (409) before a session is created or a task is sent. `allow-all` still requires MultiTool to apply `permissive`. Disable with `session-access mandatory off` (or `session-access clear`). Existing sessions are never changed.

If a user sends another message in the same chat, the bridge can recover the final assistant text for the original task on idle or reconnect. When the explicit result is missing, recovered text is recorded as `uncertain` for review. The bridge checks the original message ID and never substitutes the later turn. A missing final response or unverifiable history requires manual inspection.

Pending task questions: `get_task_question` (CLI `agent-bridge get-task-question --project <path> --task <task_...>`) reads the current pending question of a verified task's session — up to 50 questions with bounded text and options, without chat history. `reply_task_question` (CLI `agent-bridge reply-task-question --project <path> --task <task_...> --request-id <id> --answers '[["yes"],["no"]]'`) answers that question with `string[][]` answers, verifies the question disappears afterwards, and refuses permission requests — both are read/reply only and never re-execute the task.

The CLI works from any directory after installation. Run these commands in a Codex terminal where `$env:CODEX_THREAD_ID` is available, or substitute the actual thread UUID:

```powershell
agent-bridge register-project --project "C:\work\myproj" --codex-thread $env:CODEX_THREAD_ID
agent-bridge submit-task --new-session --project "C:\work\myproj" --codex-thread $env:CODEX_THREAD_ID --prompt "Review the changes" --effort high
```

Inspect a registered project with `agent-bridge list-sessions --project <path> --json` and inspect a team with `agent-bridge get-task-team --project <path> --task <task_id> --json`. Use `cancel-task` for a team and `stop-session --session <id> --run-id <run_id>` for one run. Prefer reversible archiving. Before every deletion follow the preview instruction and ask the user to confirm the exact list. See the [management protocol](docs/bridge-protocol.md#session-management).

The task prompt includes the result-submission command and receipt. Results and routing information are retained by the local service. See the [protocol](docs/bridge-protocol.md) for the HTTP API.

### For agents: model selection

Use `--model` in the CLI or `model` in `submit_task` to override the configured default model per task.

| Model | Identifier | Suggested effort |
|---|---|---|
| DeepSeek V4.1 Flash | `deepseek/deepseek-v4.1-flash` | `high` for development, `medium` for mechanical tasks, `max` for rare complex tasks |
| MultiTool Fast | `deepseek/multitool-fast` | `high` for short, well-defined tasks |
| GigaChat 4 MoA | `gigachat/GigaChat-4-MoA` | Experimental team mode for large reviews or research; select explicitly |

MoA enables MultiTool's `ultraMode`. Model availability and quotas are determined by MultiTool. OpenCode support is a future goal; it has not been tested.

Use a separate Git worktree for each parallel editing task and register each directory as a project in MultiTool. `--allow-parallel` is suitable for independent tasks that cannot conflict; it does not isolate files.

### Result delivery states

Results are saved before notification. `delivered` means Codex accepted the queue request and resume was confirmed; `queued` means the chat may not have resumed. `deferred` means Codex is unavailable or its availability could not be verified (`availability_unverified`). `uncertain` requires manual inspection before any recovery. Use `retry_notification` for a saved `failed` or `deferred` notification, without rerunning the task.

## Documentation

- [Setup and Paperclip integration](docs/setup.md)
- [Architecture and delivery semantics](docs/architecture.md)
- [HTTP/SSE protocol](docs/bridge-protocol.md)
- [Troubleshooting](docs/troubleshooting.md)
- [Configuration examples and optional Codex skill](examples/README.md)
- [Roadmap](docs/roadmap.md)
- [Contributing and releasing](CONTRIBUTING.md) · [Changelog](CHANGELOG.md) · [Security](SECURITY.md)

## Development

```powershell
npm ci
npm test
```

Tests run with isolated temporary state. CI checks Windows with Node.js 20 and 22; tagged releases are tested from the actual source archive before publication.

## License

[Apache License 2.0](LICENSE).
