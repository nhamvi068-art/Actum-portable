#!/usr/bin/env python3
"""
Magpie API Configuration — provider/channel settings ported from OpenTu 1.1.29.

OpenTu ships two parallel provider-configuration systems:

  * System A (``ProviderProfile``) — a multi-provider list with auth types,
    capability flags, model discovery, pricing metadata and encrypted keys.
    Source: packages/drawnix/src/utils/settings-types.ts
  * System B (``ModelChannel``) — a flat channel list where every channel
    carries a baseUrl / apiKey / apiFormat and a list of models, each tagged
    with a capability. Source: workflow-mode/web/src/stores/use-config-store.ts

Magpie stores both shapes in a single ``providers`` table and exposes them
through the same REST surface the gallery UI consumes.
"""

import json
import copy
import functools
import re
import time
import uuid

try:
    import httpx
except ImportError:  # pragma: no cover - httpx is a hard dependency at runtime
    httpx = None

try:
    from . import image_http
except ImportError:  # pragma: no cover - loose-script execution
    import image_http


# ── Capability keywords (OpenTu use-config-store.ts:154-167) ──────────────

VIDEO_KEYWORDS = ["video", "sora", "veo", "kling", "wan", "hailuo"]
AUDIO_KEYWORDS = ["audio", "tts", "speech", "voice", "music", "sound"]
IMAGE_KEYWORDS = [
    "seedream", "gpt-image", "image", "nano-banana", "dall-e", "dalle",
    "imagen", "flux", "sdxl", "stable-diffusion", "midjourney",
]

MODEL_CAPABILITIES = ["image", "video", "text", "audio"]

# OpenTu use-config-store.ts:77-80
OPENAI_BASE_URL = "https://api.tu-zi.com"
GEMINI_BASE_URL = "https://generativelanguage.googleapis.com"
# Anthropic Messages API（Claude）。见 chat/providers.py 的 AnthropicAdapter。
ANTHROPIC_BASE_URL = "https://api.anthropic.com"

# ── 全局默认文本模型 ───────────────────────────────────────────────────
#
# 「模型预设 → 文本」是默认文本模型的唯一真相（见 ``apply_preset_defaults``）。
# 但当激活预设没有配文本路由时（刚初始化、或者用户清空了它），对话助手
# 仍然需要一个兜底 —— 这个常量就是那个兜底。
#
# 它是**裸模型名**，不是 ``providerId::model``：供应商是运行时才知道的
# （用户可能在 TuZi、自建网关、DeepSeek 官方之间任意配置），所以后端
# 按「谁拥有这个模型」去反查供应商（``llm._provider_owning_model``）。
DEFAULT_TEXT_MODEL = "deepseek-v4.1-flash-1017"

# ── 全局默认图片模型 ───────────────────────────────────────────────────
#
# 与 ``DEFAULT_TEXT_MODEL`` 同理：「模型预设 → 图片」是默认图片模型的
# 唯一真相，而这个常量是预设尚未配置时的兜底。
#
# 它同样是**裸模型名** —— 渠道由运行时按「谁拥有这个模型」反查
# （见 ``resolve_route_channel`` 与 ``llm._provider_owning_model``）。
DEFAULT_IMAGE_MODEL = "gpt-image-2.5-sunburst"

# OpenTu settings-dialog.tsx PROVIDER_TYPE_OPTIONS
PROVIDER_TYPE_OPTIONS = [
    ("openai-compatible", "OpenAI 兼容"),
    ("gemini-compatible", "Gemini 兼容"),
    # Claude —— 走 Anthropic Messages API（见 chat/providers.py 的
    # AnthropicAdapter）。请求体、流式格式、认证头三样都跟 OpenAI
    # 不一样，必须让用户在「接口类型」里选它。
    ("anthropic-compatible", "Anthropic 兼容"),
    ("custom", "自定义"),
]

# 供应商类型 → 协议格式。
#
# ``providerType`` 是设置页里用户选的那个（面向人的分类），
# ``apiFormat`` 是真正发请求时用的协议名（面向机器）。两者不是
# 一一对应的 —— 「自定义」可以落在任意协议上。
PROVIDER_TYPE_TO_API_FORMAT = {
    "openai-compatible": "openai",
    "gemini-compatible": "gemini",
    "anthropic-compatible": "anthropic",
    "custom": "openai",
}

PROVIDER_AUTH_TYPES = ["bearer", "header", "query", "custom"]

IMAGE_API_COMPATIBILITY_OPTIONS = [
    "auto",
    "openai-gpt-image",
    "tuzi-gpt-image",
    "openai-compatible-basic",
]

DEFAULT_CAPABILITIES = {
    "supportsModelsEndpoint": True,
    "supportsText": True,
    "supportsImage": True,
    "supportsVideo": False,
    "supportsAudio": False,
    "supportsTools": False,
}

MODEL_DISCOVERY_TIMEOUT = 10.0
PROVIDER_TEST_TIMEOUT = 15.0


# ── URL helpers (OpenTu use-config-store.ts:517-522) ─────────────────────

# OpenTu provider-base-url.ts — the canonical TuZi model base URL.
DEFAULT_MODEL_API_BASE_URL = "https://api.tu-zi.com/v1"

# Hosts that must always be served over TLS (OpenTu provider-base-url.ts).
TUZI_HOST_SUFFIXES = (".tu-zi.com",)


def default_base_url_for_api_format(api_format):
    """OpenTu use-config-store.ts:507-510 defaultBaseUrlForApiFormat.

    加上 ``anthropic`` —— Claude 的默认地址与 OpenAI / Gemini 都不同。
    """
    if api_format == "gemini":
        return GEMINI_BASE_URL
    if api_format == "anthropic":
        return ANTHROPIC_BASE_URL
    return OPENAI_BASE_URL


def normalize_api_format(api_format):
    """OpenTu use-config-store.ts:512-514 normalizeApiFormat.

    加上 ``anthropic`` —— Claude 用的是 Messages API，与 OpenAI 的
    请求体/流式格式都不同（见 ``chat/providers.py`` 的
    ``AnthropicAdapter``）。

    认得的别名：``claude`` / ``anthropic`` / ``anthropic_messages``。
    认不出的退回 ``openai`` —— 兼容网关最多。
    """
    value = (api_format or "").strip().lower()
    if value == "gemini":
        return "gemini"
    if value in ("anthropic", "claude", "anthropic_messages"):
        return "anthropic"
    return "openai"


def api_format_for_provider_type(provider_type, fallback_api_format=None):
    """供应商类型 → 协议格式。

    设置页里用户选的是「接口类型」（``providerType``），但真正发
    请求时要看的是协议（``apiFormat``）。两者分开存，换类型时
    两个都要跟着换 —— 否则选了 Claude 却按 OpenAI 的请求体发出去，
    上游会返回一堆看不懂的 400。

    ``fallback_api_format`` 是「自定义」类型用的：自定义可以落在
    任意协议上，所以保留它已有的 ``apiFormat``。
    """
    value = (provider_type or "").strip().lower()
    if value == "custom":
        return normalize_api_format(fallback_api_format)
    return PROVIDER_TYPE_TO_API_FORMAT.get(value, "openai")


def build_api_url(base_url, path):
    """OpenTu use-config-store.ts:517-522 buildApiUrl — ensure a /v1 segment."""
    normalized = (base_url or "").strip().rstrip("/")
    if not normalized:
        return ""
    api_base = normalized if normalized.lower().endswith("/v1") else f"{normalized}/v1"
    return f"{api_base}{path}"


def strip_trailing_api_version(base_url):
    """OpenTu use-config-store.ts:408-410."""
    return re.sub(r"/v1$", "", (base_url or "").strip(), flags=re.IGNORECASE)


def normalize_endpoint_url(base_url):
    """OpenTu provider-endpoint-utils.ts normalizeEndpointUrl."""
    normalized = (base_url or "").strip().rstrip("/")
    if not normalized:
        return ""
    normalized = re.sub(r"^https?://", "", normalized)
    return f"https://{normalized}"


def normalize_model_api_base_url(url):
    """OpenTu provider-base-url.ts ``normalizeModelApiBaseUrl``.

    The rules, in order:

      1. Trim whitespace and trailing slashes.
      2. ``*.tu-zi.com`` hosts are forced onto ``https`` (the TuZi sites
         redirect plaintext traffic and would otherwise drop the key).
      3. A trailing ``/models`` segment is removed — the base URL points at
         the API root, not at the model list.
      4. A ``/v1`` segment is appended when missing.
    """
    normalized = (url or "").strip().rstrip("/")
    if not normalized:
        return DEFAULT_MODEL_API_BASE_URL

    # TuZi sites only serve TLS.
    if re.match(r"^http://", normalized, flags=re.IGNORECASE):
        host = re.sub(r"^https?://", "", normalized).split("/")[0].lower()
        if any(host == suffix.lstrip(".") or host.endswith(suffix)
               for suffix in TUZI_HOST_SUFFIXES):
            normalized = "https://" + normalized[len("http://"):]

    # Strip a trailing /models segment.
    normalized = re.sub(r"/models$", "", normalized, flags=re.IGNORECASE).rstrip("/")
    if not normalized:
        return DEFAULT_MODEL_API_BASE_URL

    if not re.search(r"/v\d+$", normalized):
        normalized = f"{normalized}/v1"
    return normalized


def endpoint_origin(url):
    """Return the ``scheme://host[:port]`` origin of a URL (or '')."""
    normalized = (url or "").strip()
    if not normalized:
        return ""
    match = re.match(r"^(https?://[^/?#]+)", normalized, flags=re.IGNORECASE)
    if not match:
        return ""
    return match.group(1).rstrip("/")


