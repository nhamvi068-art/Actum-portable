"""现成技能库。

对应 99AI 的「站点技能」机制（``site-skills.constant.ts`` 的
``SANDBOX_SITE_SKILLS_DIR`` + ``vertical-import.service.ts:applySkills``）：
一份现成的技能目录，用户一键装进自己的技能库。

两处与 99AI 的差别：

1. 99AI 是把站点目录复制进沙箱，首次进沙箱时种进去；Magpie 是本地
   文件系统，直接复制进 ``<lib>/skills/<name>/``。
2. **绝不覆盖**。99AI 的 ``installSkill`` 用 mkdir 占位 + link(2) 挂载，
   目标已存在就整个跳过。Magpie 沿用 ``store.write_skill(overwrite=False)``：
   已存在就报错，绝不碰用户改过的技能。
"""

from __future__ import annotations

import json
import os

from . import store
from .manifest import (
    SkillError,
    parse_frontmatter,
    skill_name,
    skill_source_path,
    summarize_skill,
    validate_files,
)


# 随包发布的内置模板目录。
BUILTIN_ROOT = os.path.join(os.path.dirname(__file__), "templates")

# 用户自建模板的目录名：``<lib>/skill-templates/``。
USER_ROOT_NAME = "skill-templates"

# 模板自己的元数据文件名。装技能时**不**把它当成技能文件。
META_FILE = "template.json"


def user_root(lib_path: str) -> str:
    """用户自建模板的根目录。"""
    return os.path.join(lib_path or "", USER_ROOT_NAME)


def _roots(lib_path: str):
    """模板根目录列表 —— 后面的覆盖前面的。"""
    return [BUILTIN_ROOT, user_root(lib_path)]


def list_templates(lib_path: str, db=None) -> list:
    """模板清单。

    内置模板与用户自建模板合并；同名时用户目录覆盖内置的。
    ``installed`` 表示这个模板是否已经装进 ``<lib>/skills/`` 了。
    """
    seen = {}
    for root in _roots(lib_path):
        if not os.path.isdir(root):
            continue
        for entry in sorted(os.listdir(root)):
            if entry.startswith("."):
                continue
            path = os.path.join(root, entry)
            if not os.path.isdir(path):
                continue
            markdown = _read_text(os.path.join(path, "SKILL.md"))
            if not markdown:
                # 没有 SKILL.md 的目录不算模板 —— 那是半成品。
                continue
            front = parse_frontmatter(markdown)
            seen[entry] = {
                "name": entry,
                "title": front.get("name") or entry,
                "description": front.get("description") or "",
                "kind": _read_meta(path).get("kind") or "",
                "fileCount": len(_walk_files(path)),
                "installed": _is_installed(lib_path, entry),
            }
    return [seen[key] for key in sorted(seen)]


def read_template(lib_path: str, name: str) -> dict:
    """读一个模板的所有文件。

    路径逐个过 ``skill_source_path`` —— 模板目录也可能被人手工塞进
    奇怪的东西，不能让它绕过技能包的白名单。
    """
    name = skill_name(name)
    path = _find(lib_path, name)
    if not path:
        raise SkillError(f"模板 {name} 不存在")
    files = []
    for rel in _walk_files(path):
        files.append({
            "path": rel,
            "content": _read_text(os.path.join(path, rel.replace("/", os.sep))),
        })
    return {"name": name, "files": validate_files(files)}


def install_template(lib_path: str, name: str, db=None) -> dict:
    """把一个模板装进技能库。

    **绝不覆盖**：目标目录已存在就抛 ``SkillError``，用户改过的技能
    不会被模板冲掉。对应 99AI ``installSkill`` 的「已存在就跳过」。
    """
    bundle = read_template(lib_path, name)
    markdown = next((f["content"] for f in bundle["files"]
                     if f["path"] == "SKILL.md"), "")
    result = store.write_skill(
        lib_path, bundle["name"], bundle["files"],
        description=summarize_skill(markdown),
        enabled=False, db=db, overwrite=False,
        source="template", meta=_read_meta(_find(lib_path, name)))
    from . import prompt
    prompt.invalidate_cache()
    return result


def _find(lib_path: str, name: str):
    """找到模板目录 —— 用户目录优先。"""
    for root in _roots(lib_path):
        path = os.path.join(root, name)
        if os.path.isdir(path):
            return path
    return None


def _is_installed(lib_path: str, name: str) -> bool:
    return os.path.isdir(store.skill_dir(lib_path, name))


def _read_meta(path: str) -> dict:
    """模板自带的展示元数据。

    模板目录里可以放一个 ``template.json``，里面写场景 / 用法 / 输出 /
    类型 —— 安装后这些字段就填好了，技能卡片上不会空着。
    """
    if not path:
        return {}
    raw = _read_text(os.path.join(path, META_FILE))
    if not raw.strip():
        return {}
    try:
        data = json.loads(raw)
    except ValueError:
        return {}
    if not isinstance(data, dict):
        return {}
    meta = {}
    for key in ("scenario", "usage", "output", "kind", "cover"):
        if data.get(key):
            meta[key] = str(data[key])
    return meta


def _read_text(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def _walk_files(root: str) -> list:
    """模板目录下的可接受文件（相对路径，排序）。

    与 ``store._walk_files`` 同规则，但**跳过** ``template.json``
    —— 它是模板自己的元数据，不属于技能包（后缀 ``.json`` 在白名单
    里，会被误当成技能文件装进去）。
    """
    result = []
    for directory, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for filename in names:
            if filename.startswith("."):
                continue
            if filename == META_FILE:
                continue
            full = os.path.join(directory, filename)
            rel = os.path.relpath(full, root).replace("\\", "/")
            try:
                skill_source_path(rel)
            except SkillError:
                continue
            result.append(rel)
    return sorted(result)
