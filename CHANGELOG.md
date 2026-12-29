# Changelog

All notable changes to Agent Bridge are documented in this file. The format follows the spirit of [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); release dates are added only when a release is published.

## [0.3.0] - Unreleased

### Added

- Shared CLI and MCP command reference, connection guidance and updated Codex instructions for worktrees.
- Optional mandatory allow-all policy for new sessions.
- Read and answer pending technical questions for a verified task through CLI and MCP.

### Fixed

- Recover the original turn's final answer on idle or reconnect when the explicit report is missing. Mark the recovered report as uncertain for review.

## [0.2.0] - 2026-12-28

### Added

- Session management through the local bridge service: viewing, cancelling, archiving, restoring and deleting MultiTool chats.
- CLI commands: `list-sessions`, `get-session`, `get-task-team`, `cancel-task`, `stop-session`, `archive-session`, `restore-session`, `preview-archive`, `preview-delete`, `confirm-delete` (also exposed over MCP).
- Recursive, repeat-protected session tree traversal with a strict limit, messageID-scoped current run detection for reused chats, and evidence-based child attribution.
- Two-stage, preview-bound deletion with explicit user confirmation, tree-revision check, targeted route cleanup (session-only), and partial-deletion reporting.
- Idempotent `cancel_task` (`cancelling`/`cancelled` states), restart reconciliation with deduplicated block notifications, and block notifications only from the running service.
- `session.manage` SSE operation with claim/respond correlation, expiry, and request deduplication in the plugin.

### Changed

- Codex instructions require asking the user and pausing when Agent Bridge cannot accept a task. Independent execution requires explicit permission.
- MCP server version is 0.2.0; session management tools are registered with per-operation input schemas.
- `session.manage` is reserved and rejected from ordinary event publication.

## [0.1.1] - Unreleased

### Added

- Choose full access for a new MultiTool session or set it as the default for future sessions through the CLI or MCP.

### Changed

- Updated the Codex delegation example with guidance on coordinating subagents and handling completion notifications.

## [0.1.0] - 2026-12-23

### Added

- Local HTTP/SSE event service on `127.0.0.1:47821` with bearer-token authentication and loopback-only binding.
- MultiTool plugin for SSE task delivery through `promptAsync`, including fresh session creation.
- `agent-bridge` CLI with manual `start`/`status`/`stop`, project and session routes, task submission, result submission, notification retry, and Codex daemon lifecycle commands.
- MCP server for Codex with project/route management, session creation, task submission, result inspection, and notification retry tools.
- Per-task model override and `medium`/`high`/`max` effort selection, including MultiTool Fast and the experimental `GigaChat-4-MoA` team mode with `ultraMode`.
- Paperclip HTTP adapter with multi-agent routing, loopback-only endpoints, per-agent credentials outside `routes.json`, and delivery status reporting.
- Codex daemon lifecycle management with `auto`/`manual`/`external` ownership, safe helper cleanup, `pendingHelperCleanup`, and `daemon recover`.
- Targeted, asynchronous Windows Codex availability checks with bounded retry; unverified availability is reported as `deferred`/`availability_unverified` without calling `codex queue`.
- Result delivery through `codex queue --resume` with explicit `delivered`, `queued`, `deferred`, `uncertain`, and `failed` notification states and manual `retry-notification`.
- Windows install script for a per-user `agent-bridge` command and idempotent MultiTool plugin provisioning.
- Example configuration templates, Codex skill, and a manually merged `AGENTS.md` snippet under `examples/`.
- Automated tests using isolated temporary state, plus GitHub Actions CI on Windows with Node.js 20.x and 22.x.
- Tag-triggered release workflow with version and main-branch checks, reproducible source archives, SHA256 checksums, and tests of the extracted release before publication.

### Known limitations

- Windows only.
- OpenCode integration is a future goal and is not currently supported.
- MoA support is experimental and requires explicit selection.
- Delivery is not guaranteed to be exactly-once; uncertain or deferred notifications require manual recovery.
