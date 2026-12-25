#!/usr/bin/env python3
"""Seedream 图片生成 —— 移植自 OpenTu 1.2.16。

Seedream 家族不说通用的 OpenAI 图片方言：

* **Seedream 5.5**（``doubao-seedream-5-5-261028``）有原生的分辨率档位
  （1K / 1.5K / 2K）和一份独立的比例表 —— 档位与比例是两个参数，适配器
  把它们组合成上游要的像素尺寸。它走 Tuzi 的 **v3** 接口
  （``POST /api/v3/images/generations``，``baseUrlStrategy: 'trim-v1'``），
  参考图以 JSON ``image`` 提交（单图传字符串，多图传数组），最多 10 张，
  ``response_format`` 是 ``url``，``watermark`` 明确发送布尔值。

* **旧版 Seedream**（4.0 / 4.5 / 5.0）用比例 + 档位的组合：比例表以 2K
  为基准，2K / 3K / 4K 各自一张像素表。Magpie 之前把 ``seedream_quality``
  整个丢掉了，所以用户选的清晰度从来没有到达上游。

OpenTu 实现：

* ``packages/drawnix/src/services/model-adapters/seedream-adapter.ts``
* ``packages/drawnix/src/services/provider-routing/binding-inference.ts:472-489``
* ``packages/drawnix/src/constants/model-config.ts:78`` / ``:3276-3347``
* ``docs/qa-seedream-5-5.md``
"""

import re

try:
    from . import seedream_family
except ImportError:  # pragma: no cover - the flat import layout
    import seedream_family


# OpenTu constants/model-config.ts SEEDREAM_55_MODEL_ID (78).
SEEDREAM_55_MODEL_ID = "doubao-seedream-5-5-261028"

# The Seedream family tags (OpenTu ``constants/seedream-model-family.ts``).
# They recognise the channel spellings (``seedream-v5.5``) as the same
# model, so the request body uses the right dialect.
SEEDREAM_55_FAMILY_TAG = seedream_family.SEEDREAM_FAMILY_5_5
SEEDREAM_FLASH_FAMILY_TAG = seedream_family.SEEDREAM_FAMILY_5_FLASH

# The legacy Seedream models — they share the ratio tables below.
SEEDREAM_LEGACY_MODEL_IDS = (
    "doubao-seedream-4-0-250828",
    "doubao-seedream-4-5-251128",
    "doubao-seedream-5-0-260128",
    "doubao-seedream-5-0-pro-260628",
    "seedream-v4",
)

# OpenTu ``constants/seedream-flash.ts`` — Seedream 5.0 Flash.
SEEDREAM_FLASH_MODEL_ID = "doubao-seedream-5-0-flash-260915"

# The request schema of the Flash dialect (OpenTu
# ``constants/seedream-flash.ts``). It differs from the 5.5 one: the Flash
# model has no native ratio table and speaks the Tuzi v3 route.
SEEDREAM_FLASH_REQUEST_SCHEMA = "tuzi.image.seedream-flash-json"

# The submit path of Seedream Flash on the Tuzi gateway (OpenTu
# ``constants/seedream-flash.ts`` and
# ``provider-routing/binding-inference.ts:416-427``).
SEEDREAM_FLASH_SUBMIT_PATH = "/api/v3/images/generations"

# The base-URL strategy of that path — the trailing ``/v1`` is stripped.
SEEDREAM_FLASH_BASE_URL_STRATEGY = "trim-v1"

# The native tiers of Seedream Flash (OpenTu ``constants/seedream-flash.ts``).
SEEDREAM_FLASH_SIZES = ("1K", "1.5K", "2K")

# The maximum number of reference images Seedream Flash accepts (OpenTu
# ``seedream-flash-adapter.ts:217-219``).
SEEDREAM_FLASH_MAX_REFERENCE_IMAGES = 10

# The reference-image ceiling of the whole Seedream family. The upstream
# accepts at most ten pictures for both 5.5 and Flash (OpenTu
# ``seedream-adapter.ts:192-194`` and ``seedream-flash-adapter.ts:217-219``).
SEEDREAM_IMAGE_MAX_IMAGE_COUNT = 10


