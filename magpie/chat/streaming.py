"""流式 LLM 调用层。

参考 99AI 的两条链路：

* ``server/src/modules/modelGateway/model-gateway.service.ts`` —— 模型网关
  负责拉流，屏蔽各供应商协议差异；
* ``server/src/modules/agent/core/agent-runtime-platform.adapter.ts:293``
  的 ``for await rawEvent`` —— 上游的原始分片先归一成内部事件，再由上层
  投影成前端事件。

Magpie 现有的非流式实现在 ``chat/llm.py``（``call_openai`` /
``call_gemini``）。本模块只补上流式的那一半，并把两者的公共部分
（认证头、URL 拼装）复用 ``task_queue`` 里已有的实现，避免两套逻辑漂移。
"""

from __future__ import annotations

import json
import threading

try:  # httpx 是可选依赖，队列层已经这么处理
    import httpx
except ImportError:  # pragma: no cover
    httpx = None

from .. import task_queue
from .. import image_http


class StreamError(Exception):
    """流式调用过程中的可预期失败。

    ``kind`` / ``retryable`` 与 ``llm.ChatError`` 同义 —— 流式路径的
    错误最终会被转成 ``ChatError`` 抛给 runner，分类信息要一路带过去，
    否则前端分不清「上游满了」和「Key 错了」。

    ``request_outcome`` 区分「上游明确拒绝」与「已经开始返回之后断了」
    —— 后者不能重试（会重复扣费）。
    """

    def __init__(self, message, kind="upstream", status=None, retryable=False,
                 retry_after_ms=None, request_outcome="rejected"):
        super().__init__(message)
        self.message = message
        self.kind = kind
        self.status = status
        self.retryable = retryable
        self.retry_after_ms = retry_after_ms
        self.request_outcome = request_outcome


# 单次请求超时（秒）。与 ``chat/llm.py`` 的 CHAT_REQUEST_TIMEOUT 一致。
STREAM_TIMEOUT = 120.0

# 上游声明「不支持流式」时的降级提示（前端据此显示「一次性返回」）。
STREAM_UNSUPPORTED_HINT = "上游不支持流式，已一次性返回"

# 每个线程一份的流式状态。
#
# 之前这里是模块级全局变量 —— 两个会话同时跑的时候，A 会话会读到
# B 会话刚写进去的 finish_reason。于是 A 误以为自己的输出被截断，
# token 用量也记成了 B 的。
#
# 每一轮对话都跑在自己的线程里（``routes.py`` 的
# ``_run_turn_background``），所以用 ``threading.local`` 就能把状态
# 隔开 —— 不必改 ``stream_chat`` 的返回值契约，那个形状是既有接口。
_STATE = threading.local()


def _state_value(name, default=None):
    """读当前线程的流式状态。"""
    return getattr(_STATE, name, default)


def set_context_window(tokens):
    """设置当前模型的上下文窗口（token 数），供静默截断判断使用。"""
    try:
        _STATE.context_window = max(0, int(tokens or 0))
    except (TypeError, ValueError):
        _STATE.context_window = 0


def last_finish_reason():
    """最近一次流式调用报告的结束原因。"""
    return _state_value("finish_reason", "") or ""


def _require_httpx():
    if httpx is None:
        raise StreamError("缺少 httpx 依赖，无法流式调用模型")


def _auth_and_url(provider, path):
    """按 ``chat/llm.py`` 的同一套规则拼 URL 与认证头。

    ``task_queue.build_api_url`` 会补 ``/v1`` 段，
    ``task_queue._auth_headers`` 处理 bearer / header / query 三种认证。
    """
    base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
    url = task_queue.build_api_url(base_url, path)
    headers, query_extra = task_queue._auth_headers(provider)
    return url, headers, query_extra


def _params_for(query_extra):
    if not query_extra:
        return None
    return {query_extra[0]: query_extra[1]}


