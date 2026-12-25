#!/usr/bin/env python3
"""The GPT Image 2.6 family — its request dialect and its media rules.

Ported from OpenTu 1.2.15:

* ``packages/drawnix/src/constants/model-config.ts:78-120``
  (``GPT_IMAGE_26_MODEL_IDS`` / ``GPT_IMAGE_26_SIZE_OPTIONS`` /
  ``isGPTImage26ModelId`` / ``supportsGPTImage26Resolution`` /
  ``getGPTImage26SizeOptions``)
* ``packages/drawnix/src/services/model-adapters/gpt-image-26-request.ts``
  (``normalizeGPTImage26Request`` / ``resolveGPTImage26OutputMode`` /
  ``isGPTImage26GifEditRequest`` / ``getGPTImage26OutputFields``)
* ``packages/drawnix/src/services/model-adapters/image-size-quality-resolver.ts``
  (``resolveGPTImage26Size`` / ``GPT_IMAGE_26_SIZE_MATRIX``)
* ``packages/drawnix/src/services/model-adapters/image-request-prompt.ts``
  (``buildImageRequestPrompt``)
* ``packages/utils/src/url/index.ts:33-44`` (``inferImageMimeTypeFromBase64``)

The family answers with the *original* media — a GIF stays a GIF even
though the response may claim ``output_format: "png"`` — so the format is
decided by the bytes, never by the announced format.

Three rules of the family are the reason the 400s happen, and they are
implemented here rather than in the caller:

* ``response_format`` is a **legacy parameter**. Only the verified
  ``-1k`` channel accepts it; the other three models may be routed to
  the official upstream, which rejects the field with
  ``unknown_parameter`` (OpenTu ``gpt-image-26-request.ts:177-181``).
* The **parameter GIF** has to be requested with ``size=auto``. An
  explicit pixel size is used as the per-frame size upstream, so the
  sprite sheet exceeds the 3840 px long-edge limit
  (OpenTu ``validation.md``, 「GIF 雪碧图尺寸超限修复」).
* The **SVG** output is a text-to-image feature only: a reference
  image or a mask makes the upstream answer HTTP 400.
"""

import base64
import json
import re

# ── The models ────────────────────────────────────────────────────────────

# OpenTu model-config.ts:78-84 ``GPT_IMAGE_26_MODEL_IDS``.
GPT_IMAGE_26_MODEL_IDS = (
    "gpt-image-2.6",
    "gpt-image-2.6-1k",
    "gpt-image-2.6-flare",
    "gpt-image-2.6-sunburst",
)

# The verified ``-1k`` channel (OpenTu ``GPT_IMAGE_26_1K_MODEL_ID``).
GPT_IMAGE_26_1K_MODEL_ID = "gpt-image-2.6-1k"

# The response format of the verified ``-1k`` channel. The other three
# models must **not** carry it — the official upstream rejects the field
# with ``unknown_parameter`` (OpenTu ``gpt-image-26-request.ts:177-181``).
GPT_IMAGE_26_RESPONSE_FORMAT = "b64_json"

# The verified sizes of the ``-1k`` channel.
GPT_IMAGE_26_SIZE_VALUES = (
    "auto",
    "1024x1024",
    "1024x1536",
    "1536x1024",
    "16x9",
    "9x16",
)

GPT_IMAGE_26_SIZE_OPTIONS = (
    {"value": "auto", "label": "自动（原始尺寸）"},
    {"value": "1024x1024", "label": "1:1 方形"},
    {"value": "1024x1536", "label": "2:3 竖版"},
    {"value": "1536x1024", "label": "3:2 横版"},
    {"value": "16x9", "label": "16:9 横屏"},
    {"value": "9x16", "label": "9:16 竖屏"},
)

# The ratio spellings the composer may send for a verified size.
_GPT_IMAGE_26_RATIO_SIZES = {
    "1x1": "1024x1024",
    "2x3": "1024x1536",
    "3x2": "1536x1024",
}

