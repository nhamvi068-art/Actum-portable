#!/usr/bin/env python3
"""The metadata of the models Magpie knows by heart.

OpenTu keeps a catalogue of the built-in models
(``packages/drawnix/src/constants/model-config.ts``) and the model
discovery merges it into the discovered models — for a known model the
static contract wins, so a discovered ``gemini-nano-banana-2.1`` keeps its
description, its short name and its tags.

OpenTu ``runtime-model-discovery.ts:1294-1340``
(``adaptRuntimeModel``):

    const staticConfig = getStaticModelConfig(model.id);
    if (staticConfig) {
      const clonedConfig = cloneModelConfig(staticConfig);
      if (... || staticConfig.id === 'gemini-nano-banana-2.1') {
        return clonedConfig;   // exact static contract always wins
      }
      ...
    }
    return buildFallbackConfig(model);   // unknown model → inferred

Magpie keeps the catalogue on the client (``static/model-catalog.js``,
a 1:1 port of the OpenTu table). The server needs the same knowledge
because it is the one that stores the channel's model list and answers
the discovery request — without it the server wrote back a bare row and
the metadata was lost on the round-trip.

Only the models worth describing live here; an unknown model falls back
to the inferred metadata.
"""

# The models Magpie knows, with the metadata the client catalogue holds.
#
# ``description`` is the row under the model id, ``shortLabel`` the name
# shown in the picker, ``shortCode`` the abbreviation on the pill, and
# ``tags`` the markers the catalogue uses for the sorting.
KNOWN_MODEL_METADATA = {
    "gemini-nano-banana-3": {
        "label": "Gemini Nano Banana 3",
        "shortLabel": "Nano Banana 3",
        "shortCode": "nb3",
        "description": "文生图与参考图编辑，支持 1K 至 8K 和最多 14 张参考图",
        "tags": ["new"],
    },
    "gemini-nano-banana-2.1": {
        "label": "gemini-nano-banana-2.1 (nano-banana-2.1)",
        "shortLabel": "nano-banana-2.1",
        "shortCode": "nb21",
        "description": "Gemini Nano Banana 2.1 图片模型（1K/2K/4K）",
        "tags": ["new", "nano-banana-2.1"],
    },
    "gemini-3.1-flash-image-preview": {
        "shortLabel": "nano-banana-2",
        "description": "Gemini 3.1 Flash 图片模型",
        "tags": ["nano-banana-2"],
    },
    "gemini-3-pro-image-preview": {
        "shortLabel": "gemini-3-pro-image",
        "description": "Gemini 3 Pro 图片模型",
    },
    "gemini-2.5-flash-image": {
        "shortLabel": "nano-banana",
        "description": "Gemini 2.5 Flash 图片模型（nano-banana）",
        "tags": ["nano-banana"],
    },
    "gpt-image-2.6": {
        "shortLabel": "gpt-image-2.6",
        "description": "GPT Image 2.6 图片模型",
    },
    "gpt-image-2.6-flare": {
        "shortLabel": "gpt-image-2.6-flare",
        "description": "GPT Image 2.6 Flare 图片模型",
    },
    "gpt-image-2.6-sunburst": {
        "shortLabel": "gpt-image-2.6-sunburst",
        "description": "GPT Image 2.6 Sunburst 图片模型",
    },
}

# The alias table of the client catalogue
# (``static/model-catalog.js`` ``IMAGE_PARAMETER_MODEL_ALIASES``): a
# provider may answer with a short spelling, and the canonical model's
# metadata is reused for it.
MODEL_METADATA_ALIASES = {
    "nano-banana": "gemini-2.5-flash-image",
    "nano-banana-2": "gemini-3.1-flash-image-preview",
    "gemini-3.1-flash-image": "gemini-3.1-flash-image-preview",
    "gemini-3-pro-image": "gemini-3-pro-image-preview",
    "nano-banana-2.1": "gemini-nano-banana-2.1",
    "nano-banana-3": "gemini-nano-banana-3",
}


def known_model_metadata(model_id):
    """The metadata of a known model, or an empty dict.

    The exact id wins; otherwise the alias table is consulted. The
    returned dict never carries the ``id`` — the id the provider answers
    with stays the one that is sent upstream.
    """
    key = str(model_id or "").strip()
    if not key:
        return {}
    entry = KNOWN_MODEL_METADATA.get(key)
    if entry is None:
        source_id = MODEL_METADATA_ALIASES.get(key.lower())
        source = KNOWN_MODEL_METADATA.get(source_id) if source_id else None
        if source is None:
            return {}
        entry = dict(source)
        # The alias carries its own spelling — the canonical short name
        # would point at another model.
        entry["shortLabel"] = key
        entry.pop("shortCode", None)
    return {k: v for k, v in entry.items() if v}


__all__ = [
    "KNOWN_MODEL_METADATA",
    "MODEL_METADATA_ALIASES",
    "known_model_metadata",
]
