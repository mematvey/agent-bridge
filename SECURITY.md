# Security Policy

## Supported versions

Agent Bridge is pre-1.0 software. Security fixes are provided for the current `0.1.x` line; older versions are not supported.

| Version | Supported |
|---|---|
| `0.1.x` | Yes |
| `< 0.1` | No |

## Reporting a vulnerability

Please do not open a public issue with exploit details, tokens, credentials, personal paths, or other sensitive data.

If **GitHub private vulnerability reporting** is enabled for this repository, use it from the repository's **Security → Report a vulnerability** page:

<https://github.com/mematvey/agent-bridge/security/advisories/new>

If private reporting is not enabled, contact the maintainer through GitHub. The available non-sensitive route is to open a minimal issue at <https://github.com/mematvey/agent-bridge/issues> asking for a private reporting channel; include only that request, not vulnerability details. No private email address is published by this project.

Include the affected version, Windows version, steps to reproduce, impact, and any relevant configuration with secrets redacted. Do not attach live tokens, API keys, webhook tokens, or production state files.

## Security model and scope

- Agent Bridge is designed for local use on Windows. Services bind to loopback (`127.0.0.1` or `::1`) and reject non-loopback service URLs.
- HTTP routes other than `/health` require a local bearer token. Task results are protected by a task-specific `X-Task-Receipt`, and wake delivery uses a task-specific delivery token.
- State, including the bearer token, routes, task/result records, Paperclip credentials, and logs, is stored under `%LOCALAPPDATA%\AgentBridge` by default. These files and `.agent-bridge/` are outside the repository and ignored by Git.
- The bridge runs only while manually started. It does not install Windows services, Scheduled Tasks, Startup shortcuts, or logon autostart.
- Codex availability checks use targeted Windows process queries with bounded timeouts and redact secrets from persisted diagnostics.
- This policy covers vulnerabilities in Agent Bridge itself. Report vulnerabilities in MultiTool, Codex, Paperclip, or other dependencies to their respective maintainers.

## Safe deployment checklist

1. Keep the default loopback addresses and do not expose ports `47821` or `47822` through a proxy or firewall rule.
2. Use distinct, high-entropy Paperclip webhook tokens and API keys for each agent.
3. Do not run the bridge on a shared or untrusted Windows account.
4. Keep `CODEX_HOME` and `%LOCALAPPDATA%\AgentBridge` permissions restricted to your user.
5. Review pull requests and local configuration changes before starting the service.
