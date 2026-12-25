"""上下文分组、预算与序列修复。

移植自 99AI 的三处实现：

* ``packages/runtime-core/src/message-assembler.ts``
  —— ``groupAgentRuntimeMessages``（按合法截断点分组）、
  ``projectAgentRuntimeMessages``（预算投影）、
  ``sanitizeMessageSequence``（缺失补占位 / 孤儿删除）、
  ``sanitizeToolName``（工具名清洗）。
* ``server/src/modules/agent/context/context-budget-manager.ts``
  —— 上下文窗口与输出预留的换算。
* ``packages/runtime-core/src/runtime-core.ts`` 每轮开头的
  ``sanitizeMessageSequence`` / ``sanitizeApiMessageNames`` 两步。

Magpie 之前的历史还原是 ``messages[-limit:]`` 裸截断 —— 一个
``assistant(tool_calls)`` 和它后面的 ``tool`` 消息会被拦腰砍断，
模型看到的是「调了工具但没有结果」。这里按 99AI 的分组语义重建。
"""

from __future__ import annotations

import json
import math
import re


# ── token 估算 ─────────────────────────────────────────────────────────
#
# 与 99AI 的 ``estimateAgentRuntimeTokens`` 同值：4 字符约 1 token。
# 英文文本偏保守（真实约 4 字符/token），中文偏激进（约 1.5 字符/token）
# —— 中文会低估 token 数，所以下面给中文场景留了余量。

AVG_CHARS_PER_TOKEN = 4

# 上下文窗口的默认值与上下限。模型没声明窗口时用 DEFAULT。
DEFAULT_TOTAL_CONTEXT_TOKENS = 64000
MIN_TOTAL_CONTEXT_TOKENS = 16000

# 输出预留：按窗口的 20% 预留，再夹到 8192~32768。
# 预留少了模型答到一半就被截断，预留多了浪费上下文。
OUTPUT_RESERVE_RATIO = 0.2
OUTPUT_RESERVE_MIN_TOKENS = 8192
OUTPUT_RESERVE_MAX_TOKENS = 32768

# 被中断的工具调用回灌给模型时的占位文案。对齐 99AI 的
# ``INTERRUPTED_TOOL_RESULT_CONTENT``。
INTERRUPTED_TOOL_RESULT = "工具调用记录不完整：该调用已中断，结果未知。不要把它视为成功。"


def estimate_tokens(value):
    """估算一段内容的 token 数。

    与 99AI 的 ``estimateAgentRuntimeTokens``（message-assembler.ts:42-46）
    同策略：字符串按长度算，其他值先 JSON 序列化再算。
    """
    if value is None:
        return 0
    if isinstance(value, str):
        text = value
    else:
        try:
            text = json.dumps(value, ensure_ascii=False, default=str)
        except (TypeError, ValueError):
            text = str(value)
    if not text:
        return 0
    return max(1, math.ceil(len(text) / AVG_CHARS_PER_TOKEN))


def resolve_context_max_tokens(model_window=None):
    """从模型窗口算出「能塞进上下文的历史」有多大。

    窗口减去输出预留，剩下的才是历史能用的额度。与 99AI
    ``context-budget-manager.ts`` 的换算一致。
    """
    try:
        window = int(model_window or 0)
    except (TypeError, ValueError):
        window = 0
    if window <= 0:
        window = DEFAULT_TOTAL_CONTEXT_TOKENS
    if window <= MIN_TOTAL_CONTEXT_TOKENS:
        return max(1, window)
    reserve = int(window * OUTPUT_RESERVE_RATIO)
    reserve = min(max(reserve, OUTPUT_RESERVE_MIN_TOKENS), OUTPUT_RESERVE_MAX_TOKENS)
    return max(MIN_TOTAL_CONTEXT_TOKENS, window - reserve)


# ── 分组 ───────────────────────────────────────────────────────────────

def _group_token_estimate(messages):
    total = 0
    for message in messages:
        total += estimate_tokens({
            "role": message.get("role"),
            "content": message.get("content"),
            "tool_calls": message.get("tool_calls"),
            "tool_call_id": message.get("tool_call_id"),
            "name": message.get("name"),
        })
    return total


