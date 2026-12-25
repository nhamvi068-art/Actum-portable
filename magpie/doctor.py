"""``magpie doctor`` —— 一个命令，三段式结论。

自检的价值不在于「跑一遍看看有没有红叉」，而在于**每一项检查都要说清
三件事**：缺什么、怎么修、是否阻塞启动。

只说「缺 fastapi」是没有用的 —— 用户还是不知道该敲哪条命令。说
「缺 fastapi，装它：``pip install fastapi``，不装的话图库起不来」才是。

阶段三.1 把两处口径不一致的自检收敛到这里：

* ``launcher/check_deps.py`` —— 只列模块名，Windows 侧的 ``setup.ps1``
  靠它决定要不要装依赖；
* ``scripts/doctor.sh`` —— 一份 shell 版的检查，检的东西和上面那份
  不一样（它多查了库目录、数据库 schema 和 MCP 握手）。

现在两者都是 ``magpie doctor`` 的包装：``scripts/doctor.sh`` 调用它，
``launcher/check_deps.py`` 也调用它。**检查项只有一份定义。**
"""

from __future__ import annotations

import importlib
import os
import platform
import sys
import time

#: The runtime modules Magpie needs.
#
# The list matches ``pyproject.toml``'s ``dependencies`` — the two are
# kept in sync by ``tests/test_doctor_command.py``.
RUNTIME_MODULES = (
    ("PIL", "Pillow", "图片的读写、缩放、格式转换"),
    ("imagehash", "imagehash", "感知哈希（查重、相似图）"),
    ("piexif", "piexif", "EXIF 读写"),
    ("mcp", "mcp", "MCP 服务端"),
    ("fastapi", "fastapi", "图库的 HTTP 服务"),
    ("uvicorn", "uvicorn", "图库的 ASGI 服务器"),
    ("watchdog", "watchdog", "图库的目录监听"),
    ("httpx", "httpx", "访问上游生图接口"),
    ("multipart", "python-multipart", "多段上传（参考图编辑）"),
)

#: The Magpie's own modules that must import.
#
# A missing one is a **broken install** (the wheel did not carry it) —
# it is not a missing dependency, and ``pip install`` does not fix it.
INTERNAL_MODULES = (
    ("magpie.cli", "命令行入口"),
    ("magpie.gallery", "图库服务"),
    ("magpie.mcp_server", "MCP 服务端"),
    ("magpie.chat", "内嵌助手"),
    ("magpie.prompts", "提示词卡片"),
    ("magpie.skills", "技能系统"),
)

#: The Python version Magpie needs.
MIN_PYTHON = (3, 10)

#: The three states of a check.
OK = "ok"
WARN = "warn"
FAIL = "fail"


class Check:
    """One check and its verdict.

    A check is not just a boolean — it carries the **fix** and whether it
    **blocks the startup**. A warning does not block; a failure does.
    """

    def __init__(self, name, status, detail="", fix="", blocks=False):
        self.name = name
        self.status = status
        self.detail = detail
        self.fix = fix
        self.blocks = blocks

    @property
    def ok(self):
        return self.status == OK

    def as_dict(self):
        return {
            "name": self.name,
            "status": self.status,
            "detail": self.detail,
            "fix": self.fix,
            "blocks": self.blocks,
        }


def check_python():
    """The Python version."""
    version = sys.version_info
    text = "%s.%s.%s" % (version.major, version.minor, version.micro)
    if version[:2] < MIN_PYTHON:
        return Check(
            "Python 版本", FAIL,
            "当前 %s，需要 %d.%d 以上" % (text, MIN_PYTHON[0], MIN_PYTHON[1]),
            "装一个 %d.%d 以上的 Python，然后重装 Magpie" % MIN_PYTHON,
            blocks=True)
    return Check("Python 版本", OK, text)


def missing_runtime_modules():
    """The runtime modules that are **not** importable.

    Returns the *module* names (what ``import`` needs), not the package
    names (what ``pip install`` needs) — the two differ for Pillow
    (``PIL``) and python-multipart (``multipart``).
    """
    missing = []
    for module, _package, _purpose in RUNTIME_MODULES:
        try:
            importlib.import_module(module)
        except Exception:
            missing.append(module)
    return missing