def _estimate_request_tokens(messages):
    """估算这次请求送出去的消息占多少 token。

    与 99AI ``estimateProviderInputTokens`` 同策略：JSON 序列化后按
    4 字符/token 算。用于静默截断识别时判断「输入是否接近窗口」。
    """
    try:
        return max(1, len(json.dumps(messages or [], ensure_ascii=False,
                                     default=str)) // 4)
    except (TypeError, ValueError):
        return 0


def _handle_openai_chunk(data, text_parts, tool_acc, on_event, state=None):
    """处理一帧 OpenAI SSE 分片。

    三个来源：正文增量、思维链增量、函数调用分片。

    函数调用需要按 ``index`` 聚合 —— OpenAI 会把一个函数调用的
    name/arguments 拆到多个 delta 里，分片到达顺序也可能交错，
    不按 index 拼回去就会得到半个函数名或截断的 JSON 参数。

    ``state`` 是一个可变字典，用来把 ``finish_reason`` 与 token 用量
    带回调用方（对齐 99AI adapter 的 ``finishReason`` 与 ``usage``）。
    """
    choices = (data or {}).get("choices")
    usage = (data or {}).get("usage")
    if state is not None and isinstance(usage, dict):
        state["usage"] = _normalize_openai_usage(usage)
    if not isinstance(choices, list) or not choices:
        return
    delta = (choices[0] or {}).get("delta") or {}
    finish_reason = (choices[0] or {}).get("finish_reason")
    if finish_reason and state is not None:
        state["finish_reason"] = finish_reason

    reasoning = delta.get("reasoning_content") or delta.get("reasoning")
    if reasoning and on_event:
        on_event("reasoning.delta", {"delta": reasoning})

    content = delta.get("content")
    if content:
        text_parts.append(content)
        if on_event:
            on_event("message.delta", {"delta": content})

    for call in delta.get("tool_calls") or []:
        if not isinstance(call, dict):
            continue
        index = call.get("index", 0)
        entry = tool_acc.setdefault(index, {"id": "", "name": "", "arguments": ""})
        if call.get("id"):
            entry["id"] = call["id"]
        function = call.get("function") or {}
        if function.get("name"):
            entry["name"] = function["name"]
        if function.get("arguments"):
            entry["arguments"] += function["arguments"]


def _normalize_openai_usage(usage):
    """把 OpenAI 的 usage 归一成 ``{input, output, total}``。"""
    input_tokens = int(usage.get("prompt_tokens") or 0)
    output_tokens = int(usage.get("completion_tokens") or 0)
    total = int(usage.get("total_tokens") or (input_tokens + output_tokens))
    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "total_tokens": total,
    }


def _normalize_gemini_usage(usage_metadata):
    """把 Gemini 的 ``usageMetadata`` 归一成 ``{input, output, total}``。"""
    if not isinstance(usage_metadata, dict):
        return None
    input_tokens = int(usage_metadata.get("promptTokenCount") or 0)
    output_tokens = int(usage_metadata.get("candidatesTokenCount") or 0)
    total = int(usage_metadata.get("totalTokenCount") or (input_tokens + output_tokens))
    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "total_tokens": total,
    }


def _record_finish_state(state, text_parts, estimated_input_tokens=0,
                         context_window_tokens=None):
    """记录本次调用的 ``finish_reason`` 与 token 用量。

    同时做**静默截断识别**（移植自 99AI
    ``provider-error-classifier.ts`` 的 ``classifySilentProviderCompletion``）：

    上游偶尔不报错，但直接以「输出达到上限」结束 —— 一字未出。
    如果输入本来就接近窗口上限，那这不是「模型不想说」而是
    「上下文装不下」，必须当成 ``context_overflow`` 去压缩重试，
    否则用户只会看到一句空白的回答。

    判定条件（与 99AI 一致）：没有输出 + finish_reason 属「输出上限」
    系 + 输入接近窗口（>= 90%）。
    """
    finish_reason = str(state.get("finish_reason") or "")
    _STATE.finish_reason = finish_reason
    state["finish_reason"] = finish_reason
    _STATE.usage = dict(state.get("usage") or {})
    _STATE.silent_overflow = False

    if not text_parts and finish_reason:
        lowered = finish_reason.lower()
        length_stop = lowered in (
            "length", "max_tokens", "max_output_tokens", "token_limit")
        if context_window_tokens is None:
            context_window_tokens = _state_value("context_window", 0)
        window = max(0, int(context_window_tokens or 0))
        observed = int((state.get("usage") or {}).get("input_tokens") or 0)
        estimated = max(observed, int(estimated_input_tokens or 0))
        near_full = window > 0 and estimated >= window * 0.9
        if length_stop and near_full:
            state["silent_overflow"] = True
            _STATE.silent_overflow = True
    return state


