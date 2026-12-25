#!/usr/bin/env python3
"""Gemini / Nano Banana image sizing — ported from OpenTu 1.1.29.

OpenTu keeps the resolution tier of an image model in two places:

* the **model id** — ``gemini-3-pro-image-preview-2k`` already encodes the
  tier, and ``inferGeminiImageQuality`` reads it back
  (``packages/drawnix/src/utils/gemini-image-size.ts:47-52``),
* an explicit **quality parameter** — the composer's "图片质量" dropdown
  (``1k`` / ``2k`` / ``4k``).

The tier decides the *pixel size* the upstream is asked for. That matters
because the Tuzi gateway classifies the upstream tier from the ``size``
field, not from ``quality``: a request that asks for ``768x1024`` comes
back as a 1K image no matter what ``quality`` says.

Two tables are therefore needed:

* ``GEMINI_IMAGE_SIZE_PRESETS`` — OpenTu's tier × ratio matrix
  (``gemini-image-size.ts:4-43``), used for the OpenAI-compatible
  ``/images/generations`` endpoint,
* ``NANO_BANANA_21_SIZE_PRESETS`` — the *official* Google size table for
  Nano Banana 2.1 (``openspec/changes/add-nano-banana-2-1/design.md``),
  which OpenTu does not carry but which the upstream documents as the
  real output sizes of the 2.1 model.

The official table is preferred for Nano Banana 2.1 because OpenTu's own
preset for that model is the generic Gemini matrix, while the 2.1 model
returns the documented dimensions (e.g. ``3:4`` at 2K is
``1792x2400``, not ``1536x2048``).

Reference implementations:

* ``packages/drawnix/src/utils/gemini-image-size.ts``
* ``packages/drawnix/src/services/media-api/image-api.ts:74-93``
* ``packages/drawnix/src/utils/gemini-api/services.ts:109-170``
* ``openspec/changes/add-nano-banana-2-1/design.md``
"""

import re


# OpenTu gemini-image-size.ts GEMINI_IMAGE_SIZE_PRESETS — the tier × ratio
# matrix used for the OpenAI-compatible image generation endpoints.
GEMINI_IMAGE_SIZE_PRESETS = {
    "1k": {
        "1:1": "1024x1024",
        "2:3": "1024x1536",
        "3:2": "1536x1024",
        "4:3": "1024x768",
        "3:4": "768x1024",
        "16:9": "1536x864",
        "9:16": "864x1536",
        "21:9": "2016x864",
        "9:21": "864x2016",
    },
    "2k": {
        "1:1": "2048x2048",
        "2:3": "1360x2048",
        "3:2": "2048x1360",
        "4:3": "2048x1536",
        "3:4": "1536x2048",
        "16:9": "2048x1152",
        "9:16": "1152x2048",
        "21:9": "2688x1152",
        "9:21": "1152x2688",
    },
    "4k": {
        # Tuzi classifies the upstream tier from size; use the full 4K square.
        "1:1": "4096x4096",
        "2:3": "2336x3520",
        "3:2": "3520x2336",
        "4:3": "3312x2480",
        "3:4": "2480x3312",
        "16:9": "3840x2160",
        "9:16": "2160x3840",
        "21:9": "3840x1648",
        "9:21": "1648x3840",
    },
}


# The official Google size table of Nano Banana 2.1
# (``openspec/changes/add-nano-banana-2-1/design.md``). The 2.1 model
# supports the extreme ratios (1:4, 1:8, 4:1, 8:1) that the generic
# Gemini matrix does not carry, and its documented dimensions differ from
# the generic matrix for the ratios they share.
NANO_BANANA_21_SIZE_PRESETS = {
    "1k": {
        "1:1": "1024x1024",
        "1:4": "512x2048",
        "1:8": "384x3072",
        "2:3": "848x1264",
        "3:2": "1264x848",
        "3:4": "896x1200",
        "4:1": "2048x512",
        "4:3": "1200x896",
        "4:5": "928x1152",
        "5:4": "1152x928",
        "8:1": "3072x384",
        "9:16": "768x1376",
        "16:9": "1376x768",
        "21:9": "1584x672",
    },
    "2k": {
        "1:1": "2048x2048",
        "1:4": "1024x4096",
        "1:8": "768x6144",
        "2:3": "1696x2528",
        "3:2": "2528x1696",
        "3:4": "1792x2400",
        "4:1": "4096x1024",
        "4:3": "2400x1792",
        "4:5": "1856x2304",
        "5:4": "2304x1856",
        "8:1": "6144x768",
        "9:16": "1536x2752",
        "16:9": "2752x1536",
        "21:9": "3168x1344",
    },
    "4k": {
        "1:1": "4096x4096",
        "1:4": "2048x8192",
        "1:8": "1536x12288",
        "2:3": "3392x5056",
        "3:2": "5056x3392",
        "3:4": "3584x4800",
        "4:1": "8192x2048",
        "4:3": "4800x3584",
        "4:5": "3712x4608",
        "5:4": "4608x3712",
        "8:1": "12288x1536",
        "9:16": "3072x5504",
        "16:9": "5504x3072",
        "21:9": "6336x2688",
    },
}


