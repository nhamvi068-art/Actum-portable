#!/usr/bin/env python3
"""物体识别（segments）：按模型预设的智能识别路由调用多模态模型。

只用预设里选的那一个模型，不自动切换。thinking 按模型自动定：
gemini-3.5-flash-lite 用 minimal，其它用 low。
返回每项 label / box_2d[ymin,xmin,ymax,xmax](0-1000) / polygon[[x,y]...](0-1000)。
密钥只在服务端，不下发前端。
"""

import base64
import json
import logging
import re
import time

try:
    import httpx
except ImportError:
    httpx = None

try:
    from . import api_config, image_http, task_queue
except ImportError:  # loose-script execution
    import api_config, image_http, task_queue

log = logging.getLogger(__name__)


class SegmentError(Exception):
    """识别不可用：无模型、无服务商、调用失败、解析失败等。"""


SEGMENT_PROMPT = (
    "找出图片中主要的可编辑物体（人物、动物、家具、车辆、服饰等独立主体，背景不是物体）。\n"
    "只返回一个 JSON 数组，不要任何解释文字，不要 markdown 代码围栏。\n"
    "每项必须包含三项：\n"
    '"label": 物体中文短名，如「戴帽子的人」；\n'
    '"box_2d": 整数数组 [ymin, xmin, ymax, xmax]，取值 0 到 1000，表示物体外接矩形；\n'
    '"polygon": 数组 [[x, y], ...]，取值 0 到 1000，沿物体轮廓顺时针描点，'
    "点数控制在 12 到 40 个，遮挡或分离部位只描最大的连通轮廓。\n"
    '示例：[{"label":"戴帽子的人","box_2d":[120,300,800,650],"polygon":[[320,130],[640,120],[660,790],[330,800]]}]'
)

TIMEOUT = 180.0

# 识别只需要定位级别的精度：原图（如 4000px / 数 MB）整张 base64 发给
# 上游会让上传和模型读图都变慢，也是单次耗时上百秒的主因之一。
# 发之前等比缩小到长边 SEGMENT_MAX_EDGE、重编码为 JPEG（坐标按比例归一化，
# 缩放不改变 0-1000 坐标系，结果与原图坐标一一对应）。缩小失败则原样发送。
SEGMENT_MAX_EDGE = 1024


def downscale_for_segment(image_bytes, mime):
    """把图片等比缩小到长边 SEGMENT_MAX_EDGE 并重编码为 JPEG，返回 (bytes, mime)。

    只在能确认变小的时候才替换；任何失败都回退原图，保证不因压缩丢识别。
    """
    try:
        import io

        from PIL import Image

        with Image.open(io.BytesIO(image_bytes)) as img:
            img.load()
            w, h = img.size
            if max(w, h) <= SEGMENT_MAX_EDGE and len(image_bytes) <= 512 * 1024:
                return image_bytes, mime
            img = img.copy()
            img.thumbnail((SEGMENT_MAX_EDGE, SEGMENT_MAX_EDGE), Image.LANCZOS)
        if img.mode not in ("RGB", "L"):
            img = img.convert("RGB")
        buf = io.BytesIO()
        img.save(buf, format="JPEG", quality=82, optimize=True)
        out = buf.getvalue()
        if out and len(out) < len(image_bytes):
            return out, "image/jpeg"
    except Exception:  # noqa: BLE001 - 压缩只是优化，失败原样发送
        pass
    return image_bytes, mime


def _thinking_level_for(model):
    return "minimal" if (model or "").strip().lower() == "gemini-3.5-flash-lite" else "low"


def _enabled_providers(db):
    try:
        providers = db.list_providers()
    except Exception:
        return []
    return [p for p in (providers or []) if p.get("enabled", True)]


def _provider_owning_model(db, model_name):
    for provider in _enabled_providers(db):
        for entry in provider.get("models") or []:
            name = entry.get("name") if isinstance(entry, dict) else entry
            if name == model_name:
                return provider
    return None


def _active_preset(db):
    try:
        presets = db.list_presets()
    except Exception:
        return None
    for preset in presets or []:
        if preset.get("active"):
            return preset
    return None


def resolve_segment_target(db):
    """解析激活预设的 segmentRoute → (provider, model)，无则抛 SegmentError。"""
    preset = _active_preset(db)
    route = ((preset or {}).get("segmentRoute") or "").strip()
    if not route:
        raise SegmentError("模型预设里没有选择智能识别模型")
    decoded = api_config.decode_channel_model(route)
    if decoded:
        provider = None
        try:
            provider = db.get_provider(decoded["channelId"])
        except Exception:
            provider = None
        if provider and provider.get("enabled", True):
            model = decoded["model"]
            # 校验该渠道确实列出了这个模型；没有也直接用（渠道可能未同步列表）
            return provider, model
    model = decoded["model"] if decoded else route
    provider = _provider_owning_model(db, model)
    if not provider:
        raise SegmentError(f"没有服务商提供识别模型 {model}")
    return provider, model


