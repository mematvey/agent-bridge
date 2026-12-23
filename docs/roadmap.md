# Roadmap

Agent Bridge is a loopback-only Windows bridge between MultiTool, Codex, and Paperclip. It is intentionally manual-start and has no network exposure or Windows autostart.

## Current (v0.1)

- [x] Local HTTP/SSE event service on `127.0.0.1:47821` with bearer authentication.
- [x] MultiTool plugin for SSE wakeups, `promptAsync` task delivery, and fresh session creation.
- [x] CLI commands for lifecycle, routes, credentials, tasks, results, and notification retry.
- [x] Project/session/Codex-thread registry with multi-project support.
- [x] Codex MCP server: project and route tools, session creation, task submission, result inspection, and notification retry.
- [x] `medium | high | max` effort selection for Flash 4.1 and per-task model override, including MultiTool Fast.
- [x] Experimental MoA selection through `gigachat/GigaChat-4-MoA` with `ultraMode: true`.
- [x] Paperclip HTTP adapter with multiple agents/projects, loopback webhooks, long-poll results, and credentials outside routes.
- [x] Result delivery through `codex queue --resume` with explicit `delivered`, `queued`, `deferred`, `uncertain`, and `failed` states and manual retry.
- [x] Codex daemon lifecycle tied to Codex Desktop, ownership tracking (`auto`, `manual`, `external`), verified helper cleanup, and `daemon recover`.
- [x] Isolated automated tests (`npm test`) that do not write to the user's live state.

## Next

- [ ] Cross-platform support (macOS/Linux), including process watching and state paths.
- [ ] `agent-bridge init` setup helper for tokens, routes, and configs.
- [ ] More detailed `status --json` diagnostics and a secret-free support report export.
- [ ] More production-like end-to-end coverage with Codex Desktop.
- [ ] Reproducible release packaging and lockfile verification.

## Later

- [ ] Additional task-board adapters using `POST /tasks` plus `GET /tasks/:id/result`.
- [ ] Configurable retry and timeout policies without code changes.
- [ ] Structured logs and rotation without secrets.
- [ ] Better multi-worktree and parallel-task workflows.
- [ ] OpenCode integration (future goal; compatibility is not currently promised).

## Out of scope

- Cloud hosting, public network access, or accepting non-loopback requests.
- Logon autostart, Windows services, and Scheduled Tasks.
- Guaranteed exactly-once LLM delivery.
- Storing tokens, keys, or personal paths in the repository.