# OpenTu image-size-quality-resolver.ts GPT_IMAGE_2_SIZE_MATRIX — the
# official pixel sizes of the GPT Image family, per resolution tier and
# aspect ratio.
GPT_IMAGE_2_SIZE_MATRIX = {
    "1k": {
        "1x1": "1024x1024",
        "2x3": "832x1248",
        "3x2": "1248x832",
        "3x4": "880x1184",
        "4x3": "1184x880",
        "4x5": "912x1152",
        "5x4": "1152x912",
        "9x16": "768x1360",
        "16x9": "1360x768",
        "21x9": "1568x672",
    },
    "2k": {
        "1x1": "2048x2048",
        "2x3": "1680x2512",
        "3x2": "2512x1680",
        "3x4": "1776x2368",
        "4x3": "2368x1776",
        "4x5": "1824x2288",
        "5x4": "2288x1824",
        "9x16": "1536x2736",
        "16x9": "2736x1536",
        "21x9": "3136x1344",
    },
    "4k": {
        "1x1": "2880x2880",
        "2x3": "2352x3520",
        "3x2": "3520x2352",
        "3x4": "2480x3312",
        "4x3": "3312x2480",
        "4x5": "2576x3216",
        "5x4": "3216x2576",
        "9x16": "2160x3840",
        "16x9": "3840x2160",
        "21x9": "3840x1632",
    },
}

# OpenTu image-size-quality-resolver.ts:115-119 ``GPT_IMAGE_26_SIZE_MATRIX``
# — the 2.6 matrix is the 2 matrix with a 4096 px square at the 4K tier
# (the verified square request of the channel).
GPT_IMAGE_26_SIZE_MATRIX = dict(GPT_IMAGE_2_SIZE_MATRIX)
GPT_IMAGE_26_SIZE_MATRIX["4k"] = dict(GPT_IMAGE_2_SIZE_MATRIX["4k"])
GPT_IMAGE_26_SIZE_MATRIX["4k"]["1x1"] = "4096x4096"

# OpenTu image-size-quality-resolver.ts:121-125
# ``GPT_IMAGE_26_LEGACY_SIZES`` — the saved pixel choices that map back
# onto a ratio.
_GPT_IMAGE_26_LEGACY_SIZES = {
    "1024x1024": "1x1",
    "1024x1536": "2x3",
    "1536x1024": "3x2",
}

# The ratios the family knows (OpenTu ``KNOWN_GPT_IMAGE_RATIOS``).
_GPT_IMAGE_26_KNOWN_RATIOS = (
    "1x1", "2x3", "3x2", "3x4", "4x3", "4x5", "5x4", "9x16", "16x9", "21x9",
)

# The resolution tiers (OpenTu ``LEGACY_RESOLUTION_VALUES``).
_GPT_IMAGE_26_RESOLUTION_TIERS = ("1k", "2k", "4k")

# OpenTu model-config.ts:93-105 ``GPT_IMAGE_26_RASTER_SIZE_OPTIONS`` — the
# ratios the models that support a resolution tier know.
GPT_IMAGE_26_RASTER_SIZE_OPTIONS = (
    {"value": "auto", "label": "自动"},
    {"value": "1x1", "label": "1:1 方形"},
    {"value": "2x3", "label": "2:3 竖版"},
    {"value": "3x2", "label": "3:2 横版"},
    {"value": "3x4", "label": "3:4 竖版"},
    {"value": "4x3", "label": "4:3 横版"},
    {"value": "4x5", "label": "4:5 竖版"},
    {"value": "5x4", "label": "5:4 横版"},
    {"value": "9x16", "label": "9:16 竖版"},
    {"value": "16x9", "label": "16:9 横版"},
    {"value": "21x9", "label": "21:9 超宽"},
)

# The output modes of the family (OpenTu ``gpt_image_26_output``).
GPT_IMAGE_26_OUTPUT_MODES = ("auto", "gif", "gif_official", "svg")

# The verified sizes that are real pixel sizes — the ratio markers ("16x9"
# / "9x16") are not: they are tags the upstream accepts, and the picture
# that comes back has its own dimensions.
GPT_IMAGE_26_PIXEL_SIZES = ("1024x1024", "1024x1536", "1536x1024")

# OpenTu gpt-image-26-request.ts:20-26 ``gifAspectRatios`` — the ratio the
# GIF sheet of a verified size uses.
_GPT_IMAGE_26_GIF_ASPECT_RATIOS = {
    "1024x1024": "1:1",
    "1024x1536": "2:3",
    "1536x1024": "3:2",
    "16x9": "16:9",
    "9x16": "9:16",
}


class GPTImage26ParameterError(Exception):
    """A 2.6 parameter the upstream does not accept."""


def is_gpt_image_26_model(model):
    """Whether ``model`` belongs to the GPT Image 2.6 family.

    Ported from OpenTu ``isGPTImage26ModelId``
    (``constants/model-config.ts:114-116``) — an exact match against the
    registered ids, so a neighbouring id ("gpt-image-2.6-1k-v2") stays
    unknown.
    """
    return str(model or "").strip().lower() in GPT_IMAGE_26_MODEL_IDS