def _collect_tool_calls(tool_acc):
    """把累积的分片拼成完整的工具调用列表。

    参数 JSON 解析不出来时**不抛异常**，而是标记
    ``parseError=True`` 并把原始串留在 ``rawArguments`` 里。

    移植自 99AI ``agent-tool-executor.adapter.ts:157-180``：参数被
    截断的 tool_call 不该把整轮对话炸掉 —— 它应该被当成一个失败
    的工具调用回灌给模型（"参数解析失败，可能因输出长度限制被
    截断"），让模型知道发生了什么。

    之前这里直接把参数丢成 ``{}`` —— 模型收到一个空参数的调用，
    工具执行时才发现参数不对，报错信息还指向工具而不是真正的原因。
    """
    calls = []
    for index in sorted(tool_acc.keys()):
        entry = tool_acc[index]
        if not entry.get("name"):
            continue
        raw_args = entry.get("arguments") or ""
        parse_error = False
        if entry.get("raw"):
            # Gemini 直接给的是已解析的 dict，不需要再 json.loads。
            args = raw_args
        else:
            try:
                args = json.loads(raw_args) if raw_args else {}
            except ValueError:
                args = {}
                parse_error = True
        if not isinstance(args, dict):
            args = {}
            parse_error = True
        call = {
            "id": entry.get("id") or "",
            "name": entry["name"],
            "arguments": args,
        }
        if parse_error:
            call["parseError"] = True
            call["rawArguments"] = raw_args[:400]
        calls.append(call)
    return calls


def stream_openai(provider, model, messages, tools=None, on_event=None):
    """Stream an OpenAI-compatible chat/completions call.

    Returns ``(text, tool_calls)``.
    """
    _require_httpx()
    url, headers, query_extra = _auth_and_url(provider, "/chat/completions")

    payload = {"model": model, "messages": messages, "stream": True}
    if tools:
        payload["tools"] = [{"type": "function", "function": t["function"]}
                            for t in tools]
        payload["tool_choice"] = "auto"

    text_parts = []
    tool_acc = {}
    state = {}
    try:
        # The stream follows the channel's proxy mode — the streaming
        # call has to reach the same upstream as the non-streaming one.
        with image_http.build_client(
                provider, timeout=STREAM_TIMEOUT, base_url=url) as client:
            with client.stream(
                "POST", url, headers=headers,
                params=_params_for(query_extra), json=payload,
            ) as response:
                if response.status_code >= 400:
                    detail = response.read()[:400]
                    # 分类在 llm 模块里（那边才有 ChatError 的常量）——
                    # 这里延迟导入，避免模块级的循环引用。
                    from .llm import (classify_http_error, _error_detail_text,
                                      parse_retry_after_ms)
                    kind, retryable, hint = classify_http_error(
                        response.status_code, detail)
                    message = _error_detail_text(detail) or detail
                    retry_after_ms = parse_retry_after_ms(
                        response.headers.get("retry-after"))
                    raise StreamError(
                        f"{hint}（{message}）",
                        kind=kind, status=response.status_code,
                        retryable=retryable, retry_after_ms=retry_after_ms)
                for line in response.iter_lines():
                    if not line:
                        continue
                    line = line.strip()
                    if not line.startswith("data:"):
                        continue
                    chunk = line[5:].strip()
                    if not chunk or chunk == "[DONE]":
                        continue
                    try:
                        data = json.loads(chunk)
                    except ValueError:
                        continue
                    _handle_openai_chunk(data, text_parts, tool_acc, on_event, state)
    except StreamError:
        raise
    except Exception as exc:
        raise StreamError(f"流式请求失败：{exc}")

    _record_finish_state(state, text_parts, _estimate_request_tokens(messages))
    return "".join(text_parts), _collect_tool_calls(tool_acc)


# ── Gemini 协议 ────────────────────────────────────────────────────────

def _handle_gemini_chunk(data, text_parts, tool_acc, on_event, state=None):
    """处理一帧 Gemini 流式分片。

    Gemini 的流式端点返回的是 JSON 数组（``[ {...}, {...} ]``），每一项
    是一个 ``candidates`` 分片。这里兼容两种形态：单个 dict 与 list。
    """
    chunks = data if isinstance(data, list) else [data]
    for chunk in chunks:
        if not isinstance(chunk, dict):
            continue
        if state is not None:
            usage = _normalize_gemini_usage(chunk.get("usageMetadata"))
            if usage:
                state["usage"] = usage
        candidates = chunk.get("candidates")
        if not isinstance(candidates, list):
            continue
        for candidate in candidates:
            content = (candidate or {}).get("content") or {}
            for part in content.get("parts") or []:
                if not isinstance(part, dict):
                    continue
                text = part.get("text")
                if part.get("thought"):
                    # 思维链 part：文本只进 reasoning，不要混进正文
                    # （之前同一段既进正文、又当 reasoning 发一次）。
                    if text and on_event:
                        on_event("reasoning.delta", {"delta": text})
                    continue
                if text:
                    text_parts.append(text)
                    if on_event:
                        on_event("message.delta", {"delta": text})
                function_call = part.get("functionCall")
                if isinstance(function_call, dict) and function_call.get("name"):
                    index = len(tool_acc)
                    tool_acc[index] = {
                        "id": function_call.get("id") or "",
                        "name": function_call["name"],
                        "arguments": function_call.get("args") or {},
                        "raw": True,
                    }
            if state is not None and candidate.get("finishReason"):
                state["finish_reason"] = str(candidate["finishReason"]).lower()


