<#
.SYNOPSIS
    Magpie 启动器的中文提示文本。

.DESCRIPTION
    **为什么中文放在这里，而不是 .bat 里**

    Windows 的 cmd.exe 解析批处理文件时，是按**当前代码页**逐字节读的。
    文件里只要有一个非 ASCII 字节（哪怕它在一行 REM 注释里），cmd 的
    解析位置就会错位，后面的行会被当成命令去执行，报一堆莫名其妙的
    "xxx is not recognized as an internal or external command"。
    chcp 65001 也救不了 —— 切代码页发生在**读文件之后**，解析器已经
    错位了。

    所以这里的分工是：

      * *.bat / *.cmd —— 纯 ASCII，一个非 ASCII 字节都没有
      * 这个文件      —— 负责所有中文输出

    PowerShell 用 UTF-8 读取 .ps1，而且它的输出不经过 cmd 的代码页
    解析，所以中文能正确显示。

    这个脚本由 launcher\start.bat 调用：

        powershell -File msg.ps1 <key> [args...]

    也可以单独用来查提示文本：

        powershell -File msg.ps1 launcher.banner2 8899
#>

param(
    [Parameter(Mandatory = $true, Position = 0)]
    [string]$Key,

    [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
    [string[]]$Values
)

$ErrorActionPreference = 'Stop'

# 键 -> 中文文本。bat 脚本只用 key 引用，永远不在 bat 里写中文。
$MESSAGES = @{
    # ── bootstrap ──────────────────────────────────────────────────────
    'bootstrap.title'          = '===================================================='
    'bootstrap.title2'         = '  Magpie 环境准备'
    'bootstrap.ok_system_python'= '  [OK] 系统 Python: {0}'
    'bootstrap.ok_venv'        = '  [OK] 独立运行环境: {0}'
    'bootstrap.ok_embed'       = '  [OK] embeddable Python 就绪: {0}'
    'bootstrap.no_python'      = '  [..] 本机没找到 Python 3.10+'
    'bootstrap.creating_venv'   = '  [..] 创建独立运行环境 (venv) ...'
    'bootstrap.venv_failed'    = '  [..] venv 创建失败，退回直接使用系统 Python'
    'bootstrap.venv_unusable'  = '  [..] venv 不可用，退回直接使用系统 Python'
    'bootstrap.deps_ready'     = '  [OK] 依赖已就绪'
    'bootstrap.deps_missing'   = '  [..] 安装依赖（首次约需几分钟，scipy/PyWavelets 体积较大）...'
    'bootstrap.deps_done'      = '  [OK] 依赖安装完成'
    'bootstrap.deps_failed'    = '  [X] 依赖安装后仍然不完整。请检查网络，或手动执行：'
    'bootstrap.deps_manual'    = '      {0} -m pip install -r {1}'
    'bootstrap.lib_ok'         = '  [OK] 图库目录: {0}'
    'bootstrap.lib_bad'        = '  [X] 图库目录不可写: {0}'
    'bootstrap.lib_init'       = '  [..] 初始化图库 ...'
    'bootstrap.lib_init_fail'  = '  [X] 图库初始化失败: {0}'
    'bootstrap.done'           = '  [OK] 环境准备完成'
    'bootstrap.mirror'         = '  [..] 使用清华镜像'
    'bootstrap.pypi'           = '  [..] 使用官方源 pypi.org'
    'bootstrap.custom_index'   = '  [..] 使用自定义索引源: {0}'
    'bootstrap.index_failed'   = '  [..] 索引源探测失败，用官方源重试'
    'bootstrap.source_build'   = '  [..] 有包需要源码构建，重试一次 ...'
    'bootstrap.diag_python'    = '  Python      : {0}'
    'bootstrap.diag_root'      = '  项目根      : {0}'
    'bootstrap.diag_lib'       = '  图库目录    : {0}'
    'bootstrap.diag_runtime'   = '  运行时目录  : {0}'
    'bootstrap.diag_deps_ok'   = '  依赖状态    : 所有依赖已就绪'
    'bootstrap.diag_deps_bad'  = '  依赖状态    : 缺失，需要运行一次 bootstrap'
    'bootstrap.diag_embed'     = '  [..] 本机没有 Python 3.10+，正式运行时会自动下载'
    'bootstrap.fail_python'    = '无法准备 Python 运行时。'
    'bootstrap.fail_deps'      = '依赖安装失败。'
    'bootstrap.fail_lib'       = '图库目录初始化失败。'
    'bootstrap.log_hint'       = '  详细日志: {0}'
    'bootstrap.dl_start'       = '  [1/4] 下载 embeddable Python 3.12.8 ...'
    'bootstrap.dl_fail'        = '  [X] embeddable Python 下载失败，尝试系统安装器 ...'
    'bootstrap.unzip'          = '  [2/4] 解压 ...'
    'bootstrap.unzip_fail'     = '  [X] 解压失败，尝试系统安装器 ...'
    'bootstrap.path_cfg'       = '  [3/4] 配置 sys.path ...'
    'bootstrap.pip_boot'       = '  [4/4] 引导 pip ...'
    'bootstrap.pip_fail'       = '  [X] pip 引导失败，尝试系统安装器 ...'
    'bootstrap.winget_run'     = '  [..] 正在通过 winget 安装 Python 3.12（需要几分钟）...'
    'bootstrap.winget_fail'    = '  [X] winget 安装失败。请手动安装 Python 3.10+：'
    'bootstrap.winget_url'     = '      https://www.python.org/downloads/windows/'
    'bootstrap.winget_none'    = '  [X] 本机没有 winget，无法自动安装 Python。'
    'bootstrap.manual_py'      = '      请手动安装 Python 3.10+：https://www.python.org/downloads/windows/'
    'bootstrap.manual_path'    = '      安装时勾选 "Add python.exe to PATH"，然后重新双击本文件。'
    'bootstrap.winget_restart' = '  [X] winget 装完后仍找不到可用 Python，请重启电脑后再试。'

    # ── launcher ───────────────────────────────────────────────────────
    'launcher.banner1'         = '  ======================================================'
    'launcher.banner2'         = '     Magpie  ·  本地图片库'
    'launcher.banner3'         = '     http://127.0.0.1:{0}/'
    'launcher.banner4'         = '  ======================================================'
    'launcher.step_prep'        = '  [1/3] 准备运行环境 ...'
    'launcher.step_start'       = '  [2/3] 启动 Magpie 服务 ...'
    'launcher.prep_failed'      = '  [X] 环境准备失败，请看上面的提示。'
    'launcher.no_python'        = '  [X] 找不到 Python 解释器路径: {0}'
    'launcher.port_conflict'    = '  [X] 端口 {0} 已被别的程序占用，但那个不是 Magpie。'
    'launcher.port_tip'         = '      请关掉占用该端口的程序再试。或者用别的端口启动：'
    'launcher.port_tip2'        = '      启动Magpie.bat {0} 9000'
    'launcher.already_running'  = '  Magpie 已经在运行了，直接打开浏览器 ...'
    'launcher.close_hint'       = '  [提示] 这个窗口可以关掉，服务在后台继续运行。'
    'launcher.info_url'         = '    URL      : {0}'
    'launcher.info_lib'         = '    图库     : {0}'
    'launcher.info_python'      = '    解释器   : {0}'
    'launcher.service_hint'     = '    服务在这个窗口里运行。关掉窗口 = 停止服务。'
    'launcher.stopped'          = '  Magpie 服务已停止。'
    'launcher.dash'             = '  ---------------------------------------------------------------'

    # ── update ───────────────────────────────────────────────────────
    'update.checking'          = '  [..] 正在检查是否有新版本 ...'
    'update.available'         = '  [!] 发现新版 v{0}（当前版本 v{1}）'
    'update.open_prompt'       = '  是否打开下载页？直接回车 = 打开，输入 n 回车 = 稍后再说'
    'update.opening'           = '  [OK] 正在打开下载页 ...（下载后解压覆盖本文件夹即可，图库和密钥不受影响）'
    'update.latest'            = '  [OK] 已是最新版 v{0}'
    'update.failed'            = '  [..] 更新检查没成功（可能没联网，或 GitHub 暂时连不上），不影响你打开图库。'
    'update.status_latest'     = '  更新状态    : 已是最新版 v{0}'
    'update.status_new'        = '  更新状态    : 有新版 v{0}（当前 v{1}）下载页 {2}'
    'update.status_failed'     = '  更新状态    : 检查失败（网络或 GitHub 不可达）'
    'update.status_skipped'    = '  更新状态    : 已关闭自动检查'
}

if (-not $MESSAGES.ContainsKey($Key)) {
    # 未知 key —— 把 key 本身打出来，方便排查，
    # 但不要静默吞掉（静默失败比报错更难查）。
    [Console]::Error.WriteLine("[!] unknown message key: $Key")
    exit 1
}

$template = $MESSAGES[$Key]
if ($Values -and $Values.Count -gt 0) {
    Write-Output ($template -f $Values)
} else {
    Write-Output $template
}
