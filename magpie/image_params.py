#!/usr/bin/env python3
"""The advanced image parameters of the Tuzi GPT Image family — ported from
OpenTu 1.1.29.

The GPT Image 2 / 2.5 family speaks more than ``size`` and ``quality``: it
also understands ``response_format``, ``background``, ``output_format``,
``output_compression``, ``moderation`` and ``user``. The composer offers all
of them, so the request body has to carry them — otherwise the user picks an
option that never reaches the upstream.

OpenTu builds those fields in
``packages/drawnix/src/services/model-adapters/tuzi-gpt-image-adapter.ts``
(``buildTuziGPTImageRequestOptions`` / ``buildTuziGPTImageRequestBody``) and
validates every value *before* the request is sent, so an unsupported
combination produces a clear message instead of an opaque upstream error.

Reference implementation:

* ``packages/drawnix/src/services/model-adapters/tuzi-gpt-image-adapter.ts:32-230``
"""

import json


# OpenTu tuzi-gpt-image-adapter.ts TUZI_IMAGE_OUTPUT_FORMATS (30).
TUZI_IMAGE_OUTPUT_FORMATS = ("png", "jpeg", "webp")

# OpenTu tuzi-gpt-image-adapter.ts TUZI_IMAGE_MODERATION_VALUES (31).
TUZI_IMAGE_MODERATION_VALUES = ("auto", "low")

# The background values the upstream accepts. ``transparent`` is only
# meaningful for the models that support it — OpenTu drops it for the
# GPT Image 2 family (``adapter.ts:156-161``).
TUZI_IMAGE_BACKGROUND_VALUES = ("auto", "transparent", "opaque")

# The response formats the upstream accepts.
TUZI_IMAGE_RESPONSE_FORMATS = ("url", "b64_json")

# The number of images one request may ask for (OpenTu ``getRequestedCount``,
# ``adapter.ts:80-88``).
MAX_REQUEST_IMAGE_COUNT = 10


class ImageParameterError(Exception):
    """An image parameter the upstream does not accept."""


def _text(value):
    """The trimmed string of ``value`` (``getStringParam``)."""
    if value is None:
        return ""
    if not isinstance(value, str):
        return ""
    return value.strip()


def resolve_response_format(value):
    """The response format of an image request.

    Ported from OpenTu ``getResponseFormat``
    (``tuzi-gpt-image-adapter.ts:90-97``)::

        const responseFormat = getStringParam(params, 'response_format');
        return responseFormat === 'url' || responseFormat === 'b64_json'
          ? responseFormat
          : undefined;
    """
    text = _text(value)
    if text in TUZI_IMAGE_RESPONSE_FORMATS:
        return text
    return None


def resolve_output_format(value):
    """The output format of an image request.

    Ported from OpenTu (``tuzi-gpt-image-adapter.ts:162-165``) — only the
    three formats of ``TUZI_IMAGE_OUTPUT_FORMATS`` travel to the upstream.
    """
    text = _text(value).lower()
    if text in TUZI_IMAGE_OUTPUT_FORMATS:
        return text
    return None


def resolve_output_compression(value, output_format=None):
    """The compression quality of an image request.

    Ported from OpenTu (``tuzi-gpt-image-adapter.ts:166-175``) — it only
    applies to JPEG / WebP and has to be an integer between 0 and 100.
    """
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return None
    try:
        number = int(str(value).strip())
    except (TypeError, ValueError):
        return None
    if number < 0 or number > 100:
        return None
    if output_format not in ("jpeg", "webp"):
        return None
    return number


def resolve_moderation(value):
    """The moderation level of an image request.

    Ported from OpenTu (``tuzi-gpt-image-adapter.ts:176-179``).
    """
    text = _text(value).lower()
    if text in TUZI_IMAGE_MODERATION_VALUES:
        return text
    return None


def resolve_user(value):
    """The end-user identifier of an image request (OpenTu ``adapter.ts:141``)."""
    return _text(value) or None


# The seed of an image request. The upstream expects a non-negative
# integer; ``-1`` means "the upstream decides" and is therefore dropped
# (OpenTu uses ``-1`` for exactly that, ``model-config.ts:3076``).
MAX_IMAGE_SEED = 2147483647


def resolve_seed(value):
    """The random seed of an image request.

    OpenTu keeps the seed on ``GenerationParams`` and restores it on the
    way back (``image-task-prefill.ts:286``), and the "reroll" path
    drops it again (``buildImageRerollPrefillData``,
    ``image-task-prefill.ts:374-386``) so a fresh picture comes out.

    The value has to be an integer between ``0`` and
    ``2147483647``; anything else is dropped rather than sent upstream,
    because the upstream would answer with an opaque HTTP 400.
    """
    if value is None or isinstance(value, bool):
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            number = int(text, 10)
        except ValueError:
            return None
    elif isinstance(value, float):
        if value != value or value in (float("inf"), float("-inf")):
            return None
        if not float(value).is_integer():
            return None
        number = int(value)
    elif isinstance(value, int):
        number = value
    else:
        return None
    if number < 0 or number > MAX_IMAGE_SEED:
        return None
    return number


# The input fidelity of an edit request (OpenTu
# ``buildTuziGPTImageEditFormData``, ``tuzi-gpt-image-adapter.ts:266-273``).
TUZI_IMAGE_INPUT_FIDELITY_VALUES = ("high", "low")


