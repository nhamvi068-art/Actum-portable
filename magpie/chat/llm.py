"""真实 LLM 调用层。

只做一件事：把一组 ``messages`` + 可选的工具定义发给上游，拿回文本或
工具调用请求。认证、URL 拼接、文本提取都复用 ``task_queue`` 里已有的
实现，避免两套逻辑漂移。

支持两种上游格式：

* ``openai`` —— ``POST {base}/chat/completions``（绝大多数供应商）
* ``gemini`` —— ``POST {base}/models/{model}:generateContent``

本轮不实现流式与推理过程回显，先整段返回，避免过度设计。

流式在 ``chat/streaming.py`` 里实现：``chat_stream`` 是这里的流式入口，
``chat`` 保留为整段返回的路径（也是流式降级时的兜底）。
"""
from __future__ import annotations

import json

try:  # httpx 是可选依赖，队列层已经这么处理
    import httpx
except ImportError:  # pragma: no cover
    httpx = None

from .. import api_config
from .. import task_queue
from .. import image_http
from . import streaming


# 单次对话里允许的最大工具调用轮数，防止模型陷入无限回填。
# 流式下每轮更快，轮数上限比非流式宽松一些，但仍要有硬上限。
#
# 这是**默认值** —— 实际值优先读配置（``chat_max_tool_rounds``），
# 读不到才用这个。上限由 ``loop_detector.normalize_max_rounds`` 把关。
MAX_TOOL_ROUNDS = 12

# 单次请求超时（秒）。文本对话比生图短，用队列的超时太宽松。
CHAT_REQUEST_TIMEOUT = 120.0

# ── 上游错误分类（移植自 99AI provider-error-classifier.ts）────────────
#
# 99AI 用四组正則把上游失败分成「可重试」和「要改配置」两类。这里
# 保留同样的正則表，但沿用 Magpie 自己的 ``ChatError.kind`` 命名。

import re as _re

_CONTEXT_OVERFLOW_PATTERN = _re.compile(
    r"context[_ .-]?(?:length|window)|maximum context|too many (?:input )?tokens|"
    r"prompt (?:is )?too long|input (?:is )?too long|token limit exceeded|"
    r"max(?:imum)?[_ .-]?input[_ .-]?tokens", _re.I)
_RATE_LIMIT_PATTERN = _re.compile(
    r"rate[_ .-]?limit|too many requests|requests? per (?:minute|second|day)|"
    r"quota exceeded|resource exhausted", _re.I)
_AUTH_PATTERN = _re.compile(
    r"unauthori[sz]ed|forbidden|invalid[_ .-]?(?:api[_ .-]?)?key|authentication|"
    r"permission denied|access denied", _re.I)
_TRANSIENT_PATTERN = _re.compile(
    r"temporar(?:y|ily)|overloaded|unavailable|server[_ .-]?error|"
    r"internal[_ .-]?error|bad gateway|gateway timeout|service unavailable", _re.I)
_NETWORK_CODE_PATTERN = _re.compile(
    r"^(?:EAI_AGAIN|ECONNRESET|ECONNREFUSED|ENETUNREACH|EHOSTUNREACH|"
    r"ETIMEDOUT|UND_ERR_[A-Z_]+)$", _re.I)

# 有限重试参数（移植自 99AI provider-retry-policy.ts）。
PROVIDER_RETRY_MAX_RETRIES = 2
PROVIDER_RETRY_MAX_DELAY_MS = 30000


class ChatError(Exception):
    """对话过程中任何可预期的失败。

    路由层捕获后转成 ``{ok: false, error: ...}``，前端据此显示错误气泡。

    ``kind`` 让调用方能区分失败的原因 —— 「上游队列满了，稍后重试」
    和「API Key 填错了」要给用户看完全不同的提示。
    """

    # 上游队列饱和 / 限流 / 临时故障 —— 重试或换个模型可能就好了。
    KIND_OVERLOADED = "overloaded"
    # 鉴权失败 —— API Key 不对或没填。
    KIND_AUTH = "auth"
    # 模型不存在 —— 预设里的模型名上游不认。
    KIND_MODEL = "model"
    # 上游返回了别的问题。
    KIND_UPSTREAM = "upstream"
    # 网络层失败 —— 断网、DNS、证书。
    KIND_NETWORK = "network"
    # 本地配置问题 —— 没有可用模型、供应商没配好。
    KIND_CONFIG = "config"
    # 上下文超出模型窗口 —— 历史太长，需要压缩后重试。
    KIND_CONTEXT = "context"
    # 上游限流（429 / quota）—— 可重试。
    KIND_RATE_LIMIT = "rate_limit"

    def __init__(self, message, kind=KIND_UPSTREAM, status=None, retryable=False,
                 retry_after_ms=None, request_outcome="rejected"):
        super().__init__(message)
        self.message = message
        self.kind = kind
        self.status = status
        self.retryable = retryable
        # 上游明确拒绝了这次请求（还没开始返回）时是 ``rejected``；
        # 已经返回了一部分之后才断，是 ``unknown`` —— 后者不能重试，
        # 重试会重复扣费。
        self.request_outcome = request_outcome
        self.retry_after_ms = retry_after_ms

    def to_dict(self):
        return {
            "message": self.message,
            "kind": self.kind,
            "status": self.status,
            "retryable": self.retryable,
        }