def stream_gemini(provider, model, messages, tools=None, on_event=None):
    """流式调用 Gemini 的 ``streamGenerateContent``。

    返回 ``(text, tool_calls)``。
    """
    _require_httpx()
    base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
    url = f"{base_url}/models/{model}:streamGenerateContent?alt=sse"
    _, headers, query_extra = _auth_and_url(provider, "")
    api_key = (provider.get("apiKey") or "").strip()
    if api_key:
        headers["x-goog-api-key"] = api_key

    from .llm import _convert_messages_to_gemini, _convert_tools_to_gemini

    system_parts, contents = _convert_messages_to_gemini(messages)
    payload = {"contents": contents}
    if system_parts:
        payload["systemInstruction"] = {"parts": system_parts}
    if tools:
        payload["tools"] = [{"functionDeclarations": _convert_tools_to_gemini(tools)}]

    text_parts = []
    tool_acc = {}
    state = {}
    try:
        # The stream follows the channel's proxy mode — the streaming
        # call has to reach the same upstream as the non-streaming one.
        with image_http.build_client(
                provider, timeout=STREAM_TIMEOUT, base_url=url) as client:
            with client.stream(
                "POST", url, headers=headers,
                params=_params_for(query_extra), json=payload,
            ) as response:
                if response.status_code >= 400:
                    detail = response.read()[:400]
                    # 分类在 llm 模块里（那边才有 ChatError 的常量）——
                    # 这里延迟导入，避免模块级的循环引用。
                    from .llm import (classify_http_error, _error_detail_text,
                                      parse_retry_after_ms)
                    kind, retryable, hint = classify_http_error(
                        response.status_code, detail)
                    message = _error_detail_text(detail) or detail
                    retry_after_ms = parse_retry_after_ms(
                        response.headers.get("retry-after"))
                    raise StreamError(
                        f"{hint}（{message}）",
                        kind=kind, status=response.status_code,
                        retryable=retryable, retry_after_ms=retry_after_ms)
                for line in response.iter_lines():
                    if not line:
                        continue
                    line = line.strip()
                    if not line.startswith("data:"):
                        continue
                    chunk = line[5:].strip()
                    if not chunk:
                        continue
                    try:
                        data = json.loads(chunk)
                    except ValueError:
                        continue
                    _handle_gemini_chunk(data, text_parts, tool_acc, on_event, state)
    except StreamError:
        raise
    except Exception as exc:
        raise StreamError(f"流式请求失败：{exc}")

    _record_finish_state(state, text_parts, _estimate_request_tokens(messages))
    return "".join(text_parts), _collect_tool_calls(tool_acc)


# ── Anthropic 协议 ────────────────────────────────────────────────────
#
# 移植自 99AI ``server/src/packs/model-anthropic/
# anthropic-messages.adapter.ts``。协议差异：认证头是 ``x-api-key`` +
# ``anthropic-version``、``system`` 单独放顶层、工具走
# ``tool_use``/``tool_result`` block、流式是事件序列而非 choices/delta。

def stream_anthropic(provider, model, messages, tools=None, on_event=None):
    """Stream the Anthropic Messages API. Returns ``(text, tool_calls)``."""
    _require_httpx()
    from . import providers

    adapter = providers.AnthropicAdapter()
    url = adapter.build_url(provider, model, stream=True)
    headers = adapter.auth_headers(provider)
    payload = adapter.build_request(model, messages, tools=tools, stream=True)

    text_parts = []
    tool_acc = {}
    state = {}
    try:
        # The stream follows the channel's proxy mode — the streaming
        # call has to reach the same upstream as the non-streaming one.
        with image_http.build_client(
                provider, timeout=STREAM_TIMEOUT, base_url=url) as client:
            with client.stream(
                "POST", url, headers=headers, json=payload,
            ) as response:
                if response.status_code >= 400:
                    detail = response.read()[:400]
                    from .llm import (classify_provider_error,
                                      _error_detail_text, parse_retry_after_ms)
                    kind, retryable, hint = classify_provider_error(
                        status=response.status_code,
                        message=_error_detail_text(detail))
                    retry_after_ms = parse_retry_after_ms(
                        response.headers.get("retry-after"))
                    raise StreamError(
                        f"{hint} ({_error_detail_text(detail) or detail})",
                        kind=kind, status=response.status_code,
                        retryable=retryable, retry_after_ms=retry_after_ms)

                for line in response.iter_lines():
                    if not line:
                        continue
                    line = line.strip()
                    if not line.startswith("data:"):
                        continue
                    chunk = line[5:].strip()
                    if not chunk or chunk == "[DONE]":
                        continue
                    try:
                        data = json.loads(chunk)
                    except ValueError:
                        continue
                    text_delta, reasoning_delta, _ = adapter.parse_stream_line(
                        data, state)
                    if text_delta:
                        text_parts.append(text_delta)
                        if on_event:
                            on_event("message.delta", {"delta": text_delta})
                    if reasoning_delta:
                        if on_event:
                            on_event("reasoning.delta", {"delta": reasoning_delta})
                    if "_tool_acc" in state:
                        tool_acc = state["_tool_acc"]
    except StreamError:
        raise
    except Exception as exc:
        raise StreamError(f"流式请求失败：{exc}")

    _record_finish_state(state, text_parts, _estimate_request_tokens(messages))
    return "".join(text_parts), _collect_tool_calls(tool_acc)


