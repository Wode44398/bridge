# Pre-install cleanup, run by the installer via PrepareToInstall.
#
# ASCII ONLY. PowerShell 5.1 reads a BOM-less .ps1 as ANSI (codepage 936 here),
# which mangles non-ASCII bytes and can swallow quotes/parens -> parse errors.
# Everything user-facing lives in main.cjs; this file stays English.
#
# Why this exists: any process still running out of the install dir keeps its
# image (and whatever else it has open) locked, and Inno then cannot overwrite
# it. Under /VERYSILENT /SUPPRESSMSGBOXES an Abort/Retry/Ignore prompt
# auto-answers **Abort**, so ONE locked file rolls the whole update back --
# silently. The app just restarts on the old version with no error anywhere
# (Hangzhou VPS: 2026-07-22 as "DeleteFile failed; code 5", 2026-07-26 as
# "updated but still the old shell").
#
# Kill strictly BY EXECUTABLE PATH under the install dir -- never by bare image
# name: a server-role box legitimately runs other node.exe processes (e.g. the
# host's own relay under a repo checkout) that must not be touched.
#
# That path filter is also why we must not enumerate a fixed name list (the old
# version only knew 'bridge-client' and 'node'). What actually holds files is
# usually a grandchild the agents spawned -- claude.exe, esbuild.exe (tsx keeps
# a long-lived service process), rg.exe, python -- and once its node parent is
# killed it is an orphan, so the shell's `taskkill /T` on the bridge process
# tree can no longer reach it.
param([string]$AppDir, [string]$LogPath)
$ErrorActionPreference = 'SilentlyContinue'
if (-not $AppDir) { exit 0 }
$root = $AppDir.TrimEnd('\') + '\'
$lines = @()
function Note($text) { $script:lines += ("[{0}] {1}" -f (Get-Date -Format 'HH:mm:ss'), $text) }

# Get-Process hides Path for processes this user cannot open; Win32_Process
# reports ExecutablePath for all of them, which is what the filter needs.
function Get-Occupants($prefix) {
  Get-CimInstance Win32_Process |
    Where-Object {
      $_.ExecutablePath -and
      $_.ExecutablePath.StartsWith($prefix, [System.StringComparison]::OrdinalIgnoreCase)
    }
}

$victims = @(Get-Occupants $root)
Note ("AppDir=" + $root + "  occupants=" + $victims.Count)
foreach ($p in $victims) {
  Note ("kill " + $p.ProcessId + " " + $p.ExecutablePath)
  # /T takes the whole tree (shell -> launcher -> bridge/harness/relay).
  & taskkill /PID $p.ProcessId /T /F 2>$null | Out-Null
}

# Handle release has inertia; confirm rather than assume. Anything still
# standing goes into the log -- a silent abort leaves no other trace.
Start-Sleep -Milliseconds 400
$left = @(Get-Occupants $root)
if ($left.Count) {
  Note ("STILL RUNNING (install will likely abort): " + (($left | ForEach-Object { "$($_.ProcessId) $($_.Name)" }) -join ', '))
} else {
  Note 'install dir is clear'
}

if ($LogPath) {
  try {
    $dir = Split-Path -Parent $LogPath
    if ($dir -and -not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    # Append: a stuck client usually gets retried a few times, and the history
    # is more useful than only the last attempt.
    Add-Content -LiteralPath $LogPath -Value $lines -Encoding UTF8
  } catch {}
}
$lines | ForEach-Object { Write-Output $_ }
exit 0