def classify_provider_error(status=None, code="", message=""):
    """把上游失败归类成 ``(kind, retryable, 人话提示)``。

    移植自 99AI ``server/src/modules/modelGateway/model-stream/
    provider-error-classifier.ts`` 的 ``classifyProviderError`` ——
    它用四组正則 + 状态码把失败分成「可重试」和「要改配置」两类。

    Magpie 补的是 99AI 没有的一类：**402**。中转网关在负载打满或
    额度受限时常用 402 回答（不是 429），文案是「当前上游负载已饱和」。

    判定顺序（与 99AI 一致）：中止 → 鉴权 → 上下文超限 → 限流 →
    网络 → 瞬时故障 → 请求无效 → 未知。
    """
    combined = f"{code or ''} {message or ''}"

    # 401 / 403 / Key 无效 —— 要改配置，不能重试。
    if status in (401, 403) or _AUTH_PATTERN.search(combined):
        return (ChatError.KIND_AUTH, False,
                "上游拒绝了认证，请检查设置里的 API Key。")

    # 上下文超限 —— 历史太长，压缩后重试能救。
    if _CONTEXT_OVERFLOW_PATTERN.search(combined):
        return (ChatError.KIND_CONTEXT, False,
                "模型上下文超过限制，正在压缩历史后重试。")

    # 429 / quota —— 可重试。
    if status == 429 or _RATE_LIMIT_PATTERN.search(combined):
        return (ChatError.KIND_RATE_LIMIT, True,
                "模型服务请求过于频繁，请稍后再试。")

    # 网络层错误码 —— 结果未知，不能盲目重试。
    if code and _NETWORK_CODE_PATTERN.search(code):
        return (ChatError.KIND_NETWORK, False,
                "网络请求失败，请检查网络连接。")

    # 5xx / 408 / 409 / 临时故障 —— 可重试。
    if (isinstance(status, int) and (status >= 500 or status in (408, 409))) \
            or _TRANSIENT_PATTERN.search(combined):
        return (ChatError.KIND_OVERLOADED, True,
                "模型服务暂时不可用，请稍后再试。")

    # 其它 4xx —— 请求本身不合法（工具 schema、消息格式）。
    if isinstance(status, int) and 400 <= status < 500:
        return (ChatError.KIND_UPSTREAM, False,
                "上游拒绝了这次请求（参数不合法）。")

    return (ChatError.KIND_UPSTREAM, False,
            f"上游返回 {status or '未知错误'}：{(message or '')[:200]}")


def classify_http_error(status, detail):
    """把上游的 HTTP 状态码归类成 ``(kind, retryable, 人话提示)``。

    保留原有的调用方约定（``streaming.py`` 与 ``_post_json`` 都在用），
    内部改走 :func:`classify_provider_error` —— 这样流式与非流式
    两条路径的分类结果一致。

    这里补的是 99AI 没有的一类：**402**。中转网关在负载打满或
    额度受限时常用 402 回答（不是 429），文案是
    「当前上游负载已饱和，请稍后再试」。这类错误不是配置问题，
    重试或换一个模型就能好 —— 之前它被当成普通错误吞掉，用户
    只看到一句没头没尾的「完成」。
    """
    detail = detail or ""

    # 402 额度/负载 —— 属于「稍后重试」。
    if status == 402:
        return (ChatError.KIND_OVERLOADED, True,
                "上游当前繁忙或额度受限，请稍后重试，或在设置里换一个模型。")

    # 404 —— 预设里的模型名上游不认。
    if status == 404:
        return (ChatError.KIND_MODEL, False,
                "上游没有这个模型，请在设置里重新获取模型列表并更新模型预设。")

    message = _error_detail_text(detail)
    code = ""
    try:
        parsed = json.loads(detail)
        if isinstance(parsed, dict):
            error = parsed.get("error")
            if isinstance(error, dict):
                code = str(error.get("code") or error.get("type") or "")
            elif isinstance(error, str):
                code = error[:64]
            code = code or str(parsed.get("code") or parsed.get("type") or "")
    except (ValueError, TypeError):
        pass

    return classify_provider_error(status=status, code=code, message=message)