def guess_capability(name):
    """OpenTu use-config-store.ts:161-167 guessCapability."""
    value = (name or "").lower()
    if any(keyword in value for keyword in VIDEO_KEYWORDS):
        return "video"
    if any(keyword in value for keyword in AUDIO_KEYWORDS):
        return "audio"
    if any(keyword in value for keyword in IMAGE_KEYWORDS):
        return "image"
    return "text"


# ── Vendor inference (OpenTu runtime-model-discovery.ts) ───────────────
#
# The keyword table is *order sensitive*: the first entry that matches
# wins, so more specific vendors must come before the generic ones.

VENDOR_KEYWORD_TABLE = [
    ("openai", ["gpt-", "gpt4", "gpt3", "chatgpt", "dall-e", "dalle", "sora", "o1", "o3", "o4"]),
    ("anthropic", ["claude", "sonnet", "opus", "haiku"]),
    ("google", ["gemini", "imagen", "veo", "gemma", "nano-banana"]),
    ("deepseek", ["deepseek"]),
    ("xai", ["grok"]),
    ("midjourney", ["midjourney"]),
    ("stability", ["stable-diffusion", "sdxl", "stability"]),
    ("black-forest-labs", ["flux", "black-forest"]),
    ("ideogram", ["ideogram"]),
    ("recraft", ["recraft"]),
    ("runway", ["runway", "gen-3", "gen3"]),
    ("kling", ["kling"]),
    ("minimax", ["minimax", "hailuo"]),
    ("wan", ["wan2", "wan-2", "wanx"]),
    ("luma", ["luma", "ray2"]),
    ("pika", ["pika"]),
    ("moonshot", ["moonshot", "kimi"]),
    ("zhipu", ["glm", "zhipu", "chatglm"]),
    ("qwen", ["qwen", "qwq"]),
    ("mistral", ["mistral", "mixtral"]),
    ("meta", ["llama", "meta-llama"]),
    ("cohere", ["command-r", "command-r-plus"]),
    ("bytedance", ["doubao", "seedream", "seedance", "volc"]),
    ("baidu", ["ernie", "wenxin", "qianfan"]),
]

# The brand palettes used by the discovery dialog. Each entry carries the
# label shown in the UI plus the accent / surface / border colours that the CSS
# variables ``--vendor-accent`` etc. are derived from.
#
# These live in ``vendor_brand_data.py``, which is generated by
# ``scripts/extract_vendor_brands.py`` from OpenTu's
# ``shared/ModelVendorBrand.tsx``. The browser loads the same data through
# ``/static/model-vendor-brand.js``, so the server and the UI cannot drift
# apart on what a vendor looks like.
from .vendor_brand_data import MODEL_VENDOR_BRANDS

# The models Magpie knows by heart — the server-side half of the client
# catalogue (``static/model-catalog.js``). The model discovery merges it
# into the discovered models so a known model keeps its description, its
# short name and its tags (OpenTu ``adaptRuntimeModel``).
from .known_models import known_model_metadata


def infer_vendor_by_keywords(model_id):
    """OpenTu runtime-model-discovery.ts ``inferVendorByKeywords``.

    The keyword table is order sensitive — the first vendor whose keyword
    appears in the model id wins. Returns ``None`` when nothing matches.
    """
    value = str(model_id or "").lower()
    if not value:
        return None
    for vendor, keywords in VENDOR_KEYWORD_TABLE:
        for keyword in keywords:
            if keyword in value:
                return vendor
    return None


def infer_vendor(model):
    """OpenTu runtime-model-discovery.ts ``inferVendor``.

    ``owned_by`` wins when the upstream supplied a known vendor; keyword
    matching is the fallback.
    """
    if not isinstance(model, dict):
        return infer_vendor_by_keywords(model)

    owned_by = (model.get("owned_by") or model.get("ownedBy") or "").strip().lower()
    if owned_by:
        if owned_by in MODEL_VENDOR_BRANDS:
            return owned_by
        matched = infer_vendor_by_keywords(owned_by)
        if matched:
            return matched

    model_id = model.get("id") or model.get("name") or model.get("model") or ""
    return infer_vendor_by_keywords(model_id)


def get_discovery_vendor_label(vendor):
    """Human label for a vendor key (falls back to the key itself)."""
    brand = MODEL_VENDOR_BRANDS.get(vendor or "")
    if brand:
        return brand["label"]
    return vendor or "其他"


def get_model_vendor_palette(vendor):
    """Return the ``{accent, surface, border}`` palette for a vendor."""
    brand = MODEL_VENDOR_BRANDS.get(vendor or "") or MODEL_VENDOR_BRANDS["other"]
    return {
        "accent": brand["accent"],
        "surface": brand["surface"],
        "border": brand["border"],
        "label": brand["label"],
    }


# ── Model display ordering (OpenTu model-sort.ts) ─────────────────────
#
# A ten-level priority waterfall. Each level returns ``None`` when it
# cannot decide, so the comparison falls through to the next level.

# Tokens that never carry meaning for ordering purposes.
MODEL_NAME_ORDER_STOP_WORDS = {
    "a", "an", "the", "of", "for", "and", "or", "to", "in", "on", "by",
    "with", "at", "from", "up", "via", "plus", "pro", "max", "turbo",
    "preview", "beta", "experimental", "exp", "latest", "default",
}


def get_model_name_order_key(name):
    """OpenTu model-sort.ts ``getModelNameOrderKey``.

    Splits a model name into comparable tokens: lowercase, split on
    non-alphanumeric boundaries and stop words removed.
    """
    value = str(name or "").lower()
    tokens = [token for token in re.split(r"[^a-z0-9]+", value) if token]
    meaningful = [token for token in tokens if token not in MODEL_NAME_ORDER_STOP_WORDS]
    return meaningful or tokens


def _version_vector(text):
    """Extract a comparable version vector from a string.

    ``gpt-4o-2024-08-06`` → ``(4, 0, 2024, 8, 6)``.
    """
    numbers = [int(part) for part in re.findall(r"\d+", str(text or ""))]
    return tuple(numbers)


def _model_tier_weight(model):
    """Weight for the model's "tier" (flagship / pro / mini / nano …)."""
    value = str(model.get("id") or model.get("name") or "").lower()
    if "ultra" in value:
        return 5
    if "max" in value:
        return 4
    if "pro" in value:
        return 3
    if "plus" in value:
        return 2
    if "mini" in value:
        return 1
    if "nano" in value:
        return 0
    return 2


def _model_quality_weight(model):
    """Weight for the model's output quality tier (hd / high quality …)."""
    value = str(model.get("id") or model.get("name") or "").lower()
    if "hd" in value or "4k" in value:
        return 3
    if "hq" in value or "high" in value:
        return 2
    if "standard" in value or "sd" in value:
        return 0
    return 1


def compare_models_by_display_priority(left, right):
    """OpenTu model-sort.ts ``compareModelsByDisplayPriority``.

    Returns a negative number when ``left`` sorts before ``right``.
    """
    def level(result):
        return result

    # 1. explicit sortOrder
    left_order = left.get("sortOrder")
    right_order = right.get("sortOrder")
    if isinstance(left_order, (int, float)) and isinstance(right_order, (int, float)):
        if left_order != right_order:
            return level(-1 if left_order < right_order else 1)

    # 2. recommendedScore
    left_score = left.get("recommendedScore")
    right_score = right.get("recommendedScore")
    if isinstance(left_score, (int, float)) and isinstance(right_score, (int, float)):
        if left_score != right_score:
            return level(-1 if left_score > right_score else 1)

    # 3. "new" badge
    if bool(left.get("isNew")) != bool(right.get("isNew")):
        return level(-1 if left.get("isNew") else 1)

    # 4. name key (token-wise)
    left_key = get_model_name_order_key(left.get("id") or left.get("name"))
    right_key = get_model_name_order_key(right.get("id") or right.get("name"))
    if left_key != right_key:
        return level(-1 if left_key < right_key else 1)

    # 5. version vector
    left_version = _version_vector(left.get("id") or left.get("name"))
    right_version = _version_vector(right.get("id") or right.get("name"))
    if left_version != right_version:
        return level(-1 if left_version < right_version else 1)

    # 6. tier weight
    left_tier = _model_tier_weight(left)
    right_tier = _model_tier_weight(right)
    if left_tier != right_tier:
        return level(-1 if left_tier > right_tier else 1)

    # 7. quality weight
    left_quality = _model_quality_weight(left)
    right_quality = _model_quality_weight(right)
    if left_quality != right_quality:
        return level(-1 if left_quality > right_quality else 1)

    # 8. VIP flag
    if bool(left.get("isVip")) != bool(right.get("isVip")):
        return level(-1 if left.get("isVip") else 1)

    # 9. fallback — createdAt (newest first)
    left_created = left.get("createdAt") or 0
    right_created = right.get("createdAt") or 0
    if left_created != right_created:
        return level(-1 if left_created > right_created else 1)

    # 10. terminal comparison — plain name comparison
    left_name = str(left.get("id") or left.get("name") or "")
    right_name = str(right.get("id") or right.get("name") or "")
    if left_name == right_name:
        return 0
    return -1 if left_name < right_name else 1


def sort_models_by_display_priority(models):
    """Return the models sorted with OpenTu's display priority waterfall."""
    return sorted(list(models or []), key=functools.cmp_to_key(compare_models_by_display_priority))


# ── Model helpers ───────────────────────────────────────────────────────

