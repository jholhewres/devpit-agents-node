<#
.SYNOPSIS
  Runs the devpit Agents node on Windows, inside WSL2.

.DESCRIPTION
  The node needs tmux, so on Windows it is the Linux node inside a WSL2
  distribution. This script turns systemd on in the distribution, installs the
  node and its service there, and registers a scheduled task that starts the
  distribution when you log on and keeps it up: WSL stops a distribution
  nothing in Windows is using, systemd services or not.

.EXAMPLE
  powershell -ExecutionPolicy Bypass -File windows.ps1
  powershell -ExecutionPolicy Bypass -File windows.ps1 -Distro Ubuntu -Environment dev
  powershell -ExecutionPolicy Bypass -File windows.ps1 -Uninstall
#>
[CmdletBinding()]
param(
  [ValidatePattern('^[A-Za-z0-9._-]{1,64}$')]
  [string]$Distro = 'Ubuntu',
  [ValidateSet('prod', 'dev')]
  [string]$Environment = 'prod',
  # A folder with a release's files, in place of the latest release.
  [string]$From = '',
  # With -From: takes a build of your own, which nobody signed.
  [switch]$Unsigned,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$env:WSL_UTF8 = '1'
$TaskName = 'devpit Agents node (WSL)'

if ($Uninstall) {
  Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
  wsl.exe -d $Distro -- sh -lc "~/.local/bin/devpit-node --env $Environment service uninstall"
  Write-Host 'Removed the service and the scheduled task. The pairing stays in WSL.'
  exit 0
}

if (-not (Get-Command wsl.exe -ErrorAction SilentlyContinue)) {
  throw 'WSL is not installed. In an administrator PowerShell: wsl --install -d Ubuntu. Restart, open Ubuntu once, then run this again.'
}
$distros = @(wsl.exe -l -q) | ForEach-Object { $_.Trim() } | Where-Object { $_ }
if ($distros -notcontains $Distro) {
  throw "No WSL distribution named $Distro. Install one with: wsl --install -d $Distro (and open it once to create your account)."
}

# systemd, which runs the service. WSL reads wsl.conf when the distribution starts.
wsl.exe -d $Distro -- test -d /run/systemd/system
if ($LASTEXITCODE -ne 0) {
  Write-Host "Turning systemd on in $Distro..."
  wsl.exe -d $Distro -u root -- sh -c "grep -qs '^systemd=true' /etc/wsl.conf || printf '\n[boot]\nsystemd=true\n' >> /etc/wsl.conf"
  wsl.exe --terminate $Distro
  wsl.exe -d $Distro -- sh -c 'for i in $(seq 30); do [ -d /run/systemd/system ] && exit 0; sleep 1; done; exit 1'
  if ($LASTEXITCODE -ne 0) {
    throw "systemd did not start in $Distro. Update WSL (wsl --update), then run this again."
  }
}

Write-Host "Installing the node in $Distro..."
wsl.exe -d $Distro -u root -- sh -c 'for t in tmux git curl ssh-keygen; do command -v $t >/dev/null || m=1; done; [ -z "$m" ] || { apt-get update -qq && apt-get install -y -qq tmux git curl ca-certificates openssh-client; }'
if ($LASTEXITCODE -ne 0) { throw 'Could not install tmux, git, curl and ssh-keygen in WSL.' }
$script = Join-Path $PSScriptRoot 'node.sh'
$source = if ($From) { (Resolve-Path $From).Path } else { '' }
if (-not (Test-Path $script)) { throw "node.sh was not found beside this script ($script)." }
$scriptInWsl = (wsl.exe -d $Distro --exec wslpath -a "$($script -replace '\\', '/')").Trim()
$arguments = @('-d', $Distro, '--exec', 'sh', $scriptInWsl, '--env', $Environment)
if ($source) {
  $arguments += @('--from', (wsl.exe -d $Distro --exec wslpath -a "$($source -replace '\\', '/')").Trim())
}
if ($Unsigned) { $arguments += '--unsigned' }
& wsl.exe @arguments
if ($LASTEXITCODE -ne 0) { throw 'The node was not installed; see the message above.' }

# Holds the distribution open from logon on; conhost --headless shows no window.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -Argument "--headless wsl.exe -d $Distro --exec /usr/bin/sleep infinity"
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
  -MultipleInstances IgnoreNew -StartWhenAvailable
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
Start-ScheduledTask -TaskName $TaskName

Write-Host ''
Write-Host "Installed. It starts when you log on to Windows. Next, inside WSL (wsl -d $Distro):"
$self = if ($Environment -eq 'prod') { 'devpit-node' } else { "devpit-node --env $Environment" }
Write-Host "  claude auth login          Claude Code, with your own account"
Write-Host "  $self pair            shows a code; approve it from any device"
Write-Host "  $self folders add PATH"
Write-Host "  $self doctor"
