$ErrorActionPreference = 'Stop'

# One-time per-user install of the global "agent-bridge" command.
# Manual-only: does NOT create scheduled tasks, services, Startup shortcuts
# or any logon autostart. You run "agent-bridge start/status/stop" yourself.

$RepoRoot = Split-Path -Parent $PSScriptRoot
$StateDir = if ($env:AGENT_BRIDGE_STATE_DIR) { $env:AGENT_BRIDGE_STATE_DIR } else { Join-Path $env:LOCALAPPDATA 'AgentBridge' }
$BinDir   = Join-Path $StateDir 'bin'
$CmdFile  = Join-Path $BinDir 'agent-bridge.cmd'
$NodeExe  = (Get-Command node.exe -ErrorAction Stop).Source
$Launcher = Join-Path $RepoRoot 'src\cli\agent-bridge.mjs'
$Provision = Join-Path $RepoRoot 'src\cli\provision-plugin.mjs'

if (-not (Test-Path $Launcher)) { throw "Launcher not found: $Launcher" }

New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

$content = @(
  '@echo off'
  'setlocal'
  "set `"AGENT_BRIDGE_STATE_DIR=$StateDir`""
  "`"$NodeExe`" `"$Launcher`" %*"
) -join "`r`n"
Set-Content -Path $CmdFile -Value $content -Encoding ASCII

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
if (-not $userPath) { $userPath = '' }
$entries = $userPath -split ';' | Where-Object { $_ }

if ($entries -notcontains $BinDir) {
  $newPath = if ($userPath) { $userPath.TrimEnd(';') + ';' + $BinDir } else { $BinDir }
  [Environment]::SetEnvironmentVariable('Path', $newPath, 'User')
  Write-Host "Added to user PATH: $BinDir (open a new terminal to use 'agent-bridge')"
} else {
  Write-Host "Already on user PATH: $BinDir"
}

Write-Host "Installed command: $CmdFile"
Write-Host "No autostart registered. Start manually: agent-bridge start"

if ($args -contains '--with-plugin') {
  & $NodeExe $Provision
}