def _post(provider, url, headers, query_extra, payload):
    if httpx is None:
        raise SegmentError("缺少 httpx 依赖，无法调用识别模型")
    params = {query_extra[0]: query_extra[1]} if query_extra else None
    # 上游网关对大体积图片请求常出现瞬时断连（SSL EOF / Connection reset）
    # 或 502/503/504，只重试这一次瞬时故障，不换模型、不掩盖真错误。
    last_exc = None
    for attempt in range(2):
        try:
            with image_http.build_client(provider, timeout=TIMEOUT, base_url=url) as client:
                response = client.post(url, headers=headers, params=params, json=payload)
        except Exception as exc:  # noqa: BLE001
            last_exc = exc
            if attempt == 0:
                time.sleep(3)
                continue
            raise SegmentError(f"识别请求失败：{last_exc}")
        if response.status_code in (502, 503, 504) and attempt == 0:
            time.sleep(3)
            continue
        break
    if response.status_code >= 400:
        raise SegmentError(f"识别服务返回 {response.status_code}：{response.text[:300]}")
    try:
        return response.json()
    except ValueError:
        raise SegmentError("识别服务返回的不是合法 JSON")


def _extract_reasoning(data):
    """从上游响应里提取思考内容（没有就返回空串）。

    OpenAI 兼容网关把思考放在 ``reasoning_content`` / ``reasoning`` 字段；
    Gemini 放在 ``thought: true`` 的 part 文本里。和图库助手一样，
    思考过程有则展示、没有就只展示识别步骤记录，不伪造思考文本。
    """
    if not isinstance(data, dict):
        return ""
    choices = data.get("choices") or []
    if choices:
        msg = (choices[0] or {}).get("message") or {}
        for key in ("reasoning_content", "reasoning", "thinking"):
            val = msg.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
            if isinstance(val, list):
                txt = "\n".join(
                    p.get("text") or "" for p in val
                    if isinstance(p, dict) and isinstance(p.get("text"), str))
                if txt.strip():
                    return txt.strip()
        delta = (choices[0] or {}).get("delta") or {}
        for key in ("reasoning_content", "reasoning", "thinking"):
            val = delta.get(key)
            if isinstance(val, str) and val.strip():
                return val.strip()
    candidates = data.get("candidates") or []
    if candidates:
        parts = (((candidates[0] or {}).get("content") or {}).get("parts") or [])
        texts = [p.get("text") for p in parts
                 if isinstance(p, dict) and p.get("thought") and isinstance(p.get("text"), str)]
        joined = "\n".join(texts).strip()
        if joined:
            return joined
    return ""


def _build_request(provider, model, image_bytes, mime, stream=False):
    """组装上游请求，返回 (url, headers, query_extra, payload, api_format)。"""
    if not (provider.get("baseUrl") or "").strip():
        raise SegmentError("识别服务商缺少 API 地址")
    if not (provider.get("apiKey") or "").strip():
        raise SegmentError("识别服务商缺少 API Key")
    thinking_level = _thinking_level_for(model)
    api_format = api_config.normalize_api_format(provider.get("apiFormat"))
    data_b64 = base64.b64encode(image_bytes).decode("ascii")

    if api_format == "gemini":
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        if base_url.endswith("/v1"):
            base_url = base_url[:-3]
        # 流式走 streamGenerateContent?alt=sse（SSE 增量），非流式走 generateContent。
        if stream:
            url = f"{base_url}/v1beta/models/{model}:streamGenerateContent"
            query_extra = ("alt", "sse")
        else:
            url = f"{base_url}/v1beta/models/{model}:generateContent"
            query_extra = None
        headers, auth_extra = task_queue._auth_headers(provider)
        if auth_extra and not stream:
            query_extra = auth_extra
        elif auth_extra and stream:
            # alt=sse 已占用 param 槽；上游鉴权以 x-goog-api-key 头为准即可。
            pass
        api_key = (provider.get("apiKey") or "").strip()
        if api_key:
            headers["x-goog-api-key"] = api_key
        payload = {
            "contents": [{
                "role": "user",
                "parts": [
                    {"text": SEGMENT_PROMPT},
                    {"inline_data": {"mime_type": mime or "image/png", "data": data_b64}},
                ],
            }],
            "generationConfig": {
                "responseMimeType": "application/json",
                "thinkingConfig": {"thinkingLevel": thinking_level},
            },
        }
        return url, headers, query_extra, payload, api_format

    # openai 兼容（含自定义走 openai 的 gemini 模型）
    base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
    url = task_queue.build_api_url(base_url, "/chat/completions") if hasattr(task_queue, "build_api_url") else api_config.build_api_url(base_url, "/chat/completions")
    headers, query_extra = task_queue._auth_headers(provider)
    data_url = f"data:{mime or 'image/png'};base64,{data_b64}"
    # 注意：不要带 response_format=json_object。实测部分 OpenAI 兼容网关
    # 会把该值原样回显成识别文本（{"type":"json_object"}），真正的
    # 识别结果根本不生成，最终在解析层报「识别结果不是数组」。
    # 输出格式靠 SEGMENT_PROMPT 约束，解析层兼容数组/对象包裹两种形态。
    payload = {
        "model": model,
        "temperature": 0,
        "messages": [{
            "role": "user",
            "content": [
                {"type": "text", "text": SEGMENT_PROMPT},
                {"type": "image_url", "image_url": {"url": data_url}},
            ],
        }],
    }
    if stream:
        payload["stream"] = True
    return url, headers, query_extra, payload, api_format