def normalize_channel_models(models):
    """OpenTu use-config-store.ts:322-334 normalizeChannelModels.

    Besides the model id and its capability, an entry may carry the
    *interface binding* the user configured by hand (OpenTu
    ``ProviderCatalogManualBinding``): the protocol, the submit path, the
    poll path and the manual-HTTP template. Those fields survive the
    round-trip through the database — without them a custom interface would
    be silently downgraded to the built-in routes on the next save.
    """
    seen = set()
    result = []
    for item in models or []:
        if isinstance(item, str):
            name = item.strip()
            capability = guess_capability(name)
            script = None
            binding = None
        else:
            name = (item.get("name") or "").strip()
            capability = item.get("capability") or guess_capability(name)
            script = (item.get("script") or "").strip() or None
            binding = normalize_model_binding(item.get("binding"))
        if not name:
            continue
        identity = f"{capability}::{name}"
        if identity in seen:
            continue
        seen.add(identity)
        entry = {"name": name, "capability": capability}
        if script:
            entry["script"] = script
        if binding:
            entry["binding"] = binding
        # The metadata the built-in catalogue knows about a model. The
        # model discovery merges it into the discovered models, but the
        # normalisation rebuilt the entry from scratch and threw it away
        # — a discovered Nano Banana 2.1 then showed up without its
        # description, its tags or its recommended score (OpenTu
        # ``runtime-model-discovery.ts:1294-1340``, where the static
        # contract always wins for a known model).
        for key in ("label", "description", "shortLabel", "shortCode"):
            value = item.get(key) if isinstance(item, dict) else None
            if value:
                entry[key] = value
        if isinstance(item, dict):
            if item.get("isVip") is not None:
                entry["isVip"] = item["isVip"]
            if isinstance(item.get("tags"), list):
                entry["tags"] = list(item["tags"])
            if item.get("recommendedScore") is not None:
                entry["recommendedScore"] = item["recommendedScore"]
        result.append(entry)
    return result


def normalize_model_binding(binding):
    """Normalise a hand-configured interface binding.

    Returns ``None`` when the entry carries no usable binding, so a plain
    model list stays exactly as it was before.
    """
    if not isinstance(binding, dict):
        return None
    protocol = str(binding.get("protocol") or "").strip()
    submit_path = str(binding.get("submitPath") or "").strip()
    if not protocol and not submit_path:
        return None

    result = {
        "protocol": protocol or "custom-http",
        "submitPath": submit_path,
    }
    for key in ("requestSchema", "responseSchema"):
        value = str(binding.get(key) or "").strip()
        if value:
            result[key] = value
    strategy = str(binding.get("baseUrlStrategy") or "").strip()
    if strategy in ("preserve", "trim-v1", "ensure-v1"):
        result["baseUrlStrategy"] = strategy
    poll_path = str(binding.get("pollPathTemplate") or "").strip()
    if poll_path:
        result["pollPathTemplate"] = poll_path

    metadata = binding.get("metadata")
    if isinstance(metadata, dict):
        clean_metadata = {}
        # The text/image capability metadata carries the reference-image
        # ceiling (``maxImageCount``) — OpenTu keeps it on the binding
        # (``provider-routing/types.ts:120-139``) and reads it back through
        # ``getTextBindingMaxImageCount``. Dropping it here would make every
        # model fall back to the default ceiling.
        for key in ("text", "image"):
            section = metadata.get(key)
            if isinstance(section, dict):
                clean_metadata[key] = normalize_binding_capability_metadata(section)
        manual_http = metadata.get("manualHttp")
        if isinstance(manual_http, dict):
            clean_metadata["manualHttp"] = normalize_manual_http_template(manual_http)
        if clean_metadata:
            result["metadata"] = clean_metadata
    return result


def normalize_binding_capability_metadata(section):
    """Normalise one capability section of a binding's metadata.

    Only the fields OpenTu's ``ProviderTextBindingMetadata`` /
    ``ProviderImageBindingMetadata`` declare are kept, so a hand-edited
    payload cannot smuggle arbitrary keys into the stored binding.
    """
    result = {}
    if "supportsImageInput" in section:
        result["supportsImageInput"] = bool(section.get("supportsImageInput"))
    image_input_mode = str(section.get("imageInputMode") or "").strip()
    if image_input_mode:
        result["imageInputMode"] = image_input_mode
    max_image_count = section.get("maxImageCount")
    if isinstance(max_image_count, (int, float)) and not isinstance(max_image_count, bool):
        count = int(max_image_count)
        if count > 0:
            result["maxImageCount"] = count
    if "supportsMask" in section:
        result["supportsMask"] = bool(section.get("supportsMask"))
    action = str(section.get("action") or "").strip()
    if action in ("generation", "edit"):
        result["action"] = action
    # OpenTu ``provider-routing/types.ts:134-138`` — a provider that
    # explicitly supports semantic layer decomposition responses declares it
    # on the image binding metadata. Dropping it here would make the
    # capability invisible to the executor.
    layer_decomposition = section.get("layerDecomposition")
    if isinstance(layer_decomposition, dict):
        enabled = bool(layer_decomposition.get("enabled"))
        path = str(layer_decomposition.get("path") or "").strip()
        result["layerDecomposition"] = {
            "enabled": enabled,
            **({"path": path} if path else {}),
        }
    return result


def normalize_manual_http_template(template):
    """Normalise the manual-HTTP template of a custom interface."""
    if not isinstance(template, dict):
        return {}
    result = {}
    method = str(template.get("method") or "").strip().upper()
    if method in ("GET", "POST", "PUT", "PATCH", "DELETE"):
        result["method"] = method
    body_type = str(template.get("bodyType") or "").strip()
    if body_type in ("json", "form-data", "raw", "none"):
        result["bodyType"] = body_type
    headers = template.get("headers")
    if isinstance(headers, dict):
        clean = {str(key): str(value) for key, value in headers.items() if str(key).strip()}
        if clean:
            result["headers"] = clean
    body_template = template.get("bodyTemplate")
    if isinstance(body_template, str) and body_template.strip():
        result["bodyTemplate"] = body_template
    form_fields = template.get("formFields")
    if isinstance(form_fields, list):
        clean_fields = []
        for item in form_fields:
            if not isinstance(item, dict):
                continue
            name = str(item.get("name") or "").strip()
            if not name:
                continue
            entry = {"name": name, "value": str(item.get("value") or "")}
            kind = str(item.get("kind") or "text").strip()
            entry["kind"] = kind if kind in ("text", "file", "file-list") else "text"
            filename = item.get("filename")
            if isinstance(filename, str) and filename.strip():
                entry["filename"] = filename
            clean_fields.append(entry)
        if clean_fields:
            result["formFields"] = clean_fields
    response_kind = str(template.get("responseKind") or "").strip()
    if response_kind in ("text", "image", "task", "audio"):
        result["responseKind"] = response_kind
    for key in ("responsePaths", "pollResponsePaths"):
        paths = template.get(key)
        if isinstance(paths, dict):
            clean_paths = {str(k): str(v) for k, v in paths.items() if str(v).strip()}
            if clean_paths:
                result[key] = clean_paths
    return result


def encode_channel_model(channel_id, model):
    """OpenTu use-config-store.ts:419-421."""
    return f"{channel_id}::{model.strip()}"


def decode_channel_model(value):
    """OpenTu use-config-store.ts:426-431."""
    index = (value or "").find("::")
    if index < 0:
        return None
    return {
        "channelId": value[:index],
        "model": value[index + 2:],
    }


def model_option_name(value):
    """OpenTu use-config-store.ts:433-435."""
    decoded = decode_channel_model(value)
    return decoded["model"] if decoded else value


# ── Interface binding inference (OpenTu provider-routing) ──────────────
#
# OpenTu never asks the user how many reference images a model accepts.
# The ceiling lives on the *interface binding* — the object that says how a
# model is called — and the binding is inferred at runtime from the provider
# type and the model id (``provider-routing/binding-inference.ts``).
#
# The settings dialog has no input for it: the only mention of
# ``maxImageCount`` there is the *type* of the metadata field
# (``settings-dialog.tsx:258-267``), never a control.

# OpenTu provider-routing/text-binding-capabilities.ts:6
DEFAULT_TEXT_IMAGE_INPUT_LIMIT = 6

# The image families that carry their own ceiling on the binding metadata
# (``binding-inference.ts:416, 480, 566, 595``).
FLUX_3_IMAGE_MAX_IMAGE_COUNT = 10
NANO_BANANA_21_MAX_IMAGE_COUNT = 14
NANO_BANANA_3_MAX_IMAGE_COUNT = 14
GPT_IMAGE_EDIT_MAX_IMAGE_COUNT = 16

# OpenTu image-request-schemas.ts:8-21 — the aliases the Tuzi gateway
# accepts for its GPT Image dialect.
TUZI_GPT_IMAGE_LEGACY_ALIASES = ("image-2", "image2")

# OpenTu image-request-schemas.ts:7 — the canonical model id the legacy
# aliases fall back to.
TUZI_GPT_IMAGE_MODEL_ID = "gpt-image-2"

# OpenTu binding-inference.ts:290-303 — the model ids that are assumed to
# understand images when the provider type does not decide it.
VISION_MODEL_KEYWORDS = (
    "gemini", "gpt-4o", "gpt-4.1", "gpt-4.5", "qwen-vl", "llava",
    "internvl", "minicpm-v", "glm-4v", "yi-vl", "vision", "multimodal",
)

VISION_MODEL_TAGS = (
    "vision", "multimodal", "vl", "image-input", "image-understanding",
)