def plan_provider_retry(category, retry_index, retry_after_ms=0):
    """算一次重试要等多久（毫秒）。``None`` 表示不该重试。

    移植自 99AI ``provider-retry-policy.ts`` 的 ``planProviderRetry``：
    只对限流与瞬时故障重试，最多 2 次，指数退避 + 0.8~1.2 抖动，
    封顶 30 秒，并且服从上游给的 ``Retry-After``。
    """
    if category not in ("rate_limit", "transient", "overloaded"):
        return None
    try:
        retry_index = int(retry_index)
    except (TypeError, ValueError):
        retry_index = 0
    retry_index = max(0, retry_index)
    if retry_index >= PROVIDER_RETRY_MAX_RETRIES:
        return None

    import random
    base = 1000 if category == "rate_limit" else 500
    exponential = min(PROVIDER_RETRY_MAX_DELAY_MS, base * (2 ** retry_index))
    jittered = round(exponential * (0.8 + random.random() * 0.4))
    try:
        retry_after = int(retry_after_ms or 0)
    except (TypeError, ValueError):
        retry_after = 0
    return min(PROVIDER_RETRY_MAX_DELAY_MS, max(jittered, max(0, retry_after)))


def parse_retry_after_ms(value, now_ms=None):
    """解析上游的 ``Retry-After`` 头（秒数或 HTTP 日期）。

    移植自 99AI ``parseRetryAfterMs``。
    """
    if isinstance(value, (int, float)) and value == value and value >= 0:
        return int(value * 1000)
    if not isinstance(value, str):
        return None
    normalized = value.strip()
    if not normalized:
        return None
    try:
        return int(float(normalized) * 1000)
    except ValueError:
        pass
    import time as _time
    try:
        stamp = _time.mktime(_time.strptime(normalized, "%a, %d %b %Y %H:%M:%S %Z"))
    except (ValueError, OverflowError):
        return None
    now = now_ms if now_ms is not None else _time.time() * 1000
    return max(0, int((stamp * 1000) - now))


def _error_detail_text(detail):
    """从上游的错误体里挖出一句人话。

    上游有两种常见形态::

        {"error": {"message": "当前上游负载已饱和，请稍后再试"}}
        {"message": "..."}

    挖不出来就原样返回。
    """
    if not detail:
        return ""
    try:
        parsed = json.loads(detail)
    except (ValueError, TypeError):
        return detail[:400]
    if isinstance(parsed, dict):
        error = parsed.get("error")
        if isinstance(error, dict):
            for key in ("message", "msg", "detail"):
                value = error.get(key)
                if isinstance(value, str) and value.strip():
                    return value.strip()[:400]
        if isinstance(error, str) and error.strip():
            return error.strip()[:400]
        for key in ("message", "detail"):
            value = parsed.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()[:400]
    return detail[:400]


# ──────────────────────────────────────────────────────────────────────
# 模型与供应商解析
# ──────────────────────────────────────────────────────────────────────

def _get_provider_by_id(provider_id, db):
    if not provider_id:
        return None
    try:
        return db.get_provider(provider_id)
    except Exception:
        return None


def _first_text_model(provider):
    """供应商里第一个文本模型的名字（``models`` 可能是 dict 或 str）。"""
    for entry in provider.get("models") or []:
        if isinstance(entry, dict):
            capability = entry.get("capability")
            name = entry.get("name")
            if name and (capability in (None, "", "text")):
                return name
        elif isinstance(entry, str) and entry:
            return entry
    return ""


def list_text_models(db):
    """可选的文本模型列表，形如 ``[{"providerId","providerName","model","value"}]``。

    ``value`` 是 ``providerId::model`` 形式，前端原样回传即可。
    """
    result = []
    try:
        providers = db.list_providers()
    except Exception:
        return result
    for provider in providers:
        if not provider.get("enabled", True):
            continue
        for entry in provider.get("models") or []:
            name = entry.get("name") if isinstance(entry, dict) else entry
            if not name:
                continue
            capability = entry.get("capability") if isinstance(entry, dict) else None
            # 没有声明 capability 时，用名称猜一下，跳过明显不是文本的模型。
            if capability is None:
                capability = api_config.guess_capability(name)
            if capability != "text":
                continue
            result.append({
                "providerId": provider.get("id"),
                "providerName": provider.get("name") or "",
                "model": name,
                "value": api_config.encode_channel_model(provider.get("id"), name),
            })
    return result


