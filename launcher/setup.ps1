<#
.SYNOPSIS
    Actum 辅助脚本 —— 桌面快捷方式 + 诊断信息。

.DESCRIPTION
    这个脚本是可选的。启动器（启动Actum.bat）本身不依赖它。
    用来做两件事：
      1. 在桌面创建一个「Actum」快捷方式，双击等价于双击启动器
      2. 打印诊断信息（Python 路径、依赖状态、图库目录），排障时用

.EXAMPLE
    powershell -ExecutionPolicy Bypass -File .\setup.ps1
    powershell -ExecutionPolicy Bypass -File .\setup.ps1 -Diagnose
    powershell -ExecutionPolicy Bypass -File .\setup.ps1 -RemoveShortcut
#>

[CmdletBinding()]
param(
    [switch]$Diagnose,
    [switch]$RemoveShortcut
)

$ErrorActionPreference = 'Stop'

$LauncherDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$Root        = Split-Path -Parent $LauncherDir
$RuntimeDir  = Join-Path $env:LOCALAPPDATA 'MagpieRuntime'
$PyPathFile  = Join-Path $RuntimeDir 'python-path.txt'
$LibDir      = Join-Path $env:LOCALAPPDATA 'Magpie'
$LauncherBat = Join-Path $LauncherDir 'start.bat'
$RunnerPy    = Join-Path $LauncherDir 'magpie_runner.py'

function Write-Section($text) {
    Write-Host ''
    Write-Host "  $text" -ForegroundColor Cyan
    Write-Host '  ' + ('-' * 52)
}

# ── 桌面快捷方式 ────────────────────────────────────────────────────────

function New-MagpieShortcut {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $linkPath = Join-Path $desktop 'Actum.lnk'

    if (-not (Test-Path $LauncherBat)) {
        Write-Host "  [X] 找不到启动器: $LauncherBat" -ForegroundColor Red
        return $false
    }

    $shell = New-Object -ComObject WScript.Shell
    $link = $shell.CreateShortcut($linkPath)
    $link.TargetPath       = $LauncherBat
    $link.WorkingDirectory = $Root
    # SVG cannot be used as a Windows shortcut icon, so fall back to the
    # shell icon. The PNG in assets\ is the right format, but it is not
    # guaranteed to be present in a trimmed copy of the project.
    $pngIcon = Join-Path $Root 'assets\cur_magpie.png'
    if (Test-Path $pngIcon) {
        $link.IconLocation = "$pngIcon,0"
    } else {
        $link.IconLocation = "$env:SystemRoot\System32\shell32.dll,13"
    }
    $link.Description      = 'Actum 本地图片库'
    $link.Save()

    Write-Host "  [OK] 桌面快捷方式已创建: $linkPath" -ForegroundColor Green
    return $true
}

function Remove-MagpieShortcut {
    $desktop = [Environment]::GetFolderPath('Desktop')
    $linkPath = Join-Path $desktop 'Actum.lnk'
    $legacyPath = Join-Path $desktop 'Magpie.lnk'
    if (Test-Path $linkPath) {
        Remove-Item $linkPath -Force
        Write-Host "  [OK] 已删除快捷方式: $linkPath" -ForegroundColor Green
    } else {
        Write-Host '  [..] 快捷方式不存在，无需删除'
    }
    if (Test-Path $legacyPath) {
        Remove-Item $legacyPath -Force
        Write-Host "  [OK] 已删除旧快捷方式: $legacyPath" -ForegroundColor Green
    }
}

# ── 诊断 ────────────────────────────────────────────────────────────────

