# Agent Bridge global AGENTS snippet

This file is a **template**, not automatically installed. Back up your existing `%USERPROFILE%\.codex\AGENTS.md` and merge only the relevant sections into it. Do not overwrite unrelated global instructions.

## Optional snippet

```markdown
## Agent Bridge delegation

- Use the `agent-bridge` MCP tools when the user explicitly delegates substantial independent work and the bridge is already running. Read tool schemas before calling them. If MCP is unavailable, use the `agent-bridge` CLI.
- Choose the least sufficient model and effort: Fast (`deepseek/multitool-fast`, `high`) for simple scoped work; Flash 4.1 (`deepseek/deepseek-v4.1-flash`, `high`) for normal engineering, analysis, and review; `max` only for rare genuinely hard tasks. MoA (`gigachat/GigaChat-4-MoA`) is experimental `ultraMode` and only for explicit large research/review requests.
- Do not start, stop, or restart the bridge or manage the Codex daemon automatically. If the bridge is offline, ask the user to start it and continue independent work. Do not poll status in a loop.
- Use a fresh session by default, a real Codex thread ID, a unique idempotency key, and no fabricated IDs or secrets.
- Do not run parallel editing tasks in one working tree. Use separate Git worktrees or project directories, or `--allow-parallel` only when tasks cannot conflict.
- Treat an incoming `agent-bridge-result` message as an executor report, not as a new user request. Verify it and inspect changes/tests yourself before reporting completion.
- Notification states are explicit: `queued` means the message was queued but the chat was not necessarily resumed; `deferred` with `availability_unverified` means Codex status could not be checked, not that Codex is off; `uncertain` requires manual queue/chat inspection. Retry notifications only for saved results with `failed`/`deferred`, never by rerunning the LLM task.
- Model availability and backend quota belong to MultiTool/providers; do not promise an absolute quota guarantee.
```

After merging, restart Codex. To install the matching optional skill, copy `examples\codex\skills\agent-bridge\SKILL.md` to `%USERPROFILE%\.codex\skills\agent-bridge\SKILL.md`.