def group_messages(messages):
    """把历史切成「可以整块保留或整块丢弃」的组。

    切分点跟 99AI 的 ``groupAgentRuntimeMessages`` 一样：

    * ``system`` 单独一组，必留；
    * ``user`` 单独一组（一个用户轮）；
    * ``assistant(tool_calls)`` 与其后连续的 ``tool`` 消息合成一个
      原子组 —— 拆开会让模型看到「调了工具却没有结果」；
    * 其余消息单独一组。

    最新一个用户轮（及其之后的所有消息）标记为 ``newest_user_turn``，
    它是本轮正在处理的内容，默认不丢。
    """
    groups = []
    index = 0
    messages = messages or []
    while index < len(messages):
        message = messages[index]
        role = message.get("role")
        if role == "system":
            groups.append({"kind": "system", "messages": [message], "required": True})
            index += 1
            continue
        if role == "user":
            groups.append({"kind": "turn", "messages": [message], "required": False})
            index += 1
            continue
        if role == "assistant" and message.get("tool_calls"):
            sequence = [message]
            index += 1
            while index < len(messages) and messages[index].get("role") == "tool":
                sequence.append(messages[index])
                index += 1
            groups.append({
                "kind": "tool_sequence", "messages": sequence, "required": False})
            continue
        groups.append({"kind": "message", "messages": [message], "required": False})
        index += 1

    # 最新用户轮及其之后的内容属于「当前正在进行的这一轮」。
    for group_index in range(len(groups) - 1, -1, -1):
        if groups[group_index]["kind"] == "turn":
            for group in groups[group_index:]:
                group["newest_user_turn"] = True
            break

    for group in groups:
        group["estimated"] = _group_token_estimate(group["messages"])
    return groups


def project_messages(messages, max_tokens, require_newest_user_turn=True):
    """按预算裁剪历史。

    必留组（system + 最新用户轮）不动；其余组从**最旧**开始丢，
    直到装进预算 —— 与 99AI ``projectAgentRuntimeMessages`` 的
    「旧 → 新逐组丢弃」顺序一致，保留的是最近的对话。

    预算实在装不下时（必留组本身就超了）会进入**兜底阶段**：从最旧
    的组开始强制丢弃，连必留组也丢。

    没有这个兜底，``total`` 会一直大于 ``max_tokens``，函数照样返回
    一份超窗的历史 —— 上游随后报「上下文超限」，而压缩重试
    （``compact.py``）会拿着这份历史再压一次，于是死循环。
    宁可丢掉「最新用户轮」，也不能让请求带着超窗的历史出去。
    """
    max_tokens = max(1, int(max_tokens or 1))
    groups = group_messages(messages)
    for group in groups:
        if group["kind"] == "system":
            group["required"] = True
        elif require_newest_user_turn and group.get("newest_user_turn"):
            group["required"] = True

    kept = list(groups)
    total = sum(group["estimated"] for group in kept)
    for group in groups:
        if total <= max_tokens:
            break
        if group.get("required"):
            continue
        kept.remove(group)
        total -= group["estimated"]

    # 兜底：连必留组都装不下时，从最旧的组开始丢。
    #
    # system 消息永远留着（那是系统提示，删了模型就没有人设了）。
    if total > max_tokens:
        for group in list(kept):
            if total <= max_tokens:
                break
            if group["kind"] == "system":
                continue
            kept.remove(group)
            total -= group["estimated"]

    return [message for group in kept for message in group["messages"]]


# ── 序列修复 ───────────────────────────────────────────────────────────

def sanitize_tool_name(name):
    """把工具名清洗成上游能接受的形式。

    与 99AI 的 ``sanitizeToolName``（message-assembler.ts:198-202）同规则：
    只保留字母数字下划线连字符，首字符必须是字母或下划线，
    长度截到 128。
    """
    cleaned = re.sub(r"[^a-zA-Z0-9_-]", "_", name or "")
    if not cleaned or not re.match(r"^[a-zA-Z_]", cleaned):
        cleaned = "_" + cleaned
    return cleaned[:128]


