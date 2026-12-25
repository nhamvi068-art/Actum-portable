#!/usr/bin/env python3
"""Flux image generation over the task/polling protocol — ported from OpenTu.

Every Flux model except the Tuzi-flavoured ``flux-3-image`` speaks the
*task* protocol: the request is submitted to ``/flux/v1/{model}``, the
upstream answers with a task id, and the result is polled from
``/flux/v1/get_result?id={taskId}`` until the task reports ``Ready``.

The two flavours are deliberately kept apart:

* ``flux-3-image`` on a TuZi gateway speaks the OpenAI image dialect
  (``/v1/images/generations``) — see ``flux_3_image.py``,
* every other Flux model speaks the task protocol below.

The request body is *not* the generic image body: the upstream wants the
pixel width / height (not a ratio token), the output format and the
references under ``input_image``, ``input_image_2`` … ``input_image_8``.

Reference implementation:

* ``packages/drawnix/src/services/model-adapters/flux-adapter.ts``
"""

import re


# OpenTu flux-adapter.ts FLUX_MODELS (28-34) — the models that speak the
# task protocol.
FLUX_TASK_MODELS = (
    "bfl-flux-2-pro",
    "bfl-flux-2-max",
    "bfl-flux-2-flex",
    "flux-kontext-pro",
    "flux-kontext-max",
)

# OpenTu flux-adapter.ts ASPECT_RATIO_TO_DIMENSIONS (40-64) — the pixel size
# of every ratio the upstream accepts. The values are multiples of 16.
FLUX_ASPECT_RATIO_TO_DIMENSIONS = {
    "1:1": (1024, 1024),
    "1x1": (1024, 1024),
    "2:3": (832, 1248),
    "2x3": (832, 1248),
    "3:2": (1248, 832),
    "3x2": (1248, 832),
    "3:4": (768, 1024),
    "3x4": (768, 1024),
    "4:3": (1024, 768),
    "4x3": (1024, 768),
    "4:5": (832, 1040),
    "4x5": (832, 1040),
    "5:4": (1040, 832),
    "5x4": (1040, 832),
    "9:16": (720, 1280),
    "9x16": (720, 1280),
    "16:9": (1280, 720),
    "16x9": (1280, 720),
    "21:9": (1344, 576),
    "21x9": (1344, 576),
}

# OpenTu flux-adapter.ts (202-212) — the references travel as
# ``input_image``, ``input_image_2`` … ``input_image_8``.
FLUX_MAX_REFERENCE_IMAGES = 8

# OpenTu flux-adapter.ts DEFAULT_POLL_INTERVAL_MS (27).
FLUX_POLL_INTERVAL_SECONDS = 3


def is_flux_task_model(model):
    """Whether ``model`` speaks the Flux task protocol.

    Ported from OpenTu ``flux-adapter.ts`` ``matchModels`` (106) — the
    explicit list is the contract, the id heuristic only catches a model
    that was added to the catalogue later.
    """
    text = str(model or "").strip().lower()
    if not text:
        return False
    if text in FLUX_TASK_MODELS:
        return True
    return "flux" in text


def is_flux_3_task_model(model):
    """Whether ``model`` is the Flux 3 model (which does *not* use it)."""
    return str(model or "").strip().lower() == "flux-3-image"


def resolve_flux_dimensions(size):
    """The pixel size of a Flux request.

    Ported from OpenTu ``resolveFluxDimensions``
    (``flux-adapter.ts:71-91``)::

        const mapped = ASPECT_RATIO_TO_DIMENSIONS[size];
        if (mapped) return mapped;
        if (!size.includes('x')) return undefined;
        const [wStr, hStr] = size.split('x');
        ...
        return { width: Math.round(w / 16) * 16, height: ... };

    A ratio the table does not carry is not guessed — the upstream is asked
    for the pixel size the caller gave.
    """
    text = str(size or "").strip()
    if not text:
        return None

    mapped = FLUX_ASPECT_RATIO_TO_DIMENSIONS.get(text)
    if mapped:
        return {"width": mapped[0], "height": mapped[1]}

    if "x" not in text:
        return None
    raw_width, _, raw_height = text.partition("x")
    try:
        width = int(raw_width)
        height = int(raw_height)
    except (TypeError, ValueError):
        return None
    if not width or not height:
        return None

    # The upstream only accepts multiples of 16.
    return {
        "width": int(round(width / 16.0)) * 16,
        "height": int(round(height / 16.0)) * 16,
    }