def is_tuzi_base_url(base_url):
    """Whether the base URL speaks the TuZi dialect.

    Ported from OpenTu ``isTuziCompatibleBaseUrl``
    (``tuzi-api-endpoints.ts:120-134``): the six trusted API nodes
    **or** any host under ``tu-zi.com``.

    This is the **wide** check. The old implementation was narrower in
    one way (it only knew the ``*.tu-zi.com`` family and missed
    ``api.sydney-ai.com``, ``api.ourzhishi.top`` and
    ``apisz.ourzhishi.top`` — the addresses Magpie's own ``default``
    channel uses) and wider in another (it accepted ``*.tu-zi.com``
    hosts that are not API nodes at all, such as the request-id CORS
    nodes ``bus.tu-zi.com``).

    The gap was not cosmetic: a gpt-image request with reference images
    on a non-TuZi channel takes the multipart ``/images/edits`` route —
    the route the gateway stalls on — instead of the JSON
    ``/images/generations`` route.

    Note the two neighbouring predicates, they are **not** the same:

    * :func:`is_tuzi_api_host` — the narrow check (the six API hosts).
      It answers 「does the gateway read the resolution tier out of the
      ``generationConfig`` extension」.
    * :func:`magpie.tuzi.is_trusted_tuzi_origin` — the ten trusted
      origins (the six API hosts plus the four request-id CORS nodes).
      It answers 「may this origin carry the request id and take part in
      the node failover」.
    """
    try:
        from . import tuzi as tuzi_module
    except ImportError:  # pragma: no cover - loose-script execution
        import tuzi as tuzi_module

    normalized = (base_url or "").strip().rstrip("/").lower()
    if not normalized:
        return False
    if not normalized.startswith(("http://", "https://")):
        normalized = "https://" + normalized
    host = re.sub(r"^https?://", "", normalized).split("/")[0].split(":")[0]
    if host == "tu-zi.com" or host.endswith(".tu-zi.com"):
        return True
    return tuzi_module.is_trusted_tuzi_origin(host)


def is_tuzi_api_host(base_url):
    """Whether the base URL is one of the six TuZi **API** hosts.

    Ported from OpenTu ``isTuziProviderProfile``
    (``image-inspection-api.ts:113-124``) — it compares the *hostname*,
    so the port and the path do not matter.

    The narrow check: only these six nodes serve the image API, and only
    they understand the ``generationConfig.imageSize`` extension.
    """
    try:
        from . import tuzi as tuzi_module
    except ImportError:  # pragma: no cover - loose-script execution
        import tuzi as tuzi_module
    return tuzi_module.is_tuzi_api_host(base_url)


def is_official_openai_profile(provider):
    """OpenTu binding-inference.ts:213-215."""
    return "api.openai.com" in (provider.get("baseUrl") or "").lower()


def is_gpt_image_model(model_id):
    """OpenTu binding-inference.ts:163-170 ``isGptImageModel``."""
    lower = (model_id or "").strip().lower()
    return lower.startswith("gpt-image") or lower == "chatgpt-image-latest"


def is_tuzi_gpt_image_alias(model_id):
    """OpenTu image-request-schemas.ts:16-21 ``isTuziGPTImageAlias``."""
    lower = (model_id or "").strip().lower()
    return lower in TUZI_GPT_IMAGE_LEGACY_ALIASES or lower == "image-2.5"


def is_tuzi_gpt_image_legacy_alias(model_id):
    """OpenTu image-request-schemas.ts:10-14 ``isTuziGPTImageLegacyAlias``.

    The two spellings the Tuzi gateway once used — "image-2" and "image2".
    A request with one of them may be answered with ``model_not_found``
    because the gateway has dropped the alias; the request is then retried
    with the canonical id.
    """
    return (model_id or "").strip().lower() in TUZI_GPT_IMAGE_LEGACY_ALIASES


def normalize_tuzi_gpt_image_model_id(model_id):
    """OpenTu image-request-schemas.ts:23-34 ``normalizeTuziGPTImageModelId``.

    A legacy alias becomes the canonical model id; every other id stays as
    it is.
    """
    normalized = (model_id or "").strip()
    if not normalized:
        return normalized
    if is_tuzi_gpt_image_legacy_alias(normalized):
        return TUZI_GPT_IMAGE_MODEL_ID
    return normalized


def should_retry_tuzi_gpt_image_alias(status, body, model_id):
    """Whether a failed request should be retried with the canonical id.

    Ported from OpenTu ``shouldRetryTuziGPTImageAlias``
    (``packages/drawnix/src/services/model-adapters/image-request-schemas.ts:36-70``):
    only a *legacy alias* is retried, and only when the gateway says the
    model does not exist any more.

    The retry is not an endless loop — it happens at most once, and only
    for the two legacy spellings.
    """
    if not is_tuzi_gpt_image_legacy_alias(model_id):
        return False

    text = str(body or "").strip()
    if not text:
        return False

    code = ""
    message = ""
    try:
        data = json.loads(text)
        if isinstance(data, dict):
            error = data.get("error")
            if isinstance(error, dict):
                code = str(error.get("code") or "")
                message = str(error.get("message") or "")
            elif isinstance(error, str):
                message = error
            code = code or str(data.get("code") or "")
            message = message or str(data.get("message") or "")
    except (TypeError, ValueError):
        text = text

    haystack = " ".join(filter(None, [code, message, text]))
    if code == "model_not_found":
        return True
    return bool(re.search(
        r"model.+not.+found|模型.+无可用渠道", haystack, re.IGNORECASE))


def is_nano_banana_3_model(model_id):
    text = (model_id or "").strip().lower()
    return "nano-banana-3" in text or "nano_banana_3" in text


def is_nano_banana_21_model(model_id):
    """OpenTu binding-inference.ts:407 — the Nano Banana 2.1 model id."""
    return (model_id or "").strip() == "gemini-nano-banana-2.1"


def is_flux_3_model(model_id):
    """OpenTu binding-inference.ts:409 — the Flux 3 model id."""
    return (model_id or "").strip() == "flux-3-image"


def is_async_image_model(model_id):
    """OpenTu ``constants/model-config.ts:943`` ``isAsyncImageModel``."""
    lower = (model_id or "").strip().lower()
    if not lower:
        return False
    return any(candidate in lower for candidate in ASYNC_IMAGE_MODEL_IDS)


def should_prefer_async_image_binding(provider, model_id=None, capability=None):
    """OpenTu ``binding-inference.ts:187-192`` ``shouldPreferAsyncImageBinding``.

    The provider-level switch turns the picture route asynchronous for
    every image model it serves. OpenTu checks ``model.type === 'image'``;
    Magpie has no model type on the provider, so the caller passes the
    resolved capability in instead.
    """
    if not provider.get("preferAsyncImageEndpoint"):
        return False
    if capability == "video":
        return False
    if capability in (None, "image"):
        return True
    return False


# ── The Seedream family (OpenTu binding-inference.ts:416-490) ───────────
#
# OpenTu recognises the Seedream family by its model id and gives it its
# own request schema (``openai.image.seedream-json``) instead of the
# generic OpenAI picture dialect. Seedream 5.5 on a Tuzi profile reaches
# the **v3** route (``/api/v3/images/generations``) with the trailing
# ``/v1`` stripped from the API address; every other Seedream model stays
# on ``/images/generations``.

# The reference-image ceiling of the whole family — the upstream accepts at
# most ten pictures (OpenTu ``seedream-adapter.ts:192-194``).
SEEDREAM_IMAGE_MAX_IMAGE_COUNT = 10

# OpenTu ``constants/seedream-flash.ts`` — Seedream 5.0 Flash.
SEEDREAM_FLASH_MODEL_ID = "doubao-seedream-5-0-flash-260915"

# OpenTu ``constants/seedream-flash.ts`` — the Flash request schema.
SEEDREAM_FLASH_REQUEST_SCHEMA = "tuzi.image.seedream-flash-json"

# OpenTu ``constants/seedream-flash.ts`` — the Flash submit path and the
# base-URL strategy that goes with it.
SEEDREAM_FLASH_SUBMIT_PATH = "/api/v3/images/generations"
SEEDREAM_FLASH_BASE_URL_STRATEGY = "trim-v1"

# OpenTu ``binding-inference.ts:529-537`` — the two GPT Image generation
# dialects. The official one keeps the plain JSON body; the Tuzi one
# carries the reference images inside the body as data URLs.
GPT_IMAGE_GENERATION_REQUEST_SCHEMA = "openai.image.gpt-generation-json"
TUZI_GPT_IMAGE_GENERATION_REQUEST_SCHEMA = "tuzi.image.gpt-generation-json"

# OpenTu ``binding-inference.ts:539-552`` — the async image dialect
# (``/v1/videos`` + polling).
ASYNC_IMAGE_REQUEST_SCHEMA = "openai.async.image.form"
ASYNC_IMAGE_RESPONSE_SCHEMA = "openai.async.task"

# OpenTu ``constants/model-config.ts:936-947`` — ASYNC_IMAGE_MODEL_IDS /
# ``isAsyncImageModel``. These models answer through the asynchronous
# ``/v1/videos`` endpoint instead of the synchronous picture route.
ASYNC_IMAGE_MODEL_IDS = (
    "gemini-3-pro-image-preview-async",
    "gemini-3-pro-image-preview-2k-async",
    "gemini-3-pro-image-preview-4k-async",
    "mj-imagine",
)


def _seedream_module():
    """The ``seedream_image`` module — imported lazily to avoid a cycle."""
    try:
        from . import seedream_image
    except ImportError:  # pragma: no cover - the flat import layout
        import seedream_image
    return seedream_image


def is_seedream_55_model(model_id):
    """OpenTu ``constants/model-config.ts:78`` — Seedream 5.5.

    The channel spellings (``seedream-v5.5``,
    ``seedream-v5.5/layer-decomposition``) are the same model. They are
    recognised through the Seedream family tags, so the binding inference
    gives them the 5.5 route (the Tuzi v3 endpoint on a Tuzi profile).
    """
    return _seedream_module().is_seedream_55_model(model_id)


def is_seedream_flash_model(model_id):
    """OpenTu ``constants/seedream-flash.ts`` — Seedream 5.0 Flash.

    The channel spelling ``seedream-v5-flash`` is the same model.
    """
    return _seedream_module().is_seedream_flash_model(model_id)


