"""Provider 适配器层。

移植自 99AI 的 ``server/src/modules/modelGateway/`` 与
``server/src/packs/model-anthropic/``。

99AI 那边把「协议」抽象成 ``ModelProtocolDescriptor`` + 一个
``ModelStreamAdapter``，每家供应商一个适配器；Magpie 之前是把
OpenAI 与 Gemini 的请求体硬编码在 ``llm.py`` 的两个函数里 ——
加第三家（Claude）就意味着复制一遍流式解析、错误分类、工具转换。

这里抽出三个适配器，统一暴露：

* ``build_request(messages, tools, stream)`` —— 组请求体
* ``parse_stream_line(line, state)`` —— 解析一帧 SSE
* ``parse_complete(data)`` —— 解析整段响应
* ``normalize_finish_reason(value)`` —— 归一结束原因

协议差异全部封在适配器内部。``llm.py`` 只按 ``apiFormat`` 选适配器，
不再关心具体是哪家。
"""

from __future__ import annotations

import json


# ── 协议标识 ───────────────────────────────────────────────────────────

API_OPENAI = "openai"
API_GEMINI = "gemini"
API_ANTHROPIC = "anthropic"

# Anthropic Messages API 版本头。
ANTHROPIC_VERSION = "2023-06-01"


# ── 工具定义转换 ───────────────────────────────────────────────────────

def openai_tools(tools):
    """OpenAI 形状的工具定义（ Magpie 的 ``TOOL_DEFINITIONS`` 已是这个形状）。"""
    return tools or []


def anthropic_tools(tools):
    """OpenAI 形状 → Anthropic 形状。

    移植自 99AI ``anthropic-message.mapper.ts`` 的
    ``mapOpenAIChatToolsToAnthropicTools``：

    * ``function.name`` → ``name``
    * ``function.description`` → ``description``
    * ``function.parameters`` → ``input_schema``
    """
    mapped = []
    for tool in tools or []:
        function = tool.get("function") or {}
        if not function.get("name"):
            continue
        mapped.append({
            "name": function["name"],
            "description": function.get("description") or "",
            "input_schema": function.get("parameters")
            or {"type": "object", "properties": {}},
        })
    return mapped


def gemini_tools(tools):
    """OpenAI 形状 → Gemini 形状。"""
    declarations = []
    for tool in tools or []:
        function = tool.get("function") or {}
        if not function.get("name"):
            continue
        parameters = function.get("parameters") or {"type": "object", "properties": {}}
        declarations.append({
            "name": function["name"],
            "description": function.get("description") or "",
            "parameters": parameters,
        })
    return declarations


# ── 消息转换 ───────────────────────────────────────────────────────────

def _text_of(content):
    """把 content 压成纯文本。"""
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for part in content:
            if isinstance(part, dict) and part.get("type") == "text":
                parts.append(part.get("text") or "")
        return " ".join(parts)
    if content is None:
        return ""
    return str(content)


def _split_system(messages):
    """拆出 system 消息与非 system 消息。"""
    system = []
    rest = []
    for message in messages or []:
        if message.get("role") == "system":
            text = _text_of(message.get("content"))
            if text:
                system.append(text)
        else:
            rest.append(message)
    return system, rest


def anthropic_messages(messages):
    """OpenAI 形状 → Anthropic 形状的消息。

    移植自 99AI ``anthropic-message.mapper.ts`` 的
    ``mapGatewayMessagesToAnthropicMessages``。关键规则：

    * ``system`` 消息要单独提到顶层 ``system`` 字段；
    * ``tool`` 消息变成 ``user`` 消息里的 ``tool_result`` block；
    * **连续的多个 tool 结果合并进同一条 user 消息** ——
      Anthropic 要求一条 user 消息里可以放多个 tool_result，
      拆成多条会让它报「messages 交替 roles」；
    * ``assistant`` 的 ``tool_calls`` 变成 ``tool_use`` block；
    * 图片的 data URL 变成 ``image`` + base64 source。
    """
    system_texts, rest = _split_system(messages)

    mapped = []
    for message in rest:
        role = message.get("role")

        if role == "tool":
            block = {
                "type": "tool_result",
                "tool_use_id": message.get("tool_call_id") or "",
                "content": _text_of(message.get("content")),
            }
            previous = mapped[-1] if mapped else None
            if (previous is not None
                    and previous["role"] == "user"
                    and all(part.get("type") == "tool_result"
                            for part in previous["content"])):
                previous["content"].append(block)
            else:
                mapped.append({"role": "user", "content": [block]})
            continue

        content = []
        raw_content = message.get("content")
        if isinstance(raw_content, list):
            for part in raw_content:
                if not isinstance(part, dict):
                    continue
                kind = part.get("type")
                if kind == "text":
                    content.append({"type": "text", "text": part.get("text") or ""})
                elif kind == "image_url":
                    image = _anthropic_image(part.get("image_url") or {})
                    if image:
                        content.append(image)
        else:
            text = _text_of(raw_content)
            if text:
                content.append({"type": "text", "text": text})

        if role == "assistant":
            for call in message.get("tool_calls") or []:
                function = call.get("function") or {}
                arguments = function.get("arguments")
                if isinstance(arguments, str):
                    try:
                        arguments = json.loads(arguments) if arguments else {}
                    except ValueError:
                        arguments = {}
                if not isinstance(arguments, dict):
                    arguments = {}
                content.append({
                    "type": "tool_use",
                    "id": call.get("id") or "",
                    "name": function.get("name") or "",
                    "input": arguments,
                })

        if not content:
            continue
        mapped.append({"role": role, "content": content})

    system = "\n\n".join(system_texts) if system_texts else ""
    return system, mapped