def resolve_target(db, model_value=None):
    """把前端传来的 ``providerId::model``（或空）解析成 ``(provider, model)``。

    空值时退回全局默认文本模型：激活预设的「文本」路由 → ``textModel``
    偏好 → ``api_config.DEFAULT_TEXT_MODEL`` → 第一个可用供应商的第一个
    文本模型。
    """
    model_value = (model_value or "").strip()

    if model_value:
        decoded = api_config.decode_channel_model(model_value)
        if decoded:
            provider = _get_provider_by_id(decoded["channelId"], db)
            if provider:
                return provider, decoded["model"]
        # 没带 ``::`` 但看起来就是个模型名：找拥有它的供应商。
        provider = _provider_owning_model(db, model_value)
        if provider:
            return provider, model_value
        raise ChatError("找不到该模型对应的供应商，请先在设置里配置")

    # 空值：走默认文本模型（预设路由 → 偏好 → 默认常量）。
    provider, model = resolve_default_text_model(db)
    if provider and model:
        return provider, model

    # 最后兜底：第一个启用的、有文本模型的供应商。
    for provider in _enabled_providers(db):
        model = _first_text_model(provider)
        if model:
            return provider, model
    raise ChatError("还没有可用的文本模型，请先在设置里添加供应商")


def _enabled_providers(db):
    try:
        providers = db.list_providers()
    except Exception:
        return []
    return [p for p in providers if p.get("enabled", True)]


def _provider_owning_model(db, model_name):
    for provider in _enabled_providers(db):
        for entry in provider.get("models") or []:
            name = entry.get("name") if isinstance(entry, dict) else entry
            if name == model_name:
                return provider
    return None


def _preferred_text_model(db):
    """读全局默认文本模型。

    三个来源，优先级从高到低：

    1. 激活中的模型预设的「文本」路由 —— 「哪个文本模型是默认的」的唯一
       真相，配置在 设置 → 模型预设 → 文本。
    2. ``/api/ai-config`` 同源的 ``textModel`` 偏好。它是预设路由的**投影**，
       不是独立的设置项：保存 ai-config 时后端会把它剔除，所以它只在旧
       数据里残留时作为兼容回退。
    3. ``api_config.DEFAULT_TEXT_MODEL`` —— 兜底常量，保证对话助手永远
       有一个默认模型可用。

    前两个是 ``providerId::model`` 形式，第三个是裸模型名。
    """
    preset_route = _active_preset_text_route(db)
    if preset_route:
        return preset_route
    try:
        stored = db.get_setting("ai_config")
        if not stored:
            return api_config.DEFAULT_TEXT_MODEL
        config = json.loads(stored)
    except Exception:
        return api_config.DEFAULT_TEXT_MODEL
    if not isinstance(config, dict):
        return api_config.DEFAULT_TEXT_MODEL
    preferences = config.get("preferences") or {}
    value = config.get("textModel") or preferences.get("textModel") or ""
    return value or api_config.DEFAULT_TEXT_MODEL


def preferred_text_model(db):
    """The global default text model.

    Public wrapper around ``_preferred_text_model`` so the route layer can
    hand the same value to the frontend that the server itself falls back to.

    The value is ``providerId::model`` when the active preset carries a
    route, and a bare model name when it falls back to the built-in default.
    It is never empty: the built-in default is the last resort.
    """
    return _preferred_text_model(db)


def resolve_default_text_model(db):
    """把默认文本模型解析成 ``(provider, model)``。

    解析不出来时返回 ``(None, "")`` —— 调用方决定是继续往下兜底还是报错。
    """
    preferred = _preferred_text_model(db)
    if not preferred:
        return None, ""
    decoded = api_config.decode_channel_model(preferred)
    if decoded:
        provider = _get_provider_by_id(decoded["channelId"], db)
        if provider:
            return provider, decoded["model"]
        # 供应商被删了：按裸模型名再找一次。
        provider = _provider_owning_model(db, decoded["model"])
        if provider:
            return provider, decoded["model"]
        return None, decoded["model"]
    provider = _provider_owning_model(db, preferred)
    if provider:
        return provider, preferred
    return None, preferred


