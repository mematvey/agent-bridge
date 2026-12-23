# Contributing

Agent Bridge is a Windows-only Node.js project. Contributions should keep the service loopback-only, manual-start, and free of secrets or machine-specific paths.

## Local setup

```powershell
git clone https://github.com/mematvey/agent-bridge.git
cd agent-bridge
npm ci
```

Node.js `>= 20` and npm are required. Use `npm ci`; do not edit `package-lock.json` by hand.

## Tests

Run the full test suite:

```powershell
npm test
```

The suite uses `node --test`, creates isolated temporary state directories, and does not write to the live `%LOCALAPPDATA%\AgentBridge` state. For a clean verification, copy the repository to a disposable directory and run `npm ci` and `npm test` there, leaving your working `node_modules` untouched.

Some daemon tests use mock processes and a fake Codex CLI. Do not point tests at a production `CODEX_HOME` or start/kill production processes. Optional real-daemon checks require a disposable `CODEX_HOME` and the opt-in environment flag documented in the corresponding test file under `tests/`.

## Contribution workflow

1. Make a focused change with a clear user-visible purpose.
2. Keep platform-specific behavior explicit: Windows paths, PowerShell examples, and loopback-only networking.
3. Preserve the public contracts in `docs/bridge-protocol.md` and the security boundaries in `SECURITY.md`.
4. Update documentation when commands, flags, statuses, or configuration change.
5. Run `npm test` before opening a pull request. CI runs on `windows-latest` with Node.js 20.x and 22.x using `.github/workflows/ci.yml`.

## Releases

Update `package.json`, `package-lock.json`, and `CHANGELOG.md` together, then merge the changes into `main`. Create a tag that matches the package version (for example, `v0.1.0`). Push the tag only when the release is ready:

```powershell
git tag v0.1.0
git push origin v0.1.0
```

The [release workflow](.github/workflows/release.yml) validates the version and tag ancestry, packages the tagged commit into a ZIP, and creates a SHA256 checksum. It extracts the ZIP and runs `npm ci` and `npm test` on Windows with Node.js 20 and 22. GitHub Release is published only after those checks pass. The archive is source code with a locked dependency list; it does not include `node_modules` or local state.

## Code and documentation guidelines

- Follow existing Node.js ESM style and use `node:` built-ins where already used.
- Never log or commit tokens, API keys, webhook tokens, cookies, private keys, or `.env` files.
- Keep `.agent-bridge/`, `reports/`, `state/`, and other local state out of commits; they are ignored by `.gitignore`.
- Do not add Windows services, Scheduled Tasks, Startup shortcuts, or logon autostart.
- Do not promise exactly-once LLM delivery, automatic retries for uncertain notifications, or guaranteed backend/model quota.
- Keep public Markdown concise and written in English. Use relative links to real files in the repository.

## Reporting problems

Use GitHub issues for reproducible bugs and documentation gaps. For security vulnerabilities, follow [`SECURITY.md`](SECURITY.md) instead of opening a public issue with exploit details.