def is_seedream_model(model_id):
    """Whether ``model_id`` belongs to the Seedream family.

    OpenTu ``binding-inference.ts:472`` asks the same question through
    ``isSeedreamModel`` — the id carries the family name.
    """
    return _seedream_module().is_seedream_model(model_id)


def is_gemini_family_model(model_id):
    """OpenTu binding-inference.ts:73-87 ``isGeminiFamilyModel``."""
    lower = (model_id or "").strip().lower()
    return any(keyword in lower for keyword in (
        "gemini", "gemma", "imagen", "banana", "learnlm"))


def is_likely_vision_capable_text_model(model_id, tags=None):
    """OpenTu binding-inference.ts:276-304 ``isLikelyVisionCapableTextModel``."""
    normalized_tags = [str(tag).lower() for tag in (tags or [])]
    if any(tag in normalized_tags for tag in VISION_MODEL_TAGS):
        return True
    lower = (model_id or "").strip().lower()
    return any(keyword in lower for keyword in VISION_MODEL_KEYWORDS)


def resolve_image_api_compatibility(provider, model_id):
    """OpenTu binding-inference.ts:245-268 ``resolveImageApiCompatibility``."""
    configured = (provider.get("imageApiCompatibility") or "auto").strip()
    if configured == "tuzi-compatible":
        configured = "tuzi-gpt-image"
    if configured in ("openai-gpt-image", "tuzi-gpt-image",
                      "openai-compatible-basic"):
        return configured

    if is_official_openai_profile(provider) and is_gpt_image_model(model_id):
        return "openai-gpt-image"
    if is_tuzi_base_url(provider.get("baseUrl")) and (
            is_gpt_image_model(model_id) or is_tuzi_gpt_image_alias(model_id)):
        return "tuzi-gpt-image"
    return "openai-compatible-basic"


def infer_text_binding(provider, model_id, tags=None):
    """OpenTu binding-inference.ts:306-393 ``inferTextBindings``.

    Returns the text binding of ``model_id`` on ``provider``, or ``None``
    when the provider type has no text route.
    """
    provider_type = (provider.get("providerType") or "openai-compatible").strip()
    supports_image_input = provider_type in (
        "gemini-compatible", "openai-compatible", "custom",
    ) or is_likely_vision_capable_text_model(model_id, tags)

    if provider_type == "gemini-compatible":
        return {
            "protocol": "google.generateContent",
            "requestSchema": "google.generate-content.chat-basic",
            "responseSchema": "google.generate-content.candidates",
            "submitPath": "/v1beta/models/{model}:generateContent",
            "baseUrlStrategy": "trim-v1",
            "metadata": {
                "text": {
                    "supportsImageInput": supports_image_input,
                    "imageInputMode": (
                        "google-inline-data" if supports_image_input else None),
                    "maxImageCount": (
                        DEFAULT_TEXT_IMAGE_INPUT_LIMIT
                        if supports_image_input else None),
                },
            },
        }
    if provider_type == "openai-compatible":
        return {
            "protocol": "openai.chat.completions",
            "requestSchema": "openai.chat.messages",
            "responseSchema": "openai.chat.choices",
            "submitPath": "/chat/completions",
            "metadata": {
                "text": {
                    "supportsImageInput": supports_image_input,
                    "imageInputMode": (
                        "openai-image_url" if supports_image_input else None),
                    "maxImageCount": (
                        DEFAULT_TEXT_IMAGE_INPUT_LIMIT
                        if supports_image_input else None),
                },
            },
        }
    if provider_type == "custom":
        return {
            "protocol": "openai.chat.completions",
            "requestSchema": "openai.chat.messages",
            "responseSchema": "openai.chat.choices",
            "submitPath": "/chat/completions",
            "metadata": {
                "text": {
                    "supportsImageInput": supports_image_input,
                    "imageInputMode": (
                        "openai-image_url" if supports_image_input else None),
                    "maxImageCount": (
                        DEFAULT_TEXT_IMAGE_INPUT_LIMIT
                        if supports_image_input else None),
                },
            },
        }
    return None


def infer_image_binding(provider, model_id, capability=None, prefer_edit=False):
    """OpenTu binding-inference.ts:404-628 ``inferImageBindings``.

    The branches that decide which protocol a picture model is called on:
    the Gemini / Tuzi ``generateContent`` route, the Tuzi-flavoured Flux 3
    route, the Seedream family (5.5 / 5.0 Flash / the legacy models), the
    asynchronous ``/videos`` route and the two GPT Image dialects.

    ``prefer_edit`` mirrors OpenTu's ``preferredRequestSchema``: it says
    the call carries reference images, so the GPT Image *edit* dialect is
    the right one. Without it the generation dialect is returned.
    """
    provider_type = (provider.get("providerType") or "openai-compatible").strip()
    # ``gemini-compatible`` speaks the ``google.generateContent`` dialect
    # for its picture models — it must not fall through to the generic
    # OpenAI route (OpenTu ``binding-inference.ts:492-508``).
    if provider_type not in ("openai-compatible", "custom", "gemini-compatible"):
        return None

    compatibility = resolve_image_api_compatibility(provider, model_id)
    gpt_image_compatible = (is_gpt_image_model(model_id) or (
        is_tuzi_base_url(provider.get("baseUrl"))
        and is_tuzi_gpt_image_alias(model_id)))
    prefer_async = should_prefer_async_image_binding(
        provider, model_id, capability)

    # The asynchronous picture route (``/v1/videos`` + polling). OpenTu
    # makes it win over every synchronous dialect (binding-inference.ts:539-552).
    if prefer_async:
        return {
            "protocol": "openai.async.media",
            "requestSchema": ASYNC_IMAGE_REQUEST_SCHEMA,
            "responseSchema": ASYNC_IMAGE_RESPONSE_SCHEMA,
            "submitPath": "/videos",
            "pollPathTemplate": "/videos/{taskId}",
            "metadata": {
                "image": {
                    "action": "generation",
                    # OpenTu's async binding carries no ceiling, but Magpie
                    # reads ``maxImageCount`` to validate the reference-image
                    # count on the client — keep the GPT Image limit so the
                    # upload picker stays consistent.
                    "maxImageCount": GPT_IMAGE_EDIT_MAX_IMAGE_COUNT,
                    "supportsMask": False,
                },
            },
        }

    if is_flux_3_model(model_id) and is_tuzi_base_url(provider.get("baseUrl")):
        return {
            "protocol": "openai.images.generations",
            "requestSchema": "tuzi.image.flux-3-generation-json",
            "responseSchema": "openai.image.data",
            "submitPath": "/images/generations",
            "baseUrlStrategy": "ensure-v1",
            "metadata": {
                "image": {
                    "action": "generation",
                    "maxImageCount": FLUX_3_IMAGE_MAX_IMAGE_COUNT,
                    "supportsMask": False,
                },
            },
        }

    # Seedream Flash (OpenTu ``binding-inference.ts:416-427``) — it has its
    # own request schema and always reaches the Tuzi v3 route.
    if is_seedream_flash_model(model_id):
        return {
            "protocol": "openai.images.generations",
            "requestSchema": SEEDREAM_FLASH_REQUEST_SCHEMA,
            "responseSchema": "openai.image.data",
            "submitPath": SEEDREAM_FLASH_SUBMIT_PATH,
            "baseUrlStrategy": SEEDREAM_FLASH_BASE_URL_STRATEGY,
            "metadata": {
                "image": {
                    "action": "generation",
                    "maxImageCount": SEEDREAM_IMAGE_MAX_IMAGE_COUNT,
                    "supportsMask": False,
                },
            },
        }

    # Seedream 5.5 on a Tuzi profile reaches the v3 route with the trailing
    # ``/v1`` stripped from the API address (OpenTu
    # ``binding-inference.ts:472-490``). Every other Seedream model — and
    # 5.5 on an address that does not speak the Tuzi dialect — stays on
    # ``/images/generations``.
    if is_seedream_model(model_id):
        use_tuzi_seedream_55_v3 = (
            is_tuzi_base_url(provider.get("baseUrl"))
            and is_seedream_55_model(model_id))
        image_metadata = {
            "action": "generation",
            "maxImageCount": SEEDREAM_IMAGE_MAX_IMAGE_COUNT,
            "supportsMask": False,
        }
        if use_tuzi_seedream_55_v3:
            # 5.5 answers the native layer decomposition on that route
            # (OpenTu ``services/layer-decomposition/provider.ts:620-666``).
            image_metadata["layerDecomposition"] = {
                "enabled": True,
                "path": SEEDREAM_FLASH_SUBMIT_PATH,
            }
        binding = {
            "protocol": "openai.images.generations",
            "requestSchema": "openai.image.seedream-json",
            "responseSchema": "openai.image.data",
            "submitPath": (
                SEEDREAM_FLASH_SUBMIT_PATH
                if use_tuzi_seedream_55_v3 else "/images/generations"),
            "metadata": {"image": image_metadata},
        }
        if use_tuzi_seedream_55_v3:
            binding["baseUrlStrategy"] = SEEDREAM_FLASH_BASE_URL_STRATEGY
        return binding

    # The Gemini family speaks its own dialect: the picture travels inside
    # the ``generateContent`` answer as inline data. On a Gemini-compatible
    # channel every Gemini picture model takes this route; on a Tuzi channel
    # the Nano Banana 2.1 model does (OpenTu ``binding-inference.ts:492-508``).
    gemini_image_route = (
        provider_type == "gemini-compatible"
        and is_gemini_family_model(model_id)
        and not is_async_image_model(model_id)
    ) or (
        is_tuzi_base_url(provider.get("baseUrl"))
        and (is_nano_banana_21_model(model_id) or is_nano_banana_3_model(model_id))
    )
    if gemini_image_route:
        return {
            "protocol": "google.generateContent",
            "requestSchema": "google.generate-content.image-inline",
            "responseSchema": "google.generate-content.parts",
            "submitPath": "/v1beta/models/{model}:generateContent",
            "baseUrlStrategy": "trim-v1",
            "metadata": {
                "image": {
                    "action": "generation",
                    "maxImageCount": (
                        NANO_BANANA_3_MAX_IMAGE_COUNT
                        if is_nano_banana_3_model(model_id)
                        else NANO_BANANA_21_MAX_IMAGE_COUNT
                        if is_nano_banana_21_model(model_id)
                        else DEFAULT_TEXT_IMAGE_INPUT_LIMIT
                    ),
                    "supportsMask": False,
                },
            },
        }

    generation_binding = {
        "protocol": "openai.images.generations",
        # The Seedream family speaks its own dialect — the references
        # travel inside the JSON body (``image``), never as a multipart
        # upload. The GPT Image models get their own generation dialect so
        # the upstream can tell a plain text-to-image call apart from a
        # generic OpenAI picture call (OpenTu ``binding-inference.ts:529-537``).
        "requestSchema": (
            "openai.image.seedream-json"
            if is_seedream_model(model_id)
            else GPT_IMAGE_GENERATION_REQUEST_SCHEMA
            if (gpt_image_compatible and compatibility == "openai-gpt-image")
            else TUZI_GPT_IMAGE_GENERATION_REQUEST_SCHEMA
            if (gpt_image_compatible and compatibility == "tuzi-gpt-image")
            else "openai.image.basic-json"
        ),
        "responseSchema": "openai.image.data",
        "submitPath": "/images/generations",
        "metadata": {
            "image": {
                "action": "generation",
                # The generation binding itself declares no ceiling in
                # OpenTu, but Magpie reads the ceiling off the binding to
                # validate the reference count. A GPT Image model that is
                # later sent an edit needs the edit ceiling, so carry it
                # here as well.
                "maxImageCount": (
                    GPT_IMAGE_EDIT_MAX_IMAGE_COUNT
                    if gpt_image_compatible
                    else DEFAULT_TEXT_IMAGE_INPUT_LIMIT
                ),
                "supportsMask": False,
            },
        },
    }

    # A GPT Image model reaches its *edit* route when reference images are
    # attached, and that route is the one declaring the ceiling. The
    # asynchronous route wins over it (OpenTu ``binding-inference.ts:576``).
    #
    # OpenTu keeps BOTH bindings and lets the invocation planner pick the
    # edit one only when the request actually carries reference images
    # (``preferredRequestSchema`` → ``GPT_IMAGE_EDIT_REQUEST_SCHEMAS``).
    # Magpie resolves a single binding, so the caller states whether the
    # call is an edit — the text-to-image path then keeps the *generation*
    # schema, exactly as OpenTu's priority-320 binding does.
    if (gpt_image_compatible and compatibility == "openai-gpt-image"
            and not prefer_async and prefer_edit):
        return {
            "protocol": "openai.images.edits",
            "requestSchema": "openai.image.gpt-edit-form",
            "responseSchema": "openai.image.data",
            "submitPath": "/images/edits",
            "metadata": {
                "image": {
                    "action": "edit",
                    "maxImageCount": GPT_IMAGE_EDIT_MAX_IMAGE_COUNT,
                    "supportsMask": True,
                },
            },
        }
    if (gpt_image_compatible and compatibility == "tuzi-gpt-image"
            and not prefer_async and prefer_edit):
        return {
            "protocol": "openai.images.generations",
            "requestSchema": "tuzi.image.gpt-edit-json",
            "responseSchema": "openai.image.data",
            "submitPath": "/images/generations",
            "metadata": {
                "image": {
                    "action": "edit",
                    "maxImageCount": GPT_IMAGE_EDIT_MAX_IMAGE_COUNT,
                    "supportsMask": False,
                },
            },
        }
    return generation_binding


