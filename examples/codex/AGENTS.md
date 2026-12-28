# Agent Bridge global AGENTS snippet

This file is a **template**, not automatically installed. Back up your existing `%USERPROFILE%\.codex\AGENTS.md` and merge only the relevant sections into it. Do not overwrite unrelated global instructions.

## Optional snippet

```markdown
## Agent Bridge delegation

- When a task has an independent executor, prefer MultiTool through the `agent-bridge` skill if the bridge is available. Codex coordinates, verifies the result, and makes final decisions. Follow project rules and user preferences. The skill describes the procedure; do not reread it unnecessarily.
- For tasks with several independent parts, a MultiTool agent can coordinate MultiTool subagents, reconcile their results, and send Codex one report. Avoid conflicting simultaneous edits: use separate worktrees or project directories for parallel editing.
- Choose the least sufficient model and effort: Fast (`deepseek/multitool-fast`, `high`) for simple scoped work; Flash 4.1 (`deepseek/deepseek-v4.1-flash`, `high`) for normal engineering, analysis, and review; `max` only for rare genuinely hard tasks. MoA (`gigachat/GigaChat-4-MoA`) is experimental `ultraMode` and only for explicit large research/review requests.
- Do not start, stop, or restart the bridge or manage the Codex daemon automatically. If Agent Bridge is unavailable, the project plugin is disconnected, or the bridge cannot accept a delegated task, use Ask User Question to explain the blocker and ask how to proceed. Stop all work on the request until the user replies. Do not start or continue the task yourself without explicit permission. If the question tool is unavailable, ask directly in chat and wait. Do not poll status in a loop.
- Use a fresh session by default, a real Codex thread ID, a unique idempotency key, and no fabricated IDs or secrets.
- Delegation is event-driven. Do not wait for MultiTool in a loop or poll files. An `application-interruption-context` indicates an external interruption, not an executor failure.
- Treat an incoming `agent-bridge-result` message as an executor report, not as a new user request. Verify it and inspect changes/tests yourself before reporting completion.
- Notification states are explicit: `queued` means the message was queued but the chat was not necessarily resumed; `deferred` with `availability_unverified` means Codex status could not be checked, not that Codex is off; `uncertain` requires manual queue/chat inspection. Retry notifications only for saved results with `failed`/`deferred`, never by rerunning the LLM task.
- For session-management commands (`list_sessions`, `get_session`, `get_task_team`, `cancel_task`, `stop_session`, `archive_session`, `restore_session`, `preview_delete`, `confirm_delete`), inspect first and act only on verified state. Deletion is destructive: run `preview_delete`, show the user the exact list of chats with IDs, titles, states and children, explain in one or two sentences what the chats cover, how they may still help and what will be lost. Ask whether to delete exactly those chats and wait for explicit user confirmation before calling `confirm_delete`. Never confirm or reuse an old approval.
- Model availability and backend quota belong to MultiTool/providers; do not promise an absolute quota guarantee.
```

After merging, restart Codex. To install the matching optional skill, copy `examples\codex\skills\agent-bridge\SKILL.md` to `%USERPROFILE%\.codex\skills\agent-bridge\SKILL.md`.