def missing_runtime_packages():
    """The **pip package** names that are missing.

    ``pip install Pillow`` works; ``pip install PIL`` does not.
    """
    missing = []
    for module, package, _purpose in RUNTIME_MODULES:
        try:
            importlib.import_module(module)
        except Exception:
            missing.append(package)
    return missing


def check_dependencies():
    """The runtime dependencies — one check for all of them."""
    missing = missing_runtime_packages()
    if not missing:
        return Check("依赖库", OK, "%d 个全部就位" % len(RUNTIME_MODULES))
    return Check(
        "依赖库", FAIL,
        "缺 %d 个：%s" % (len(missing), "、".join(missing)),
        "pip install %s" % " ".join(missing),
        blocks=True)


def check_internal_modules():
    """Magpie's own modules.

    A missing one means the **install** is broken, not that a dependency
    is missing: ``pip install -e .`` fixes it, ``pip install <dep>`` does
    not.
    """
    missing = []
    for module, _purpose in INTERNAL_MODULES:
        try:
            importlib.import_module(module)
        except Exception:
            missing.append(module)
    if not missing:
        return Check("Magpie 模块", OK, "%d 个全部就位" % len(INTERNAL_MODULES))
    return Check(
        "Magpie 模块", FAIL,
        "缺：%s" % "、".join(missing),
        "重新安装：pip install -e .（或 pip install magpie-mcp）",
        blocks=True)


def check_library(lib_path):
    """The library directory and its database."""
    lib_path = os.path.abspath(os.path.expanduser(lib_path or ""))
    if not os.path.isdir(lib_path):
        return Check(
            "图库目录", FAIL, "目录不存在：%s" % lib_path,
            "magpie init %s" % lib_path, blocks=True)

    db_path = os.path.join(lib_path, "library.db")
    if not os.path.isfile(db_path):
        return Check(
            "图库目录", FAIL, "没有 database：%s" % db_path,
            "magpie init %s" % lib_path, blocks=True)

    # The write access — a read-only library fails at the *import*, not
    # at the startup, and the error is much harder to read.
    try:
        images_dir = os.path.join(lib_path, "images")
        os.makedirs(images_dir, exist_ok=True)
        probe = os.path.join(images_dir, ".magpie-doctor-probe")
        with open(probe, "w", encoding="utf-8") as handle:
            handle.write("")
        os.remove(probe)
    except OSError as exc:
        return Check(
            "图库目录", FAIL, "目录不可写：%s（%s）" % (lib_path, exc),
            "给当前用户写权限，或者换一个 --lib 目录", blocks=True)

    return Check("图库目录", OK, lib_path)


def check_schema(lib_path):
    """The database schema."""
    import sqlite3

    db_path = os.path.join(
        os.path.abspath(os.path.expanduser(lib_path or "")), "library.db")
    if not os.path.isfile(db_path):
        return Check("数据库结构", WARN, "没有 database，跳过")

    try:
        conn = sqlite3.connect(db_path)
    except Exception as exc:
        return Check("数据库结构", FAIL, "打不开：%s" % exc,
                     "数据库可能损坏了 —— 备份之后重建", blocks=True)
    try:
        for table in ("images", "tags", "folders", "providers", "tasks"):
            conn.execute("SELECT COUNT(*) FROM %s" % table).fetchone()
    except Exception as exc:
        return Check(
            "数据库结构", FAIL, "表不完整：%s" % exc,
            "这是一个旧版本的库 —— 用新版本打开一次会自动迁移", blocks=True)
    finally:
        conn.close()
    return Check("数据库结构", OK, "核心表齐全")


