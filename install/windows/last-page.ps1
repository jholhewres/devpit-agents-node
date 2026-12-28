# Installs with the window, both options of its last page ticked, and says whether each opened.
# -From: an installer to run before. -NoLink: `current` is away while the last page opens them.
param([Parameter(Mandatory)][string]$Setup, [string]$From, [switch]$NoLink)
$ErrorActionPreference = "Stop"
$app = "$env:LOCALAPPDATA\Programs\devpit-agents"
$log = "$env:TEMP\last-page-$PID.log"
# Nothing of this reaches the real one.
$env:DEVPIT_NODE_CLOUD = "http://127.0.0.1:9"
Add-Type @"
using System; using System.Text; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class W {
  delegate bool P(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(P p, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr h, P p, IntPtr l);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr h, uint m, IntPtr w, IntPtr l);
  static string T(IntPtr h) { var s = new StringBuilder(600); GetWindowText(h, s, 600); return s.ToString(); }
  static string C(IntPtr h) { var s = new StringBuilder(200); GetClassName(h, s, 200); return s.ToString(); }
  // Class, text and handle of what the installer's windows show.
  public static List<string[]> All() {
    var r = new List<string[]>();
    EnumWindows((h, l) => {
      if (IsWindowVisible(h) && (C(h) == "TWizardForm" || (C(h) == "#32770" && T(h).StartsWith("Setup"))))
        EnumChildWindows(h, (c, m) => { if (IsWindowVisible(c) && T(c) != "") r.Add(new[] { C(c), T(c), c.ToString() }); return true; }, IntPtr.Zero);
      return true;
    }, IntPtr.Zero);
    return r;
  }
  public static void Click(string h) { PostMessage((IntPtr)long.Parse(h), 0x00F5, IntPtr.Zero, IntPtr.Zero); }
}
"@
if ($From) {
  $before = Start-Process $From "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART" -PassThru
  $before.WaitForExit()
  if ($before.ExitCode) { throw "the installer before: $($before.ExitCode)" }
}
$run = Start-Process $Setup "/LANG=en /NORESTART /LOG=`"$log`"" -PassThru
$boxes = @(); $hidden = $false; $until = (Get-Date).AddMinutes(4)
while (!$run.HasExited) {
  if ((Get-Date) -gt $until) { $boxes += "it did not end"; break }
  Start-Sleep -Milliseconds 500
  # The login waits for a person: ended, the next option has its turn.
  Get-CimInstance Win32_Process -Filter "Name='claude.exe'" | Where-Object { $_.CommandLine -match "auth login" } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  $all = [W]::All()
  $box = @($all | Where-Object { $_[0] -eq "Button" })
  if ($box) {
    $text = ($all | Where-Object { $_[0] -eq "Static" } | ForEach-Object { $_[1] }) -join " "
    if ($text -notmatch "opened as administrator") { $boxes += $text }
    $press = $box | Where-Object { $_[1] -match "^&?(OK|Yes)$" } | Select-Object -First 1
  } else {
    $press = $all | Where-Object { $_[0] -eq "TNewButton" -and $_[1] -match "^&?(Next|Install|Finish)" } | Select-Object -First 1
    if ($NoLink -and !$hidden -and $press -and $press[1] -match "Finish") { [IO.Directory]::Delete("$app\current"); $hidden = $true }
  }
  if ($press) { [W]::Click($press[2]) }
}
$said = Get-Content $log
Stop-Process -Id $run.Id -Force -ErrorAction SilentlyContinue
$opened = @($said | Where-Object { $_ -match "Parameters: (login|pair --open)\s*$" })
$failed = @($said | Where-Object { $_ -match "CreateProcess failed" })
"opened:"; $opened; "boxes:"; $boxes; "failed:"; $failed
if ($NoLink -and !$hidden) { "the link was never taken away"; exit 1 }
if ($opened.Count -ne 2 -or $boxes.Count -or $failed.Count) { $said | Select-Object -Last 40; exit 1 }