def _anthropic_image(image_url):
    """OpenAI 的 ``image_url`` → Anthropic 的 ``image`` block。

    Anthropic 只收 base64 data URL —— 必须是
    ``data:image/png;base64,....`` 这种形态。
    """
    url = image_url.get("url") if isinstance(image_url, dict) else str(image_url or "")
    if not url.startswith("data:"):
        return None
    header, _, data = url.partition(",")
    if not data:
        return None
    media_type = header[5:].split(";")[0] or "image/png"
    return {
        "type": "image",
        "source": {"type": "base64", "media_type": media_type, "data": data},
    }


def gemini_contents(messages):
    """OpenAI 形状 → Gemini 形状。

    复用 ``llm.py`` 已有的 ``_convert_messages_to_gemini`` —— 那份实现
    处理了多模态与工具结果的转换，行为不变。
    """
    from .llm import _convert_messages_to_gemini
    return _convert_messages_to_gemini(messages)


# ── 结束原因归一 ───────────────────────────────────────────────────────

FINISH_REASON_MAP = {
    # OpenAI
    "stop": "stop",
    "length": "length",
    "tool_calls": "tool_calls",
    "function_call": "tool_calls",
    "content_filter": "stop",
    # Anthropic
    "end_turn": "stop",
    "max_tokens": "length",
    "stop_sequence": "stop",
    "tool_use": "tool_calls",
    "pause_turn": "stop",
    "refusal": "stop",
}


def normalize_finish_reason(value):
    """把各家的结束原因归一成一套。

    OpenAI 的 ``length`` 与 Anthropic 的 ``max_tokens`` 指的是同一件事
    —— 输出被截断了。``loop_detector.decide_after_turn`` 靠这个判断
    「回复可能没写完」。
    """
    raw = str(value or "").strip().lower()
    if not raw:
        return ""
    return FINISH_REASON_MAP.get(raw, raw)


# ── 适配器 ─────────────────────────────────────────────────────────────

class BaseAdapter:
    """Provider 适配器基类。

    子类实现 ``api_format``、``build_request``、``parse_stream_line``。
    """

    api_format = API_OPENAI

    def build_request(self, model, messages, tools=None, stream=False):
        raise NotImplementedError

    def parse_stream_line(self, data, state):
        """解析一帧 SSE。返回 ``(text_delta, reasoning_delta, tool_calls)``。"""
        raise NotImplementedError

    def parse_complete(self, data):
        """解析整段响应。返回 ``{"text", "tool_calls", "finish_reason", "usage"}``。"""
        raise NotImplementedError

    def auth_headers(self, provider):
        """认证头。默认走 task_queue 的统一规则。"""
        from .. import task_queue
        _headers, _query = task_queue._auth_headers(provider)
        return _headers

    def build_url(self, provider, model, stream=False):
        raise NotImplementedError