def infer_binding_for_model(provider, model_id, capability=None, tags=None,
                            prefer_edit=False):
    """The binding OpenTu would resolve for ``model_id`` on ``provider``.

    A model added by hand carries its own binding; that one always wins —
    the inference only fills in what the user did not configure.

    ``prefer_edit`` is OpenTu's ``preferredRequestSchema``: it tells the
    inference that the call carries reference images, so a GPT Image model
    resolves to its *edit* dialect instead of the generation one.
    """
    for entry in (provider.get("models") or []):
        if not isinstance(entry, dict):
            continue
        if entry.get("name") != model_id:
            continue
        binding = entry.get("binding")
        if isinstance(binding, dict) and binding.get("submitPath"):
            return binding
        break

    resolved_capability = capability or guess_capability(model_id)
    if resolved_capability == "text":
        return infer_text_binding(provider, model_id, tags)
    if resolved_capability == "image":
        return infer_image_binding(
            provider, model_id, capability=resolved_capability,
            prefer_edit=prefer_edit)
    return None


def get_binding_max_image_count(binding, default=DEFAULT_TEXT_IMAGE_INPUT_LIMIT):
    """OpenTu provider-routing/text-binding-capabilities.ts:20-30.

    The ceiling is read from the binding metadata; a missing or non-positive
    value falls back to the default.
    """
    metadata = binding.get("metadata") if isinstance(binding, dict) else None
    if not isinstance(metadata, dict):
        return default
    for section in ("text", "image"):
        part = metadata.get(section)
        if not isinstance(part, dict):
            continue
        count = part.get("maxImageCount")
        if isinstance(count, (int, float)) and not isinstance(count, bool):
            if count > 0:
                return int(count)
    return default


def get_model_max_image_count(provider, model_id, capability=None, tags=None):
    """The reference-image ceiling of ``model_id`` on ``provider``.

    Mirrors OpenTu: infer the binding, then read the ceiling off it.
    """
    binding = infer_binding_for_model(provider, model_id, capability, tags)
    return get_binding_max_image_count(binding)


# ── Key masking ─────────────────────────────────────────────────────────

def mask_key(api_key):
    """Return a display-safe rendering of an API key.

    The plaintext key never leaves the server: list endpoints return a masked
    value plus a ``has_key`` flag so the UI can tell "configured" from
    "empty" without ever seeing the secret.
    """
    key = (api_key or "").strip()
    if not key:
        return ""
    if len(key) <= 8:
        return f"{key[:2]}…{key[-2:]}" if len(key) > 4 else "••••"
    return f"{key[:4]}…{key[-4:]}"


# The header names whose value is a secret. They are masked in the
# responses just like ``apiKey`` is — a user who puts an
# ``Authorization`` header into ``extraHeaders`` (which the request
# builder merges verbatim) would otherwise get it back in plaintext.
_SECRET_HEADER_NAMES = (
    "authorization",
    "proxy-authorization",
    "x-api-key",
    "api-key",
    "x-auth-token",
    "x-access-token",
    "cookie",
    "set-cookie",
)


def mask_extra_headers(headers):
    """Mask the secret-looking values of a free-form header dict."""
    if not isinstance(headers, dict):
        return headers
    masked = {}
    for name, value in headers.items():
        key = str(name or "").strip().lower()
        if key in _SECRET_HEADER_NAMES:
            masked[name] = mask_key(value)
        else:
            masked[name] = value
    return masked


def public_provider(provider):
    """Strip the secret from a provider record for API responses."""
    if not provider:
        return None
    result = dict(provider)
    secret = result.get("apiKey") or ""
    result["apiKey"] = mask_key(secret)
    result["hasKey"] = bool(secret)
    result.pop("api_key", None)
    if "extraHeaders" in result:
        result["extraHeaders"] = mask_extra_headers(result["extraHeaders"])
    return result


# ── Provider profile helpers ───────────────────────────────────────────

def create_provider_profile(provider_id=None, index=0, name=None):
    """OpenTu provider-profile-draft.ts createProviderProfileDraft."""
    api_format = "openai"
    return {
        "id": provider_id or f"provider-{uuid.uuid4().hex[:12]}",
        "name": name or f"供应商 {index + 1}",
        "iconUrl": "",
        "homepageUrl": "",
        "providerType": "openai-compatible",
        "authType": "bearer",
        "apiFormat": api_format,
        "baseUrl": default_base_url_for_api_format(api_format),
        "apiKey": "",
        "enabled": True,
        "capabilities": dict(DEFAULT_CAPABILITIES),
        "extraHeaders": {},
        "pricingUrl": "",
        "cnyPerUsd": 0,
        "pricingGroup": "",
        "preferAsyncImageEndpoint": False,
        "imageApiCompatibility": "auto",
        "providerGroup": "",
        # The proxy mode of the channel. `auto` measures the route once
        # and picks the one that works — the right answer depends on the
        # machine, so the app measures it instead of asking the user.
        "proxyMode": "auto",
        "models": [],
        "catalog": {
            "profileId": provider_id or "",
            "discoveredAt": None,
            "discoveredModels": [],
            "selectedModelIds": [],
        },
    }


def provider_ready(provider, model=None):
    """OpenTu use-config-store.ts:206-212 isAiConfigReady.

    A provider is ready when it has a baseUrl, an apiKey, and (when a model
    is specified) that model is present in its model list.
    """
    if not provider:
        return False
    if not (provider.get("baseUrl") or "").strip():
        return False
    if not (provider.get("apiKey") or "").strip():
        return False
    if model:
        models = provider.get("models") or []
        if not any((entry.get("name") if isinstance(entry, dict) else entry) == model for entry in models):
            return False
    return True


def provider_capabilities(provider):
    """Return capability flags, falling back to OpenTu's defaults."""
    caps = dict(DEFAULT_CAPABILITIES)
    caps.update(provider.get("capabilities") or {})
    return caps


# ── Upstream calls ──────────────────────────────────────────────────────

