# Magpie 一键启动器（Windows）

> **这份文档现在是「故障排查表」。**
> 完整的上手流程（安装 → 配置 → 生成第一张图）见
> **[`docs/GETTING_STARTED.md`](../docs/GETTING_STARTED.md)**。

在新电脑上**双击即可运行**的启动器：自动准备 Python 运行时、安装依赖、
初始化图库、启动本地服务，并自动打开浏览器。

---

## 怎么用

**双击项目根目录的 `启动Magpie.bat`**，就这一件事。

首次运行会自动做这些事：

1. 找本机的 Python 3.10+
   - 有 → 在 `%LOCALAPPDATA%\MagpieRuntime\venv` 建一个独立环境，依赖装进去，**不污染系统 Python**
   - 没有 → 自动下载官方 embeddable Python 3.12.8（约 11 MB），装好 pip
2. 用 pip 安装依赖（`requirements.txt`）
3. 在 `%LOCALAPPDATA%\Magpie` 创建图库目录和空数据库
4. 启动服务，打开 <http://127.0.0.1:8899/>

**第二次开始就是秒开** —— 运行时和依赖都缓存好了（实测首次约 1～2 分钟，
之后 3 秒内）。

**关掉那个黑色命令行窗口 = 停止服务。**

---

## 装到哪儿去了

启动器**不往项目目录里写任何东西**，所有运行时数据都在用户目录下：

| 路径 | 内容 |
|---|---|
| `%LOCALAPPDATA%\MagpieRuntime\venv\` | 独立 Python 环境 + 依赖包（系统 Python 时用） |
| `%LOCALAPPDATA%\MagpieRuntime\python312\` | embeddable Python + pip + 依赖包（系统没装 Python 时用） |
| `%LOCALAPPDATA%\Magpie\` | 图库（`library.db`、图片、API 密钥、聊天记录、设置） |
| `%LOCALAPPDATA%\MagpieRuntime\bootstrap.log` | 环境准备日志 |
| `%LOCALAPPDATA%\MagpieRuntime\python-path.txt` | 当前使用的解释器路径 |

项目目录本身保持干净。想彻底卸载：删掉项目目录 + 上面两个用户目录。

---

## 故障排查表

排障时**先跑自检**：

```powershell
powershell -ExecutionPolicy Bypass -File .\launcher\setup.ps1 -Diagnose
```

它会打印解释器路径、Python 版本、依赖状态、Magpie 是否能导入、图库目录、
端口占用状态、日志位置，并附带 `magpie doctor` 的完整三段式结论
（缺什么 / 怎么修 / 是否阻塞启动）。

| 症状 | 大概率原因 | 怎么办 |
|---|---|---|
| 双击没反应 / 窗口一闪就没 | Python 没装上，或装依赖失败 | 看 `%LOCALAPPDATA%\MagpieRuntime\bootstrap.log` |
| 提示「找不到可用的 Python」 | 自动安装（embeddable / winget）都失败了 | 手动装 Python 3.10+：<https://www.python.org/downloads/windows/>，**务必勾选 "Add python.exe to PATH"**，然后重新双击 |
| `ModuleNotFoundError: No module named 'magpie'` | 在 embeddable Python 上直接跑了 `python -m magpie.xxx` | 走 `launcher\magpie_runner.py`（它把项目根塞进 `sys.path`） |
| 端口 8899 被占用 | 上一次的服务还在跑，或别的程序占了 | 启动器会先探测 `http://127.0.0.1:8899/api/stats`：服务在跑就直接开浏览器；被别的程序占了就 `启动Magpie.bat 8899 9000` |
| 依赖下载很慢 / 中途失败 | 网络问题 | `set MAGPIE_PIP_INDEX=https://mirrors.aliyun.com/pypi/simple` 后重试 |
| 仓库自带的 `.venv` 坏了 | 指向了已卸载的 Python | 不用管 —— 启动器会校验 `.venv\Scripts\python.exe` 能不能跑，跑不通就忽略它另找 |
| 想强制重装依赖 | —— | `launcher\bootstrap.cmd --force` |
| 图库目录不可写 | 目录权限 | 换一个可写目录：`启动Magpie.bat 8899 D:\MyPictures\Magpie` |
| API 密钥没有跟着迁移 | 密钥存在图库库里，不在项目目录里 | 新机器上重新填一次（向导或设置面板都行） |
| 服务起来了但生不出图 | 上游不通 / Key 无效 | 设置面板 → 渠道 → 测速；或者看工作区的「诊断」tab |

---

## 可选：桌面快捷方式

```powershell
powershell -ExecutionPolicy Bypass -File .\launcher\setup.ps1
```

会创建一个名为 **Magpie** 的桌面快捷方式，双击等价于双击启动器。

删除快捷方式：

```powershell
powershell -ExecutionPolicy Bypass -File .\launcher\setup.ps1 -RemoveShortcut
```

---

## 文件说明

| 文件 | 作用 |
|---|---|
| `启动Magpie.bat`（项目根） | 薄壳入口，转调 `launcher\start.bat` |
| `launcher\start.bat` | 主入口。准备环境 → 启动服务 → 自动开浏览器 |
| `launcher\bootstrap.cmd` | 环境准备（幂等）。找/装 Python、装依赖、初始化图库 |
| `launcher\open-browser.cmd` | 等服务就绪后打开浏览器 |
| `launcher\magpie_runner.py` | 把项目根注入 `sys.path` 的引导脚本（见下） |
| `launcher\check_deps.py` | 依赖自检（诊断用）—— 委托给 `magpie doctor` |
| `launcher\msg.ps1` | 所有中文提示文本 |
| `launcher\setup.ps1` | 桌面快捷方式 + 诊断 |
| `launcher\README.md` | 本文件 |

### 为什么有 `magpie_runner.py`

embeddable Python 带一个 `python312._pth` 文件，它会**完全接管** `sys.path`
—— `PYTHONPATH` 被无视、当前目录也不在上面，于是在它上面直接
`python -m magpie.gallery` 必然 `ModuleNotFoundError`。

`magpie_runner.py` 在导入 `magpie` 之前把项目根显式塞进 `sys.path`，
让普通 Python 和 embeddable Python 走同一条路径。

### 为什么 `.bat` 文件里没有中文

`*.bat` / `*.cmd` 必须**纯 ASCII** —— Windows 的 `cmd.exe` 按当前代码页
逐字节读批处理文件，一个非 ASCII 字节就让解析位置错位，后面的行被当成
命令执行。中文输出全部交给 `msg.ps1`（PowerShell 读 UTF-8 脚本，不经过
cmd 的代码页解析）。

这条规矩由 `tests/test_launcher_ascii.py` 在 CI 里强制，不是靠人记住。

### bootstrap.cmd 参数

```cmd
launcher\bootstrap.cmd              正常准备
launcher\bootstrap.cmd --force      忽略缓存标记，强制重装
launcher\bootstrap.cmd --diagnose  只打印诊断，不安装（不改机器）
```

---

## 注意事项

- **只支持 Windows**：脚本用的是 cmd 批处理语法。
- **需要联网**：首次运行要下载 Python 和依赖包，之后可以离线启动。
- **首次安装耗时**：scipy / PyWavelets 这些包体积大，一两分钟是正常的。
- **API 密钥不会自动迁移**：新电脑上图库是空的，需要在向导或设置面板里
  重新填 API 密钥（存在 `%LOCALAPPDATA%\Magpie\library.db` 的
  `providers` 表）。