# OpenTu seedream-adapter.ts ASPECT_RATIO_TO_SIZE_2K (22-40). The table is
# the 2K one — the other tiers scale it.
ASPECT_RATIO_TO_SIZE_2K = {
    "21:9": "3024x1296", "21x9": "3024x1296",
    "16:9": "2560x1440", "16x9": "2560x1440",
    "3:2": "2496x1664", "3x2": "2496x1664",
    "4:3": "2304x1728", "4x3": "2304x1728",
    "1:1": "2048x2048", "1x1": "2048x2048",
    "3:4": "1728x2304", "3x4": "1728x2304",
    "2:3": "1664x2496", "2x3": "1664x2496",
    "9:16": "1440x2560", "9x16": "1440x2560",
}

# OpenTu seedream-adapter.ts ASPECT_RATIO_TO_SIZE_3K (45-60).
ASPECT_RATIO_TO_SIZE_3K = {
    "21:9": "4704x2016", "21x9": "4704x2016",
    "16:9": "4096x2304", "16x9": "4096x2304",
    "3:2": "3744x2496", "3x2": "3744x2496",
    "4:3": "3456x2592", "4x3": "3456x2592",
    "1:1": "3072x3072", "1x1": "3072x3072",
    "3:4": "2592x3456", "3x4": "2592x3456",
    "2:3": "2496x3744", "2x3": "2496x3744",
    "9:16": "2304x4096", "9x16": "2304x4096",
}

# OpenTu seedream-adapter.ts ASPECT_RATIO_TO_SIZE_4K (63-79).
ASPECT_RATIO_TO_SIZE_4K = {
    "21:9": "6197x2656", "21x9": "6197x2656",
    "16:9": "5404x3040", "16x9": "5404x3040",
    "3:2": "4992x3328", "3x2": "4992x3328",
    "4:3": "4693x3520", "4x3": "4693x3520",
    "1:1": "4096x4096", "1x1": "4096x4096",
    "3:4": "3520x4693", "3x4": "3520x4693",
    "2:3": "3328x4992", "2x3": "3328x4992",
    "9:16": "3040x5404", "9x16": "3040x5404",
}


# The native tiers of Seedream 5.5 (OpenTu model-config.ts:3276-3286).
SEEDREAM_55_RESOLUTIONS = ("1K", "1.5K", "2K")

# The scale each tier applies to the 2K table (OpenTu
# ``resolveSeedream55Size``, seedream-adapter.ts:126-133).
SEEDREAM_55_RESOLUTION_SCALE = {
    "1K": 0.5,
    "1.5K": 0.75,
    "2K": 1.0,
}

# The background values 5.5 accepts (OpenTu seedream-adapter.ts:214-218).
SEEDREAM_55_BACKGROUNDS = ("transparent", "opaque")

# The output formats 5.5 accepts (OpenTu seedream-adapter.ts:220-227).
SEEDREAM_55_OUTPUT_FORMATS = ("png", "jpeg")

# The maximum number of reference images 5.5 accepts (OpenTu
# ``seedream-adapter.ts:192-194`` and ``docs/qa-seedream-5-5.md``).
SEEDREAM_55_MAX_REFERENCE_IMAGES = 10

# The maximum number of *foreground* layers Seedream 5.5 may split a picture
# into (OpenTu ``layer-decomposition/contract.ts:13``).
SEEDREAM_55_MAX_FOREGROUND_LAYERS = 99

# The submit path of Seedream 5.5 on the Tuzi gateway (OpenTu
# ``binding-inference.ts:481-484``).
SEEDREAM_55_SUBMIT_PATH = "/api/v3/images/generations"

# The base-URL strategy of that path — the trailing ``/v1`` is stripped
# (OpenTu ``binding-inference.ts:484``).
SEEDREAM_55_BASE_URL_STRATEGY = "trim-v1"


class SeedreamParameterError(Exception):
    """A Seedream parameter the upstream does not accept."""


def is_seedream_55_model(model):
    """Whether ``model`` is Seedream 5.5.

    The channel spellings (``seedream-v5.5``,
    ``seedream-v5.5/layer-decomposition``) are the same model — they are
    recognised through the Seedream family tags, so the request body uses
    the 5.5 dialect (native tiers, watermark, layer decomposition).
    """
    if str(model or "").strip().lower() == SEEDREAM_55_MODEL_ID:
        return True
    return seedream_family.is_seedream_family(model, SEEDREAM_55_FAMILY_TAG)


