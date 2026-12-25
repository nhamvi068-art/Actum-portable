<div align="center">
  <img src="assets/iconwords.svg" alt="Magpie Logo" width="400" />
</div>

# Magpie 🐦 一键启动包

面向 AI 智能体和编辑助手的开源 MCP 图片管理器，做 Windows 一键便携版。

像喜鹊一样收藏、打标、评分和搜索图片。

🌐 官方网站：[https://www.magpie.pet](https://www.magpie.pet)

<div align="center">
  <img src="assets/ui_preview.png" alt="Magpie Web Gallery UI" />
</div>

当前版本：见根目录 [`version.txt`](version.txt)。下载最新版请到 [Releases](https://github.com/nhamvi068-art/Magpie-portable/releases)。

## 三步开始使用

1. 在 [Releases 页面](https://github.com/nhamvi068-art/Magpie-portable/releases) 下载最新版 `Magpie-portable-vX.Y.Z.zip`，解压到任意文件夹；
2. 双击 `启动Magpie.bat`；
3. 浏览器会自动打开 <http://127.0.0.1:8899/>，开始使用。

首次运行会自动准备 Python 运行环境、安装依赖、创建图库并启动本地服务，约需 1～2 分钟；之后再次双击通常 3 秒内即可打开。**关闭黑色命令行窗口即停止服务。**

> 仅支持 Windows。首次运行需要联网；之后的启动可离线运行。

## 功能简介

- **21 个 MCP 工具**：导入、标签、评分、改名、文件夹、颜色搜索、查重等，供智能体调用；
- **网页图库界面**：瀑布流布局，运行在 `localhost:8899`；
- **感知哈希查重**：不仅找完全相同的文件，也能找视觉上相似的图片；
- **颜色搜索**：按主色调查找图片；
- **SVG 一等公民**：保留原始文件名，用浏览器原生预览；
- **文件夹管理**：把图片整理成合集；
- **Codex 生图捕获**：把 `gpt-image-2` 生成结果存入 Magpie，并用稳定的 `[#id]` 引用再次提及。

## 包里有什么

| 路径 | 说明 |
|---|---|
| `启动Magpie.bat` | 双击入口（只转发到 `launcher\start.bat`） |
| `launcher\` | 一键启动器：找/下载 Python、装依赖、起服务、开浏览器、检查更新 |
| `magpie\` | Magpie 本体（Python 包，含页面模板、前端静态资源、内置技能、聊天模块等） |
| `assets\` | 图标与界面预览图 |
| `requirements.txt` | Python 依赖清单 |
| `version.txt` | 当前便携包版本号（唯一来源，发新版改这一行） |
| `新电脑使用说明.md` | 拿到新电脑上怎么用的简要说明 |

更详细的启动器排障说明见 [`launcher/README.md`](launcher/README.md)。

## 数据装到哪儿去了

启动器**不会往包文件夹里写运行时数据**，全部在用户目录下：

| 路径 | 内容 |
|---|---|
| `%LOCALAPPDATA%\MagpieRuntime\` | Python 运行环境、依赖包、启动日志 |
| `%LOCALAPPDATA%\Magpie\` | 图库（图片、`library.db`、API 密钥、聊天记录、设置） |

因此这一版包**不带你的图片和 API 密钥**，在新电脑上图库是空的，API 密钥需要重新填写。以后想搬老图库，把旧电脑的 `%LOCALAPPDATA%\Magpie` 整个目录拷过去覆盖即可。想彻底卸载：删除本文件夹，再删除上面两个用户目录。

## 检查更新

启动时每天最多自动检查一次 GitHub 上有没有新版本，有新版会提示并可一键打开下载页。

- 手动立即检查：

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\launcher\check_update.ps1 -Manual
  ```

- 诊断时同时看更新状态：

  ```powershell
  powershell -ExecutionPolicy Bypass -File .\launcher\setup.ps1 -Diagnose
  ```

- 关闭自动检查：在 `%LOCALAPPDATA%\MagpieRuntime\` 新建空文件 `no-update-check`（手动检查仍可用）。

更新方法：下载新版 zip，解压覆盖本文件夹根目录文件即可。图库与 API 密钥都在 `%LOCALAPPDATA%\Magpie`，覆盖包文件不会影响它们。

## 出问题先跑诊断

```powershell
powershell -ExecutionPolicy Bypass -File .\launcher\setup.ps1 -Diagnose
```

它会打印解释器路径、Python 版本、依赖状态、图库目录、端口占用与 Magpie 自检结论。常见问题（双击没反应、找不到 Python、端口被占用、依赖下载慢等）的处理办法见 [`launcher/README.md`](launcher/README.md)。

可选：在桌面创建快捷方式 `Magpie`：

```powershell
powershell -ExecutionPolicy Bypass -File .\launcher\setup.ps1
```

## 许可证

MIT — 原作者 HarrisonCUI，本一键启动包基于其开源项目整理发布。