def _auth_headers(provider):
    """Build the auth headers for a provider (OpenTu authType variants)."""
    api_key = (provider.get("apiKey") or "").strip()
    headers = {"Accept": "application/json"}
    for key, value in (provider.get("extraHeaders") or {}).items():
        headers[str(key)] = str(value)

    auth_type = provider.get("authType") or "bearer"
    if not api_key:
        return headers, None
    if auth_type == "header":
        headers["X-Api-Key"] = api_key
    elif auth_type == "query":
        return headers, ("api_key", api_key)
    elif auth_type == "custom":
        headers["Authorization"] = api_key
    else:
        headers["Authorization"] = f"Bearer {api_key}"
    return headers, None


def _models_url(base_url, api_format):
    """The upstream model-list URL for a base URL and API protocol."""
    if api_format == "gemini":
        return f"{base_url.rstrip('/')}/models"
    if api_format == "anthropic":
        # Anthropic 的模型列表端点是 /v1/models，与 OpenAI 同形。
        return build_api_url(base_url, "/models")
    return build_api_url(base_url, "/models")


def discover_models(provider, fallback_base_urls=None):
    """Fetch the upstream model list for a provider.

    Mirrors OpenTu runtime-model-discovery.discover / model-select-modal.tsx
    ``fetchChannelModels`` which issues ``GET {baseUrl}/v1/models`` with a
    bearer token. The request is proxied through the server so the key is
    never exposed to the browser and CORS does not apply.

    ``fallback_base_urls`` implements OpenTu's multi-endpoint semantics:
    only *network layer* failures (timeouts, DNS, TLS, connection refused)
    cause the next endpoint to be tried. An HTTP error — notably ``401`` —
    is a credential problem and is surfaced immediately, because retrying
    the same key against every endpoint would only waste time.
    """
    if httpx is None:
        return {"ok": False, "error": "缺少 httpx 依赖，无法拉取模型列表", "models": []}

    base_url = (provider.get("baseUrl") or "").strip()
    if not base_url:
        return {"ok": False, "error": "请先填写 API 地址", "models": []}
    if not (provider.get("apiKey") or "").strip():
        return {"ok": False, "error": "请先填写 API Key", "models": []}

    api_format = normalize_api_format(provider.get("apiFormat"))
    headers, query_extra = _auth_headers(provider)
    params = {}
    if query_extra:
        params[query_extra[0]] = query_extra[1]
    if api_format == "gemini":
        headers["x-goog-api-key"] = (provider.get("apiKey") or "").strip()
    elif api_format == "anthropic":
        # Anthropic 的认证不走 Bearer —— 是 x-api-key 头 + 版本头。
        headers["x-api-key"] = (provider.get("apiKey") or "").strip()
        headers["anthropic-version"] = "2023-06-01"

    # Build the endpoint chain: the primary base URL first, then the
    # fallback base URLs (deduplicated, order preserved).
    #
    # The fallbacks are the published tuzi-api site list for a TuZi channel
    # (see ``gallery._model_discovery_fallbacks``) — OpenTu's
    # ``buildModelDiscoveryBaseUrls`` does the same. Their entries may be
    # objects (`{id, name, origin}`) as produced by `/api/tuzi/endpoints`,
    # but older records and hand-written configs store plain URL strings.
    # Accept both, otherwise the fallback loop raises `AttributeError:
    # 'dict' object has no attribute 'strip'` and the whole model discovery
    # dies with a 500.
    candidates = [base_url]
    for extra in fallback_base_urls or []:
        if isinstance(extra, dict):
            candidate = str(
                extra.get("origin") or extra.get("url") or extra.get("id") or ""
            ).strip()
        else:
            candidate = str(extra or "").strip()
        if candidate and candidate not in candidates:
            candidates.append(candidate)

    last_error = ""
    last_status = 0
    for index, candidate in enumerate(candidates):
        url = _models_url(candidate, api_format)
        try:
            # The client's proxy follows the channel's proxy mode — the
            # discovery request goes to the same place the real calls
            # will, so a channel that needs the proxy can be set up.
            with image_http.build_client(
                    provider, timeout=MODEL_DISCOVERY_TIMEOUT,
                    base_url=candidate) as client:
                response = client.get(url, headers=headers, params=params or None)
        except Exception as exc:  # network / TLS / timeout → try the next one
            last_error = f"请求失败：{exc}"
            last_status = 0
            if index < len(candidates) - 1:
                continue
            return {"ok": False, "error": last_error, "models": []}

        if response.status_code >= 400:
            last_status = response.status_code
            last_error = f"上游返回 {response.status_code}"
            if response.status_code in (401, 403):
                # Credential problem — retrying other endpoints cannot help.
                return {
                    "ok": False,
                    "error": "API Key 无效或无权限" if response.status_code == 401
                             else f"上游返回 {response.status_code}",
                    "models": [],
                    "status": response.status_code,
                }
            if index < len(candidates) - 1:
                continue
            return {
                "ok": False,
                "error": last_error,
                "models": [],
                "status": response.status_code,
            }

        try:
            payload = response.json()
        except ValueError:
            last_error = "上游返回的不是合法 JSON"
            if index < len(candidates) - 1:
                continue
            return {"ok": False, "error": last_error, "models": []}

        return _build_discovered_models(payload, candidate)

    return {"ok": False, "error": last_error or "请求失败", "models": [], "status": last_status}


def _build_discovered_models(payload, base_url=""):
    """Normalise an upstream ``/models`` payload into Magpie's model list."""
    raw_models = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(raw_models, list):
        raw_models = []

    models = []
    for entry in raw_models:
        if isinstance(entry, str):
            entry = {"id": entry}
        if not isinstance(entry, dict):
            continue
        model_id = entry.get("id") or entry.get("name") or entry.get("model")
        if not model_id:
            continue
        vendor = infer_vendor(entry) or "other"
        capability = guess_capability(model_id)
        model = {
            "id": model_id,
            "name": model_id,
            "label": entry.get("display_name") or entry.get("label") or model_id,
            "type": capability,
            "capability": capability,
            "vendor": vendor,
            "vendorLabel": get_discovery_vendor_label(vendor),
            "owned_by": entry.get("owned_by") or "",
            "palette": get_model_vendor_palette(vendor),
        }
        # The built-in catalogue knows a model by heart — its description,
        # its short name and its tags. A discovered model carries none of
        # them, so the known metadata is merged in (OpenTu
        # ``adaptRuntimeModel``, ``runtime-model-discovery.ts:1294-1340`` —
        # there the static contract always wins for a known model).
        model.update(known_model_metadata(model_id))
        models.append(model)

    models = sort_models_by_display_priority(models)
    return {"ok": True, "error": "", "models": models, "baseUrl": base_url}


def test_provider(provider):
    """Probe a provider for reachability and credential validity.

    Mirrors the "测速" / endpoint-latency affordance in OpenTu's
    settings-dialog provider endpoint panel: report the endpoint that
    responded and how long it took.
    """
    if httpx is None:
        return {"ok": False, "error": "缺少 httpx 依赖，无法测试连通性"}

    base_url = (provider.get("baseUrl") or "").strip()
    if not base_url:
        return {"ok": False, "error": "请先填写 API 地址"}
    if not (provider.get("apiKey") or "").strip():
        return {"ok": False, "error": "请先填写 API Key"}

    api_format = normalize_api_format(provider.get("apiFormat"))
    url = (f"{base_url.rstrip('/')}/models" if api_format == "gemini"
           else build_api_url(base_url, "/models"))

    headers, query_extra = _auth_headers(provider)
    params = {}
    if query_extra:
        params[query_extra[0]] = query_extra[1]
    if api_format == "gemini":
        headers["x-goog-api-key"] = (provider.get("apiKey") or "").strip()
    elif api_format == "anthropic":
        # Anthropic 的认证不走 Bearer —— 是 x-api-key 头 + 版本头。
        headers["x-api-key"] = (provider.get("apiKey") or "").strip()
        headers["anthropic-version"] = "2023-06-01"

    started = time.time()
    try:
        # The test goes through the channel's proxy mode too — otherwise
        # the 测速 button would report a failure on a machine that can
        # actually reach the upstream through the proxy.
        with image_http.build_client(
                provider, timeout=PROVIDER_TEST_TIMEOUT,
                base_url=base_url) as client:
            response = client.get(url, headers=headers, params=params or None)
    except Exception as exc:
        return {"ok": False, "error": f"连接失败：{exc}", "latency": None}

    latency = int((time.time() - started) * 1000)
    if response.status_code in (401, 403):
        return {"ok": False, "error": "API Key 无效或无权限", "latency": latency}
    if response.status_code >= 400:
        return {"ok": False, "error": f"上游返回 {response.status_code}", "latency": latency}
    return {"ok": True, "error": "", "latency": latency, "url": url}


# ── AI config document (system B ``AiConfig`` parity) ───────────────────

# The key of the persisted AI configuration document. ``gallery.py`` owns
# the endpoint that reads and writes it; the task queue reads it too, for
# the 「保留原图」 preference.
AI_CONFIG_SETTING_KEY = "ai_config"


def default_ai_config():
    """OpenTu use-config-store.ts:82-124 defaultConfig (Magpie-scoped subset)."""
    return {
        "channels": [],
        "model": "",
        "imageModel": "",
        "videoModel": "",
        "textModel": "",
        "audioModel": "",
        "quality": "auto",
        "size": "1:1",
        "count": "1",
        "canvasImageCount": "1",
        "background": "",
        "systemPrompt": "",
        "reasoningEffort": "auto",
        # The OpenTu 「保留原图」 switch
        # (``AI_KEEP_ORIGINAL_IMAGE_ENABLED``). With it on, a reference
        # image travels uncompressed — the picture keeps every detail, the
        # upload and the generation get noticeably slower. With it off (the
        # default), a reference bigger than 1 MB is compressed for the
        # submission (OpenTu ``blobToBase64ForAI``).
        "keepOriginalImage": False,
        "preferences": {
            "imageModel": "",
            "videoModel": "",
            "textModel": "",
            "audioModel": "",
            "keepOriginalImage": False,
        },
    }


