#!/usr/bin/env python3
"""Tuzi Flux 3 image generation — ported from OpenTu 1.1.29.

Flux 3 does not speak the generic OpenAI image dialect: it wants the
aspect ratio under its own name (``aspect_ratio``), the output tier under
``resolution`` and the tier again inside ``generationConfig.imageConfig``.
The generic payload (``size`` + ``quality``) is silently ignored by the
gateway, so the request comes back in the wrong format — or not at all.

OpenTu implements this in
``packages/drawnix/src/services/model-adapters/tuzi-flux-3-image-adapter.ts``
and validates every parameter *before* the request is sent, so an
unsupported value produces a clear message instead of an opaque upstream
error.

Reference implementation:

* ``packages/drawnix/src/services/model-adapters/tuzi-flux-3-image-adapter.ts``
* ``packages/drawnix/src/constants/model-config.ts:24-30``
"""

import re


# OpenTu model-config.ts FLUX_3_IMAGE_MODEL_ID (24).
FLUX_3_IMAGE_MODEL_ID = "flux-3-image"

# OpenTu model-config.ts FLUX_3_IMAGE_ASPECT_RATIOS (25-28).
FLUX_3_IMAGE_ASPECT_RATIOS = (
    "auto", "21:9", "2:1", "16:9", "3:2", "7:5", "4:3", "5:4",
    "1:1", "4:5", "3:4", "5:7", "2:3", "9:16", "1:2", "9:21",
)

# OpenTu model-config.ts TUZI_FLUX_3_IMAGE_RESOLUTIONS (30). The upstream
# tier is classified from the pixel size, so only the verified tiers are
# offered ("768sq" and "1.5k" are not).
TUZI_FLUX_3_IMAGE_RESOLUTIONS = ("1k", "2k", "4k")

# The maximum number of reference images the endpoint accepts
# (OpenTu tuzi-flux-3-image-adapter.ts:61-63).
FLUX_3_MAX_REFERENCE_IMAGES = 10


class Flux3Error(Exception):
    """A Flux 3 parameter that the endpoint does not accept."""


def is_flux_3_model(model):
    """Whether ``model`` is the Flux 3 image model."""
    return str(model or "").strip().lower() == FLUX_3_IMAGE_MODEL_ID


def resolve_flux_3_ratio(value):
    """The aspect ratio of a Flux 3 request.

    Ported from OpenTu ``resolveRatio``
    (``tuzi-flux-3-image-adapter.ts:11-29``)::

        const ratio = value.trim().replace('x', ':');
        if (FLUX_3_IMAGE_ASPECT_RATIOS.includes(ratio)) return ratio;
        // Accept exact pixel ratios from older saved tasks, without guessing a tier.
        const pixels = /^(\d+):(\d+)$/.exec(ratio);
        if (pixels && Number(pixels[1]) > 0 && Number(pixels[2]) > 0) {
          const matched = FLUX_3_IMAGE_ASPECT_RATIOS.find((candidate) => {
            const [width, height] = candidate.split(':').map(Number);
            return Number(pixels[1]) * height === Number(pixels[2]) * width;
          });
          if (matched) return matched;
        }
        throw new Error(`Flux 3 不支持图片比例: ${value}`);

    A ratio that is not on the list is rejected — the endpoint has no
    "closest match" behaviour.
    """
    text = str(value if value is not None else "").strip()
    ratio = text.replace("x", ":")
    if ratio in FLUX_3_IMAGE_ASPECT_RATIOS:
        return ratio

    # A pixel ratio of an older saved task is accepted when it is exact.
    match = re.match(r"^(\d+):(\d+)$", ratio)
    if match:
        width, height = int(match.group(1)), int(match.group(2))
        if width > 0 and height > 0:
            for candidate in FLUX_3_IMAGE_ASPECT_RATIOS:
                if candidate == "auto":
                    continue
                parts = candidate.split(":")
                if width * int(parts[1]) == height * int(parts[0]):
                    return candidate

    raise Flux3Error(f"Flux 3 不支持图片比例: {text}")


