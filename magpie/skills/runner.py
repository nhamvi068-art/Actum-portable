"""本地受控的技能脚本执行。

99AI 在沙箱里跑技能脚本（``skill-library.ts`` 的 ``sandbox.exec``）。
Magpie 没有沙箱，所以这里用四层约束替代：

1. **含可执行脚本的**技能必须被用户显式启用（``skills.enabled``）
2. 脚本必须在技能目录内，后缀在白名单里
3. 子进程环境变量白名单（只留 PATH/HOME/LANG 等 + MAGPIE_LIB_DIR）
4. 超时 + 输出截断

这四层都不是真正的安全边界 —— 同一个用户写的脚本照样能删掉整个
磁盘。真正的边界是「用户自己决定启用哪个技能」。这一层只负责让
「模型随手调用一个没被审过的技能」这件事做不到。

只有 SKILL.md 的提示词技能没有代码可跑，所以第 1 层对它们自动放行
—— 否则那个开关就成了一句没人看的噪音。
"""

from __future__ import annotations

import os
import subprocess

from .manifest import (
    EXECUTABLE_SUFFIXES,
    SkillError,
    skill_name,
    skill_source_path,
)
from .store import skill_dir


# 单次执行的默认超时（秒）。
DEFAULT_TIMEOUT = 60
# stdout / stderr 各自的最大保留字节数。
MAX_OUTPUT_BYTES = 64 * 1024

# 传给子进程的环境变量白名单。
ENV_ALLOWLIST = (
    "PATH", "HOME", "LANG", "LC_ALL", "LC_CTYPE",
    "SYSTEMROOT", "COMSPEC", "TEMP", "TMP", "USERPROFILE",
    "APPDATA", "LOCALAPPDATA", "PROGRAMFILES",
)

# 只有这些后缀的脚本可以被执行（``manifest.EXECUTABLE_SUFFIXES``）。

# 后缀 -> 解释器。``shell=False``，参数以列表传，不经过 cmd.exe。
INTERPRETERS = {
    ".py": ["python"],
    ".js": ["node"],
    ".mjs": ["node"],
    ".sh": ["sh"],
}


class SkillRunError(SkillError):
    """技能脚本无法执行（路径问题、没启用等）。

    区别于「脚本跑了但退出码非 0」—— 后者不是错误，只是脚本自己
    报告了失败。
    """


def run_skill(lib_path: str, name: str, script: str, args: str = "",
              db=None, timeout: int = DEFAULT_TIMEOUT) -> dict:
    """执行技能里的一个脚本。

    返回 ``{"ok", "exitCode", "stdout", "stderr"}``。脚本自己失败
    （退出码非 0）时 ``ok`` 是 ``False``，但这不是异常 —— 调用方要把它
    当成一次正常的执行结果展示给用户。
    """
    name = skill_name(name)
    script = skill_source_path(script)
    suffix = os.path.splitext(script)[1].lower()
    if suffix not in EXECUTABLE_SUFFIXES:
        raise SkillRunError("只能执行 .py / .js / .mjs / .sh 脚本")

    if not _is_enabled(db, name, lib_path):
        raise SkillRunError(
            f"技能 {name} 含可执行脚本，尚未启用。请先在技能窗口里启用它，"
            "确认过它的脚本内容之后再运行。")

    root = os.path.realpath(skill_dir(lib_path, name))
    target = os.path.realpath(os.path.join(root, script.replace("/", os.sep)))

    # 前缀校验：脚本必须在技能目录内。``commonpath`` 在不同盘符时会抛
    # ValueError —— 那种情况本身就是越界，按拒绝处理。
    try:
        inside = os.path.commonpath([root, target]) == root
    except ValueError:
        inside = False
    if not inside:
        raise SkillRunError("脚本必须位于技能目录内")
    if not os.path.isfile(target):
        raise SkillRunError(f"脚本不存在：{script}")

    argv = list(INTERPRETERS[suffix]) + [script]
    argv += [a for a in (args or "").split(" ") if a]

    env = {k: os.environ[k] for k in ENV_ALLOWLIST if k in os.environ}
    env["MAGPIE_LIB_DIR"] = lib_path or ""
    env["MAGPIE_SKILL_DIR"] = root
    env["PYTHONIOENCODING"] = "utf-8"

    try:
        proc = subprocess.run(
            argv,
            cwd=root,
            env=env,
            shell=False,
            timeout=timeout,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "exitCode": -1,
            "stdout": "",
            "stderr": f"执行超时（{timeout}s），已终止。",
        }
    except OSError as exc:
        return {
            "ok": False,
            "exitCode": -1,
            "stdout": "",
            "stderr": f"无法启动脚本：{exc}",
        }

    stdout = (proc.stdout or "")[:MAX_OUTPUT_BYTES]
    stderr = (proc.stderr or "")[:MAX_OUTPUT_BYTES]
    if len(proc.stdout or "") > MAX_OUTPUT_BYTES:
        stderr += "\n（输出过长，已截断）"
    if len(proc.stderr or "") > MAX_OUTPUT_BYTES:
        stderr += "\n（输出过长，已截断）"

    return {
        "ok": proc.returncode == 0,
        "exitCode": proc.returncode,
        "stdout": stdout,
        "stderr": stderr,
    }


def _is_enabled(db, name: str, lib_path: str = "") -> bool:
    """这个技能能不能跑脚本。

    **只有含可执行脚本的技能才需要显式启用。**

    一段代码要审，所以带 ``.py`` / ``.js`` / ``.mjs`` / ``.sh`` 的技能
    走数据库里的 ``enabled`` 标记 —— 用户看过脚本之后自己打开。

    纯提示词技能（只有 SKILL.md）没有代码可跑，那道闸对它没有意义，
    所以自动放行。否则「启用」这个开关就得在每个技能上点一遍，纯属
    噪音 —— 而噪音会让人真的忽略那个开关，于是带脚本的技能反而
    没人打开。
    """
    if not _has_executable_script(lib_path, name):
        return True
    if db is None:
        return False
    try:
        row = db.conn.execute(
            "SELECT enabled FROM skills WHERE name=?", (name,)).fetchone()
    except Exception:
        return False
    return bool(row and row[0])


def _has_executable_script(lib_path: str, name: str) -> bool:
    """技能目录里有没有可执行的脚本。"""
    try:
        root = skill_dir(lib_path, name)
    except SkillError:
        return False
    if not os.path.isdir(root):
        return False
    for directory, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for file_name in names:
            if file_name.startswith("."):
                continue
            suffix = os.path.splitext(file_name)[1].lower()
            if suffix in EXECUTABLE_SUFFIXES:
                return True
    return False