def is_seedream_flash_model(model):
    """Whether ``model`` is Seedream 5.0 Flash (OpenTu
    ``constants/seedream-flash.ts``).

    The channel spelling ``seedream-v5-flash`` is the same model.
    """
    if str(model or "").strip().lower() == SEEDREAM_FLASH_MODEL_ID:
        return True
    return seedream_family.is_seedream_family(model, SEEDREAM_FLASH_FAMILY_TAG)


def is_seedream_model(model):
    """Whether ``model`` belongs to the Seedream family."""
    model_id = str(model or "").strip().lower()
    if is_seedream_55_model(model_id):
        return True
    if model_id in SEEDREAM_LEGACY_MODEL_IDS:
        return True
    if "seedream" in model_id:
        return True
    # A channel may expose the family under a spelling that does not carry
    # the name — the family tags recognise it anyway.
    return bool(seedream_family.derive_seedream_family_tags(model_id))


def _ratio_key(value):
    """The ratio token in its canonical spelling (``16:9`` → ``16x9``)."""
    return str(value or "").strip().replace(":", "x").lower()


def _scale_dimensions(dimensions, scale):
    """Scale a ``WxH`` string by ``scale`` and round to whole pixels."""
    return "x".join(
        str(int(round(int(side) * scale)))
        for side in dimensions.split("x")
    )


def resolve_seedream_55_size(size=None, aspect_ratio=None):
    """The pixel size Seedream 5.5 is asked for.

    Ported from OpenTu ``resolveSeedream55Size``
    (``seedream-adapter.ts:114-142``)::

        const upper = normalized?.toUpperCase() || '2K';
        if (upper === '1K' || upper === '1.5K' || upper === '2K') {
          if (!aspectRatio) return upper;
          const ratio = aspectRatio.trim().replace(':', 'x').toLowerCase();
          const dimensions = ASPECT_RATIO_TO_SIZE_2K[ratio];
          if (typeof dimensions !== 'string') {
            throw new Error(`Seedream 5.5 不支持图片比例: ${aspectRatio}`);
          }
          const scale = upper === '1K' ? 0.5 : upper === '1.5K' ? 0.75 : 1;
          return dimensions.split('x')
            .map((side) => Number(side) * scale).join('x');
        }
        if (upper === 'AUTO') return 'auto';

    ``size`` is the native tier, ``aspect_ratio`` the independent ratio.
    A caller that sends no ratio keeps the native tier — the old calls
    still work.
    """
    normalized = str(size or "").strip()
    if not normalized and not aspect_ratio:
        return None

    upper = normalized.upper() if normalized else "2K"

    if upper in SEEDREAM_55_RESOLUTIONS:
        if not aspect_ratio:
            # No independent ratio — the native tier travels as it is.
            return upper
        dimensions = ASPECT_RATIO_TO_SIZE_2K.get(_ratio_key(aspect_ratio))
        if not dimensions:
            raise SeedreamParameterError(
                f"Seedream 5.5 不支持图片比例: {aspect_ratio}")
        return _scale_dimensions(
            dimensions, SEEDREAM_55_RESOLUTION_SCALE[upper])

    if upper == "AUTO":
        return "auto"

    # A ratio token that was sent as the size — the 2K table applies.
    ratio = _ratio_key(normalized)
    if ratio in ASPECT_RATIO_TO_SIZE_2K:
        return ASPECT_RATIO_TO_SIZE_2K[ratio]

    # An explicit pixel size wins.
    if re.match(r"^\d+x\d+$", normalized):
        return normalized.lower()

    raise SeedreamParameterError(f"Seedream 5.5 不支持图片尺寸: {size}")


def resolve_seedream_legacy_size(size=None, quality=None):
    """The pixel size of the legacy Seedream models.

    Ported from OpenTu ``resolveSeedreamSize``
    (``seedream-adapter.ts:85-111``): the ratio is looked up in the table
    of the requested tier, and a pixel size is passed through unchanged.
    """
    text = str(size or "").strip()
    if not text or text.lower() == "auto":
        return None

    tier = str(quality or "2k").strip().lower()
    if tier == "4k":
        table = ASPECT_RATIO_TO_SIZE_4K
        default = "4096x4096"
    elif tier == "3k":
        table = ASPECT_RATIO_TO_SIZE_3K
        default = "3072x3072"
    else:
        table = ASPECT_RATIO_TO_SIZE_2K
        default = "2048x2048"

    mapped = table.get(text) or table.get(_ratio_key(text))
    if mapped:
        return mapped

    # An explicit pixel size is used as it is.
    if re.match(r"^\d+x\d+$", text):
        return text.lower()

    return default