# OpenTu gemini-image-size.ts:44-45 — the model families the tier logic
# applies to.
GEMINI_IMAGE_MODEL_PATTERN = re.compile(r"gemini|nano[-_]?banana", re.IGNORECASE)

# OpenTu gemini-image-size.ts:50 — the tier suffix of a model id.
_MODEL_TIER_PATTERN = re.compile(r"(?:-|_)(1k|2k|4k)(?:-|_|$)", re.IGNORECASE)

# OpenTu gemini-api/services.ts:116-128 — the canonical spelling of the
# ratios the composer offers.
_CANONICAL_ASPECT_RATIOS = {
    "1x1": "1:1",
    "2x3": "2:3",
    "3x2": "3:2",
    "3x4": "3:4",
    "4x3": "4:3",
    "4x5": "4:5",
    "5x4": "5:4",
    "9x16": "9:16",
    "16x9": "16:9",
    "21x9": "21:9",
}


def is_gemini_image_model(model):
    """Whether ``model`` belongs to the Gemini / Nano Banana family.

    Ported from OpenTu ``isGeminiImageModel``
    (``packages/drawnix/src/utils/gemini-image-size.ts:44-46``).
    """
    return bool(GEMINI_IMAGE_MODEL_PATTERN.search(str(model or "")))


NANO_BANANA_3_IMAGE_SIZES = ("1k", "2k", "4k", "8k")
NANO_BANANA_3_MAX_REFERENCE_IMAGES = 14
NANO_BANANA_3_ASPECT_RATIOS = (
    "1:1", "3:2", "2:3", "3:4", "1:4", "4:1", "4:3",
    "4:5", "5:4", "1:8", "8:1", "9:16", "16:9", "21:9",
)


def snap_to_ratios(width, height, ratios):
    if not width or not height or not ratios:
        return None
    target = width / height
    def distance(ratio):
        left, right = ratio.split(chr(58), 1)
        return abs(int(left) / int(right) - target)
    return min(ratios, key=distance)


def snap_aspect_ratio(width, height, model=None):
    return snap_to_ratios(width, height, NANO_BANANA_3_ASPECT_RATIOS)


def is_nano_banana_3_model(model):
    text = str(model or "").strip().lower()
    return "nano-banana-3" in text or "nano_banana_3" in text


def is_nano_banana_21_model(model):
    """Whether ``model`` is the Nano Banana 2.1 model.

    The 2.1 model has its own official size table, so it must not fall
    back to the generic Gemini matrix.
    """
    text = str(model or "").strip().lower()
    return "nano-banana-2.1" in text or "nano_banana_2.1" in text


def infer_gemini_image_quality(model):
    """The resolution tier encoded in a model id.

    Ported from OpenTu ``inferGeminiImageQuality``
    (``packages/drawnix/src/utils/gemini-image-size.ts:47-52``)::

        const tier = model?.trim().match(/(?:-|_)(1k|2k|4k)(?:-|_|$)/i)?.[1];

    ``gemini-3-pro-image-preview-2k`` therefore resolves to ``"2k"``,
    while a model without a tier suffix resolves to ``None``.
    """
    if not is_gemini_image_model(model):
        return None
    match = _MODEL_TIER_PATTERN.search(str(model or "").strip())
    if not match:
        return None
    return match.group(1).lower()


def _gcd(a, b):
    """The greatest common divisor (OpenTu's local ``gcd`` helper)."""
    while b:
        a, b = b, a % b
    return a


def normalize_aspect_ratio(size):
    """Normalise a ratio or pixel size onto the canonical ``W:H`` spelling.

    Ported from OpenTu ``normalizeAspectRatio``
    (``packages/drawnix/src/utils/gemini-api/services.ts:109-154``) with
    the canonical map of ``services.ts:116-128``.

    ``"3x4"`` and ``"3:4"`` both become ``"3:4"``; a pixel size such as
    ``"1024x768"`` is reduced to its ratio (``"4:3"``).
    """
    if not size:
        return None
    text = str(size).strip()
    if not text or text.lower() == "auto":
        return None

    lowered = text.lower()
    canonical = _CANONICAL_ASPECT_RATIOS.get(lowered)
    if canonical:
        return canonical

    if ":" in text:
        return text

    if "x" not in lowered:
        return None

    raw_width, _, raw_height = lowered.partition("x")
    try:
        width = int(raw_width)
        height = int(raw_height)
    except (TypeError, ValueError):
        return None
    if not width or not height:
        return None

    divisor = _gcd(width, height)
    return f"{width // divisor}:{height // divisor}"


