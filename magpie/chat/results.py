"""工具结果的三层投影。

参考 99AI 的 ``server/src/modules/chatLog/tool-result-payload/types.ts:160``
（``LayeredToolResult``）与 ``frontend.ts:627-652``。

同一份工具结果分三个视角投影：

* ``model``    给模型看的（精简、纯文本、省 token）
* ``display``  给前端看的（结构化摘要 + 成果文件清单）
* ``internal`` 后端自己留的（完整原始输出）

Magpie 现在的 ``tools.py`` 是一刀切的纯文本：模型和前端拿到的是同一
份字符串。这个模块把三种视角分开。
"""

from __future__ import annotations

import json

from . import events


# 回灌给模型的工具结果长度上限。对齐 99AI
# ``sanitizeOperationLedgerText(value, 12000)``。
MODEL_CONTENT_MAX_CHARS = 12000


class ToolResult:
    """一次工具调用的结果。

    ``status`` 取 ``success`` / ``error``；``assets`` 是成果文件清单，
    形状对齐 99AI 的 ``ToolAssetEventData``（agent-events.ts:49-56）。
    """

    def __init__(self, status="success", model_text="", display=None,
                 assets=None, internal=None, error=None, control=None,
                 ui_action=None):
        self.status = status
        self.model_text = model_text or ""
        self.display = display or {}
        self.assets = assets or []
        self.internal = internal or {}
        self.error = error
        # 控制信号 —— 对齐 99AI ``conversation-tool.provider.ts:258`` 的
        # ``control: { terminate: true }``。
        #
        # * ``terminate`` —— 本轮到此为止，不再调模型
        # * ``handoff`` / ``queueNextTurn`` —— 交回控制权给用户
        #
        # **控制信号绝不能给模型看** —— 它是后端与轮次编排器之间的
        # 内部约定，不是工具输出的一部分。
        self.control = control or {}
        # UI 指令 —— 「请前端替我做一件事」。
        #
        # 与 ``control`` 的区别：``control`` 是给**轮次编排器**看的
        # （要不要停、要不要交回控制权），``ui_action`` 是给**浏览器**
        # 看的（把这段提示词填进 AI 输入栏）。
        #
        # 形状：``{"type": "composer.prefill", "payload": {...}}``。
        #
        # 它也不给模型看 —— 模型只需要知道「指令已经发出」，
        # 由 ``to_model_message`` 里的提示文案转达。
        self.ui_action = ui_action or {}

    # ── model 视角 ────────────────────────────────────────────────

    def to_model_message(self):
        """给模型的回灌内容。

        99AI 在 ``agent-tool-executor.adapter.ts:598-602`` 把工具结果
        以 ``{role:'tool', tool_call_id, content}`` 回灌。这里返回
        等价的纯文本。

        超长时截断 —— 对齐 99AI ``sanitizeOperationLedgerText(value,
        12000)``。一个工具吐出 10 万字的话，下一轮的上下文就被它
        一个人吃光了。
        """
        if self.status == "error" and self.error:
            return f"工具执行失败：{self.error}"
        text = self.model_text or ""
        if len(text) > MODEL_CONTENT_MAX_CHARS:
            text = (text[:MODEL_CONTENT_MAX_CHARS]
                    + f"\n…（内容过长，已截断，共 {len(self.model_text)} 字）")
        return text

    # ── display 视角 ──────────────────────────────────────────────

    def to_display_payload(self):
        """给前端的载荷。

        ``assets`` 是成果文件清单 —— 前端据此在对话里直接渲染图片。
        """
        payload = dict(self.display)
        payload["status"] = self.status
        if self.assets:
            payload["assets"] = self.assets
        if self.error:
            payload["error"] = {"message": self.error}
        if self.ui_action:
            # The nested payload is copied too -- the UI action is handed
            # to the browser as-is, and a shared dict would let one side
            # mutate the other's data.
            action = dict(self.ui_action)
            if isinstance(action.get("payload"), dict):
                action["payload"] = dict(action["payload"])
            payload["uiAction"] = action
        return payload

    # ── 序列化 ────────────────────────────────────────────────────

    def to_trace(self, call_id="", name="", arguments=None, display_name="",
                 duration_ms=0):
        """落库的轨迹条目。

        存进 ``chat_messages.tool_calls_json``，回放时还原成 OpenAI 的
        ``assistant(tool_calls)`` + ``tool`` 消息对。

        同时带上前端要的展示字段（``displayName`` / ``outputSummary`` /
        ``durationMs``）—— 刷新页面后时间线要还能显示工具名和摘要，
        不能只靠实时事件。
        """
        display = dict(self.display or {})
        return {
            "id": call_id or "",
            "name": name or "",
            "arguments": arguments or {},
            "result": self.model_text,
            "assets": self.assets,
            "status": self.status,
            "display": display,
            "displayName": display_name or display.get("title") or name or "",
            "inputSummary": summarize_arguments(arguments),
            "outputSummary": display.get("summary") or "",
            "durationMs": duration_ms or 0,
            "error": self.error or "",
            # 控制信号也进轨迹 —— 回放时能看出「这一轮为什么停了」。
            "control": dict(self.control or {}),
            # UI 指令也进轨迹 —— 刷新页面后，助手消息里的「填入输入栏」
            # 按钮仍然知道该往输入栏里填什么。
            "uiAction": dict(self.ui_action or {}),
        }

    def __repr__(self):  # pragma: no cover - 调试用
        return f"<ToolResult {self.status} model={len(self.model_text)}字 assets={len(self.assets)}>"