def _content_to_text(content):
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        return "\n".join(
            p.get("text") or "" for p in content
            if isinstance(p, dict) and isinstance(p.get("text"), str)
            and not p.get("thought"))
    return ""


def _chunk_deltas(chunk, api_format):
    """把一个流式 chunk（或整包响应）拆成增量：[(kind, delta)]，kind=reasoning/content。"""
    out = []
    if not isinstance(chunk, dict):
        return out
    if api_format == "gemini":
        parts = (((chunk.get("candidates") or [{}])[0] or {}).get("content") or {}).get("parts") or []
        for p in parts:
            if isinstance(p, dict) and isinstance(p.get("text"), str) and p.get("text"):
                out.append(("reasoning" if p.get("thought") else "content", p["text"]))
        return out
    choices = chunk.get("choices") or []
    if choices:
        first = choices[0] or {}
        node = first.get("delta") or first.get("message") or {}
        for key in ("reasoning_content", "reasoning", "thinking"):
            val = node.get(key)
            if isinstance(val, str) and val:
                out.append(("reasoning", val))
            elif isinstance(val, list):
                txt = "".join(p.get("text") or "" for p in val
                              if isinstance(p, dict) and isinstance(p.get("text"), str))
                if txt:
                    out.append(("reasoning", txt))
        txt = _content_to_text(node.get("content") or "")
        if txt:
            out.append(("content", txt))
    return out


def _stream_once(provider, url, headers, query_extra, payload, api_format):
    """流式请求一次，逐个 yield (kind, delta)。网关不支持流式而回整包 JSON 时按整包拆一次。"""
    params = {query_extra[0]: query_extra[1]} if query_extra else None
    with image_http.build_client(provider, timeout=TIMEOUT, base_url=url) as client:
        with client.stream("POST", url, headers=headers, params=params, json=payload) as response:
            if response.status_code >= 400:
                body = response.read().decode("utf-8", "ignore")[:300]
                raise SegmentError(f"识别服务返回 {response.status_code}：{body}")
            for line in response.iter_lines():
                if not line:
                    continue
                s = line.strip()
                if s.startswith(":"):
                    continue
                data_str = s[6:].strip() if s.startswith("data:") else s
                if data_str == "[DONE]":
                    break
                if not data_str.startswith("{"):
                    continue
                try:
                    chunk = json.loads(data_str)
                except ValueError:
                    continue
                for kind, delta in _chunk_deltas(chunk, api_format):
                    yield kind, delta


def stream_segment_model(provider, model, image_bytes, mime):
    """流式调用识别模型，逐个 yield (kind, delta)。

    kind='reasoning' 是模型思考增量，kind='content' 是识别 JSON 增量。
    瞬时断连/502/503/504 且尚未产出任何增量时重试一次（不换模型）；
    已经开始输出后出错则直接抛错，避免拼接出半截脏数据冒充结果。
    """
    if httpx is None:
        raise SegmentError("缺少 httpx 依赖，无法调用识别模型")
    url, headers, query_extra, payload, api_format = _build_request(
        provider, model, image_bytes, mime, stream=True)
    last_exc = None
    for attempt in range(2):
        emitted = False
        try:
            for kind, delta in _stream_once(provider, url, headers, query_extra, payload, api_format):
                emitted = True
                yield kind, delta
            return
        except SegmentError as exc:
            last_exc = exc
            if emitted:
                raise
            if attempt == 0 and ("502" in str(exc) or "503" in str(exc) or "504" in str(exc)):
                time.sleep(3)
                continue
            raise
        except Exception as exc:  # noqa: BLE001 - 瞬时断连重试一次
            last_exc = exc
            if emitted:
                raise SegmentError(f"识别请求失败：{exc}")
            if attempt == 0:
                time.sleep(3)
                continue
            raise SegmentError(f"识别请求失败：{last_exc}")


