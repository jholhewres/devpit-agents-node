# The node as a scheduled task at log on, what needs no administrator: does ending the task end the session?
$ErrorActionPreference = 'Stop'
$bun = (Get-Command bun).Source
$a = New-ScheduledTaskAction -Execute $bun -Argument "`"$PSScriptRoot\node.ts`" powershell.exe -NoLogo -NoProfile" -WorkingDirectory $PSScriptRoot
$s = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit 0
Register-ScheduledTask -TaskName devpit-study -Action $a -Settings $s -Force | Out-Null
function Look { bun -e "const {ask}=await import('./ask.ts'); console.log(await ask({}).then(s=>s.host+' '+s.program, e=>'none '+e.message))" }
Start-ScheduledTask devpit-study
foreach ($i in 1..60) { $one = Look; if ($one -notlike 'none*') { break }; Start-Sleep -Milliseconds 500 }
"task started: $one; state $((Get-ScheduledTask devpit-study).State)"
$node = Get-Content node.pid
Stop-ScheduledTask devpit-study
foreach ($i in 1..40) { if (-not (Get-Process -Id $node -ErrorAction SilentlyContinue)) { break }; Start-Sleep -Milliseconds 250 }
"node after the task ended: $(if (Get-Process -Id $node -ErrorAction SilentlyContinue) {'alive'} else {'gone'})"
"session after the task ended: $(Look)"
Start-ScheduledTask devpit-study
foreach ($i in 1..60) { $two = Look; if ($two -notlike 'none*') { break }; Start-Sleep -Milliseconds 500 }
"session after the task started again: $two"
"same session: $($one -eq $two)"
Unregister-ScheduledTask devpit-study -Confirm:$false
exit 0