def resolve_flux_3_resolution(value):
    """The output tier of a Flux 3 request.

    Ported from OpenTu ``buildTuziFlux3ImageRequestBody``
    (``tuzi-flux-3-image-adapter.ts:38-46``)::

        const resolution = params.resolution ?? '1k';
        if (!TUZI_FLUX_3_IMAGE_RESOLUTIONS.includes(resolution)) {
          throw new Error(
            'Tuzi Flux 3 分辨率必须为 1k、2k 或 4k；官方 768sq、1.5k 档位尚未验证'
          );
        }
    """
    text = str(value if value is not None else "1k").strip()
    if text not in TUZI_FLUX_3_IMAGE_RESOLUTIONS:
        raise Flux3Error(
            "Tuzi Flux 3 分辨率必须为 1k、2k 或 4k；官方 768sq、1.5k 档位尚未验证")
    return text


def resolve_flux_3_response_format(value):
    """The response format of a Flux 3 request.

    Ported from OpenTu (``tuzi-flux-3-image-adapter.ts:47-49``).
    """
    text = str(value if value is not None else "url").strip()
    if text not in ("url", "b64_json"):
        raise Flux3Error("Flux 3 响应格式必须为 url 或 b64_json")
    return text


def resolve_flux_3_count(value):
    """The number of images of a Flux 3 request.

    Ported from OpenTu (``tuzi-flux-3-image-adapter.ts:50-57``) — the count
    has to be an integer between 1 and 10.
    """
    if value is None:
        return 1
    if isinstance(value, bool):
        raise Flux3Error("Flux 3 图片数量必须为 1 到 10 的整数")
    if isinstance(value, float):
        if not value.is_integer():
            raise Flux3Error("Flux 3 图片数量必须为 1 到 10 的整数")
        count = int(value)
    else:
        text = str(value).strip()
        if not text.lstrip("+-").isdigit():
            raise Flux3Error("Flux 3 图片数量必须为 1 到 10 的整数")
        count = int(text)
    if count < 1 or count > 10:
        raise Flux3Error("Flux 3 图片数量必须为 1 到 10 的整数")
    return count


def build_flux_3_image_request_body(params, prompt, model=None,
                                    reference_images=None, mask_image=None):
    """The request body of a Flux 3 image generation.

    Ported from OpenTu ``buildTuziFlux3ImageRequestBody``
    (``tuzi-flux-3-image-adapter.ts:32-99``)::

        const body: Record<string, unknown> = {
          model: FLUX_3_IMAGE_MODEL_ID,
          prompt: request.prompt,
          aspect_ratio: ratio,
          resolution,
          generationConfig: { imageConfig: { imageSize: resolution.toUpperCase() } },
          response_format: format,
          n: count,
        };

    Every parameter is validated before the request is sent, so an
    unsupported value produces a clear message instead of an opaque
    upstream error.
    """
    params = params or {}
    references = list(reference_images or [])

    ratio = resolve_flux_3_ratio(
        params.get("aspect_ratio") or params.get("size") or "auto")
    resolution = resolve_flux_3_resolution(params.get("resolution"))
    response_format = resolve_flux_3_response_format(
        params.get("response_format"))
    count = resolve_flux_3_count(params.get("n") or params.get("count"))

    if mask_image:
        raise Flux3Error("Flux 3 当前接口不支持蒙版编辑")
    if len(references) > FLUX_3_MAX_REFERENCE_IMAGES:
        raise Flux3Error("Flux 3 最多支持 10 张参考图片")

    body = {
        "model": model or FLUX_3_IMAGE_MODEL_ID,
        "prompt": prompt,
        "aspect_ratio": ratio,
        "resolution": resolution,
        "generationConfig": {
            "imageConfig": {"imageSize": resolution.upper()},
        },
        "response_format": response_format,
        "n": count,
    }

    if references:
        for value in references:
            if not isinstance(value, str) or not value.strip():
                raise Flux3Error("Flux 3 参考图片不能为空")
        body["image"] = references

    if params.get("grounding") is not None:
        if not isinstance(params.get("grounding"), bool):
            raise Flux3Error("Flux 3 grounding 必须为布尔值")
        body["grounding"] = params["grounding"]

    safety = params.get("safety_tolerance")
    if safety is not None:
        if isinstance(safety, bool) or not isinstance(safety, int):
            raise Flux3Error("Flux 3 safety_tolerance 必须为 0 到 4 的整数")
        if safety < 0 or safety > 4:
            raise Flux3Error("Flux 3 safety_tolerance 必须为 0 到 4 的整数")
        body["safety_tolerance"] = safety

    return body