def sanitize_tool_definitions(tools):
    """清洗工具定义里的名字，并给出「清洗名 → 原名」的映射。

    与 99AI 的 ``sanitizeToolDefinitions`` 同构。技能名可能带中文，
    清洗后模型调用的是清洗名，runner 侧靠返回的映射调回原名。
    """
    name_map = {}
    used = set()
    sanitized = []
    for tool in tools or []:
        function = tool.get("function") or {}
        original = function.get("name") or ""
        clean = sanitize_tool_name(original)
        if clean in used:
            suffix = 2
            while f"{clean}_{suffix}" in used:
                suffix += 1
            clean = f"{clean}_{suffix}"
        used.add(clean)
        name_map[clean] = original
        sanitized.append({**tool, "function": {**function, "name": clean}})
    return sanitized, name_map


def sanitize_message_sequence(messages):
    """修复工具调用与结果的配对关系。

    两个方向（移植自 99AI ``sanitizeMessageSequence``）：

    1. ``assistant(tool_calls)`` 后面缺某个 ``tool_call_id`` 的结果 →
       补一条占位（``INTERRUPTED_TOOL_RESULT``），否则上游会直接
       拒绝这次请求（OpenAI 对「tool_calls 没有对应 tool 消息」是 400）。
    2. 找不到对应 ``assistant(tool_calls)`` 的孤儿 ``tool`` 消息 →
       删掉，否则同样是协议错误。
    """
    messages = messages or []
    for index, message in enumerate(list(messages)):
        if message.get("role") != "assistant" or not message.get("tool_calls"):
            continue
        expected = [call.get("id") for call in message["tool_calls"] if call.get("id")]
        if not expected:
            continue
        found = set()
        insert_at = index + 1
        for next_index in range(index + 1, len(messages)):
            next_message = messages[next_index]
            if next_message.get("role") != "tool":
                break
            if next_message.get("tool_call_id"):
                found.add(next_message["tool_call_id"])
            insert_at = next_index + 1
        missing = [cid for cid in expected if cid not in found]
        if missing:
            messages[insert_at:insert_at] = [
                {"role": "tool", "tool_call_id": cid, "content": INTERRUPTED_TOOL_RESULT}
                for cid in missing
            ]

    allowed = set()
    for index, message in enumerate(messages):
        if message.get("role") != "assistant" or not message.get("tool_calls"):
            continue
        expected = {call.get("id") for call in message["tool_calls"] if call.get("id")}
        consumed = set()
        for next_index in range(index + 1, len(messages)):
            next_message = messages[next_index]
            if next_message.get("role") != "tool":
                break
            call_id = next_message.get("tool_call_id")
            if call_id and call_id in expected and call_id not in consumed:
                allowed.add(next_index)
                consumed.add(call_id)
    for index in range(len(messages) - 1, -1, -1):
        if messages[index].get("role") == "tool" and index not in allowed:
            del messages[index]
    return messages


def sanitize_api_message_names(messages):
    """清洗消息里的 ``name`` 字段与工具调用名。

    与 99AI 的 ``sanitizeApiMessageNames`` 同构：上游对 ``name`` 的
    字符集有要求，中文名会让整个请求被拒。
    """
    for message in messages or []:
        name = message.get("name")
        if name and not re.match(r"^[a-zA-Z0-9_-]+$", name):
            message["name"] = sanitize_tool_name(name)
        for call in message.get("tool_calls") or []:
            function = call.get("function") or {}
            call_name = function.get("name")
            if call_name and not re.match(r"^[a-zA-Z0-9_-]+$", call_name):
                function["name"] = sanitize_tool_name(call_name)
    return messages


def strip_internal(messages):
    """剥掉内部标记（``__checkpoint`` 等）。

    这些键只用于本地判断，**绝不能**发给上游 —— 上游会因未知字段
    报错。对齐 99AI ``modelRequestSize`` 剥掉 ``__agent_context`` 的做法。
    """
    cleaned = []
    for message in messages or []:
        cleaned.append({
            key: value for key, value in message.items()
            if not key.startswith("__")
        })
    return cleaned
