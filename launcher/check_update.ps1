<#
.SYNOPSIS
    Check whether a newer Magpie portable release is available on GitHub.

.DESCRIPTION
    Pure-ASCII script on purpose: all user-facing Chinese text goes through
    msg.ps1 (see the note at the top of msg.ps1). This file only does the
    network + version work.

    Modes:
      (default)   Automatic check used by start.bat. Throttled to once per
                  24 hours via %LOCALAPPDATA%\MagpieRuntime\update-check.txt.
                  Silent when up to date; prompts to open the download page
                  when a newer release exists.
      -Manual     Force a check now (ignore the 24h throttle), still prompt.
      -Status     Force a check now, print one status line, never prompt.
                  Used by setup.ps1 -Diagnose.

    Every failure path exits 0: offline machines, blocked GitHub and rate
    limits must never stop the user from opening the gallery.

    To disable automatic checks permanently, create the marker file
    %LOCALAPPDATA%\MagpieRuntime\no-update-check (see the usage doc).
#>

[CmdletBinding()]
param(
    [switch]$Manual,
    [switch]$Status
)

$ErrorActionPreference = 'Continue'

$LauncherDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root        = Split-Path -Parent $LauncherDir
$MsgPs1      = Join-Path $LauncherDir 'msg.ps1'
$RuntimeDir  = Join-Path $env:LOCALAPPDATA 'MagpieRuntime'
$StampFile   = Join-Path $RuntimeDir 'update-check.txt'
$OffMarker   = Join-Path $RuntimeDir 'no-update-check'

# Fallback repository, used when the package has no .git remote (the normal
# case for a downloaded zip). Kept in sync with the repo created for the
# portable package; overridable by the git remote when one exists.
$FallbackRepo = 'nhamvi068-art/Magpie-portable'

function Say([string]$Key, [string[]]$Values) {
    try {
        if ($Values -and $Values.Count -gt 0) {
            & $MsgPs1 $Key $Values
        } else {
            & $MsgPs1 $Key
        }
    } catch {
        Write-Host "  [$Key] $($Values -join ' ')"
    }
}

function Get-PackageRepo {
    try {
        $git = Get-Command git -ErrorAction SilentlyContinue
        if ($git -and (Test-Path (Join-Path $Root '.git'))) {
            $url = & git -C $Root remote get-url origin 2>$null
            if ($url -match 'github\.com[:/](?<owner>[^/]+)/(?<repo>[^.]+?)(?:\.git)?\s*$') {
                return "$($Matches.owner)/$($Matches.repo)"
            }
        }
    } catch { }
    return $FallbackRepo
}

function Get-LocalVersion {
    $vf = Join-Path $Root 'version.txt'
    if (Test-Path $vf) {
        $v = (Get-Content $vf -Raw).Trim()
        if ($v) { return $v.TrimStart('v') }
    }
    return '0.0.0'
}

function Test-Throttled {
    if (-not (Test-Path $StampFile)) { return $false }
    try {
        $last = [datetime]::Parse((Get-Content $StampFile -Raw).Trim())
        return ((Get-Date) - $last).TotalHours -lt 24
    } catch {
        return $false
    }
}

function Save-Stamp {
    try {
        if (-not (Test-Path $RuntimeDir)) {
            New-Item -ItemType Directory -Path $RuntimeDir -Force | Out-Null
        }
        (Get-Date).ToString('o') | Set-Content -Path $StampFile -Encoding ASCII
    } catch { }
}

function Invoke-ReleaseCheck {
    $repo = Get-PackageRepo
    $uri = "https://api.github.com/repos/$repo/releases/latest"
    $headers = @{ 'User-Agent' = 'Magpie-Launcher'; 'Accept' = 'application/vnd.github+json' }
    $resp = Invoke-RestMethod -Uri $uri -Headers $headers -TimeoutSec 5 -ErrorAction Stop
    return $resp
}

try {
    # Opt-out marker: automatic checks off, manual/status still allowed.
    if (-not $Manual -and -not $Status -and (Test-Path $OffMarker)) {
        if ($Status) { Say 'update.status_skipped' }
        exit 0
    }

    # Daily throttle for the automatic path only.
    if (-not $Manual -and -not $Status -and (Test-Throttled)) {
        exit 0
    }

    $local = Get-LocalVersion

    if ($Status) {
        try {
            $rel = Invoke-ReleaseCheck
            Save-Stamp
            $remote = ([string]$rel.tag_name).Trim().TrimStart('v')
            if ($remote -and ([version]$remote -gt [version]$local)) {
                Say 'update.status_new' @($remote, $local, [string]$rel.html_url)
            } else {
                Say 'update.status_latest' @($local)
            }
        } catch {
            Save-Stamp
            Say 'update.status_failed'
        }
        exit 0
    }

    Say 'update.checking'
    try {
        $rel = Invoke-ReleaseCheck
    } catch {
        Save-Stamp
        Say 'update.failed'
        exit 0
    }
    Save-Stamp

    $remote = ([string]$rel.tag_name).Trim().TrimStart('v')
    $isNewer = $false
    try { $isNewer = ([version]$remote -gt [version]$local) } catch { $isNewer = $false }

    if (-not $isNewer) {
        if ($Manual) { Say 'update.latest' @($local) }
        exit 0
    }

    Say 'update.available' @($remote, $local)
    $url = [string]$rel.html_url
    $promptText = '  Open the download page now? [Y/n]'
    try { $promptText = (& $MsgPs1 'update.open_prompt') } catch { }
    $answer = Read-Host $promptText
    if ($answer -ne 'n' -and $answer -ne 'N') {
        Say 'update.opening'
        if ($url) { Start-Process $url }
    }
    exit 0
} catch {
    # Hard rule: an update check must never block startup.
    try { Say 'update.failed' } catch { }
    exit 0
}