def normalize_flux_3_response(data):
    """The images of a Flux 3 response.

    Ported from OpenTu (``tuzi-flux-3-image-adapter.ts:152-177``) — a
    base64 payload without a data URL gets the media type of the output
    format, and an entry without a usable image is dropped.
    """
    if not isinstance(data, dict):
        return []

    output_format = data.get("output_format")
    if output_format not in ("jpeg", "webp"):
        output_format = "png"

    entries = data.get("data")
    if not isinstance(entries, list):
        return []

    images = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        url = entry.get("url")
        b64 = entry.get("b64_json")
        url = url.strip() if isinstance(url, str) and url.strip() else None
        b64 = b64.strip() if isinstance(b64, str) and b64.strip() else None
        if not url and not b64:
            continue
        normalized = dict(entry)
        normalized["url"] = url
        if b64 and not b64.startswith("data:"):
            b64 = f"data:image/{output_format};base64,{b64}"
        normalized["b64_json"] = b64
        images.append(normalized)

    return images


def flux_3_error_from_response(status, text, data=None):
    """The message of a failed Flux 3 response.

    Ported from OpenTu (``tuzi-flux-3-image-adapter.ts:120-152``) — the
    upstream message wins, an HTML page gets its own hint, and a payload
    that is not JSON at all is reported as such.
    """
    if status == 413 or re.search(
            r"FUNCTION_PAYLOAD_TOO_LARGE|Request Entity Too Large|HTTP\s+413\b",
            text or "", re.IGNORECASE):
        return ("Flux 3 参考图片请求超过上游大小限制，"
                "请压缩图片或减少参考图后重试")

    content_type = (data or {}).get("__content_type__")
    if (content_type and "text/html" in content_type) or re.match(
            r"^\s*(?:<!doctype|<html)", text or "", re.IGNORECASE):
        return ("Tuzi Flux 3 接口返回 HTML 网页，无法解析图片。"
                "请检查服务地址并使用 /v1/images/generations")

    if data is None:
        return f"Tuzi Flux 3 接口未返回 JSON (HTTP {status})"

    error = data.get("error")
    if isinstance(error, dict) and error.get("message"):
        return error["message"]
    if data.get("message"):
        return data["message"]
    if isinstance(error, str) and error:
        return error
    return f"Tuzi Flux 3 请求失败: {status}"


def flux_3_data_url(payload, output_format=None):
    """A data URL for a base64 payload without one."""
    if not payload:
        return None
    if isinstance(payload, str) and payload.startswith("data:"):
        return payload
    if output_format not in ("jpeg", "webp"):
        output_format = "png"
    return f"data:image/{output_format};base64,{payload}"


__all__ = [
    "FLUX_3_IMAGE_MODEL_ID",
    "FLUX_3_IMAGE_ASPECT_RATIOS",
    "TUZI_FLUX_3_IMAGE_RESOLUTIONS",
    "FLUX_3_MAX_REFERENCE_IMAGES",
    "Flux3Error",
    "is_flux_3_model",
    "resolve_flux_3_ratio",
    "resolve_flux_3_resolution",
    "resolve_flux_3_response_format",
    "resolve_flux_3_count",
    "build_flux_3_image_request_body",
    "normalize_flux_3_response",
    "flux_3_error_from_response",
    "flux_3_data_url",
]
