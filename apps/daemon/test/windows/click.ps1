# Goes through the installer's windows as a person does, and writes each one it saw as a line of JSON.
param([Parameter(Mandatory)][string]$Setup, [int]$Seconds = 150)
$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies Accessibility -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices; using System.Text; using Accessibility;
public class Part { public IntPtr Handle; public string Kind; public string Text; public bool Enabled; }
public static class Windows {
  delegate bool Each(IntPtr window, IntPtr more);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each each, IntPtr more);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr window, Each each, IntPtr more);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder text, int size);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr size, StringBuilder text, uint flags, uint ms, out IntPtr result);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr a, IntPtr b);
  [DllImport("oleacc.dll")] static extern int AccessibleObjectFromWindow(IntPtr window, uint id, ref Guid kind, [MarshalAs(UnmanagedType.Interface)] out object found);
  static Part Of(IntPtr window) {
    var kind = new StringBuilder(256); GetClassName(window, kind, 256);
    var text = new StringBuilder(4096); IntPtr result; SendMessageTimeout(window, 0xD, (IntPtr)4096, text, 2, 2000, out result);
    return new Part { Handle = window, Kind = kind.ToString(), Text = text.ToString(), Enabled = IsWindowEnabled(window) };
  }
  public static List<Part> Of(HashSet<uint> pids) {
    var all = new List<Part>();
    EnumWindows((w, _) => { uint pid; GetWindowThreadProcessId(w, out pid); if (pids.Contains(pid) && IsWindowVisible(w)) all.Add(Of(w)); return true; }, IntPtr.Zero);
    return all;
  }
  public static List<Part> In(IntPtr window) {
    var all = new List<Part>();
    EnumChildWindows(window, (w, _) => { if (IsWindowVisible(w)) all.Add(Of(w)); return true; }, IntPtr.Zero);
    return all;
  }
  // The names of a list's ticked boxes.
  public static List<string> Ticked(IntPtr list) {
    var kind = new Guid("618736E0-3C3D-11CF-810C-00AA00389B71"); object found; var all = new List<string>();
    if (AccessibleObjectFromWindow(list, 0xFFFFFFFC, ref kind, out found) != 0) return all;
    var boxes = (IAccessible)found;
    for (int i = 1; i <= boxes.accChildCount; i++) if (((int)boxes.get_accState(i) & 0x10) != 0) all.Add(boxes.get_accName(i));
    return all;
  }
  public static void Click(IntPtr button) { PostMessage(button, 0xF5, IntPtr.Zero, IntPtr.Zero); }
}
'@
$ran = Start-Process $Setup -ArgumentList '/LANG=en', '/NORESTART' -PassThru
$null = $ran.Handle
$end = (Get-Date).AddSeconds($Seconds)
$last = ''
while (-not $ran.HasExited) {
  if ((Get-Date) -gt $end) { 'gave up'; exit 3 }
  Start-Sleep -Milliseconds 300
  # The installer runs as a copy of itself.
  $pids = New-Object 'System.Collections.Generic.HashSet[uint32]'
  Get-Process 'devpit-agents-setup*' -ErrorAction SilentlyContinue | ForEach-Object { $null = $pids.Add([uint32]$_.Id) }
  $windows = [Windows]::Of($pids)
  # A message is answered before the window behind it.
  $at = @($windows | Where-Object Kind -eq '#32770') + @($windows | Where-Object Kind -eq 'TWizardForm') | Select-Object -First 1
  if (-not $at) { continue }
  $parts = [Windows]::In($at.Handle)
  $button = $parts | Where-Object { $_.Enabled -and $_.Text -match '^&?(Yes|OK|Next|Install|Finish)\b' } | Select-Object -First 1
  if (-not $button) { continue }
  $ticked = @($parts | Where-Object Kind -eq 'TNewCheckListBox' | ForEach-Object { [Windows]::Ticked($_.Handle) })
  $seen = [ordered]@{ kind = $at.Kind; text = (@($parts | ForEach-Object Text | Where-Object { $_ }) -join ' | '); ticked = $ticked; clicked = $button.Text } | ConvertTo-Json -Compress
  if ($seen -ne $last) { $seen; $last = $seen }
  [Windows]::Click($button.Handle)
}
exit $ran.ExitCode
