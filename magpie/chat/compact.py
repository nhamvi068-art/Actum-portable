"""上下文溢出时的摘要压缩。

移植自 99AI 的 ``server/src/modules/agent/context/
context-checkpoint-coordinator.ts`` —— 那是「把旧历史压成检查点」的
实现。99AI 那边还有租约、并发写入、检查点链等一整套机制，
Magpie 是单机单会话，砍成下面这个形态：

* 检查点是**一条 system 消息**，内容是旧历史的摘要；
* 它插在**首个非 system 消息之前** —— 这样它既能被模型当成
  「更早的对话背景」，又不会插到当前用户请求的前面把它挡掉；
* 压缩只做一次（对齐 99AI 的 ``overflowRecoveryUsed`` 单次限制）——
  压完还超窗说明问题不在历史长度上，再压也是白烧 token。

摘要本身要调一次模型（走普通的一次性请求，不走流式）。
"""

from __future__ import annotations


# 摘要正文的目标长度。摘要太长等于没压缩，太短会丢关键事实。
SUMMARY_TARGET_CHARS = 4000

# 参与摘要的消息条数上限（从最旧的一端取）。
SUMMARY_MAX_MESSAGES = 60


SUMMARY_SYSTEM_PROMPT = (
    "你是对话历史摘要器。把给定的对话压缩成一份事实性摘要，"
    "保留：用户的原始需求、已经确定的事实与结论、已完成的操作、"
    "尚未完成的事项。不要回答问题，不要加评论，不要用第一人称。"
)


def _message_text(message):
    """把一条消息压成一行可读文本。"""
    content = message.get("content")
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and part.get("type") == "text":
                parts.append(part.get("text") or "")
            elif isinstance(part, dict) and part.get("type") == "image_file":
                parts.append("[图片]")
        content = " ".join(parts)
    elif not isinstance(content, str):
        content = "" if content is None else str(content)

    tool_names = []
    for call in message.get("tool_calls") or []:
        function = call.get("function") or {}
        tool_names.append(function.get("name") or "")
    suffix = f" [调用工具:{','.join(tool_names)}]" if tool_names else ""
    text = f"{message.get('role', '')}: {content}{suffix}".strip()
    return text


def build_summary_prompt(messages):
    """构造摘要请求的消息列表。"""
    lines = []
    for message in (messages or [])[-SUMMARY_MAX_MESSAGES:]:
        text = _message_text(message)
        if text:
            lines.append(text)
    history = "\n".join(lines)
    return [
        {"role": "system", "content": SUMMARY_SYSTEM_PROMPT},
        {
            "role": "user",
            "content": (
                f"把以下对话压缩成不超过 {SUMMARY_TARGET_CHARS} 字的摘要，"
                "只写事实与结论：\n\n" + history
            ),
        },
    ]


def summarize_history(db, messages, model_value=None):
    """给一段历史生成摘要。

    失败时返回 ``None`` —— 调用方据此放弃压缩（原样把错误抛给上层，
    让用户看到「上下文超限」而不是一句莫名其妙的摘要失败）。
    """
    if not messages:
        return None
    try:
        from . import llm
        prompt = build_summary_prompt(messages)
        text, _trace, _model, _provider = llm.chat(
            db, prompt, model_value=model_value)
    except Exception:
        return None
    summary = (text or "").strip()
    if not summary:
        return None
    if len(summary) > SUMMARY_TARGET_CHARS * 2:
        summary = summary[:SUMMARY_TARGET_CHARS * 2] + "…"
    return summary


def insert_checkpoint(messages, summary_text):
    """把摘要作为一条 system 检查点插进历史。

    插在首个非 system 消息之前。已有的检查点会被替换掉 —— 重复压缩
    时不该堆叠多条摘要。

    注意：这里用 ``__checkpoint`` 标记内部检查点，是为了**下一次**压缩
    时能认出它并替换掉。标记本身绝不能发给上游 —— 上游看到未知字段
    会直接拒掉这次请求。所以 :func:`compact_messages` 在返回前会用
    ``context.strip_internal`` 把内部键剥掉。
    """
    out = [message for message in (messages or [])
           if not message.get("__checkpoint")]
    index = next(
        (i for i, message in enumerate(out) if message.get("role") != "system"),
        len(out))
    out.insert(index, {
        "role": "system",
        "content": f"[历史摘要]\n{summary_text}",
        "__checkpoint": True,
    })
    return out


def compact_messages(db, messages, model_value=None, keep_tail=8):
    """压缩旧历史，返回新的消息列表。

    ``keep_tail`` 是**不参与压缩**的末尾消息条数 —— 最近的几轮对话
    要原样保留，模型需要精确的上下文（上一轮用户说了什么、
    上一次工具调用的参数是什么）。只压更早的部分。

    摘要生成失败时返回 ``None``（调用方放弃压缩）。

    返回前会剥掉内部键（``__checkpoint`` 之类）。检查点消息要带这个
    标记才能在下次压缩时被认出来，但上游不认这个字段 —— 带着它发
    过去，整个请求会被拒。
    """
    messages = list(messages or [])
    if len(messages) <= keep_tail:
        return None
    older = messages[:-keep_tail] if keep_tail else messages
    summary = summarize_history(db, older, model_value=model_value)
    if not summary:
        return None
    from . import context as ctx
    return ctx.strip_internal(insert_checkpoint(messages, summary))