def read_boolean(value, fallback=None):
    """Read a boolean parameter that may arrive as a string.

    Ported from OpenTu ``readBooleanParam``
    (``seedream-adapter.ts:146-151``): ``'true'`` / ``'false'`` are
    understood, everything else falls back.
    """
    if isinstance(value, bool):
        return value
    if isinstance(value, str):
        text = value.strip().lower()
        if text == "true":
            return True
        if text == "false":
            return False
    return fallback


def build_seedream_55_body(model, prompt, size=None, params=None,
                            reference_urls=None):
    """The JSON body of a Seedream 5.5 request.

    Ported from OpenTu ``seedreamImageAdapter.generateImage``
    (``seedream-adapter.ts:172-241``)::

        const body: Record<string, unknown> = {
          model, prompt,
          response_format: isSeedream55 ? 'url' : 'b64_json',
        };
        if (size) body.size = size;
        if (request.referenceImages?.length > 0) {
          body.image = request.referenceImages.length === 1
            ? request.referenceImages[0]
            : request.referenceImages;
        }
        body.watermark = readBooleanParam(params.watermark) ?? false;

    The reference images travel as URLs or data URLs inside the JSON
    body — 5.5 never speaks the multipart edit dialect.
    """
    params = params or {}

    body = {
        "model": model,
        "prompt": prompt,
        # 5.5 returns links — that keeps the response body small.
        "response_format": "url",
    }

    if size:
        body["size"] = size

    refs = [ref for ref in (reference_urls or []) if ref]
    if len(refs) > SEEDREAM_55_MAX_REFERENCE_IMAGES:
        raise SeedreamParameterError("Seedream 5.5 最多支持 10 张参考图")
    if refs:
        # One image travels as a string, several as an array.
        body["image"] = refs[0] if len(refs) == 1 else refs

    background = str(params.get("background") or "").strip().lower()
    if background in SEEDREAM_55_BACKGROUNDS:
        body["background"] = background

    output_format = str(params.get("output_format") or "").strip().lower()
    if output_format in SEEDREAM_55_OUTPUT_FORMATS:
        body["output_format"] = output_format

    # The watermark travels as a boolean — the preference is stored as the
    # string 'false' / 'true', and the request always carries the field
    # (OpenTu ``docs/qa-seedream-5-5.md``).
    body["watermark"] = bool(read_boolean(params.get("watermark"), False))

    layer_decomposition = read_boolean(params.get("layer_decomposition"))
    if layer_decomposition is not None:
        body["layer_decomposition"] = layer_decomposition

    options = params.get("layer_decomposition_options")
    if isinstance(options, dict) and options:
        body["layer_decomposition_options"] = options

    return body


def build_seedream_legacy_body(model, prompt, size=None, params=None,
                               reference_urls=None):
    """The JSON body of a legacy Seedream request.

    The legacy models answer with base64 (``response_format`` stays
    ``b64_json``), and they accept the same JSON ``image`` field for
    their references.
    """
    params = params or {}

    body = {
        "model": model,
        "prompt": prompt,
        "response_format": "b64_json",
    }

    if size:
        body["size"] = size

    refs = [ref for ref in (reference_urls or []) if ref]
    if refs:
        body["image"] = refs[0] if len(refs) == 1 else refs

    return body


# ── Seedream 5.0 Flash (OpenTu seedream-flash-adapter.ts) ────────────────

# The pixel budget of a Flash picture (OpenTu ``seedream-flash-adapter.ts``
# ``resolveSize``): 921 600 … 4 624 220 pixels.
SEEDREAM_FLASH_MIN_PIXELS = 921600
SEEDREAM_FLASH_MAX_PIXELS = 4624220