def _active_preset_text_route(db):
    """激活中的模型预设的文本路由（``providerId::model``）。"""
    try:
        presets = db.list_presets()
    except Exception:
        return ""
    active = next((p for p in presets if p.get("active")), None)
    if not active:
        return ""
    return (active.get("textRoute") or "").strip()


# ──────────────────────────────────────────────────────────────────────
# 上游请求
# ──────────────────────────────────────────────────────────────────────

def _require_provider_ready(provider):
    if not provider:
        raise ChatError("找不到对应的供应商，请先在设置里配置")
    if not (provider.get("baseUrl") or "").strip():
        raise ChatError("供应商缺少 API 地址，请先在设置里补全")
    if not (provider.get("apiKey") or "").strip():
        raise ChatError("供应商缺少 API Key，请先在设置里补全")


def _post_json(url, headers, query_extra, payload, provider=None):
    """发送一个 JSON POST，返回解析后的 dict。

    认证头由 ``task_queue._auth_headers`` 生成；``query_extra`` 支持
    ``api_key`` 走 query 的供应商（Gemini 之外的少数实现）。

    ``provider`` 决定走不走代理 —— 对话请求必须和生图请求走同一条
    线路，否则用户在渠道上选了「直连」，对话却还在走系统代理。
    """
    return _post_json_raw(url, headers, query_extra, payload, provider)


def _post_json_raw(url, headers, query_extra, payload, provider=None):
    """``_post_json`` 的实现体。

    拆出来是因为 Anthropic 的认证不走 query（是 ``x-api-key`` 头），
    但请求/响应的处理逻辑与错误分类完全一样。
    """
    if httpx is None:
        raise ChatError("缺少 httpx 依赖，无法调用模型")
    params = None
    if query_extra:
        params = {query_extra[0]: query_extra[1]}
    try:
        with image_http.build_client(
                provider, timeout=CHAT_REQUEST_TIMEOUT,
                base_url=url) as client:
            response = client.post(url, headers=headers, params=params, json=payload)
    except Exception as exc:  # 网络层异常
        raise ChatError(f"请求失败：{exc}", kind=ChatError.KIND_NETWORK)
    if response.status_code >= 400:
        detail = response.text[:400]
        kind, retryable, hint = classify_http_error(response.status_code, detail)
        message = _error_detail_text(detail) or detail
        retry_after_ms = parse_retry_after_ms(
            response.headers.get("retry-after"))
        raise ChatError(
            f"{hint}（{message}）",
            kind=kind, status=response.status_code, retryable=retryable,
            retry_after_ms=retry_after_ms)
    try:
        return response.json()
    except ValueError:
        raise ChatError("上游返回的不是合法 JSON")


def call_openai(provider, model, messages, tools=None):
    """一次 OpenAI 兼容的 chat/completions 请求。

    返回上游原始 dict；调用方用 ``_extract_openai_message`` 取内容。
    """
    base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
    url = task_queue.build_api_url(base_url, "/chat/completions")
    headers, query_extra = task_queue._auth_headers(provider)
    payload = {"model": model, "messages": messages}
    if tools:
        payload["tools"] = [{"type": "function", "function": t["function"]} for t in tools]
        payload["tool_choice"] = "auto"
    return _post_json(url, headers, query_extra, payload, provider)


def _extract_openai_message(data):
    """把上游 choices[0].message 归一成 ``{text, tool_calls}``。

    ``tool_calls`` 里的 ``arguments`` 是 JSON 字符串，这里解析成 dict。
    """
    choices = (data or {}).get("choices")
    if not isinstance(choices, list) or not choices:
        return {"text": "", "tool_calls": []}
    message = (choices[0] or {}).get("message") or {}

    text = task_queue._extract_text(data) or ""

    tool_calls = []
    for call in message.get("tool_calls") or []:
        function = (call or {}).get("function") or {}
        name = function.get("name") or ""
        if not name:
            continue
        raw_args = function.get("arguments")
        try:
            args = json.loads(raw_args) if isinstance(raw_args, str) else (raw_args or {})
        except (ValueError, TypeError):
            args = {}
        if not isinstance(args, dict):
            args = {}
        tool_calls.append({
            "id": call.get("id") or "",
            "name": name,
            "arguments": args,
        })
    return {"text": text, "tool_calls": tool_calls}


