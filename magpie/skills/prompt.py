"""技能索引与系统提示注入。

对应 99AI ``skill-library.ts`` 的 ``index()`` 与
``primitive-tool.provider.ts:810-816`` 的系统提示拼接。
"""

from __future__ import annotations

import os
import threading
import time

from .manifest import summarize_skill
from .store import read_skill_md, skill_dir, skills_root


# 索引缓存的存活时间。技能目录很少变，一分钟足够。
SKILL_INDEX_TTL_MS = 60_000

# 读 SKILL.md 时的体积上限。
SKILL_FILE_MAX_BYTES = 2 * 1024 * 1024


_cache_lock = threading.Lock()
_cache = {"at": 0.0, "text": "", "lib": ""}


def invalidate_cache() -> None:
    """清掉索引缓存。

    技能被创建 / 删除 / 更新后要调它 —— 否则新技能要等一分钟才出现在
    系统提示里。
    """
    with _cache_lock:
        _cache.update({"at": 0.0, "text": "", "lib": ""})


def describe_skills(lib_path: str) -> str:
    """技能索引：每行 ``- name: description (路径)``。"""
    root = skills_root(lib_path)
    if not os.path.isdir(root):
        return ""

    now = time.time()
    with _cache_lock:
        if _cache["lib"] == lib_path and now - _cache["at"] < SKILL_INDEX_TTL_MS / 1000.0:
            return _cache["text"]

    lines = []
    for entry in sorted(os.listdir(root)):
        if entry.startswith("."):
            continue
        path = os.path.join(root, entry)
        skill_md = os.path.join(path, "SKILL.md")
        if not os.path.isfile(skill_md):
            continue
        try:
            if os.path.getsize(skill_md) > SKILL_FILE_MAX_BYTES:
                continue
            with open(skill_md, "r", encoding="utf-8", errors="replace") as fh:
                markdown = fh.read()
        except OSError:
            continue
        description = summarize_skill(markdown)
        lines.append(f"  - {entry}: {description} ({skill_md})")

    text = "\n".join(lines)
    with _cache_lock:
        _cache.update({"at": now, "text": text, "lib": lib_path})
    return text


def build_skills_section(lib_path: str, pinned=None) -> str:
    """拼出系统提示里的「可用技能」段落。

    ``pinned`` 是本轮被用户固定引用的技能名 —— 它们的 SKILL.md 全文
    直接注入，模型不必再调用工具去读。
    """
    parts = []
    index = describe_skills(lib_path)
    if index:
        parts.append(
            "- Skills: when relevant, read and follow the matching SKILL.md. "
            "Resolve its relative paths from that skill directory.")
        parts.append(index)

    for name in pinned or []:
        markdown = read_skill_md(lib_path, name)
        if not markdown:
            continue
        parts.append(f"\n[已固定的技能] {name} ({skill_dir(lib_path, name)})")
        parts.append(markdown)

    return "\n".join(parts)