def resolve_seedream_flash_size(size=None):
    """The size Seedream Flash is asked for.

    Ported from OpenTu ``resolveSize``
    (``seedream-flash-adapter.ts:50-73``): the native tiers travel as they
    are, an explicit ``WxH`` is accepted when its pixel count and its
    aspect ratio stay inside the upstream limits.
    """
    text = str(size or "").strip()
    if not text:
        return "1K"

    tier = text.upper()
    if tier in SEEDREAM_FLASH_SIZES:
        return tier

    match = re.match(r"^(\d+)x(\d+)$", text)
    if match:
        width = int(match.group(1))
        height = int(match.group(2))
        pixels = width * height
        if (width > 0 and height > 0
                and SEEDREAM_FLASH_MIN_PIXELS <= pixels <= SEEDREAM_FLASH_MAX_PIXELS
                and width <= height * 16
                and height <= width * 16):
            return text.lower()

    raise SeedreamParameterError(
        "Seedream Flash 尺寸需为 1K、1.5K、2K，或 921600～4624220 像素、"
        "宽高比 1:16～16:1 的宽x高")


def _read_boolean_param(value, label):
    """Read a boolean parameter that has no fallback (OpenTu
    ``booleanValue``, ``seedream-flash-adapter.ts:32-40``)."""
    if value is True or value == "true":
        return True
    if value is False or value == "false":
        return False
    raise SeedreamParameterError("Seedream Flash %s必须为布尔值" % label)


def _read_enum_param(value, options, label):
    """Read an enumerated parameter (OpenTu ``enumValue``,
    ``seedream-flash-adapter.ts:24-30``)."""
    if isinstance(value, str) and value in options:
        return value
    raise SeedreamParameterError(
        "Seedream Flash %s必须为 %s" % (label, "、".join(options)))


def has_png_alpha(data):
    """Whether a PNG carries an alpha channel.

    Ported from OpenTu ``hasSeedreamFlashPngAlpha``
    (``seedream-flash-adapter.ts:120-169``): the PNG chunks are inspected
    (including the palette transparency), not the file name.
    """
    signature = b"\x89PNG\r\n\x1a\n"
    if len(data) < 33 or data[:8] != signature:
        return False

    offset = 8
    color_type = -1
    alpha = False
    has_image_data = False
    length = len(data)
    while offset + 12 <= length:
        chunk_length = int.from_bytes(data[offset:offset + 4], "big")
        if chunk_length > length - offset - 12:
            return False
        chunk_type = data[offset + 4:offset + 8]
        if offset == 8 and chunk_type != b"IHDR":
            return False
        if chunk_type == b"IHDR":
            if (offset != 8 or chunk_length != 13
                    or not int.from_bytes(data[offset + 8:offset + 12], "big")
                    or not int.from_bytes(data[offset + 12:offset + 16], "big")):
                return False
            color_type = data[offset + 17]
            if color_type not in (0, 2, 3, 4, 6):
                return False
            alpha = color_type in (4, 6)
        elif chunk_type == b"tRNS":
            if has_image_data:
                return False
            alpha = True
        elif chunk_type == b"IDAT" and chunk_length > 0:
            has_image_data = True
        elif chunk_type == b"IEND":
            return (chunk_length == 0 and offset + 12 == length
                    and has_image_data and alpha)
        offset += chunk_length + 12
    return False


def _decode_png_data_url(reference):
    """The bytes of a ``data:image/png;base64,`` URL — or ``None``."""
    import base64

    text = str(reference or "")
    if not text.lower().startswith("data:image/png;base64,"):
        return None
    payload = text.split(",", 1)[1]
    try:
        return base64.b64decode(payload, validate=False)
    except Exception:  # pragma: no cover - malformed base64
        return None