# ── 统一入口 ──────────────────────────────────────────────────────────

def _is_stream_unsupported(exc):
    """这个错误是不是「上游不支持流式」？

    只有这一类错误值得降级成一次整段请求。上游在不支持流式时通常
    回 400 并在文案里点明「stream」/「不支持」/「必须是非流式」，
    或者干脆回 404（端点不存在）。

    「负载已饱和」（402）、「Key 不对」（401）、「模型不存在」（404
    但文案不是关于 stream 的）都不算 —— 那些换个方式一样失败。
    """
    kind = getattr(exc, "kind", "")
    if kind in ("overloaded", "auth", "model", "network", "config"):
        return False
    message = (getattr(exc, "message", "") or str(exc)).lower()
    hints = ("stream", "流式", "sse", "non-stream", "not support")
    return any(hint in message for hint in hints)

def stream_chat(provider, model, messages, api_format="openai",
                tools=None, on_event=None, fallback=None):
    """按协议分流到对应的流式实现。

    ``fallback`` 是降级回调 —— 上游不支持流式时调用它做一次整段请求。
    传了 ``fallback`` 就启用降级，否则直接抛 ``StreamError``。

    返回 ``(text, tool_calls, degraded)``；``degraded`` 为 ``True`` 表示
    上游不支持流式，这次是整段返回的。

    只有「上游不支持流式」才降级。其余失败（上游饱和、Key 错、模型
    不存在）**必须原样抛出** —— 之前任何 ``StreamError`` 都会触发一次
    整段重试，于是同一个 402 被打两遍，错误还多绕了一圈才浮出来。
    降级路径存在的意义是「换个方式也能拿到答案」，而这些错误换个
    方式一样拿不到。
    """
    if api_format == "gemini":
        streamer = stream_gemini
    elif api_format == "anthropic":
        streamer = stream_anthropic
    else:
        streamer = stream_openai

    try:
        text, tool_calls = streamer(
            provider, model, messages, tools=tools, on_event=on_event)
        return text, tool_calls, False
    except StreamError as exc:
        if fallback is None or not _is_stream_unsupported(exc):
            raise
        result = fallback()
        if result is None:
            raise
        if isinstance(result, tuple):
            text, tool_calls = result[0], result[1]
        else:
            text, tool_calls = result, []
        return text, tool_calls, True


def last_usage():
    """最近一次流式调用的 token 用量。

    对外的键名是 **camelCase**（``inputTokens`` / ``outputTokens`` /
    ``totalTokens``）—— 与 ``store.finish_turn``、``routes.py`` 落库时的
    字段名一致。

    内部各协议适配器产出的是 snake_case（``input_tokens`` …），
    这里统一转一道。少了这一步，``runner.py`` 里
    ``usage.get("inputTokens")`` 永远读到 0，token 统计就成了
    一组永远为零的死数字。
    """
    usage = _state_value("usage", None) or {}
    return {
        "inputTokens": int(usage.get("input_tokens")
                           or usage.get("inputTokens") or 0),
        "outputTokens": int(usage.get("output_tokens")
                            or usage.get("outputTokens") or 0),
        "totalTokens": int(usage.get("total_tokens")
                           or usage.get("totalTokens") or 0),
    }


def last_silent_overflow():
    """最近一次流式调用是否「静默溢出」（没输出 + 接近窗口 + 长度截断）。"""
    return bool(_state_value("silent_overflow", False))
