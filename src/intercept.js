// Catches claude:// links that Windows hands to the Store build of Claude, and
// keeps track of which Claude window the user was last in.
//
// Under MSIX, Windows sends claude:// (sign-in, connector OAuth callbacks…) to
// the package's own handler, which starts `Claude.exe "claude://..."` on the
// stock profile, and only the user can change that default (Settings,
// hash-protected). So Bunshin watches for that exact process, kills it before
// it can use the link, and hands the link to the right profile instead.
const { spawn } = require('child_process');

// One PowerShell process, two jobs:
//  - WMI creation events for Claude.exe (polled every 0.25 s, no admin needed).
//    The kill happens here, so no round trip to Node delays it.
//  - Once a second, the owner of the foreground window: when it is a Claude
//    main process, report its --user-data-dir ("" for the stock profile).
const SCRIPT = `
$ErrorActionPreference = 'Stop'
$glob = $env:BUNSHIN_CLAUDE_GLOB
Add-Type -Namespace Bunshin -Name Win -MemberDefinition @'
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
[DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(System.IntPtr h, out uint pid);
'@
function Out-Line($obj) { [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress)) }
function Get-DataDir([string]$cmd) {
  $m = [regex]::Match($cmd, '--user-data-dir=(?:"([^"]+)"|(\\S+))')
  if ($m.Success) { if ($m.Groups[1].Success) { $m.Groups[1].Value } else { $m.Groups[2].Value } } else { '' }
}
$q = "SELECT * FROM __InstanceCreationEvent WITHIN 0.25 WHERE TargetInstance ISA 'Win32_Process' AND TargetInstance.Name = 'Claude.exe'"
Register-CimIndicationEvent -Query $q -SourceIdentifier bunshin | Out-Null
Out-Line @{ ready = $true }
$lastFg = 0
$parent = [int]$env:BUNSHIN_PARENT_PID
while ($true) {
  # Never outlive Bunshin: an orphaned watcher would kill links nobody delivers.
  if (-not (Get-Process -Id $parent -ErrorAction SilentlyContinue)) { exit 0 }
  $e = Wait-Event -SourceIdentifier bunshin -Timeout 1
  if ($e) {
    Remove-Event -EventIdentifier $e.EventIdentifier
    $p = $e.SourceEventArgs.NewEvent.TargetInstance
    $cmd = [string]$p.CommandLine
    if ($p.ExecutablePath -like $glob -and $cmd -match 'claude://' -and $cmd -notmatch '--user-data-dir|--type=') {
      Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
      Out-Line @{ pid = $p.ProcessId; url = [regex]::Match($cmd, 'claude://[^"\\s]+').Value }
    }
  }
  $fgPid = 0
  [void][Bunshin.Win]::GetWindowThreadProcessId([Bunshin.Win]::GetForegroundWindow(), [ref]$fgPid)
  if ($fgPid -ne $lastFg) {
    $lastFg = $fgPid
    $fp = Get-CimInstance Win32_Process -Filter "ProcessId=$fgPid" -ErrorAction SilentlyContinue
    if ($fp -and $fp.ExecutablePath -like $glob -and $fp.CommandLine -notmatch '--type=') {
      Out-Line @{ focus = (Get-DataDir ([string]$fp.CommandLine)) }
    }
  }
}
`;

// Matches every installed version: the Store path carries the version number,
// and the watcher must keep working across Claude updates.
function exeGlob(claude) {
  if (claude.kind !== 'msix') return claude.exe;
  return claude.exe.replace(/\\Claude_[^\\]+\\app\\Claude\.exe$/i, '\\Claude_*\\app\\Claude.exe');
}

function watchClaudeLinks(claude, { onLink, onFocus, onReady, onExit }) {
  const ps = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', SCRIPT],
    { windowsHide: true, env: { ...process.env, BUNSHIN_CLAUDE_GLOB: exeGlob(claude), BUNSHIN_PARENT_PID: String(process.pid) } },
  );
  let buf = '';
  ps.stdout.setEncoding('utf8');
  ps.stdout.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      if (msg.ready) onReady?.();
      else if (msg.url) onLink(msg.url, msg.pid);
      else if (typeof msg.focus === 'string') onFocus?.(msg.focus);
    }
  });
  let stderr = '';
  ps.stderr.on('data', (d) => { stderr += d; });
  ps.on('exit', (code) => onExit?.(code, stderr.trim()));
  ps.on('error', (err) => onExit?.(-1, err.message));
  return { stop: () => ps.kill() };
}

module.exports = { watchClaudeLinks, exeGlob };