def resolve_gemini_image_request_size(size, quality, model):
    """The pixel size of a Gemini image request.

    Ported from OpenTu ``resolveGeminiImageRequestSize``
    (``packages/drawnix/src/utils/gemini-image-size.ts:64-82``)::

        if (!size || size.trim().toLowerCase() === 'auto') return undefined;
        if (!quality || !isGeminiImageModel(model)) return size;
        const ratio = normalizeAspectRatio(size);
        if (!ratio) return size;
        return GEMINI_IMAGE_SIZE_PRESETS[quality][ratio] || size;

    Nano Banana 2.1 uses its own official table instead of the generic
    matrix — see ``NANO_BANANA_21_SIZE_PRESETS``.
    """
    if not size:
        return None
    text = str(size).strip()
    if not text or text.lower() == "auto":
        return None
    if not quality or not is_gemini_image_model(model):
        return text

    ratio = normalize_aspect_ratio(text)
    if not ratio:
        return text

    presets = (
        NANO_BANANA_21_SIZE_PRESETS
        if is_nano_banana_21_model(model)
        else GEMINI_IMAGE_SIZE_PRESETS
    )
    return presets.get(quality, {}).get(ratio) or text


def resolve_gemini_image_tier(params, model=None):
    """The resolution tier of a request.

    Ported from OpenTu ``resolveImageResolutionTier``
    (``packages/drawnix/src/services/model-adapters/image-size-quality-resolver.ts:274-280``)
    followed by ``resolveImageQuality``
    (``packages/drawnix/src/utils/gemini-api/services.ts:163-169``)::

        return (
          normalizeImageResolutionTier(params?.resolution) ||
          normalizeImageResolutionTier(params?.quality)
        );

    ``resolution`` 与 ``quality`` **不是同一个东西** —— 两个键同时存在时
    必须知道该信谁：

    * Gemini / Nano Banana 家族的档位键是 ``quality``（``1k`` / ``2k`` /
      ``4k``）—— 模型目录里就是这个 id；
    * GPT Image / Flux 家族的档位键是 ``resolution``；
    * GPT Image 家族的 ``quality`` 另有含义 —— 官方画质
      ``low`` / ``medium`` / ``high`` / ``xhigh`` / ``max``。

    所以读档位时**按家族选键**：Gemini 优先读 ``quality``，其余优先读
    ``resolution``。

    为什么顺序要紧：早先的实现无条件先读 ``resolution``，于是画布上
    一个**过期**的 ``resolution=1k``（上一个型号留下的 —— GPT Image /
    Flux 家族用 ``resolution`` 当档位键）会盖掉用户选的 ``quality=2k``
    ——「无论选几 K 都出 1K」。Gemini 分支把 ``quality`` 放在第一顺位，
    过期的 ``resolution`` 就抢不走了。

    ``resolution`` 在 Gemini 分支里保留为**第二顺位** —— 只带
    ``resolution`` 的老调用方仍要能取到档位。
    """
    params = params or {}
    if is_gemini_image_model(model):
        # The Gemini family's tier key is ``quality``. ``resolution`` is
        # only the fallback for older callers that do not send it.
        keys = ("quality", "resolution")
    else:
        # GPT Image / Flux carry their tier under ``resolution``.
        keys = ("resolution", "quality")
    if is_nano_banana_3_model(model):
        keys = ("imageSize",) + keys
    allowed = ("1k", "2k", "4k", "8k") if is_nano_banana_3_model(model) else ("1k", "2k", "4k")
    for key in keys:
        value = str(params.get(key) or "").strip().lower()
        if value in allowed:
            return value
    return infer_gemini_image_quality(model)


def normalize_google_image_size(quality):
    """The ``imageSize`` spelling of the Google generation API.

    Ported from OpenTu ``normalizeGoogleImageSize``
    (``packages/drawnix/src/utils/gemini-api/services.ts:155-161``) —
    the tier travels as ``1K`` / ``2K`` / ``4K``.
    """
    if not quality:
        return None
    text = str(quality).strip().lower()
    if text not in ("1k", "2k", "4k", "8k"):
        return None
    return text.upper()


