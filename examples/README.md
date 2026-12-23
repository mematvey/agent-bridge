# Examples

Every file in this directory is a **template without secrets**. Replace angle-bracket values and never commit real tokens, keys, or personal paths.

| File | Purpose | Where to use it |
|---|---|---|
| `opencode.example.json` | MultiTool plugin connection, default model, and `variant` | `%USERPROFILE%\.config\gigatool\opencode.json` (provision with `node src\cli\provision-plugin.mjs`, then add `model`/`variant`) |
| `paperclip.example.json` | Paperclip adapter configuration for one agent | `%LOCALAPPDATA%\AgentBridge\paperclip.local.json` (or `.agent-bridge\paperclip.local.json` in the project root, which is migrated on start) |
| `codex/skills/agent-bridge/SKILL.md` | Optional Codex skill for delegation through Agent Bridge | `%USERPROFILE%\.codex\skills\agent-bridge\SKILL.md` |
| `codex/AGENTS.md` | Optional global Codex instruction snippet | Merge manually into `%USERPROFILE%\.codex\AGENTS.md`; never overwrite the whole file |

Add the Codex MCP server with:

```powershell
codex mcp add agent-bridge -- node (Resolve-Path src\mcp\server.mjs).Path
```

Or configure `%USERPROFILE%\.codex\config.toml` manually:

```toml
[mcp_servers.agent-bridge]
command = "node"
args = ["C:\\path\\to\\agent-bridge\\src\\mcp\\server.mjs"]
```

Install the optional skill deliberately (it is not active after cloning):

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.codex\skills\agent-bridge" | Out-Null
Copy-Item examples\codex\skills\agent-bridge\SKILL.md "$env:USERPROFILE\.codex\skills\agent-bridge\SKILL.md"
```

For the global AGENTS snippet, back up `%USERPROFILE%\.codex\AGENTS.md` and merge only the parts you want:

```powershell
Copy-Item "$env:USERPROFILE\.codex\AGENTS.md" "$env:USERPROFILE\.codex\AGENTS.md.bak" -ErrorAction SilentlyContinue
notepad "$env:USERPROFILE\.codex\AGENTS.md"
```

Paperclip secrets (`webhookToken`, `apiKey`) can be omitted from JSON and stored with `agent-bridge credentials set ...` in `%LOCALAPPDATA%\AgentBridge\paperclip\credentials.json`, outside `routes.json`, `list`, and logs.
