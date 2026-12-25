#!/usr/bin/env python3
"""The submit-time model id mapping — a TuZi gateway workaround.

The TuZi gateway exposes the Gemini 3.1 Flash image model under two
ids. Measured against the live gateway (2026-11-19)::

    gemini-3.1-flash-image-preview-2k   ratio IGNORED  (always 2816x1536)
    gemini-3.1-flash-image-preview-4k   ratio IGNORED  (always 5632x3072)
    nano-banana-2-2k                     ratio honoured (928x1152 / 1856x2304)
    nano-banana-2-4k                     ratio honoured
    gemini-3.1-flash-image-preview      ratio honoured
    nano-banana-2                       ratio honoured

The two ids are the **same model** — the gateway reports both as
``owned_by: custom`` and bills both in the same ``image`` group (ratio
1.0) — but only the ``nano-banana-*`` spelling forwards the aspect
ratio to the upstream. A request to the ``gemini-3.1-flash-image-preview-*``
spelling comes back in the upstream's own default shape, whatever the
request body says: neither ``size`` (as a ratio string *or* as a pixel
size), nor ``generationConfig.imageConfig.aspectRatio``, nor
``generationConfig.imageConfig.imageSize`` changes it.

OpenTu labels the very same model ``'gemini-3.1-flash-image-preview-2k
(nano-banana-2-2k)'`` (``constants/model-config.ts:522-523``) — the id
in parentheses is the one the gateway routes correctly. OpenTu has no
submit-time id mapping of its own, so it carries the same defect.

This module maps the broken spelling onto the working one **before** the
request is sent. It only applies to a TuZi gateway — a third-party
provider may not know the alias at all.
"""

try:
    from . import tuzi
except ImportError:  # pragma: no cover - loose-script execution
    import tuzi


# The broken spelling → the working spelling.
#
# Only the tier-suffixed spellings of the Gemini 3.1 Flash image model
# lose the ratio. The bare ``gemini-3.1-flash-image-preview`` honours it,
# and so do all the other Gemini image models (``gemini-3-pro-image-*``,
# ``gemini-nano-banana-2.1``) — measured, not assumed.
TUZI_IMAGE_MODEL_ID_ALIASES = {
    "gemini-3.1-flash-image-preview-2k": "nano-banana-2-2k",
    "gemini-3.1-flash-image-preview-4k": "nano-banana-2-4k",
}


def is_broken_ratio_model(model):
    """Whether the model id loses the aspect ratio.

    ``True`` for the ``gemini-3.1-flash-image-preview-<tier>`` spellings
    — the ones the gateway answers with its own default shape.
    """
    return str(model or "").strip().lower() in TUZI_IMAGE_MODEL_ID_ALIASES


def resolve_submit_model(model, provider=None):
    """The model id to send to the upstream.

    Returns the mapped id for a TuZi gateway, the original id otherwise.
    """
    model_id = str(model or "").strip()
    if not model_id:
        return model_id
    replacement = TUZI_IMAGE_MODEL_ID_ALIASES.get(model_id.lower())
    if not replacement:
        return model_id
    # Only a TuZi gateway knows the alias — a third-party provider would
    # reject the id outright.
    base_url = (provider or {}).get("baseUrl") or ""
    if not tuzi.is_trusted_tuzi_origin(base_url):
        return model_id
    return replacement


__all__ = [
    "TUZI_IMAGE_MODEL_ID_ALIASES",
    "is_broken_ratio_model",
    "resolve_submit_model",
]