# The ratios the composer offers for the Gemini / Nano Banana family.
#
# OpenTu ``model-config.ts:3641-3669`` gives the Gemini 3.1 Flash and the
# Nano Banana 2.1 their own ``size`` option list, because those two
# models carry the extreme ratios (1:4, 1:8, 4:1, 8:1) that the generic
# Gemini matrix does not have.
GEMINI_EXTREME_RATIOS = ("1:4", "4:1", "1:8", "8:1")

# The model family that reads the aspect ratio out of the
# ``generationConfig.imageConfig.aspectRatio`` field.
#
# OpenTu ``generateImageDirect``
# (``packages/drawnix/src/utils/gemini-api/services.ts:329-341``)::

#     imageConfig: {
#       ...(normalizeAspectRatio(options.size)
#         ? { aspectRatio: normalizeAspectRatio(options.size) }
#         : {}),
#       ...(imageSize ? { imageSize } : {}),
#     },
#
# The field is the Google spelling — the one the TuZi gateway forwards
# to the upstream Gemini endpoint. Without it the ratio is only carried
# by the pixel ``size``, and an upstream that recomputes the size from
# the tier (rather than from the pixel size) loses the ratio.
def gemini_aspect_ratio(params, model=None):
    """The aspect ratio of a Gemini image request.

    Ported from OpenTu ``generateImageDirect``
    (``packages/drawnix/src/utils/gemini-api/services.ts:329-341``) —
    the ratio travels as ``generationConfig.imageConfig.aspectRatio``.

    The composer's ``size`` is the ratio the user picked; the
    ``aspectRatio`` field is a fallback for the callers that only fill
    that one in.
    """
    params = params or {}
    for key in ("size", "aspectRatio"):
        ratio = normalize_aspect_ratio(params.get(key))
        if ratio:
            return ratio
    return None


# OpenTu image-inspection-api.ts TUZI_API_HOSTS (104-111) — the hosts of the
# TuZi gateway. The gateway classifies the upstream tier from the pixel
# ``size``, so it is also the only upstream that understands the
# ``generationConfig.imageSize`` extension.
#
# The list is the single source of truth in :mod:`magpie.tuzi`
# (``TUZI_API_HOSTS``) — the same six nodes OpenTu knows. Keeping a
# second copy here is how the two modules drifted apart in the first
# place: ``api_config.is_tuzi_base_url()`` knew three of them while this
# one knew all six.
try:
    from . import tuzi as _tuzi_module
except ImportError:  # pragma: no cover - loose-script execution
    import tuzi as _tuzi_module

TUZI_API_HOSTS = tuple(sorted(_tuzi_module.TUZI_API_HOSTS))


def is_tuzi_base_url(base_url):
    """Whether ``base_url`` points at a TuZi **API** gateway.

    Ported from OpenTu ``isTuziProviderProfile``
    (``packages/drawnix/src/services/image-inspection-api.ts:113-124``).

    This is the **narrow** check — the six API hosts only. The TuZi
    gateway reads the resolution tier out of the ``generationConfig``
    extension, and it is also the only upstream that understands it; a
    third-party upstream may reject an unknown field, so the extension
    is limited to the known hosts.

    It is deliberately narrower than
    :func:`magpie.api_config.is_tuzi_base_url` (OpenTu's
    ``isTuziCompatibleBaseUrl``), which asks the wider question 「does
    this provider speak the TuZi dialect at all」.
    """
    return _tuzi_module.is_tuzi_api_host(base_url)


def build_gemini_image_config(params, model=None):
    """The ``generationConfig`` of a Google ``generateContent`` call.

    Ported from OpenTu ``generateImageDirect``
    (``packages/drawnix/src/utils/gemini-api/services.ts:329-341``)::

        generationConfig: {
          responseModalities: ['IMAGE'],
          ...(modelName === 'gemini-nano-banana-2.1'
            ? { thinkingConfig: { thinkingLevel: options.thinking || 'medium' } }
            : {}),
          imageConfig: {
            ...(normalizeAspectRatio(options.size)
              ? { aspectRatio: normalizeAspectRatio(options.size) }
              : {}),
            ...(imageSize ? { imageSize } : {}),
          },
        },

    Without this the tier and the ratio never reach the upstream, and the
    call silently falls back to the upstream's default (1K) output.
    """
    params = params or {}
    generation_config = {"responseModalities": ["IMAGE"]}

    if is_nano_banana_21_model(model):
        thinking = str(params.get("thinking") or "").strip().lower()
        if thinking not in ("minimal", "medium", "high"):
            thinking = "medium"
        generation_config["thinkingConfig"] = {"thinkingLevel": thinking}

    image_config = {}
    aspect_ratio = normalize_aspect_ratio(params.get("size"))
    if aspect_ratio:
        image_config["aspectRatio"] = aspect_ratio

    image_size = resolve_gemini_image_size_field(params, model)
    if image_size:
        image_config["imageSize"] = image_size

    generation_config["imageConfig"] = image_config
    return generation_config