def call_openai_with_tools(provider, model, messages, tools, tool_runner):
    """OpenAI 兼容的工具调用循环。

    ``tool_runner(name, args) -> str`` 执行单个工具并返回给模型的文本结果。
    返回 ``(final_text, tool_trace)``，``tool_trace`` 是给前端渲染的轨迹。
    """
    trace = []
    for _round in range(MAX_TOOL_ROUNDS):
        data = call_openai(provider, model, messages, tools=tools)
        parsed = _extract_openai_message(data)
        if not parsed["tool_calls"]:
            return parsed["text"], trace

        # 把助手这一轮的 tool_calls 原样写回历史，模型需要看到自己的请求。
        assistant_msg = {"role": "assistant", "tool_calls": []}
        if parsed["text"]:
            assistant_msg["content"] = parsed["text"]
        for call in parsed["tool_calls"]:
            assistant_msg["tool_calls"].append({
                "id": call["id"],
                "type": "function",
                "function": {
                    "name": call["name"],
                    "arguments": json.dumps(call["arguments"], ensure_ascii=False),
                },
            })
        messages.append(assistant_msg)

        for call in parsed["tool_calls"]:
            result = tool_runner(call["name"], call["arguments"])
            trace.append({
                "name": call["name"],
                "arguments": call["arguments"],
                "result": result,
            })
            messages.append({
                "role": "tool",
                "tool_call_id": call["id"],
                "content": result,
            })

    # 超出轮数上限：再做一次「不许调工具」的收尾请求。
    messages.append({
        "role": "user",
        "content": "请基于以上工具结果直接给出最终回答，不要再调用工具。",
    })
    data = call_openai(provider, model, messages, tools=None)
    return _extract_openai_message(data)["text"], trace


# ── Gemini 分支 ────────────────────────────────────────────────────────

def _convert_tools_to_gemini(tools):
    declarations = []
    for tool in tools or []:
        function = tool.get("function") or {}
        declarations.append({
            "name": function.get("name"),
            "description": function.get("description") or "",
            "parameters": function.get("parameters") or {"type": "object", "properties": {}},
        })
    return declarations


def _convert_messages_to_gemini(messages):
    """把 OpenAI 形状的消息历史转成 Gemini 的 ``contents``。

    只处理本模块自己会产生的形状：system / user / assistant(text) /
    assistant(functionCall) / tool(functionResponse)。
    """
    system_parts = []
    contents = []
    for message in messages:
        role = message.get("role")
        if role == "system":
            system_parts.append({"text": message.get("content") or ""})
            continue
        if role == "tool":
            contents.append({
                "role": "user",
                "parts": [{
                    "functionResponse": {
                        "name": message.get("_tool_name") or "tool",
                        "response": {"content": message.get("content") or ""},
                    }
                }],
            })
            continue
        if role == "assistant" and message.get("tool_calls"):
            parts = []
            if message.get("content"):
                parts.append({"text": message["content"]})
            for call in message["tool_calls"]:
                function = call.get("function") or {}
                try:
                    args = json.loads(function.get("arguments") or "{}")
                except (ValueError, TypeError):
                    args = {}
                parts.append({"functionCall": {
                    "name": function.get("name"),
                    "args": args,
                }})
            contents.append({"role": "model", "parts": parts})
            continue

        # 普通 user / assistant 文本，content 可能是字符串或 parts 数组。
        content = message.get("content")
        if isinstance(content, list):
            parts = _gemini_parts(content)
        else:
            parts = [{"text": content or ""}]
        contents.append({
            "role": "model" if role == "assistant" else "user",
            "parts": parts,
        })
    return system_parts, contents


def _gemini_parts(content):
    """OpenAI 形状的 parts → Gemini 的 parts。

    图片要换名字：OpenAI 说的是 ``image_url`` + 一个 data URL，
    Gemini 要的是 ``inline_data`` + mime 类型 + 裸 base64。原样透传
    会让 Gemini 直接报错（它不认 ``image_url`` 这个键），所以这里
    必须转一道 —— 一条消息里有多张图时，每一张都要转。
    """
    parts = []
    for part in content:
        if not isinstance(part, dict):
            continue
        kind = part.get("type")
        if kind == "text":
            parts.append({"text": part.get("text") or ""})
            continue
        if kind == "image_url":
            image = part.get("image_url") or {}
            url = image.get("url") if isinstance(image, dict) else str(image or "")
            if not url.startswith("data:"):
                # Gemini 只收内联的 base64 图，外链 URL 一律丢掉。
                continue
            header, _, data = url.partition(",")
            if not data:
                continue
            mime = header[5:].split(";")[0] or "image/png"
            parts.append({
                "inline_data": {
                    "mime_type": mime,
                    "data": data,
                },
            })
            continue
        # 别的 part 类型（工具调用之类）按原样留着。
        parts.append(part)
    return parts