def is_gpt_image_26_1k_model(model):
    """Whether ``model`` is the verified ``-1k`` channel.

    The ``-1k`` alias keeps its own contract: it accepts
    ``response_format=b64_json``, it knows only six verified sizes and it
    requests a GIF through the *prompt* instead of a format parameter
    (OpenTu ``model-config.ts:118-120``).
    """
    return str(model or "").strip().lower() == GPT_IMAGE_26_1K_MODEL_ID


def supports_gpt_image_26_resolution(model):
    """Whether the model accepts a ratio **and** a resolution tier.

    Ported from OpenTu ``supportsGPTImage26Resolution``
    (``constants/model-config.ts:118-120``) — every model of the family
    except the verified ``-1k`` one.
    """
    return is_gpt_image_26_model(model) and not is_gpt_image_26_1k_model(model)


def get_gpt_image_26_size_options(model, output="auto"):
    """The size options of a 2.6 model (OpenTu ``getGPTImage26SizeOptions``).

    The models that support a resolution tier know the eleven ratios; the
    ``-1k`` channel keeps its six verified sizes.
    """
    if not supports_gpt_image_26_resolution(model):
        return GPT_IMAGE_26_SIZE_OPTIONS
    if output == "auto":
        return GPT_IMAGE_26_RASTER_SIZE_OPTIONS
    return tuple(
        option for option in GPT_IMAGE_26_RASTER_SIZE_OPTIONS
        if option["value"] in ("auto", "1x1", "2x3", "3x2", "16x9", "9x16")
    )


def resolve_gpt_image_26_size(size):
    """The verified size the ``-1k`` channel should be asked for.

    Ported from OpenTu ``resolveGPTImage26Size``
    (``gpt-image-26-request.ts:12-20``)::

        const resolved = ratioSizes[normalized] || normalized;
        return supportedSizes.has(resolved) ? resolved : 'auto';

    A ratio is mapped onto its verified pixel size; anything unknown
    ("4096x4096") falls back to "auto" so the channel keeps its own size.
    """
    normalized = str(size or "").strip().lower()
    normalized = normalized.replace(":", "x").replace("×", "x")
    resolved = _GPT_IMAGE_26_RATIO_SIZES.get(normalized, normalized)
    if resolved in GPT_IMAGE_26_SIZE_VALUES:
        return resolved
    return "auto"


def resolve_gpt_image_26_pixel_size(size):
    """The pixel size of a verified 2.6 size, or ``None``.

    The ratio markers ("16x9" / "9x16") are tags the upstream accepts, not
    pixel sizes — the picture that comes back has its own dimensions, so a
    marker never becomes a (bogus) pixel size in the task row.
    """
    resolved = resolve_gpt_image_26_size(size)
    return resolved if resolved in GPT_IMAGE_26_PIXEL_SIZES else None


def normalize_gpt_image_26_resolution_tier(value):
    """The resolution tier of a request (OpenTu ``normalizeImageResolutionTier``)."""
    text = str(value or "").strip().lower()
    return text if text in _GPT_IMAGE_26_RESOLUTION_TIERS else None


