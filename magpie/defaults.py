#!/usr/bin/env python3

import os
import platform

def default_library_dir() -> str:
    override = os.environ.get("MAGPIE_LIB_DIR")
    if override:
        return os.path.abspath(os.path.expanduser(override))
        
    system = platform.system()
    if system == "Darwin":
        # macOS: ~/Library/Application Support/Magpie
        return os.path.join(os.path.expanduser("~"), "Library", "Application Support", "Magpie")
    elif system == "Windows":
        # Windows: %LOCALAPPDATA%\Magpie (usually C:\Users\Username\AppData\Local\Magpie)
        local_app_data = os.environ.get("LOCALAPPDATA", os.path.join(os.path.expanduser("~"), "AppData", "Local"))
        return os.path.join(local_app_data, "Magpie")
    else:
        # Linux and others: ~/.local/share/Magpie (XDG Base Directory Specification)
        xdg_data_home = os.environ.get("XDG_DATA_HOME", os.path.join(os.path.expanduser("~"), ".local", "share"))
        return os.path.join(xdg_data_home, "Magpie")


# ── AI provider seed data (ported from OpenTu defaultConfig) ────────────

def _api_config_module():
    """Import api_config whether we are a package module or a loose script."""
    try:
        from . import api_config
        return api_config
    except ImportError:
        import api_config
        return api_config


def default_base_url(api_format: str = "openai") -> str:
    """Default upstream base URL for an API protocol."""
    return _api_config_module().default_base_url_for_api_format(api_format)


def default_providers() -> list:
    """Seed providers created on first run.

    Mirrors OpenTu's ``defaultConfig.channels`` entry: one OpenAI-format
    channel preloaded with a representative image / video / text / audio
    model so the model dropdown is usable before the user configures a
    real upstream.

    TuZi's account groups are seeded alongside it so the "Tuzi 账户分组"
    section of the provider catalogue is populated out of the box.
    """
    api_config = _api_config_module()

    provider = api_config.create_provider_profile(provider_id="default", index=0, name="默认渠道")
    # OpenTu's default channel points at TUZI_PROVIDER_DEFAULT_BASE_URL
    # (settings-manager.ts:83) — "https://api.tu-zi.com/v1" — and the API
    # 地址 field shows that same value as its placeholder
    # (settings-dialog.tsx:3457). Magpie seeded the bare host instead, which
    # made the default channel's address differ from what the reference
    # shows and from what a freshly added channel offers as a hint.
    provider["baseUrl"] = api_config.DEFAULT_MODEL_API_BASE_URL
    provider["models"] = api_config.normalize_channel_models([
        {"name": "gpt-image-2", "capability": "image"},
        # The global fallback image model (``api_config.DEFAULT_IMAGE_MODEL``)
        # is resolved by looking up the channel that *owns* the model
        # (``resolve_route_channel`` / ``llm._provider_owning_model``), so the
        # default channel has to carry it — otherwise a fresh install has no
        # channel for the fallback and the picture route stays empty.
        {"name": "gpt-image-2.5-sunburst", "capability": "image"},
        # The GPT Image 2.6 family. ``-1k`` is the verified channel: it has
        # its own verified sizes and keeps the legacy ``response_format``
        # field. The other three models support a ratio + resolution tier
        # and reject that legacy field (the official upstream answers
        # ``unknown_parameter``), so they are seeded as their own entries
        # instead of riding on the GPT Image 2 family's parameter set.
        {"name": "gpt-image-2.6-1k", "capability": "image"},
        {"name": "gpt-image-2.6", "capability": "image"},
        {"name": "gpt-image-2.6-flare", "capability": "image"},
        {"name": "gpt-image-2.6-sunburst", "capability": "image"},
        {"name": "grok-imagine-video", "capability": "video"},
        {"name": "gpt-5.5", "capability": "text"},
        {"name": "gpt-4o-mini-tts", "capability": "audio"},
    ])
    provider["catalog"] = {
        "profileId": "default",
        "discoveredAt": None,
        "discoveredModels": [],
        "selectedModelIds": [],
    }
    providers = [provider]
    providers.extend(default_tuzi_group_providers())
    return providers


def default_tuzi_group_providers() -> list:
    """Seed the TuZi account group profiles.

    Each group becomes its own provider profile with the group name as
    its pricing group, so the pricing service resolves the correct
    multiplier for it.
    """
    api_config = _api_config_module()

    try:
        from . import tuzi
    except ImportError:  # pragma: no cover - loose-script import
        import tuzi

    profiles = []
    for entry in tuzi.TUZI_DEFAULT_GROUPS:
        group = entry["group"]
        profile = api_config.create_provider_profile(
            provider_id=f"tuzi-managed-{group}",
            index=0,
            name=entry.get("displayName") or f"{group} 分组",
        )
        profile["baseUrl"] = api_config.DEFAULT_MODEL_API_BASE_URL
        profile["pricingGroup"] = group
        profile["providerGroup"] = group
        profile["imageApiCompatibility"] = "tuzi-gpt-image"
        profile["models"] = []
        profiles.append(profile)
    return profiles