def build_seedream_flash_body(model, prompt, size=None, params=None,
                               reference_urls=None):
    """The JSON body of a Seedream 5.0 Flash request.

    Ported from OpenTu ``buildSeedreamFlashRequestBody``
    (``seedream-flash-adapter.ts:173-280``)::

        const body = {
          model: SEEDREAM_FLASH_MODEL_ID,
          prompt: request.prompt,
          size: resolveSize(...),
          response_format: 'url',
          output_format,
          background,
          watermark,
        };
        if (images?.length) body.image = images.length === 1 ? images[0] : images;

    The Flash model refuses a mask, more than one picture per request and
    the native layer decomposition — every one of them is rejected *before*
    the request is sent, so the user gets a readable message instead of an
    opaque upstream HTTP 400.
    """
    params = params or {}

    # The channel spelling (``seedream-v5-flash``) is the same model — the
    # guard only rejects a model that is not Flash at all.
    if model and not is_seedream_flash_model(model):
        raise SeedreamParameterError("Seedream Flash 模型 ID 不匹配")
    if not str(prompt or "").strip():
        raise SeedreamParameterError("Seedream Flash 提示词不能为空")
    if params.get("mask_image") or params.get("maskImage"):
        raise SeedreamParameterError("Seedream Flash 当前接口不支持蒙版编辑")

    if params.get("n") is not None and str(params.get("n")).strip() != "1":
        raise SeedreamParameterError(
            "Seedream Flash 每次请求只生成一张图片，请通过批量任务分别生成")

    layer_decomposition = params.get("layer_decomposition")
    if layer_decomposition is not None and read_boolean(layer_decomposition):
        raise SeedreamParameterError(
            "Seedream Flash 原生拆图定位尚未开放，请使用现有 AI 分层功能")

    if params.get("stream") is not None and read_boolean(params.get("stream")):
        raise SeedreamParameterError("Seedream Flash 不支持流式输出")

    background = _read_enum_param(
        params.get("background") or "opaque",
        ("opaque", "transparent"),
        "背景")
    output_format = _read_enum_param(
        params.get("output_format") or "png",
        ("png", "jpeg"),
        "输出格式")
    response_format = _read_enum_param(
        params.get("response_format") or "url",
        ("url", "b64_json"),
        "响应格式")

    refs = [ref for ref in (reference_urls or []) if ref]
    if len(refs) > SEEDREAM_FLASH_MAX_REFERENCE_IMAGES:
        raise SeedreamParameterError("Seedream Flash 最多支持 10 张参考图")
    for ref in refs:
        if not str(ref).strip():
            raise SeedreamParameterError("Seedream Flash 参考图不能为空")

    if background == "transparent":
        if len(refs) != 1 or output_format != "png":
            raise SeedreamParameterError(
                "Seedream Flash 透明背景需要恰好一张带透明通道的 PNG 参考图，"
                "并使用 PNG 输出")
        data = _decode_png_data_url(refs[0])
        if data is not None and not has_png_alpha(data):
            raise SeedreamParameterError(
                "Seedream Flash 透明背景需要有效的带透明通道 PNG，"
                "请重新导入原始透明 PNG")

    body = {
        # The provider only accepts its own spelling — the official id is
        # the fallback for the built-in catalogue entry.
        "model": str(model).strip() or SEEDREAM_FLASH_MODEL_ID,
        "prompt": prompt,
        "size": resolve_seedream_flash_size(size),
        "response_format": response_format,
        "output_format": output_format,
        "background": background,
        "watermark": _read_boolean_param(
            params.get("watermark", False), "水印"),
    }

    if refs:
        body["image"] = refs[0] if len(refs) == 1 else refs

    options = params.get("optimize_prompt_options")
    if isinstance(options, dict) and options:
        if any(key != "mode" for key in options):
            raise SeedreamParameterError(
                "Seedream Flash 提示词优化配置无效")
        if options.get("mode") is not None:
            options = {"mode": _read_enum_param(
                options.get("mode"), ("standard",), "提示词优化模式")}
        body["optimize_prompt_options"] = options
    elif params.get("optimize_prompt_mode") is not None \
            and str(params.get("optimize_prompt_mode")).strip() != "default":
        body["optimize_prompt_options"] = {
            "mode": _read_enum_param(
                params.get("optimize_prompt_mode"), ("standard",),
                "提示词优化模式"),
        }

    return body


# ── Seedream 5.5 native layer decomposition ─────────────────────────────