function Get-MagpieDiagnosis {
    $result = [ordered]@{
        ProjectRoot = $Root
        RuntimeDir  = $RuntimeDir
        LibraryDir  = $LibDir
        Python      = $null
        Version     = $null
        DependenciesReady = $false
        MagpieImportable  = $true
        Missing     = @()
        LibraryReady = $false
        LogFile     = (Join-Path $RuntimeDir 'bootstrap.log')
    }

    if (Test-Path $PyPathFile) {
        $py = (Get-Content $PyPathFile -Raw).Trim()
        if ($py -and (Test-Path $py)) {
            $result.Python = $py
            $ver = & $py -c "import sys; print('%d.%d.%d' % sys.version_info[:3])" 2>$null
            if ($ver) { $result.Version = $ver.Trim() }

            # A sentinel ("OK") is needed: an empty string is falsy in
            # PowerShell, so "nothing is missing" would otherwise be read
            # as "the check never ran".
            $check = & $py (Join-Path $LauncherDir 'check_deps.py') 2>$null
            if ($check) {
                $check = ($check | Out-String).Trim()
                if ($check -eq 'OK') {
                    $result.DependenciesReady = $true
                } else {
                    $result.Missing = $check -split '\|'
                }
            }

            # magpie itself must import too. The runner is used because
            # embeddable Python ignores PYTHONPATH, so a plain "import
            # magpie" would fail there.
            & $py $RunnerPy magpie.gallery --help *> $null
            if ($LASTEXITCODE -ne 0) {
                $result.MagpieImportable = $false
            }
        }
    }

    if (Test-Path (Join-Path $LibDir 'library.db')) {
        $result.LibraryReady = $true
    }

    return $result
}

# ── 主流程 ──────────────────────────────────────────────────────────────

Write-Host ''
Write-Host '  ======================================================'
Write-Host '     Actum 辅助工具'
Write-Host '  ======================================================'

if ($RemoveShortcut) {
    Write-Section '删除桌面快捷方式'
    Remove-MagpieShortcut
    Write-Host ''
    exit 0
}

if ($Diagnose) {
    Write-Section '诊断信息'
    $d = Get-MagpieDiagnosis

    Write-Host ("  项目根       : {0}" -f $d.ProjectRoot)
    Write-Host ("  运行时目录   : {0}" -f $d.RuntimeDir)
    Write-Host ("  图库目录     : {0}" -f $d.LibraryDir)
    Write-Host ("  解释器       : {0}" -f $(if ($d.Python) { $d.Python } else { '(未就绪)' }))
    Write-Host ("  Python 版本  : {0}" -f $(if ($d.Version) { $d.Version } else { '-' }))
    Write-Host ("  依赖状态     : {0}" -f $(if ($d.DependenciesReady) { 'OK' } else { '缺失: ' + ($d.Missing -join ', ') }))
    Write-Host ("  Actum 导入  : {0}" -f $(if ($d.MagpieImportable) { 'OK' } else { '失败' }))
    Write-Host ("  图库数据库   : {0}" -f $(if ($d.LibraryReady) { '已存在' } else { '未创建' }))
    Write-Host ("  日志文件     : {0}" -f $d.LogFile)

    # Update status: one line from check_update.ps1 -Status (forced check,
    # never prompts). Failure to check must not break the diagnosis.
    $updScript = Join-Path $LauncherDir 'check_update.ps1'
    if (Test-Path $updScript) {
        try {
            $upd = & $updScript -Status 2>$null
            if ($upd) { Write-Host ("  {0}" -f (($upd | Out-String).Trim())) }
        } catch {
            Write-Host '  更新状态    : 检查失败（网络或 GitHub 不可达）'
        }
    }

    # The unified self-check. ``magpie doctor`` is the single definition
    # of "what is missing / how to fix it" — the launcher does not keep
    # its own copy of the rules.
    if ($d.Python) {
        Write-Section 'magpie doctor'
        # The runner, not ``-m``: embeddable Python ignores PYTHONPATH,
        # so ``python -m magpie.doctor`` would not find the package.
        & $d.Python $RunnerPy magpie.doctor --lib $LibDir
        Write-Host ''
    }

    Write-Section '端口状态'
    try {
        $r = Invoke-WebRequest -Uri 'http://127.0.0.1:8899/api/stats' -TimeoutSec 2 -UseBasicParsing
        Write-Host "  Actum 正在运行 (HTTP $($r.StatusCode))" -ForegroundColor Green
    } catch {
        Write-Host '  Actum 未运行'
    }
    Write-Host ''
    exit 0
}

Write-Section '创建桌面快捷方式'
New-MagpieShortcut | Out-Null

Write-Section '诊断信息'
$d = Get-MagpieDiagnosis
Write-Host ("  解释器       : {0}" -f $(if ($d.Python) { $d.Python } else { '(未就绪，运行一次启动器即可)' }))
Write-Host ("  依赖状态     : {0}" -f $(if ($d.DependenciesReady) { 'OK' } else { '未就绪' }))
Write-Host ("  图库目录     : {0}" -f $d.LibraryDir)

Write-Host ''
Write-Host '  接下来：双击桌面的 Actum 快捷方式（或直接双击 启动Actum.bat）'
Write-Host ''