class OpenAIAdapter(BaseAdapter):
    """OpenAI Chat Completions 及各家兼容接口。

    覆盖 DeepSeek / Qwen / Ollama / 各类中转网关。
    """

    api_format = API_OPENAI

    def build_url(self, provider, model, stream=False):
        from .. import task_queue
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        return task_queue.build_api_url(base_url, "/chat/completions")

    def build_request(self, model, messages, tools=None, stream=False):
        payload = {"model": model, "messages": messages, "stream": stream}
        if tools:
            payload["tools"] = [{"type": "function", "function": t["function"]}
                                for t in tools]
            payload["tool_choice"] = "auto"
        return payload

    def parse_stream_line(self, data, state):
        from . import streaming
        text_parts = state.setdefault("_text_parts", [])
        tool_acc = state.setdefault("_tool_acc", {})
        streaming._handle_openai_chunk(
            data, text_parts, tool_acc, None, state)
        return "", "", None

    def parse_complete(self, data):
        from .llm import _extract_openai_message
        parsed = _extract_openai_message(data)
        choices = (data or {}).get("choices")
        finish_reason = ""
        if isinstance(choices, list) and choices:
            finish_reason = normalize_finish_reason(
                (choices[0] or {}).get("finish_reason"))
        usage = (data or {}).get("usage")
        return {
            "text": parsed["text"],
            "tool_calls": parsed["tool_calls"],
            "finish_reason": finish_reason,
            "usage": usage if isinstance(usage, dict) else None,
        }


class GeminiAdapter(BaseAdapter):
    """Google Gemini ``generateContent`` / ``streamGenerateContent``。"""

    api_format = API_GEMINI

    def build_url(self, provider, model, stream=False):
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        if stream:
            return f"{base_url}/models/{model}:streamGenerateContent?alt=sse"
        return f"{base_url}/models/{model}:generateContent"

    def auth_headers(self, provider):
        headers = super().auth_headers(provider)
        api_key = (provider.get("apiKey") or "").strip()
        if api_key:
            headers["x-goog-api-key"] = api_key
        return headers

    def build_request(self, model, messages, tools=None, stream=False):
        system_parts, contents = gemini_contents(messages)
        payload = {"contents": contents}
        if system_parts:
            payload["systemInstruction"] = {"parts": system_parts}
        if tools:
            payload["tools"] = [{"functionDeclarations": gemini_tools(tools)}]
        return payload

    def parse_stream_line(self, data, state):
        from . import streaming
        text_parts = state.setdefault("_text_parts", [])
        tool_acc = state.setdefault("_tool_acc", {})
        streaming._handle_gemini_chunk(
            data, text_parts, tool_acc, None, state)
        return "", "", None

    def parse_complete(self, data):
        from .llm import _extract_gemini_message
        parsed = _extract_gemini_message(data)
        candidates = (data or {}).get("candidates")
        finish_reason = ""
        if isinstance(candidates, list) and candidates:
            finish_reason = normalize_finish_reason(
                (candidates[0] or {}).get("finishReason"))
        usage = (data or {}).get("usageMetadata")
        return {
            "text": parsed["text"],
            "tool_calls": parsed["tool_calls"],
            "finish_reason": finish_reason,
            "usage": usage if isinstance(usage, dict) else None,
        }


