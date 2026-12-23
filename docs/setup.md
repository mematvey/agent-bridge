# Setup guide

Start with the [README](../README.md) for a quick installation. This page covers the individual setup steps, manual controls, and Paperclip.

## Requirements

- Windows 10/11 with PowerShell 5.1+.
- Node.js `>= 20` and npm.
- [MultiTool](https://multitool.works) with custom plugin support.
- Codex Desktop and/or Codex CLI for MCP tools and result delivery.
- [Paperclip](https://github.com/paperclipai/paperclip) is optional.

## Installation

Run these commands in PowerShell from the repository root.

### 1. Clone and install dependencies

```powershell
git clone https://github.com/mematvey/agent-bridge.git
cd agent-bridge
npm ci
```

`npm ci` installs the exact versions from `package-lock.json`. Use it instead of `npm install` for a reproducible install.

### 2. Install the local `agent-bridge` command

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File scripts\install-agent-bridge.ps1
```

This creates `%LOCALAPPDATA%\AgentBridge\bin\agent-bridge.cmd` and adds `bin` to your user `PATH` (no administrator rights). Open a new terminal afterward. You can also run the CLI directly:

```powershell
node src\cli\agent-bridge.mjs help
```

The installer supports `--with-plugin` to provision the MultiTool plugin in the same step.

### 3. Provision the MultiTool plugin

```powershell
node src\cli\provision-plugin.mjs
```

The command idempotently adds the plugin to `%USERPROFILE%\.config\gigatool\opencode.json`. Use `--dry-run` to inspect the change first, or `--config <path>` for another config file. Do not keep a second plugin entry in a project-level `opencode.json`.

Configure a default model and `variant` for the plugin:

```json
[
  "<path-to-agent-bridge>\\src\\plugin\\agent-bridge-plugin.mjs",
  {
    "serviceUrl": "http://127.0.0.1:47821",
    "model": { "providerID": "deepseek", "modelID": "deepseek-v4.1-flash" },
    "variant": "high"
  }
]
```

A complete template is in [`examples/opencode.example.json`](../examples/opencode.example.json). **Restart MultiTool** after changing plugin configuration. Custom plugins are disabled in `--safe-mode`.

### 4. Install Codex CLI for daemon management

Install the full npm CLI locally for the bridge; no global install or `PATH` change is required:

```powershell
npm install --prefix "$env:LOCALAPPDATA\AgentBridge\codex-cli" @openai/codex@0.179.0
```

Expected path: `%LOCALAPPDATA%\AgentBridge\codex-cli\node_modules\.bin\codex.cmd`. Override it with `AGENT_BRIDGE_CODEX_CLI` if needed. If the CLI is missing, daemon commands show the install command instead of downloading anything.

`CODEX_HOME` must match Codex Desktop (usually `%USERPROFILE%\.codex`). With Codex Desktop open, the bridge can start and stop a daemon it owns (`owner=auto`). An external daemon (`owner=external`) is left running.

### 5. Add the MCP server to Codex

```powershell
codex mcp add agent-bridge -- node (Resolve-Path src\mcp\server.mjs).Path
```

Or add this to `%USERPROFILE%\.codex\config.toml`:

```toml
[mcp_servers.agent-bridge]
command = "node"
args = ["C:\\path\\to\\agent-bridge\\src\\mcp\\server.mjs"]
```

The MCP server uses stdio and talks to the local HTTP API. It never starts or stops the bridge; when the service is offline, tools return an error suggesting `agent-bridge start`.

### 6. Optionally install the Codex skill and AGENTS snippet

The skill is optional and must be copied deliberately; cloning the repository does not activate it.

```powershell
New-Item -ItemType Directory -Force "$env:USERPROFILE\.codex\skills\agent-bridge" | Out-Null
Copy-Item examples\codex\skills\agent-bridge\SKILL.md "$env:USERPROFILE\.codex\skills\agent-bridge\SKILL.md"
```

For global Codex instructions, review [`examples/codex/AGENTS.md`](../examples/codex/AGENTS.md) and merge only the snippet you want into `%USERPROFILE%\.codex\AGENTS.md`. Back up the existing file first and do not overwrite existing instructions:

```powershell
Copy-Item "$env:USERPROFILE\.codex\AGENTS.md" "$env:USERPROFILE\.codex\AGENTS.md.bak" -ErrorAction SilentlyContinue
notepad "$env:USERPROFILE\.codex\AGENTS.md"
```

Restart Codex after adding MCP, the skill, or AGENTS instructions.

### 7. Register a project route

For an existing MultiTool session:

```powershell
agent-bridge register --project "C:\work\myproj" --session ses_xxx --codex-thread $env:CODEX_THREAD_ID
agent-bridge list
```

For a new project without a session yet:

```powershell
agent-bridge register-project --project "C:\work\myproj" --codex-thread $env:CODEX_THREAD_ID
```

`--codex-thread` must be the UUID of the current Codex chat (`$env:CODEX_THREAD_ID` when available). Do not use fabricated IDs or route a result to someone else's thread.

### 8. Start and stop the bridge

```powershell
agent-bridge start     # asks for "yes" in an interactive terminal
agent-bridge status    # supervisor, service health, and Codex daemon state
agent-bridge stop      # asks for confirmation; stops owned daemon/helper too
```

`start` and `stop` require physical confirmation in an interactive console. In a headless console, or with `--non-interactive`, they exit with code `2`. `--yes` is intentionally rejected.

Manual daemon commands are available when diagnosing the lifecycle:

```powershell
agent-bridge daemon status
agent-bridge daemon start    # Desktop open: auto; Desktop closed: manual until stop/shutdown
agent-bridge daemon stop
agent-bridge daemon recover  # retry verified helper cleanup from pendingHelperCleanup
```

To verify the Codex CLI daemon manually (for diagnostics), use the full CLI path with the same `CODEX_HOME`:

```powershell
$env:CODEX_HOME = "$env:USERPROFILE\.codex"
$codex = "$env:LOCALAPPDATA\AgentBridge\codex-cli\node_modules\.bin\codex.cmd"
& $codex app-server daemon version
& $codex app-server daemon start
& $codex app-server daemon stop
```

### 9. Optional Paperclip integration

Paperclip connects through a local HTTP adapter on `127.0.0.1:47822`. If Paperclip restricts private endpoints, allow the adapter URL before starting it:

```powershell
$env:PAPERCLIP_HTTP_ADAPTER_PRIVATE_ENDPOINT_ALLOWLIST = 'http://127.0.0.1:47822'
npx --yes paperclipai@2026.1221.0 run
```

Create a company, project, and HTTP-adapter agent in Paperclip. Set the agent URL to `http://127.0.0.1:47822/paperclip/heartbeat`, use the header `Authorization: Bearer <webhook-token>`, and set `timeoutMs: 960000`. Prefer task-assignment wakeups over periodic heartbeats.

Store credentials outside `routes.json`:

```powershell
agent-bridge credentials set --agent-id agent-1 --api-key "<key>" --webhook-token "<token>" --session ses_xxx --project "C:\work\myproj" --paperclip-project pc-1
agent-bridge register --project "C:\work\myproj" --session ses_xxx --agent-id agent-1 --paperclip-project pc-1
agent-bridge credentials list   # configured/missing only; values are never printed
```

See [`examples/paperclip.example.json`](../examples/paperclip.example.json) and [`docs/bridge-protocol.md`](bridge-protocol.md) for the adapter contract. Paperclip API URLs and webhooks are accepted on loopback only. When a delivery cannot be confirmed as sent to a resumed Codex thread, the Paperclip comment records the notification state and reason, including `deferred`/`availability_unverified`.