def call_segment_model(provider, model, image_bytes, mime):
    """调用一次识别模型，返回 (识别文本, 思考内容)。思考内容可能为空串。"""
    url, headers, query_extra, payload, api_format = _build_request(
        provider, model, image_bytes, mime, stream=False)
    data = _post(provider, url, headers, query_extra, payload)
    reasoning = _extract_reasoning(data)
    if api_format == "gemini":
        parts = (((data.get("candidates") or [{}])[0] or {}).get("content") or {}).get("parts") or []
        texts = [p.get("text") for p in parts if isinstance(p, dict) and isinstance(p.get("text"), str) and not p.get("thought")]
        return "\n".join(texts), reasoning
    try:
        return task_queue._extract_text(data) or "", reasoning
    except Exception:
        choices = data.get("choices") or []
        msg = ((choices[0] or {}).get("message") or {}) if choices else {}
        return _content_to_text(msg.get("content") or ""), reasoning


def _clamp1000(v):
    try:
        n = float(v)
    except (TypeError, ValueError):
        return None
    if n != n:  # NaN
        return None
    return int(round(max(0, min(1000, n))))


def parse_segment_response(text):
    """从模型文本里抠出 JSON 数组并逐项校验，返回 [{label, box_2d, polygon}]。"""
    if not text or not text.strip():
        raise SegmentError("识别模型没有返回内容")
    raw = text.strip()
    # 去围栏
    raw = re.sub(r"^```(?:json)?\s*", "", raw)
    raw = re.sub(r"\s*```$", "", raw)
    parsed = None
    try:
        parsed = json.loads(raw)
    except ValueError:
        start = raw.find("[")
        end = raw.rfind("]")
        if start >= 0 and end > start:
            try:
                parsed = json.loads(raw[start:end + 1])
            except ValueError:
                parsed = None
        if parsed is None:
            # json_object 模式可能返回 {"objects": [...]}
            s2, e2 = raw.find("{"), raw.rfind("}")
            if s2 >= 0 and e2 > s2:
                try:
                    obj = json.loads(raw[s2:e2 + 1])
                    if isinstance(obj, dict):
                        for key in ("objects", "segments", "items", "result"):
                            if isinstance(obj.get(key), list):
                                parsed = obj[key]
                                break
                except ValueError:
                    pass
    if parsed is None:
        raise SegmentError("识别结果不是合法 JSON")
    if isinstance(parsed, dict):
        for key in ("objects", "segments", "items", "result"):
            if isinstance(parsed.get(key), list):
                parsed = parsed[key]
                break
    if not isinstance(parsed, list):
        raise SegmentError("识别结果不是数组")

    out = []
    seen = set()
    for item in parsed:
        if not isinstance(item, dict):
            continue
        label = str(item.get("label") or item.get("name") or "").strip()
        if not label:
            continue
        box = item.get("box_2d") or item.get("box") or item.get("bbox")
        if not isinstance(box, (list, tuple)) or len(box) != 4:
            continue
        vals = [_clamp1000(v) for v in box]
        if any(v is None for v in vals):
            continue
        ymin, xmin, ymax, xmax = vals
        if xmax <= xmin or ymax <= ymin:
            continue
        poly_raw = item.get("polygon") or item.get("mask") or item.get("points") or []
        polygon = []
        if isinstance(poly_raw, list):
            for pt in poly_raw:
                if isinstance(pt, (list, tuple)) and len(pt) >= 2:
                    x, y = _clamp1000(pt[0]), _clamp1000(pt[1])
                    if x is not None and y is not None:
                        polygon.append([x, y])
                elif isinstance(pt, dict):
                    x = _clamp1000(pt.get("x"))
                    y = _clamp1000(pt.get("y"))
                    if x is not None and y is not None:
                        polygon.append([x, y])
        if len(polygon) < 3:
            polygon = []
        key = (label, ymin, xmin, ymax, xmax)
        if key in seen:
            continue
        seen.add(key)
        out.append({"label": label, "box_2d": [ymin, xmin, ymax, xmax], "polygon": polygon})
    return out


def recognize(db, image_bytes, mime):
    """完整识别：解析预设 → 调模型 → 校验。返回 (model, objects, reasoning)。"""
    provider, model = resolve_segment_target(db)
    text, reasoning = call_segment_model(provider, model, image_bytes, mime)
    objects = parse_segment_response(text)
    if not objects:
        raise SegmentError("识别模型没有返回可用物体")
    return model, objects, reasoning