def resolve_input_fidelity(value):
    """The input fidelity of an edit request.

    Ported from OpenTu (``tuzi-gpt-image-adapter.ts:266-273``)::

        const inputFidelity = getStringFieldOrParam(
          request.inputFidelity, request.params, 'input_fidelity');
        if (inputFidelity === 'high' || inputFidelity === 'low') {
          formData.append('input_fidelity', inputFidelity);
        }

    Only the two documented values travel — anything else is dropped.
    """
    text = _text(value).lower()
    if text in TUZI_IMAGE_INPUT_FIDELITY_VALUES:
        return text
    return None


def resolve_background(value, supports_transparent=True):
    """The background of an image request.

    Ported from OpenTu (``tuzi-gpt-image-adapter.ts:156-161``)::

        background:
          background === 'auto' ||
          (background === 'transparent' && !isImage2) ||
          background === 'opaque'
            ? background
            : undefined;

    A transparent background is only kept for the models that support it;
    for the others it would be rejected by the upstream.
    """
    text = _text(value).lower()
    if text not in TUZI_IMAGE_BACKGROUND_VALUES:
        return None
    if text == "transparent" and not supports_transparent:
        return None
    return text


def resolve_image_count(value):
    """The number of images one request asks for.

    Ported from OpenTu ``getRequestedCount``
    (``tuzi-gpt-image-adapter.ts:80-88``)::

        const count =
          getNumberParam(params, 'n') ?? getNumberParam(params, 'count');
        return count !== undefined && count >= 1 && count <= 10 ? count : undefined;

    A count outside 1..10 is dropped rather than clamped, so the upstream
    applies its own default.
    """
    if value is None or value == "":
        return None
    if isinstance(value, bool):
        return None
    try:
        number = int(float(str(value).strip()))
    except (TypeError, ValueError):
        return None
    if number < 1 or number > MAX_REQUEST_IMAGE_COUNT:
        return None
    return number


def validate_output_combination(params):
    """Reject a combination the upstream can not fulfil.

    Ported from OpenTu (``tuzi-gpt-image-adapter.ts:141-143``)::

        if (background === 'transparent' && outputFormat === 'jpeg') {
          throw new Error('透明背景需要 PNG 或 WebP 输出');
        }

    JPEG has no alpha channel, so a transparent background would be lost.
    """
    background = _text(params.get("background")).lower()
    output_format = _text(params.get("output_format")).lower()
    if background == "transparent" and output_format == "jpeg":
        raise ImageParameterError("透明背景需要 PNG 或 WebP 输出")


def build_advanced_image_fields(params, model=None, supports_transparent=True):
    """The advanced image fields of a request body.

    Ported from OpenTu ``buildTuziGPTImageRequestBody``
    (``tuzi-gpt-image-adapter.ts:186-230``) — every field is optional and
    only travels when the composer actually set it.

    ``params`` uses the composer's spelling (``output_format``,
    ``output_compression``, ``moderation``, ``user``); the flat camelCase
    spelling (``outputFormat``, ``outputCompression``) is accepted as well,
    because that is how the older callers send them.
    """
    params = params or {}

    def pick(*keys):
        for key in keys:
            value = params.get(key)
            if value is not None and value != "":
                return value
        return None

    output_format = resolve_output_format(
        pick("output_format", "outputFormat"))
    background = resolve_background(
        pick("background"), supports_transparent=supports_transparent)

    fields = {}

    response_format = resolve_response_format(
        pick("response_format", "responseFormat"))
    if response_format:
        fields["response_format"] = response_format

    if background:
        fields["background"] = background

    if output_format:
        fields["output_format"] = output_format

    compression = resolve_output_compression(
        pick("output_compression", "outputCompression"), output_format)
    if compression is not None:
        fields["output_compression"] = compression

    moderation = resolve_moderation(pick("moderation"))
    if moderation:
        fields["moderation"] = moderation

    user = resolve_user(pick("user"))
    if user:
        fields["user"] = user

    return fields


def build_form_fields(params, model=None, supports_transparent=True):
    """The advanced image fields of a multipart form body.

    The edit endpoint takes the same fields as the generation endpoint, but
    as form fields (OpenTu ``buildTuziGPTImageEditFormData``,
    ``tuzi-gpt-image-adapter.ts:239-276``). A nested value — the
    ``generationConfig`` — has to be serialised as JSON.

    The edit endpoint also understands the input fidelity, which the
    generation endpoint does not (OpenTu ``adapter.ts:266-273``).
    """
    fields = build_advanced_image_fields(
        params, model=model, supports_transparent=supports_transparent)
    fidelity = resolve_input_fidelity(
        (params or {}).get("input_fidelity")
        or (params or {}).get("inputFidelity"))
    if fidelity:
        fields["input_fidelity"] = fidelity
    return {key: (json.dumps(value) if isinstance(value, (dict, list))
                  else str(value))
            for key, value in fields.items()}


__all__ = [
    "TUZI_IMAGE_OUTPUT_FORMATS",
    "TUZI_IMAGE_MODERATION_VALUES",
    "TUZI_IMAGE_BACKGROUND_VALUES",
    "TUZI_IMAGE_RESPONSE_FORMATS",
    "TUZI_IMAGE_INPUT_FIDELITY_VALUES",
    "MAX_REQUEST_IMAGE_COUNT",
    "ImageParameterError",
    "resolve_response_format",
    "resolve_output_format",
    "resolve_output_compression",
    "resolve_moderation",
    "resolve_user",
    "resolve_background",
    "resolve_input_fidelity",
    "resolve_seed",
    "resolve_image_count",
    "validate_output_combination",
    "build_advanced_image_fields",
    "build_form_fields",
]