def resolve_gpt_image_26_ratio(size):
    """The ratio of a size, or ``None``.

    Ported from OpenTu ``resolveKnownAspectRatio``
    (``image-size-quality-resolver.ts:277-311``): a known ratio stays as
    it is, a pixel size is reduced by its greatest common divisor.
    """
    normalized = str(size or "").strip().lower().replace(":", "x")
    if not normalized or normalized == "auto":
        return None
    if normalized in _GPT_IMAGE_26_KNOWN_RATIOS:
        return normalized

    parsed = re.match(r"^(\d+)x(\d+)$", normalized)
    if not parsed:
        return None
    width, height = int(parsed.group(1)), int(parsed.group(2))
    if not width or not height:
        return None
    divisor = _gcd(width, height)
    ratio_key = "%dx%d" % (width // divisor, height // divisor)
    if ratio_key in _GPT_IMAGE_26_KNOWN_RATIOS:
        return ratio_key
    if width == height:
        return "1x1"
    return "16x9" if width > height else "9x16"


def _gcd(a, b):
    """The greatest common divisor of two positive numbers."""
    while b:
        a, b = b, a % b
    return a or 1


def resolve_gpt_image_26_prompt_aspect_ratio(prompt):
    """The ratio the prompt asks for (OpenTu ``resolveGPTImagePromptAspectRatio``).

    The prompt may carry a ratio — "16:9" — and the channel uses it when
    the size is automatic.
    """
    ratio = "1x1"
    for match in re.finditer(
            r"(?:^|[^\d.:：+\-/])([1-9]\d*)[ \t]*[:：][ \t]*([1-9]\d*)(?![\d.:：/])",
            prompt or ""):
        width, height = int(match.group(1)), int(match.group(2))
        for key in _GPT_IMAGE_26_KNOWN_RATIOS:
            key_w, key_h = (int(part) for part in key.split("x"))
            if width * key_h == height * key_w:
                ratio = key
                break
    return ratio


def resolve_gpt_image_26_raster_size(size, resolution=None, prompt=""):
    """The pixel size of a 2.6 request that supports a resolution tier.

    Ported from OpenTu ``resolveGPTImage26Size``
    (``image-size-quality-resolver.ts:147-185``): the ratio and the tier
    are combined into the official pixel size of the matrix. An automatic
    ratio falls back to the ratio of the prompt (or 1:1).

    The matrix only applies to the *static* output — a GIF or an SVG goes
    through the legacy sizes (OpenTu ``staticOutput``).
    """
    normalized = str(size or "").strip().lower().replace(":", "x")
    tier = normalize_gpt_image_26_resolution_tier(resolution)

    # A saved pixel choice maps back onto a ratio (and its tier).
    legacy = _GPT_IMAGE_26_LEGACY_SIZES.get(normalized)
    if legacy and not tier:
        return normalized
    if legacy:
        normalized = legacy

    if not normalized or normalized == "auto":
        if not tier:
            return "auto"
        ratio = resolve_gpt_image_26_prompt_aspect_ratio(prompt)
        return GPT_IMAGE_26_SIZE_MATRIX.get(tier, {}).get(ratio, "auto")

    if normalized not in _GPT_IMAGE_26_KNOWN_RATIOS:
        # An unknown ratio collapses onto the closest known one.
        normalized = resolve_gpt_image_26_ratio(normalized) or "1x1"

    if not tier:
        # Without a tier the verified legacy sizes stay untouched, and the
        # ratio markers are sent as they are.
        if normalized in ("1x1", "2x3", "3x2"):
            return _GPT_IMAGE_26_LEGACY_SIZES.get(normalized, normalized)
        return normalized

    return GPT_IMAGE_26_SIZE_MATRIX.get(tier, {}).get(normalized, "auto")


def resolve_gpt_image_26_size_for_output(size, model=None, params=None,
                                          prompt=""):
    """The size of a 2.6 request, in the dialect the output mode needs.

    Ported from OpenTu ``resolveGPTImage26Size``
    (``image-size-quality-resolver.ts:147-185``) — the matrix only applies
    to the static output; a GIF or an SVG uses the legacy sizes.
    """
    params = params or {}
    output = _requested_output(params)
    if supports_gpt_image_26_resolution(model) and output == "auto":
        return resolve_gpt_image_26_raster_size(
            size, normalize_gpt_image_26_resolution_tier(params.get("resolution")),
            prompt)
    return resolve_gpt_image_26_size(size)


def resolve_gpt_image_26_effective_size(model, size, params=None, prompt=""):
    """The pixel size the upstream is asked for — or ``None``.

    The ``-1k`` channel only knows its six verified sizes, and two of them
    are ratio markers rather than pixel sizes. The other three models
    combine a ratio with a resolution tier into a real pixel size, so
    their task row can show the size that was requested.
    """
    if not is_gpt_image_26_model(model):
        return None
    if not supports_gpt_image_26_resolution(model):
        return resolve_gpt_image_26_pixel_size(size)
    resolved = resolve_gpt_image_26_raster_size(
        size,
        normalize_gpt_image_26_resolution_tier(
            (params or {}).get("resolution")),
        prompt)
    return resolved if _is_pixel_size_text(resolved) else None


def _is_pixel_size_text(value):
    """Whether ``value`` spells a real pixel size ("1024x768")."""
    text = str(value or "")
    if "x" not in text:
        return False
    width, _, height = text.partition("x")
    return width.isdigit() and height.isdigit()


def normalize_gpt_image_26_raster_params(model, params):
    """The saved parameters of a 2.6 model, normalised to ratio + tier.

    Ported from OpenTu ``normalizeGPTImage26RasterParams``
    (``image-size-quality-resolver.ts:126-145``): a saved pixel size
    becomes the ratio it belongs to, and the tier is kept next to it.
    """
    if not supports_gpt_image_26_resolution(model):
        return dict(params or {})
    params = dict(params or {})
    size = str(params.get("size") or "").strip().lower().replace(":", "x")
    if not size:
        return params
    if size in _GPT_IMAGE_26_LEGACY_SIZES:
        params["size"] = _GPT_IMAGE_26_LEGACY_SIZES[size]
        return params
    tier = normalize_gpt_image_26_resolution_tier(params.get("resolution"))
    for candidate_tier, matrix in GPT_IMAGE_26_SIZE_MATRIX.items():
        for ratio, pixels in matrix.items():
            if pixels == size or (
                    size == "2880x2880" and candidate_tier == "4k"
                    and ratio == "1x1"):
                params["size"] = ratio
                params["resolution"] = tier or candidate_tier
                return params
    return params


# ── The output mode ───────────────────────────────────────────────────────

def resolve_gpt_image_26_output_mode(model, output):
    """The output mode of a request (OpenTu ``resolveGPTImage26OutputMode``).

    The ``-1k`` channel only knows the prompt GIF, so the parameter GIF
    of the other models collapses onto the prompt GIF for it.
    """
    if output == "gif" and not is_gpt_image_26_1k_model(model):
        return "gif_official"
    return output


def _requested_output(params):
    """The output mode the composer asked for.

    Ported from OpenTu ``normalizeGPTImage26Request``
    (``gpt-image-26-request.ts:76-84``) — the explicit parameter wins, and
    a legacy ``output_format`` of "gif" / "svg" maps onto the matching
    mode.
    """
    params = params or {}
    explicit = str(params.get("gpt_image_26_output") or "").strip()
    if explicit:
        return explicit
    legacy = str(params.get("output_format") or "").strip().lower()
    if legacy == "gif":
        return "gif_official"
    if legacy == "svg":
        return "svg"
    return "auto"


def is_gpt_image_26_gif_edit_request(params, prompt="",
                                    has_reference_images=False):
    """Whether the request asks for a GIF (OpenTu ``isGPTImage26GifEditRequest``).

    Ported from OpenTu ``gpt-image-26-request.ts:56-63`` — the prompt may
    ask for an animation on its own, but that only counts for a request
    that carries reference images. A plain text-to-image request keeps
    its output mode and lets the prompt speak for itself.
    """
    if not has_reference_images:
        return False
    output = _requested_output(params)
    if output == "svg":
        return False
    if output in ("gif", "gif_official"):
        return True
    if str((params or {}).get("output_format") or "") == "gif":
        return True
    return bool(re.search(r"\bgif\b|动图|循环播放", prompt or "", re.IGNORECASE))


# ── The request ───────────────────────────────────────────────────────────

def build_image_request_prompt(prompt, background=None, gif=False,
                               gif_aspect_ratio=None):
    """The prompt as it goes upstream (OpenTu ``buildImageRequestPrompt``).

    The transport hints are appended to the prompt — the ratio of a GIF
    sheet, a transparent background and the animation request itself. They
    are *not* part of the prompt the task stores: the caller's task keeps
    the original text.
    """
    hints = []
    if gif and gif_aspect_ratio:
        hints.append("GIF 每帧画面比例：%s" % gif_aspect_ratio)
    if background == "transparent":
        hints.append("透明图")
    if gif:
        hints.append("生成 GIF 图")

    text = str(prompt or "")
    for hint in hints:
        lines = text.splitlines()
        if not any(line.strip() == hint for line in lines):
            text = "%s\n%s" % (text.rstrip(), hint)
    return text


def _as_int(value):
    """A positive integer, or ``None``."""
    try:
        number = int(value)
    except (TypeError, ValueError):
        return None
    return number if number > 0 else None


def normalize_gpt_image_26_request(model, prompt, size=None, params=None,
                                    has_reference_images=False,
                                    has_mask=False):
    """The normalised request of the 2.6 family.

    Ported from OpenTu ``normalizeGPTImage26Request``
    (``gpt-image-26-request.ts:68-205``). The result carries the fields
    that may reach the upstream:

    * ``prompt`` — with the transport hints appended
    * ``size`` — the size the upstream should be asked for
    * ``output_mode`` — "auto" / "gif" / "gif_official" / "svg"
    * ``fields`` — the request body (the multipart form uses the same
      fields)

    Raises ``GPTImage26ParameterError`` for a combination the upstream
    rejects — the check happens *before* the request is sent, so the user
    gets a clear message instead of an opaque HTTP 400.
    """
    params = params or {}
    model_id = str(model or "").strip().lower()

    gif_edit = is_gpt_image_26_gif_edit_request(
        params, prompt, has_reference_images=has_reference_images)
    requested_size = params.get("size") or size
    resolved_size = resolve_gpt_image_26_size_for_output(
        requested_size, model_id, params, prompt)

    requested_output = _requested_output(params)
    if gif_edit:
        requested_output = "gif" if is_gpt_image_26_1k_model(model_id) \
            else "gif_official"
    output = resolve_gpt_image_26_output_mode(model_id, str(requested_output))
    if output not in GPT_IMAGE_26_OUTPUT_MODES:
        raise GPTImage26ParameterError("GPT Image 2.6 输出类型无效，请重新选择")

    # The parameter GIF has to use ``size=auto``: an explicit pixel size is
    # the per-frame size upstream, and the sprite sheet of a 3:2 frame
    # exceeds the 3840 px long-edge limit (OpenTu ``validation.md``).
    if output == "gif_official":
        upstream_size = "auto"
        gif_aspect_ratio = _GPT_IMAGE_26_GIF_ASPECT_RATIOS.get(resolved_size)
    else:
        upstream_size = resolved_size
        gif_aspect_ratio = None

    uses_format_parameter = output in ("gif_official", "svg")
    if uses_format_parameter and is_gpt_image_26_1k_model(model_id):
        raise GPTImage26ParameterError(
            "当前 2.6-1k 仅接入提示词 GIF，请使用其他 2.6 型号请求参数 GIF；"
            "SVG 还需官方 / 官方优惠分组")

    if output == "svg" and (has_reference_images or has_mask):
        raise GPTImage26ParameterError(
            "SVG 当前仅接入文字生图，请取消参考图和蒙版后生成")

    frame_value = params.get("frame_count")
    if frame_value is None or str(frame_value).strip() == "":
        frame_count = None
    else:
        frame_count = _as_int(frame_value)
        if frame_count is None or output != "gif_official":
            raise GPTImage26ParameterError(
                "GIF 帧数必须为正整数，或留空使用渠道默认值")

    use_image_options = output != "svg"
    use_raster_options = output == "auto"

    background = _allowed_string(
        params.get("background"), ("auto", "transparent", "opaque")) \
        if use_image_options else None
    output_format = _allowed_string(
        params.get("output_format"), ("png", "jpeg", "webp")) \
        if use_raster_options else None
    if background == "transparent" and output_format == "jpeg":
        raise GPTImage26ParameterError("透明背景需要 PNG 或 WebP 输出，请修改输出格式")
    if not output_format and use_raster_options and background == "transparent":
        # A transparent background needs a format that can carry the alpha
        # channel (OpenTu ``gpt-image-26-request.ts:130``).
        output_format = "png"

    compression = _compression(params.get("output_compression"), output_format)
    quality = _allowed_string(
        params.get("quality"), ("auto", "low", "medium", "high")) \
        if use_image_options else None
    moderation = _allowed_string(params.get("moderation"), ("auto", "low")) \
        if use_image_options else None
    user = str(params.get("user") or "").strip() or None \
        if use_image_options else None

    # The resolution tier is a **local** concept for the 2.6 family: the
    # models that know a tier turn it into the official pixel size of the
    # matrix, and the tier itself does not travel upstream (OpenTu
    # ``gpt-image-26-request.ts:117-119`` — only the 2.5 extended models
    # send ``resolution``).
    resolution = None
    if supports_gpt_image_26_resolution(model_id) and use_raster_options:
        resolution = normalize_gpt_image_26_resolution_tier(
            params.get("resolution"))

    fields = {}
    # ``response_format`` is a legacy parameter: only the verified ``-1k``
    # channel accepts it. The other three models may reach the official
    # upstream, which rejects the field with ``unknown_parameter``.
    if is_gpt_image_26_1k_model(model_id):
        fields["response_format"] = "b64_json"

    if use_image_options:
        if background:
            fields["background"] = background
        if quality:
            fields["quality"] = quality
        if moderation:
            fields["moderation"] = moderation
        if user:
            fields["user"] = user

    if use_raster_options:
        if output_format:
            fields["output_format"] = output_format
        if compression is not None:
            fields["output_compression"] = compression
        if has_reference_images:
            fidelity = _allowed_string(
                params.get("input_fidelity"), ("low", "high"))
            if fidelity:
                fields["input_fidelity"] = fidelity

    if uses_format_parameter:
        fields["output_format"] = "gif" if output == "gif_official" else "svg"
        if output == "gif_official" and frame_count is not None:
            fields["frame_count"] = frame_count
        if output == "svg":
            fields["svg"] = {"model": _svg_model(params)}
            fields["stream"] = False

    return {
        "model": str(model or ""),
        "prompt": build_image_request_prompt(
            prompt, background,
            gif=output in ("gif", "gif_official"),
            gif_aspect_ratio=gif_aspect_ratio),
        "size": upstream_size,
        "output_mode": output,
        "gif_aspect_ratio": gif_aspect_ratio,
        "resolution": resolution,
        "fields": fields,
    }


def _allowed_string(value, allowed):
    """The trimmed value, when it is one of ``allowed``."""
    text = str(value or "").strip()
    return text if text in allowed else None


def _compression(value, output_format):
    """The compression quality — only for JPEG / WebP (OpenTu ``adapter.ts:136-143``)."""
    if value is None or str(value).strip() == "":
        return None
    if output_format not in ("jpeg", "webp"):
        return None
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    if number < 0 or number > 100:
        raise GPTImage26ParameterError("压缩质量必须为 0–100 的整数")
    return number


def _svg_model(params):
    """The SVG writing model (OpenTu ``adapter.ts:186-197``)."""
    params = params or {}
    value = str(params.get("svg_model") or "").strip()
    if value:
        return value
    svg_options = params.get("svg")
    if isinstance(svg_options, dict):
        nested = str(svg_options.get("model") or "").strip()
        if nested:
            return nested
    return "gpt-5.5"


def build_gpt_image_26_body(model, prompt, size=None, params=None,
                             has_reference_images=False, has_mask=False):
    """The request body of a 2.6 generation request.

    The body carries the verified fields only — the stale parameters of
    another model are dropped instead of suppressing an animated answer.
    """
    normalized = normalize_gpt_image_26_request(
        model, prompt, size, params,
        has_reference_images=has_reference_images, has_mask=has_mask)
    body = {
        "model": normalized["model"],
        "prompt": normalized["prompt"],
        "size": normalized["size"],
        "n": 1,
    }
    body.update(normalized["fields"])
    return body


def build_gpt_image_26_form_fields(model, prompt, size=None, params=None,
                                    has_reference_images=False,
                                    has_mask=False):
    """The multipart fields of a 2.6 edit request.

    Mirrors the body above for the ``/images/edits`` route: the mask and
    the reference images travel as their own parts, the fields stay the
    same.
    """
    normalized = normalize_gpt_image_26_request(
        model, prompt, size, params,
        has_reference_images=has_reference_images, has_mask=has_mask)
    fields = {
        "model": normalized["model"],
        "prompt": normalized["prompt"],
        "size": normalized["size"],
        "n": "1",
    }
    for key, value in normalized["fields"].items():
        fields[key] = json.dumps(value) if isinstance(value, (dict, list)) \
            else str(value)
    return fields


def get_gpt_image_26_output_fields(model, prompt, size=None, params=None):
    """The output fields of a 2.6 request (OpenTu ``getGPTImage26OutputFields``).

    The format parameter and the GIF frame count travel next to the body
    of the shared adapters.
    """
    normalized = normalize_gpt_image_26_request(model, prompt, size, params)
    fields = {}
    if normalized["fields"].get("output_format") in ("gif", "svg"):
        fields["output_format"] = normalized["fields"]["output_format"]
    if "frame_count" in normalized["fields"]:
        fields["frame_count"] = normalized["fields"]["frame_count"]
    if "svg" in normalized["fields"]:
        fields["svg"] = normalized["fields"]["svg"]
        fields["stream"] = False
    return fields


# ── The real media format (OpenTu inferImageMimeTypeFromBase64) ─────────

# The byte signatures of the formats the channel may answer with.
_IMAGE_SIGNATURES = (
    (b"\x89PNG\r\n\x1a\n", "png", "image/png"),
    (b"\xff\xd8\xff", "jpg", "image/jpeg"),
    (b"GIF87a", "gif", "image/gif"),
    (b"GIF89a", "gif", "image/gif"),
)


def sniff_image_format(data):
    """The real format of the image bytes.

    Ported from OpenTu ``inferImageMimeTypeFromBase64``
    (``packages/utils/src/url/index.ts:33-44``) — the *bytes* decide, not the
    format the upstream claims. A channel that answers "png" but returns a
    GIF keeps its GIF (OpenTu ``gpt-image-adapter.ts:410-416``).

    Returns ``(extension, mime_type)`` or ``(None, None)``.
    """
    if not data:
        return None, None
    for signature, extension, mime in _IMAGE_SIGNATURES:
        if data.startswith(signature):
            return extension, mime
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "webp", "image/webp"
    if data[:5] == b"<?xml" or b"<svg" in data[:512]:
        return "svg", "image/svg+xml"
    return None, None


def infer_image_suffix_from_bytes(data):
    """The file suffix of the image bytes (``.gif`` for an animated answer)."""
    extension, _mime = sniff_image_format(data)
    return "." + extension if extension else None


def _decode_payload(value):
    """The raw bytes of a base64 payload that may carry a data-URL prefix."""
    text = str(value or "").strip()
    if not text:
        return None
    if text.startswith("data:"):
        _, _, text = text.partition(",")
    try:
        return base64.b64decode(text, validate=False)
    except Exception:  # noqa: BLE001 - a broken payload is simply unusable
        return None


def normalize_media_value(value):
    """The media URL of one response entry, with its real media type.

    Ported from OpenTu ``normalizeImageValue``
    (``gpt-image-adapter.ts:396-421``): a base64 payload becomes a data URL
    whose media type comes from the bytes, and anything that is not a
    downloadable image (a sandbox link, explanatory text) is rejected.
    """
    text = str(value or "").strip()
    if not text:
        return None, None
    if text.startswith("data:"):
        header, _, payload = text.partition(",")
        mime = header[5:].split(";")[0].strip().lower()
        if not payload:
            return None, None
        decoded = _decode_payload(text)
        extension, sniffed_mime = sniff_image_format(decoded)
        if extension:
            return "data:%s;base64,%s" % (sniffed_mime, payload), extension
        return text, (mime or "image/png")
    # A bare base64 payload.
    decoded = _decode_payload(text)
    extension, sniffed_mime = sniff_image_format(decoded)
    if extension:
        return "data:%s;base64,%s" % (sniffed_mime, text), extension
    # A remote or relative link stays as it is.
    if re.match(r"^(?:https?://|blob:|/(?!/))", text, re.IGNORECASE):
        extension = _extension_from_url(text)
        return text, extension
    return None, None


def _extension_from_url(url):
    """The file extension of a URL, without its query string."""
    path = str(url or "").split("?")[0].split("#")[0]
    match = re.search(r"\.([A-Za-z0-9]{1,6})$", path)
    return match.group(1).lower() if match else None


def parse_gpt_image_26_response(payload):
    """The media of a 2.6 answer.

    Ported from OpenTu ``parseGPTImageResponse``
    (``gpt-image-adapter.ts:468-505``): every entry of ``data`` becomes one
    media URL, the first one is the primary result, and the format is read
    from the bytes.

    Returns ``{"url", "urls", "format", "width", "height"}``.
    """
    entries = (payload or {}).get("data")
    if not isinstance(entries, list):
        return {"url": "", "urls": [], "format": "", "width": None, "height": None}

    urls = []
    formats = []
    width = None
    height = None
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        raw = entry.get("b64_json") or entry.get("url")
        url, extension = normalize_media_value(raw)
        if not url:
            continue
        urls.append(url)
        if extension:
            formats.append(extension)
        if width is None:
            width = _as_int(entry.get("width"))
            height = _as_int(entry.get("height"))

    if not urls:
        return {"url": "", "urls": [], "format": "", "width": None, "height": None}

    return {
        "url": urls[0],
        "urls": urls,
        "format": formats[0] if formats else "png",
        "width": width,
        "height": height,
    }


__all__ = [
    "GPT_IMAGE_26_MODEL_IDS",
    "GPT_IMAGE_26_1K_MODEL_ID",
    "GPT_IMAGE_26_SIZE_VALUES",
    "GPT_IMAGE_26_SIZE_OPTIONS",
    "GPT_IMAGE_26_RASTER_SIZE_OPTIONS",
    "GPT_IMAGE_26_OUTPUT_MODES",
    "GPT_IMAGE_26_RESPONSE_FORMAT",
    "GPT_IMAGE_2_SIZE_MATRIX",
    "GPT_IMAGE_26_SIZE_MATRIX",
    "GPTImage26ParameterError",
    "is_gpt_image_26_model",
    "is_gpt_image_26_1k_model",
    "supports_gpt_image_26_resolution",
    "get_gpt_image_26_size_options",
    "resolve_gpt_image_26_size",
    "resolve_gpt_image_26_pixel_size",
    "resolve_gpt_image_26_output_mode",
    "resolve_gpt_image_26_ratio",
    "resolve_gpt_image_26_prompt_aspect_ratio",
    "resolve_gpt_image_26_raster_size",
    "normalize_gpt_image_26_resolution_tier",
    "normalize_gpt_image_26_raster_params",
    "is_gpt_image_26_gif_edit_request",
    "build_image_request_prompt",
    "normalize_gpt_image_26_request",
    "build_gpt_image_26_body",
    "build_gpt_image_26_form_fields",
    "get_gpt_image_26_output_fields",
    "sniff_image_format",
    "infer_image_suffix_from_bytes",
    "normalize_media_value",
    "parse_gpt_image_26_response",
]