def call_gemini(provider, model, messages, tools=None):
    base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
    url = f"{base_url}/models/{model}:generateContent"
    headers, query_extra = task_queue._auth_headers(provider)
    api_key = (provider.get("apiKey") or "").strip()
    if api_key:
        headers["x-goog-api-key"] = api_key

    system_parts, contents = _convert_messages_to_gemini(messages)
    payload = {"contents": contents}
    if system_parts:
        payload["systemInstruction"] = {"parts": system_parts}
    if tools:
        payload["tools"] = [{"functionDeclarations": _convert_tools_to_gemini(tools)}]
    return _post_json(url, headers, query_extra, payload, provider)


def _extract_gemini_message(data):
    """把 Gemini 响应归一成 ``{text, tool_calls}``。"""
    candidates = (data or {}).get("candidates")
    text_parts = []
    tool_calls = []
    if isinstance(candidates, list) and candidates:
        content = (candidates[0] or {}).get("content") or {}
        for part in content.get("parts") or []:
            if not isinstance(part, dict):
                continue
            if isinstance(part.get("text"), str):
                text_parts.append(part["text"])
            function_call = part.get("functionCall")
            if isinstance(function_call, dict) and function_call.get("name"):
                tool_calls.append({
                    "id": "",
                    "name": function_call["name"],
                    "arguments": function_call.get("args") or {},
                })
    return {"text": "\n".join(text_parts), "tool_calls": tool_calls}


def call_gemini_with_tools(provider, model, messages, tools, tool_runner):
    trace = []
    for _round in range(MAX_TOOL_ROUNDS):
        data = call_gemini(provider, model, messages, tools=tools)
        parsed = _extract_gemini_message(data)
        if not parsed["tool_calls"]:
            return parsed["text"], trace

        assistant_msg = {"role": "assistant", "tool_calls": []}
        if parsed["text"]:
            assistant_msg["content"] = parsed["text"]
        for call in parsed["tool_calls"]:
            assistant_msg["tool_calls"].append({
                "function": {
                    "name": call["name"],
                    "arguments": json.dumps(call["arguments"], ensure_ascii=False),
                }
            })
        messages.append(assistant_msg)

        for call in parsed["tool_calls"]:
            result = tool_runner(call["name"], call["arguments"])
            trace.append({
                "name": call["name"],
                "arguments": call["arguments"],
                "result": result,
            })
            messages.append({
                "role": "tool",
                "_tool_name": call["name"],
                "content": result,
            })

    messages.append({
        "role": "user",
        "content": "请基于以上工具结果直接给出最终回答，不要再调用工具。",
    })
    data = call_gemini(provider, model, messages, tools=None)
    return _extract_gemini_message(data)["text"], trace


# ── Anthropic 分支 ────────────────────────────────────────────────────
#
# 移植自 99AI ``server/src/packs/model-anthropic/
# anthropic-messages.adapter.ts``。

def call_anthropic(provider, model, messages, tools=None):
    """一次 Anthropic Messages API 请求。返回上游原始 dict。"""
    if httpx is None:
        raise ChatError("缺少 httpx 依赖，无法调用模型")
    from . import providers

    adapter = providers.AnthropicAdapter()
    url = adapter.build_url(provider, model, stream=False)
    headers = adapter.auth_headers(provider)
    payload = adapter.build_request(model, messages, tools=tools, stream=False)
    return _post_json_raw(url, headers, None, payload, provider)


def _extract_anthropic_message(data):
    """把 Anthropic 响应归一成 ``{text, tool_calls, finish_reason, usage}``。"""
    from . import providers
    return providers.AnthropicAdapter().parse_complete(data)


def call_anthropic_with_tools(provider, model, messages, tools, tool_runner):
    trace = []
    for _round in range(MAX_TOOL_ROUNDS):
        data = call_anthropic(provider, model, messages, tools=tools)
        parsed = _extract_anthropic_message(data)
        if not parsed["tool_calls"]:
            return parsed["text"], trace

        assistant_msg = {"role": "assistant", "content": parsed["text"] or "",
                         "tool_calls": []}
        for call in parsed["tool_calls"]:
            assistant_msg["tool_calls"].append({
                "id": call["id"],
                "type": "function",
                "function": {
                    "name": call["name"],
                    "arguments": json.dumps(call["arguments"], ensure_ascii=False),
                },
            })
        messages.append(assistant_msg)

        for call in parsed["tool_calls"]:
            result = tool_runner(call["name"], call["arguments"])
            trace.append({
                "name": call["name"],
                "arguments": call["arguments"],
                "result": result,
            })
            messages.append({
                "role": "tool",
                "tool_call_id": call["id"],
                "content": result,
            })

    messages.append({
        "role": "user",
        "content": "请基于以上工具结果直接给出最终回答，不要再调用工具。",
    })
    data = call_anthropic(provider, model, messages, tools=None)
    return _extract_anthropic_message(data)["text"], trace