class AnthropicAdapter(BaseAdapter):
    """Anthropic Claude Messages API。

    移植自 99AI ``server/src/packs/model-anthropic/
    anthropic-messages.adapter.ts``。

    与前两家的差异：

    * 认证头是 ``x-api-key`` + ``anthropic-version``，不是 Bearer；
    * ``system`` 消息单独放顶层，不进 ``messages``；
    * 工具调用走 ``tool_use`` block，工具结果走 ``tool_result`` block；
    * 流式是事件序列（``content_block_delta`` 等），不是 choices/delta。
    """

    api_format = API_ANTHROPIC

    def build_url(self, provider, model, stream=False):
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        if base_url.endswith("/v1"):
            return f"{base_url}/messages"
        return f"{base_url}/v1/messages"

    def auth_headers(self, provider):
        headers = {"content-type": "application/json"}
        api_key = (provider.get("apiKey") or "").strip()
        if api_key:
            headers["x-api-key"] = api_key
        headers["anthropic-version"] = ANTHROPIC_VERSION
        return headers

    def build_request(self, model, messages, tools=None, stream=False):
        system, mapped = anthropic_messages(messages)
        payload = {
            "model": model,
            "messages": mapped,
            # Anthropic 的 max_tokens 是必填的。默认给一个够用的值。
            "max_tokens": 4096,
            "stream": stream,
        }
        if system:
            payload["system"] = system
        mapped_tools = anthropic_tools(tools)
        if mapped_tools:
            payload["tools"] = mapped_tools
        return payload

    def parse_stream_line(self, data, state):
        """解析一帧 Anthropic SSE 事件。

        事件类型（对齐 99AI 的 ``mapContentBlockDelta``）：

        * ``content_block_start`` —— ``tool_use`` block 的开始，记下
          工具 id 与名字；
        * ``content_block_delta`` —— 三种 delta：
          ``text_delta``（正文）、``input_json_delta``（工具参数）、
          ``thinking_delta``（思维链）；
        * ``message_delta`` —— 结束原因与用量；
        * ``message_stop`` —— 流结束。
        """
        event_type = data.get("type") or ""

        if event_type == "content_block_start":
            block = data.get("content_block") or {}
            if block.get("type") == "tool_use":
                index = data.get("index", 0)
                tool_acc = state.setdefault("_tool_acc", {})
                entry = tool_acc.setdefault(index, {"id": "", "name": "", "arguments": ""})
                if block.get("id"):
                    entry["id"] = block["id"]
                if block.get("name"):
                    entry["name"] = block["name"]
            return "", "", None

        if event_type == "content_block_delta":
            delta = data.get("delta") or {}
            index = data.get("index", 0)
            delta_type = delta.get("type")
            if delta_type == "text_delta":
                return delta.get("text") or "", "", None
            if delta_type == "thinking_delta":
                return "", delta.get("thinking") or "", None
            if delta_type == "input_json_delta":
                tool_acc = state.setdefault("_tool_acc", {})
                entry = tool_acc.setdefault(index, {"id": "", "name": "", "arguments": ""})
                entry["arguments"] += delta.get("partial_json") or ""
                return "", "", None
            return "", "", None

        if event_type == "message_delta":
            reason = (data.get("delta") or {}).get("stop_reason")
            if reason:
                state["finish_reason"] = normalize_finish_reason(reason)
            usage = data.get("usage")
            if isinstance(usage, dict):
                state["usage"] = _merge_anthropic_usage(
                    state.get("usage"), usage)
            return "", "", None

        if event_type == "message_start":
            usage = (data.get("message") or {}).get("usage")
            if isinstance(usage, dict):
                state["usage"] = _merge_anthropic_usage(
                    state.get("usage"), usage)
            return "", "", None

        if event_type == "error":
            error = data.get("error") or data
            message = error.get("message") if isinstance(error, dict) else str(error)
            code = error.get("type") if isinstance(error, dict) else ""
            from .llm import classify_provider_error
            kind, retryable, hint = classify_provider_error(
                status=error.get("status") if isinstance(error, dict) else None,
                code=code, message=message)
            from .streaming import StreamError
            raise StreamError(f"{hint}（{message or ''}）", kind=kind,
                              retryable=retryable)

        return "", "", None

    def parse_complete(self, data):
        """解析 Anthropic 的整段响应。"""
        blocks = data.get("content") or []
        text_parts = []
        tool_calls = []
        for block in blocks:
            if not isinstance(block, dict):
                continue
            kind = block.get("type")
            if kind == "text":
                text_parts.append(block.get("text") or "")
            elif kind == "tool_use":
                tool_calls.append({
                    "id": block.get("id") or "",
                    "name": block.get("name") or "",
                    "arguments": block.get("input")
                    if isinstance(block.get("input"), dict) else {},
                })
        usage = data.get("usage")
        return {
            "text": "".join(text_parts),
            "tool_calls": tool_calls,
            "finish_reason": normalize_finish_reason(data.get("stop_reason")),
            "usage": usage if isinstance(usage, dict) else None,
        }


def _merge_anthropic_usage(existing, incoming):
    """合并 Anthropic 分片带来的 usage。

    Anthropic 把用量拆在 ``message_start`` 与 ``message_delta`` 两处，
    两边都是**累计值** —— 取大的那个，不是相加。
    """
    merged = dict(existing or {})
    for key in ("input_tokens", "output_tokens"):
        if key in incoming:
            try:
                value = int(incoming.get(key) or 0)
            except (TypeError, ValueError):
                continue
            merged[key] = max(int(merged.get(key) or 0), value)
    merged["total_tokens"] = (int(merged.get("input_tokens") or 0)
                              + int(merged.get("output_tokens") or 0))
    return merged


# ── 注册表 ─────────────────────────────────────────────────────────────

_ADAPTERS = {
    API_OPENAI: OpenAIAdapter(),
    API_GEMINI: GeminiAdapter(),
    API_ANTHROPIC: AnthropicAdapter(),
}


def get_adapter(api_format):
    """按 ``apiFormat`` 取适配器。未知格式退回 OpenAI（兼容网关最多）。"""
    return _ADAPTERS.get((api_format or "").strip().lower(), _ADAPTERS[API_OPENAI])


def supported_formats():
    """已支持的协议名（给设置页用）。"""
    return list(_ADAPTERS.keys())