def with_channels(config, channels):
    """OpenTu app-config-modal.tsx:376-398 withChannels.

    Recomputes the flat model list and re-picks default models after the
    channel list changed, so stale channel references never survive.

    The copy is a **deep** one: ``dict(config)`` would leave
    ``config["preferences"]`` pointing at the *same* dict, so a later
    edit of the preferences would write through into the caller's
    object (and the stored document).
    """
    next_config = copy.deepcopy(config or {})
    next_config["channels"] = channels
    next_config["models"] = model_options_from_channels(channels)
    # The first **enabled** channel is the one the flat config describes.
    # Picking a stopped channel would leave the document pointing at a
    # supplier whose models are not even listed.
    enabled = [c for c in (channels or []) if c.get("enabled") is not False]
    if enabled:
        first = enabled[0]
        next_config["baseUrl"] = first.get("baseUrl") or next_config.get("baseUrl", "")
        next_config["apiKey"] = first.get("apiKey") or next_config.get("apiKey", "")
        next_config["apiFormat"] = first.get("apiFormat") or next_config.get("apiFormat", "openai")
    return next_config


def model_options_from_channels(channels):
    """OpenTu use-config-store.ts:442-444 modelOptionsFromChannels.

    A disabled channel contributes no models: OpenTu never lists a stopped
    supplier's models in the picker (model-grouping.ts:118-122), and a
    stopped supplier must not be reachable through a stale route either.
    """
    options = []
    for channel in channels or []:
        if channel.get("enabled") is False:
            continue
        for model in channel.get("models") or []:
            encoded = encode_channel_model(channel.get("id", ""), model.get("name", ""))
            if encoded not in options:
                options.append(encoded)
    return options


def normalize_model_option_value(value, channels):
    """OpenTu use-config-store.ts:446-457 normalizeModelOptionValue."""
    model = (value or "").strip()
    if not model:
        return ""
    decoded = decode_channel_model(model)
    if decoded:
        channel = next(
            (item for item in channels or [] if item.get("id") == decoded["channelId"]), None
        )
        if channel and any(m.get("name") == decoded["model"] for m in channel.get("models") or []):
            return model
        return ""
    channel = next(
        (item for item in channels or [] if any(m.get("name") == model for m in item.get("models") or [])),
        None,
    ) or (channels or [None])[0]
    if channel and any(m.get("name") == model for m in channel.get("models") or []):
        return encode_channel_model(channel.get("id", ""), model)
    return model


def resolve_route_channel(value, providers):
    """Bind a bare model name to the channel that serves it.

    The default routes are stored as bare model names (``gpt-image-2``,
    ``deepseek-v4.1-flash-1017``) — they are the *model*, without a channel.
    Every other route is stored as ``channelId::modelName``, because that is
    what the task queue and the composer need in order to know WHICH
    endpoint to call.

    So once the user configures a provider that actually offers the default
    model, the bare name has to be promoted to a full channel reference.
    This resolves that: it finds the first provider whose model list contains
    the name and returns the encoded reference. When no provider offers it
    yet, the bare name is returned unchanged — it is still the right *model*,
    and it will be bound as soon as a provider offers it.

    A value that already carries a channel prefix is returned untouched: the
    user picked that channel explicitly, so it must not be re-pointed at a
    different one.
    """
    route = (value or "").strip()
    if not route:
        return ""
    if decode_channel_model(route):
        return route
    for provider in providers or []:
        # A stopped supplier owns no route: OpenTu binds a bare model name to
        # an *enabled* profile only (model-grouping.ts:118-122 drops a
        # disabled profile's bucket entirely), so a disabled supplier must not
        # become the target of a default route.
        if provider.get("enabled") is False:
            continue
        for model in provider.get("models") or []:
            if (model or {}).get("name") == route:
                return encode_channel_model(provider.get("id", ""), route)
    return route


def resolve_preset_routes(preset, providers):
    """Bind every route of a preset to the channel that serves it.

    The image and text routes are the ones the UI exposes (the video route
    was removed from the 模型预设 panel). Each bare model name is promoted to
    ``channelId::modelName`` when a provider offers it, so the defaults keep
    working the moment the user configures a channel.
    """
    if not isinstance(preset, dict):
        return preset
    result = dict(preset)
    for key in ("imageRoute", "textRoute", "segmentRoute"):
        if key in result:
            result[key] = resolve_route_channel(result.get(key), providers)
    return result


def channels_to_config(config, providers):
    """Project the ``providers`` table into OpenTu's channel shape.

    Each provider becomes a channel; the provider id doubles as the channel
    id so ``channelId::model`` references stay stable across restarts.
    """
    channels = []
    for provider in providers or []:
        channels.append({
            "id": provider.get("id"),
            "name": provider.get("name") or "",
            "baseUrl": provider.get("baseUrl") or "",
            "apiKey": provider.get("apiKey") or "",
            "apiFormat": normalize_api_format(provider.get("apiFormat")),
            "enabled": bool(provider.get("enabled", True)),
            "models": normalize_channel_models(provider.get("models") or []),
        })
    return with_channels(config or default_ai_config(), channels)


def apply_preset_defaults(config, preset, providers=None):
    """Project the active preset's routes onto the AI config document.

    The active 模型预设 is the single source of truth for the *global default
    models*: whatever 「模型预设 → 文本 / 图片」 is set to is what every panel
    that asks "which model is the default?" gets — the chat panel, the input
    bar's text/agent mode, and the server-side fallback used when a request
    carries no model at all.

    Both the text and the image route are projected. The video route is not:
    the composer dropped video generation from its 生成类型 menu, so the
    preset panel no longer exposes it.

    The projected value is written to BOTH the top-level key and
    ``preferences.<key>`` so readers of either shape see the same thing.

    Channel binding (OpenTu ``resolveInvocationRoute`` /
    ``getUniqueManualBindingProfileId``): a route may be stored as a bare
    model name — that is the *default* model, which has no channel yet. As
    soon as a configured provider actually offers that model, the route is
    promoted to ``channelId::modelName`` so the request goes to the endpoint
    that can serve it. A route that already names a channel is left alone:
    the user picked that channel explicitly.

    When the active preset has no text route at all, ``DEFAULT_TEXT_MODEL``
    takes over — the conversation assistant always has *a* default model.
    """
    result = dict(config or {})
    preferences = dict(result.get("preferences") or {})
    preset = preset or {}

    # The routes the preset does not define are **cleared**, not left
    # alone. The composer dropped the video route from its menu, so a
    # stored ``preferences.videoModel`` was a leftover that survived
    # every save — and the flat config then back-filled the video route
    # from it, resurrecting a route the user had removed.
    for capability in ("video", "audio"):
        key = f"{capability}Model"
        route = (preset.get(f"{capability}Route") or "").strip()
        if route:
            route = resolve_route_channel(route, providers)
        result[key] = route
        preferences[key] = route

    text_route = (preset.get("textRoute") or "").strip()
    if not text_route:
        text_route = DEFAULT_TEXT_MODEL
    text_route = resolve_route_channel(text_route, providers)
    result["textModel"] = text_route
    preferences["textModel"] = text_route

    image_route = (preset.get("imageRoute") or "").strip()
    if image_route:
        image_route = resolve_route_channel(image_route, providers)
    result["imageModel"] = image_route
    preferences["imageModel"] = image_route

    result["preferences"] = preferences
    return result


def build_ai_config(stored, providers, preset=None):
    """Assemble the full AI config document from stored settings + providers.

    ``preset`` is the active model preset (see ``apply_preset_defaults``).
    Pass it so the document carries the global default text model.
    """
    config = default_ai_config()
    if stored:
        try:
            parsed = json.loads(stored)
            if isinstance(parsed, dict):
                # A **deep** update: a shallow one would leave
                # ``config["preferences"]`` pointing at the very dict
                # inside ``parsed``, so the two would share state and a
                # later edit of the preferences would write through into
                # the stored document.
                _deep_update(config, parsed)
        except (ValueError, TypeError):
            pass
    config = channels_to_config(config, providers)
    config = apply_preset_defaults(config, preset, providers)
    preferences = config.get("preferences") or {}
    for capability in MODEL_CAPABILITIES:
        key = f"{capability}Model"
        if not config.get(key):
            config[key] = preferences.get(key, "") or ""
    return config


def _deep_update(target, source):
    """``dict.update`` that copies the nested dicts instead of sharing them."""
    for key, value in (source or {}).items():
        if isinstance(value, dict) and isinstance(target.get(key), dict):
            merged = dict(target[key])
            _deep_update(merged, value)
            target[key] = merged
        elif isinstance(value, list):
            target[key] = list(value)
        else:
            target[key] = value
    return target


def serialize_ai_config(config):
    """Strip secrets before the AI config document leaves the server."""
    result = copy.deepcopy(config or {})
    channels = []
    for channel in result.get("channels") or []:
        entry = dict(channel)
        secret = entry.get("apiKey") or ""
        entry["apiKey"] = mask_key(secret)
        entry["hasKey"] = bool(secret)
        if "extraHeaders" in entry:
            entry["extraHeaders"] = mask_extra_headers(entry["extraHeaders"])
        channels.append(entry)
    result["channels"] = channels
    # The flat config carries the key of the first channel as a
    # leftover of the old single-channel shape. It used to go back to the
    # browser in plaintext, while the per-channel key was masked — so
    # the masking was undone by the very same document.
    top_secret = result.get("apiKey") or ""
    if top_secret:
        result["apiKey"] = mask_key(top_secret)
        result["hasKey"] = True
    return result