# ──────────────────────────────────────────────────────────────────────
# 统一入口
# ──────────────────────────────────────────────────────────────────────

def chat(db, messages, model_value=None, tools=None, tool_runner=None):
    """对外的统一调用入口。

    ``messages`` 是 OpenAI 形状的消息列表（含 system 与多模态 user）。
    返回 ``(final_text, tool_trace, model, provider_name)``。
    """
    provider, model = resolve_target(db, model_value)
    _require_provider_ready(provider)

    api_format = api_config.normalize_api_format(provider.get("apiFormat"))

    if tools and tool_runner:
        if api_format == "gemini":
            text, trace = call_gemini_with_tools(provider, model, messages, tools, tool_runner)
        elif api_format == "anthropic":
            text, trace = call_anthropic_with_tools(provider, model, messages, tools, tool_runner)
        else:
            text, trace = call_openai_with_tools(provider, model, messages, tools, tool_runner)
    else:
        if api_format == "gemini":
            data = call_gemini(provider, model, messages, tools=None)
            text = _extract_gemini_message(data)["text"]
        elif api_format == "anthropic":
            data = call_anthropic(provider, model, messages, tools=None)
            text = _extract_anthropic_message(data)["text"]
        else:
            data = call_openai(provider, model, messages, tools=None)
            text = _extract_openai_message(data)["text"]
        trace = []

    return text, trace, model, provider.get("name") or ""


def chat_stream(db, messages, model_value=None, tools=None, on_event=None):
    """流式调用上游，并把增量事件推给 ``on_event``。

    ``on_event(event_type, data, **envelope)`` 的事件类型与
    ``chat/events.py`` 里的常量一致：``message.delta`` /
    ``reasoning.delta`` 等。

    返回 ``(final_text, tool_calls, model, provider_name, degraded)``。
    ``degraded`` 为 ``True`` 表示上游不支持流式，这次是整段返回的 ——
    前端据此显示「一次性返回」标识而不是报错。
    """
    provider, model = resolve_target(db, model_value)
    _require_provider_ready(provider)

    api_format = api_config.normalize_api_format(provider.get("apiFormat"))

    def _fallback():
        """上游拒绝流式时的降级路径：走一次整段请求。

        复用本模块已有的 ``call_openai`` / ``call_gemini``，不重复实现
        协议细节。降级后没有增量事件，整段文本作为一条 message.delta
        推出去，前端的渲染逻辑与流式一致。
        """
        if api_format == "gemini":
            data = call_gemini(provider, model, messages, tools=tools)
            parsed = _extract_gemini_message(data)
        elif api_format == "anthropic":
            data = call_anthropic(provider, model, messages, tools=tools)
            parsed = _extract_anthropic_message(data)
        else:
            data = call_openai(provider, model, messages, tools=tools)
            parsed = _extract_openai_message(data)
        if on_event and parsed["text"]:
            on_event("message.delta", {"delta": parsed["text"]})
        return parsed["text"], parsed["tool_calls"]

    try:
        text, tool_calls, degraded = streaming.stream_chat(
            provider, model, messages,
            api_format=api_format,
            tools=tools,
            on_event=on_event,
            fallback=_fallback,
        )
    except streaming.StreamError as exc:
        # 分类信息一路带过来 —— runner 要靠它判断「可重试」，
        # 前端要靠它决定显示「稍后重试」还是「去改设置」。
        raise ChatError(
            getattr(exc, "message", None) or str(exc),
            kind=getattr(exc, "kind", ChatError.KIND_UPSTREAM),
            status=getattr(exc, "status", None),
            retryable=bool(getattr(exc, "retryable", False)),
            retry_after_ms=getattr(exc, "retry_after_ms", None),
            request_outcome=getattr(exc, "request_outcome", "rejected"),
        )

    return (text, tool_calls, model, provider.get("name") or "", degraded,
            streaming.last_finish_reason())