def build_seedream_55_layer_body(model, prompt, reference_urls=None,
                                  max_layers=None, text_recognition=None):
    """The JSON body of a native Seedream 5.5 layer decomposition.

    Ported from OpenTu ``services/layer-decomposition/provider.ts:628-666``::

        const payload = {
          model, image, layer_decomposition: true,
          size: 'auto', response_format: 'url',
          output_format: 'png', watermark: false,
        };
        payload.layer_decomposition_options = {
          max_images: request.maxLayers + 1,
          ...(textRecognition === undefined ? {} : {text_recognition: …}),
        };
        payload.stream = false;

    ``size: 'auto'`` keeps the dimensions of the source picture — forcing
    2K would resample it and the cut-out would no longer match.
    """
    refs = [ref for ref in (reference_urls or []) if ref]
    if len(refs) != 1:
        raise SeedreamParameterError(
            "Seedream 5.5 图层拆分需要恰好一张参考图")

    layers = _as_int(max_layers, None)
    if layers is None or layers < 1 or layers > SEEDREAM_55_MAX_FOREGROUND_LAYERS:
        raise SeedreamParameterError(
            "Seedream 5.5 前景图层上限必须为 1–99 的整数")

    options = {"max_images": layers + 1}
    if text_recognition is not None:
        if not isinstance(text_recognition, bool):
            raise SeedreamParameterError("文字识别选项必须为布尔值")
        options["text_recognition"] = text_recognition

    body = {
        "model": model,
        "image": refs[0],
        "layer_decomposition": True,
        "size": "auto",
        "response_format": "url",
        "output_format": "png",
        "watermark": False,
        "layer_decomposition_options": options,
        "stream": False,
    }
    if prompt:
        body["prompt"] = prompt
    return body


def _as_int(value, fallback=None):
    """Read an integer that may arrive as a string."""
    if isinstance(value, bool):
        return fallback
    if isinstance(value, int):
        return value
    try:
        text = str(value).strip()
        if not text:
            return fallback
        return int(text)
    except (TypeError, ValueError):
        return fallback


def parse_seedream_layer_response(data):
    """The layers of a native Seedream layer decomposition answer.

    Ported from OpenTu ``layer-decomposition/contract.ts:294-328`` — every
    layer keeps its ``z_index``, its ``bounding_box`` and its optional
    ``text_recognition``.
    """
    entries = data.get("data") if isinstance(data, dict) else None
    if not isinstance(entries, list) or not entries:
        raise SeedreamParameterError("上游响应中没有找到图层结果")

    layers = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        url = str(entry.get("url") or "").strip()
        if not url:
            continue
        z_index = entry.get("z_index")
        try:
            z_index = int(z_index)
        except (TypeError, ValueError):
            z_index = 0
        layer = {
            "url": url,
            "zIndex": z_index,
        }
        bounding_box = entry.get("bounding_box")
        if isinstance(bounding_box, dict):
            layer["boundingBox"] = bounding_box
        if entry.get("text_recognition") is not None:
            layer["textRecognition"] = entry.get("text_recognition")
        layers.append(layer)

    if not layers:
        raise SeedreamParameterError("上游响应中没有找到图层结果")
    return layers


__all__ = [
    "SEEDREAM_55_MODEL_ID",
    "SEEDREAM_LEGACY_MODEL_IDS",
    "SEEDREAM_FLASH_MODEL_ID",
    "SEEDREAM_FLASH_REQUEST_SCHEMA",
    "SEEDREAM_FLASH_SUBMIT_PATH",
    "SEEDREAM_FLASH_BASE_URL_STRATEGY",
    "SEEDREAM_FLASH_SIZES",
    "SEEDREAM_FLASH_MAX_REFERENCE_IMAGES",
    "SEEDREAM_FLASH_MIN_PIXELS",
    "SEEDREAM_FLASH_MAX_PIXELS",
    "SEEDREAM_IMAGE_MAX_IMAGE_COUNT",
    "ASPECT_RATIO_TO_SIZE_2K",
    "ASPECT_RATIO_TO_SIZE_3K",
    "ASPECT_RATIO_TO_SIZE_4K",
    "SEEDREAM_55_RESOLUTIONS",
    "SEEDREAM_55_RESOLUTION_SCALE",
    "SEEDREAM_55_BACKGROUNDS",
    "SEEDREAM_55_OUTPUT_FORMATS",
    "SEEDREAM_55_MAX_REFERENCE_IMAGES",
    "SEEDREAM_55_MAX_FOREGROUND_LAYERS",
    "SEEDREAM_55_SUBMIT_PATH",
    "SEEDREAM_55_BASE_URL_STRATEGY",
    "SeedreamParameterError",
    "is_seedream_55_model",
    "is_seedream_flash_model",
    "is_seedream_model",
    "resolve_seedream_55_size",
    "resolve_seedream_legacy_size",
    "resolve_seedream_flash_size",
    "read_boolean",
    "has_png_alpha",
    "build_seedream_55_body",
    "build_seedream_55_layer_body",
    "build_seedream_legacy_body",
    "build_seedream_flash_body",
    "parse_seedream_layer_response",
]