def build_flux_request_body(prompt, size=None, reference_images=None,
                            output_format="png"):
    """The request body of a Flux task submission.

    Ported from OpenTu ``fluxImageAdapter.generateImage``
    (``flux-adapter.ts:188-213``): the prompt and the output format are
    always there, the pixel size is only added when it is known, and each
    reference becomes an ``input_image`` field.
    """
    body = {"prompt": prompt, "output_format": output_format}

    dimensions = resolve_flux_dimensions(size)
    if dimensions:
        body["width"] = dimensions["width"]
        body["height"] = dimensions["height"]

    references = [value for value in (reference_images or []) if value]
    for index, value in enumerate(references[:FLUX_MAX_REFERENCE_IMAGES]):
        if index == 0:
            body["input_image"] = value
        else:
            body[f"input_image_{index + 1}"] = value

    return body


def flux_submit_url(base_url, model):
    """The submission URL of a Flux task.

    Ported from OpenTu ``resolveBaseUrl`` + ``submitFluxImage``
    (``flux-adapter.ts:95-118``): the Flux task API lives *beside* the
    ``/v1`` segment, so the segment is dropped first.
    """
    normalized = (base_url or "").strip().rstrip("/")
    if normalized.lower().endswith("/v1"):
        normalized = normalized[:-3]
    return f"{normalized}/flux/v1/{model}"


def flux_poll_url(base_url, task_id):
    """The polling URL of a Flux task (OpenTu ``queryFluxResult``)."""
    normalized = (base_url or "").strip().rstrip("/")
    if normalized.lower().endswith("/v1"):
        normalized = normalized[:-3]
    return f"{normalized}/flux/v1/get_result"


def flux_result_state(data):
    """The state of a polled Flux task.

    Ported from OpenTu ``queryFluxResult`` (``flux-adapter.ts:146-173``) —
    the state is ``Ready``, ``Pending`` or ``Error``.
    """
    if not isinstance(data, dict):
        return None
    status = data.get("status")
    if isinstance(status, str) and status.strip():
        return status.strip()
    return None


def flux_result_image_url(data):
    """The image URL of a finished Flux task.

    Ported from OpenTu ``flux-adapter.ts:247-253`` — the finished sample
    lives under ``result.sample``.
    """
    if not isinstance(data, dict):
        return None
    result = data.get("result")
    if not isinstance(result, dict):
        return None
    sample = result.get("sample")
    if isinstance(sample, str) and sample.strip():
        return sample.strip()
    return None


def flux_error_message(data, fallback):
    """The message of a failed Flux request.

    Ported from OpenTu ``submitFluxImage`` / ``queryFluxResult``
    (``flux-adapter.ts:128-137``, ``164-170``).
    """
    if isinstance(data, dict):
        error = data.get("error")
        if isinstance(error, str) and error.strip():
            return error.strip()
        if isinstance(error, dict):
            message = error.get("message")
            if isinstance(message, str) and message.strip():
                return message.strip()
        message = data.get("message")
        if isinstance(message, str) and message.strip():
            return message.strip()
    return fallback


def is_html_response(content_type, text):
    """Whether an answer is an HTML page instead of the API.

    Ported from OpenTu ``flux-adapter.ts:121-124``.
    """
    if content_type and "text/html" in content_type.lower():
        return True
    return bool(re.match(r"^\s*(?:<!doctype|<html)", text or "", re.IGNORECASE))


__all__ = [
    "FLUX_TASK_MODELS",
    "FLUX_ASPECT_RATIO_TO_DIMENSIONS",
    "FLUX_MAX_REFERENCE_IMAGES",
    "FLUX_POLL_INTERVAL_SECONDS",
    "is_flux_task_model",
    "is_flux_3_task_model",
    "resolve_flux_dimensions",
    "build_flux_request_body",
    "flux_submit_url",
    "flux_poll_url",
    "flux_result_state",
    "flux_result_image_url",
    "flux_error_message",
    "is_html_response",
]