def check_api_config(lib_path):
    """The API configuration.

    Not a failure — a fresh library has no channel yet, and the setup
    wizard will ask for one. But it is the #1 reason 「装好了却生成不出
    图」, so it is worth saying out loud.
    """
    try:
        from .db import ImageDB
    except ImportError:  # pragma: no cover - the loose layout
        from db import ImageDB

    db_path = os.path.join(
        os.path.abspath(os.path.expanduser(lib_path or "")), "library.db")
    if not os.path.isfile(db_path):
        return Check("API 配置", WARN, "没有 database，跳过")

    db = None
    try:
        db = ImageDB(db_path)
        providers = db.list_providers()
    except Exception as exc:
        return Check("API 配置", WARN, "读不出来：%s" % exc)
    finally:
        if db is not None:
            try:
                db.close()
            except Exception:
                pass

    usable = [
        provider for provider in providers
        if (provider.get("baseUrl") or "").strip()
        and (provider.get("apiKey") or "").strip()
        and provider.get("enabled", True)
    ]
    if not usable:
        return Check(
            "API 配置", WARN, "还没有可用的渠道",
            "打开图库的「API 配置」，填 base_url 和 key —— "
            "或者启动后按向导走一遍")
    return Check("API 配置", OK, "%d 个可用渠道" % len(usable))


def check_port(port):
    """Whether the gallery port is free."""
    import socket

    probe = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        probe.bind(("127.0.0.1", int(port)))
    except OSError as exc:
        return Check(
            "图库端口", WARN, "%s 被占用（%s）" % (port, exc),
            "换一个端口：magpie gallery start --port %d" % (int(port) + 1))
    finally:
        probe.close()
    return Check("图库端口", OK, "%s 可用" % port)


def run_checks(lib_path=None, port=8899):
    """Every check, in the order they should be printed."""
    checks = [
        check_python(),
        check_dependencies(),
        check_internal_modules(),
        check_library(lib_path),
        check_schema(lib_path),
        check_api_config(lib_path),
        check_port(port),
    ]
    return checks


def format_report(checks):
    """The report — the three-part conclusion per check."""
    lines = []
    icons = {OK: "OK  ", WARN: "WARN", FAIL: "FAIL"}
    for check in checks:
        lines.append("  [%s] %s" % (icons[check.status], check.name))
        if check.detail:
            lines.append("         %s" % check.detail)
        if check.status != OK and check.fix:
            lines.append("         怎么修：%s" % check.fix)
        if check.blocks:
            lines.append("         会阻塞启动")
    return "\n".join(lines)


def main(argv=None):
    """The ``magpie doctor`` entry point."""
    argv = list(sys.argv[1:] if argv is None else argv)
    lib_path = None
    port = 8899

    # A tiny argument parser — the full ``argparse`` machinery is
    # overkill for two options, and the doctor is called from shell
    # scripts where a stray ``--help`` must not blow up.
    index = 0
    while index < len(argv):
        argument = argv[index]
        if argument in ("--lib", "-l") and index + 1 < len(argv):
            lib_path = argv[index + 1]
            index += 2
            continue
        if argument.startswith("--lib="):
            lib_path = argument.split("=", 1)[1]
            index += 1
            continue
        if argument in ("--port", "-p") and index + 1 < len(argv):
            try:
                port = int(argv[index + 1])
            except ValueError:
                pass
            index += 2
            continue
        if argument.startswith("--port="):
            try:
                port = int(argument.split("=", 1)[1])
            except ValueError:
                pass
            index += 1
            continue
        index += 1

    if lib_path is None:
        try:
            from .defaults import default_library_dir
        except ImportError:  # pragma: no cover - the loose layout
            from defaults import default_library_dir
        lib_path = default_library_dir()

    started = time.time()
    checks = run_checks(lib_path=lib_path, port=port)
    elapsed = int((time.time() - started) * 1000)

    blocking = [check for check in checks if check.blocks and not check.ok]
    warnings = [check for check in checks if check.status == WARN]

    print("Magpie doctor")
    print("  系统：%s %s" % (platform.system(), platform.machine()))
    print("  图库：%s" % os.path.abspath(os.path.expanduser(lib_path or "")))
    print(format_report(checks))
    print("")
    if blocking:
        print("结论：%d 项阻塞启动，先修上面标了 FAIL 的部分。" % len(blocking))
        return 1
    if warnings:
        print("结论：可以启动，但有 %d 项需要注意（上面标了 WARN 的部分）。"
              % len(warnings))
        return 0
    print("结论：一切正常。")
    print("      启动图库：magpie gallery start")
    print("      或者双击 启动Magpie.bat")
    print("      （本次自检耗时 %d ms）" % elapsed)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
