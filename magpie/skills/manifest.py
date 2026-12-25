"""技能包校验：名称、路径白名单、SKILL.md frontmatter。

对应 99AI ``server/src/modules/agent/primitives/skill-package.ts``：

* ``skillName``       -> :func:`skill_name`
* ``skillSourcePath`` -> :func:`skill_source_path`
* ``encode/decodeSkillPackage`` -> :func:`validate_files`
* ``summarizeSkill``  -> :func:`summarize_skill`
"""

from __future__ import annotations

import re


# 单个技能包的总体积上限。
SKILL_PACKAGE_MAX_BYTES = 2 * 1024 * 1024
# 技能包内的文件数上限。
SKILL_PACKAGE_MAX_FILES = 100
# 单个文件的体积上限。
SKILL_FILE_MAX_BYTES = 256 * 1024
# 索引里每个技能描述的长度上限：描述会进系统提示，不能被单个技能撑大。
SKILL_DESCRIPTION_MAX_CHARS = 1024

# 技能包只接受源码与依赖说明。
ALLOWED_SUFFIXES = (
    ".md", ".py", ".js", ".mjs", ".cjs", ".ts", ".sh",
    ".json", ".yaml", ".yml", ".toml", ".lock", ".txt",
)

# **可以被执行**的脚本后缀。
#
# 只有带这些文件的技能才需要用户显式启用 —— 里面有一段代码要审。
# 纯提示词技能（只有 SKILL.md）没有代码可跑，所以「启用」对它没有
# 意义，那道闸自动放行。
EXECUTABLE_SUFFIXES = {".py", ".js", ".mjs", ".sh"}

# 缓存、依赖与任务目录不接受。
FORBIDDEN_PARTS = frozenset({
    "node_modules", "venv", "env", "__pycache__", "in", "out",
    "pending", "artifacts",
})

# 凭据类文件名不接受。
CREDENTIAL_RE = re.compile(
    r"(credential|secret|password|token|private[-_]?key)", re.IGNORECASE)

# 技能名：字母、数字、下划线和连字符，最长 64 字符。
NAME_RE = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$")

# 相对路径的深度与长度上限。
MAX_PATH_DEPTH = 8
MAX_PATH_LENGTH = 240


class SkillError(ValueError):
    """技能校验失败。

    路由层把它转成 400；工具层把它转成一条给模型看的错误文案。
    """


def skill_name(value) -> str:
    """校验技能名。

    技能名同时是目录名，所以规则必须排除路径分隔符与首字符为数字
    之外的怪东西 —— 否则一个技能名就能把文件写到技能目录外面去。
    """
    if not isinstance(value, str) or not NAME_RE.match(value):
        raise SkillError("技能名称仅允许字母、数字、下划线和连字符，最长 64 字符")
    return value


def skill_source_path(value: str) -> str:
    """校验并返回一个安全的相对路径。

    规则与 99AI 的 ``skillSourcePath`` 一一对应：

    1. 必须是相对路径（不能以 ``/`` 开头，不能含盘符）
    2. 深度不超过 8 段、长度不超过 240
    3. 任何一段都不能以 ``.`` 开头，也不能是缓存/任务目录
    4. 后缀必须在白名单里
    5. 文件名不能像凭据
    """
    if not isinstance(value, str) or not value.strip():
        raise SkillError("技能文件路径为空")
    if "\x00" in value or "\n" in value:
        raise SkillError("技能文件路径含有非法字符")

    raw = value.replace("\\", "/")
    if raw != value:
        raise SkillError("技能文件路径必须使用正斜杠")
    if raw.startswith("/") or ":" in raw:
        raise SkillError("技能文件路径必须是相对路径")

    normalized = raw.strip("/")
    parts = normalized.split("/")
    if any(part in ("", ".", "..") for part in parts):
        raise SkillError("技能文件路径含有非法片段")
    if len(parts) > MAX_PATH_DEPTH or len(normalized) > MAX_PATH_LENGTH:
        raise SkillError("技能文件路径过深或过长")
    for part in parts:
        if part.startswith("."):
            raise SkillError("技能包不接受以 . 开头的文件")
        if part.lower() in FORBIDDEN_PARTS:
            raise SkillError("技能包不接受缓存、依赖或任务目录")
    if not normalized.lower().endswith(ALLOWED_SUFFIXES):
        raise SkillError("技能包只接受源码与依赖说明文件，允许的后缀：%s"
                         % "、".join(ALLOWED_SUFFIXES))
    if CREDENTIAL_RE.search(normalized):
        raise SkillError("技能包不包含凭据文件")
    return normalized


def validate_files(files) -> list:
    """校验一个 ``[{"path": ..., "content": ...}]`` 文件包。

    返回规范化后的列表。重复路径、体积超限、缺 ``SKILL.md`` 都抛
    :class:`SkillError`。
    """
    if not isinstance(files, list):
        raise SkillError("技能文件必须是列表")
    if len(files) > SKILL_PACKAGE_MAX_FILES:
        raise SkillError("技能文件数量超限")

    seen = set()
    total = 0
    result = []
    for item in files:
        if not isinstance(item, dict):
            raise SkillError("技能文件格式无效")
        path = skill_source_path(item.get("path", ""))
        if path in seen:
            raise SkillError("技能包文件重复")
        seen.add(path)

        content = item.get("content")
        if content is None:
            content = ""
        if not isinstance(content, str):
            raise SkillError("技能文件内容必须是字符串")
        data = content.encode("utf-8")
        if len(data) > SKILL_FILE_MAX_BYTES:
            raise SkillError("技能文件超过大小限制")
        total += len(data)
        if total > SKILL_PACKAGE_MAX_BYTES:
            raise SkillError("技能包超过大小限制")

        result.append({"path": path, "content": content})

    if "SKILL.md" not in seen:
        raise SkillError("技能包必须包含 SKILL.md")
    return result


def parse_frontmatter(markdown: str) -> dict:
    """解析 SKILL.md 的 frontmatter，取 ``name`` / ``description`` / ``entry``。

    没有 frontmatter 时返回空 dict。
    """
    match = re.match(r"^---\s*\n([\s\S]*?)\n---", markdown or "")
    if not match:
        return {}
    data = {}
    for line in match.group(1).splitlines():
        if ":" not in line:
            continue
        key, _, value = line.partition(":")
        key = key.strip()
        if key in ("name", "description", "entry"):
            data[key] = value.strip().strip('"').strip("'")
    return data


def summarize_skill(markdown: str) -> str:
    """索引里的描述。

    取 frontmatter 的 ``description``；没有的话取正文第一段非标题文字
    （最多 120 字）。与 99AI 的 ``summarizeSkill`` 行为一致。
    """
    frontmatter = parse_frontmatter(markdown)
    description = frontmatter.get("description")
    if description:
        if len(description) > SKILL_DESCRIPTION_MAX_CHARS:
            return description[:SKILL_DESCRIPTION_MAX_CHARS] + "…"
        return description

    body = re.sub(r"^---\s*\n[\s\S]*?\n---", "", markdown or "", count=1)
    for line in body.splitlines():
        trimmed = line.strip()
        if not trimmed or trimmed.startswith("#"):
            continue
        return trimmed[:120]
    return "No description"


def render_skill_md(name: str, description: str, body: str, entry: str = "") -> str:
    """生成一份规范的 SKILL.md 内容。"""
    lines = ["---", f"name: {name}", f"description: {description}"]
    if entry:
        lines.append(f"entry: {entry}")
    lines.extend(["---", "", (body or "").strip(), ""])
    return "\n".join(lines)