def summarize_arguments(arguments, limit=40):
    """把工具参数压成一行摘要，给前端的时间线用。

    参数可能很长（关键词、路径、备注），全量塞进摘要会让时间线没法看。
    """
    if not arguments or not isinstance(arguments, dict):
        return ""
    parts = []
    for key, value in arguments.items():
        if value is None or value == "":
            continue
        text = str(value)
        if len(text) > limit:
            text = text[:limit] + "…"
        parts.append(f"{key}={text}")
    return " ".join(parts)


def _first_line(text, limit=80):
    """取纯文本结果的第一行，截断成一行摘要。

    只读工具的输出第一行就是结论（「找到 12 张图片：」「图库共 340 张
    图片…」），整段塞进时间线会没法看。
    """
    summary = ""
    for line in (text or "").splitlines():
        if line.strip():
            summary = line.strip()
            break
    if not summary:
        return ""
    if len(summary) > limit:
        summary = summary[:limit] + "…"
    return summary


def from_text(text, status="success", display=None, assets=None, title=""):
    """从一个纯文本结果构造 ``ToolResult``。

    现有只读工具的返回值是纯字符串 —— 它们不需要改写逻辑，只要在
    ``tools.run_tool`` 里用这个函数包一层就有了三层投影。
    """
    payload = dict(display or {})
    if title and not payload.get("title"):
        payload["title"] = title
    if not payload.get("summary"):
        payload["summary"] = _first_line(text or "")
    return ToolResult(
        status=status,
        model_text=text or "",
        display=payload,
        assets=assets or [],
    )


def error_result(message, display=None, control=None, ui_action=None):
    """构造一个失败结果。"""
    return ToolResult(
        status="error",
        model_text=f"工具执行失败：{message}",
        display=display or {},
        error=message,
        control=control or {},
        ui_action=ui_action or {},
    )


def dump_trace(trace):
    """把工具调用轨迹序列化成可存储的 JSON 字符串。"""
    return json.dumps(trace or [], ensure_ascii=False)


def make_library_asset(db, image_id, role=events.ROLE_FINAL, meta=None):
    """把图库里的一张图包装成成果文件条目。

    前端拿到 ``url`` 就能直接渲染缩略图，点击可回图库定位。
    """
    try:
        image = db.get_image(image_id)
    except Exception:
        return None
    if not image:
        return None
    fmt = (image.get("format") or "png").lower()
    if fmt == "jpg":
        fmt = "jpeg"
    return events.make_asset(
        file_id=image_id,
        role=role,
        display_name=image.get("filename") or "",
        mime_type=f"image/{fmt}",
        size=image.get("file_size") or 0,
        url=f"/api/thumb/{image_id}",
        meta=meta,
    )