# The maximum number of reference images the Nano Banana 2.1 model accepts
# (OpenTu ``generateImageDirect``, ``utils/gemini-api/services.ts:269-273``).
NANO_BANANA_21_MAX_REFERENCE_IMAGES = 14

# The resolution tiers the Nano Banana 2.1 model accepts (OpenTu
# ``services.ts:274-276``).
NANO_BANANA_21_QUALITIES = ("1k", "2k", "4k")

# The thinking levels the Nano Banana 2.1 model accepts (OpenTu
# ``services.ts:277-279``).
NANO_BANANA_21_THINKING_LEVELS = ("minimal", "medium", "high")


class GeminiImageParameterError(Exception):
    """A Gemini image parameter the upstream does not accept."""


def validate_nano_banana_21_params(params, model=None, reference_count=0):
    """Validate the parameters of a Nano Banana 2.1 request.

    Ported from OpenTu ``generateImageDirect``
    (``packages/drawnix/src/utils/gemini-api/services.ts:269-279``)::

        if (modelName === 'gemini-nano-banana-2.1') {
          if ((referenceImages?.length || 0) > 14) {
            throw new Error('Nano Banana 2.1 最多支持 14 张参考图');
          }
          if (options.quality && !['1k', '2k', '4k'].includes(options.quality)) {
            throw new Error('Nano Banana 2.1 分辨率必须为 1K、2K 或 4K');
          }
          if (options.thinking && !['minimal', 'medium', 'high'].includes(options.thinking)) {
            throw new Error('Nano Banana 2.1 Thinking 必须为 minimal、medium 或 high');
          }
        }

    OpenTu validates *before* the request is sent, so an unsupported value
    produces a clear message instead of an opaque upstream error.
    """
    if not is_nano_banana_21_model(model):
        return

    params = params or {}
    if reference_count > NANO_BANANA_21_MAX_REFERENCE_IMAGES:
        raise GeminiImageParameterError(
            "Nano Banana 2.1 最多支持 14 张参考图")

    quality = str(params.get("quality") or "").strip().lower()
    if quality and quality not in NANO_BANANA_21_QUALITIES:
        raise GeminiImageParameterError(
            "Nano Banana 2.1 分辨率必须为 1K、2K 或 4K")

    thinking = str(params.get("thinking") or "").strip().lower()
    if thinking and thinking not in NANO_BANANA_21_THINKING_LEVELS:
        raise GeminiImageParameterError(
            "Nano Banana 2.1 Thinking 必须为 minimal、medium 或 high")


def resolve_gemini_image_size_field(params, model=None):
    """The ``imageSize`` of a Google ``generateContent`` call.

    Ported from OpenTu ``generateImageDirect``
    (``packages/drawnix/src/utils/gemini-api/services.ts:296-300``)::

        const imageSize = normalizeGoogleImageSize(
          imageQuality ||
          (modelName === 'gemini-nano-banana-2.1' ? '1k' : undefined)
        );

    Nano Banana 2.1 falls back to 1K when no tier was picked, so the
    upstream never has to guess the size.
    """
    tier = resolve_gemini_image_tier(params, model)
    if not tier and is_nano_banana_3_model(model):
        tier = "1k"
    if not tier and is_nano_banana_21_model(model):
        tier = "1k"
    return normalize_google_image_size(tier)


def validate_nano_banana_3_params(params, model=None, reference_count=0):
    if not is_nano_banana_3_model(model):
        return
    params = params or {}
    if reference_count > NANO_BANANA_3_MAX_REFERENCE_IMAGES:
        raise GeminiImageParameterError("gemini-nano-banana-3 最多支持 14 张参考图")
    for key in ("quality", "resolution", "imageSize"):
        v = str(params.get(key) or "").strip().lower()
        if v and v not in NANO_BANANA_3_IMAGE_SIZES:
            raise GeminiImageParameterError("Nano Banana 3 分辨率必须为 1K、2K、4K 或 8K")
    ratio = normalize_aspect_ratio(params.get("size")) or normalize_aspect_ratio(params.get("aspectRatio"))
    if ratio and ratio not in NANO_BANANA_3_ASPECT_RATIOS:
        raise GeminiImageParameterError("Nano Banana 3 比例不支持: " + ratio)
