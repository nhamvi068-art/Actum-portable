"""用 LLM 生成技能草稿。

99AI 没有这一步 —— 它的技能是人工写的，或由垂直包导入。Magpie 把它
做成用户随手可用的能力：说一句「帮我做一个批量改名的技能」，LLM 产出
一份草稿，用户在技能窗口里确认后才写进磁盘。

**草稿不落盘**。``draft_skill`` 只返回内容；写盘是
``POST /api/skills`` 的事。
"""

from __future__ import annotations

import json

from ..chat import llm
from .manifest import SkillError, summarize_skill, validate_files


DRAFT_SYSTEM_PROMPT = """你是 Magpie 的技能作者。根据用户的需求，生成一个可执行的技能包。

技能包是一个目录，目录名就是技能名，必须包含 SKILL.md。

SKILL.md 格式：
---
name: <技能名，与目录名一致>
description: <一句话说明这个技能做什么，模型靠它决定要不要用>
entry: <入口脚本文件名，可选>
---

<详细说明：什么时候用、怎么用、参数是什么、需要哪些依赖>

规则：
- 只输出一个 JSON 对象，不要加解释文字，也不要加 markdown 代码围栏
- JSON 的形状是 {"name": "...", "displayName": "...", "description": "...",
  "files": [{"path": "...", "content": "..."}]}
- ``name`` 是目录名，只能有字母、数字、下划线、连字符（用英文）
- ``displayName`` 是**中文显示名** —— 用户在界面上看到的名字，必须是
  中文（比如「批量重命名」）。这个字段不能省。
- files 里必须包含 SKILL.md，且 path 恰好是 "SKILL.md"
- 脚本要能独立运行：图库目录从环境变量 MAGPIE_LIB_DIR 拿
- 脚本只处理命令行参数，不要自己去扫描整台机器

文件路径与后缀的规则由服务端校验；不合规时会告诉你哪里不对，按提示改正。
"""


# 校验失败后最多让模型再改几轮。
MAX_DRAFT_ROUNDS = 2


def draft_skill(db, idea: str, model_value=None) -> dict:
    """生成技能草稿。

    返回 ``{"ok", "skill", "warnings"}``。``skill`` 为 ``None`` 表示
    模型连续几轮都没给出合法技能包。
    """
    idea = (idea or "").strip()
    if not idea:
        raise SkillError("请描述你想创建的技能")

    # 先确认模型可用 —— 拿不到供应商就直接报错，不要发一个注定失败的
    # 请求。
    llm.resolve_target(db, model_value)

    messages = [
        {"role": "system", "content": DRAFT_SYSTEM_PROMPT},
        {"role": "user", "content": idea},
    ]

    warnings = []
    for _round in range(MAX_DRAFT_ROUNDS):
        text, _trace, _model, _provider = llm.chat(
            db, messages, model_value=model_value, tools=None, tool_runner=None)
        payload = _parse_draft(text)
        if payload is None:
            warnings.append("模型输出不是合法的 JSON")
            messages.append({"role": "assistant", "content": text or ""})
            messages.append({
                "role": "user",
                "content": "上次的输出不是合法的 JSON 对象。请只输出 JSON，不要加任何解释或代码围栏。",
            })
            continue

        try:
            files = validate_files(payload.get("files"))
        except SkillError as exc:
            warnings.append(str(exc))
            messages.append({"role": "assistant", "content": text or ""})
            messages.append({
                "role": "user",
                "content": f"技能包校验失败：{exc}。请修正后重新输出 JSON。",
            })
            continue

        name = (payload.get("name") or "").strip()
        if not name:
            warnings.append("模型没有给出技能名")
            messages.append({"role": "assistant", "content": text or ""})
            messages.append({
                "role": "user",
                "content": "缺少 name 字段。请补上技能名（字母、数字、下划线或连字符）后重新输出 JSON。",
            })
            continue

        # 中文显示名。目录名是英文的，界面上给用户看的是这个中文名。
        display_name = (payload.get("displayName")
                        or payload.get("display_name") or "").strip()
        if not display_name and _round < MAX_DRAFT_ROUNDS - 1:
            # 模型忘了给中文名：再问一轮。草稿还能用，只是界面上会退回
            # frontmatter 的名字，所以值得再试一次。
            warnings.append("模型没有给出中文显示名（displayName）")
            messages.append({"role": "assistant", "content": text or ""})
            messages.append({
                "role": "user",
                "content": "缺少 displayName 字段。请补上一个中文显示名"
                           "（例如「批量重命名」）后重新输出 JSON。",
            })
            continue

        markdown = next(f["content"] for f in files if f["path"] == "SKILL.md")
        description = (payload.get("description") or "").strip() \
            or summarize_skill(markdown)

        return {
            "ok": True,
            "skill": {
                "name": name,
                "displayName": display_name,
                "description": description,
                "files": files,
            },
            "warnings": warnings,
        }

    return {
        "ok": False,
        "skill": None,
        "warnings": warnings + ["模型连续输出的技能包都不合法，请换个说法再试。"],
    }


def _parse_draft(text: str):
    """从模型输出里抠出 JSON。容忍 ```json 围栏与前后废话。"""
    raw = (text or "").strip()
    if raw.startswith("```"):
        parts = raw.split("```")
        if len(parts) >= 2:
            raw = parts[1]
            if raw.lower().startswith("json"):
                raw = raw[4:]
        raw = raw.strip()
    start = raw.find("{")
    end = raw.rfind("}")
    if start < 0 or end <= start:
        return None
    try:
        payload = json.loads(raw[start:end + 1])
    except ValueError:
        return None
    return payload if isinstance(payload, dict) else None
