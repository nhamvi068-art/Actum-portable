"""首次启动的最小 API 配置向导（阶段三.2）。

**问题**：新同事装好 Magpie、打开图库，看到的第一屏是空的。API 配置
散在四个前端文件（``api-config.js`` 7165 行 + ``api-config-discovery.js``
+ ``model-config.js`` + ``model-catalog.js``）里，要先知道「设置 →
渠道 → 新增 → 填地址 → 填 key → 获取模型 → 保存」这一串流程才能生成
第一张图。

**这一阶段的范围**：只做**最小向导** —— base_url + api_key + 选模型 +
连通性探测。前端那套大重构不在本阶段做。

**不新造轮子**：地址的规范化走 ``api_config.normalize_model_api_base_url``，
模型 id 的编解码走 ``api_config.decode_channel_model``，连通性探测走
``api_config.test_provider``，模型发现走 ``api_config.discover_models``
—— 全是现成的实现。

**向导的判定是服务端的**：``/api/setup/status`` 返回「要不要弹向导」，
前端只负责渲染。理由很简单 —— 「这个库有没有配过 API」是服务端的事实，
前端猜的话（比如靠 localStorage）会出现「界面说配好了、实际上没有」
这种最难查的偏差。
"""

from __future__ import annotations

import re

try:
    from . import api_config
except ImportError:  # pragma: no cover - loose-script execution
    import api_config

#: The meta key that remembers 「the wizard already ran」。
#:
#: The wizard's *appearance* is decided by the provider list, not by this
#: flag — a user who deletes their channel gets the wizard again (the
#: gallery is useless without a channel). The flag only records that the
#: user **explicitly** dismissed it, so the wizard does not nag on every
#: reload.
SETUP_COMPLETED_KEY = "setup_wizard_completed"


def has_usable_provider(db) -> bool:
    """Whether the library already has a channel that can serve a request.

    A channel counts when it has a base URL, a key, and is enabled. The
    built-in default channel is seeded with a base URL but **no key** — so
    on a fresh library this is ``False``, which is exactly when the
    wizard should appear.
    """
    try:
        providers = db.list_providers()
    except Exception:
        return False
    for provider in providers:
        if not provider.get("enabled", True):
            continue
        if not (provider.get("baseUrl") or "").strip():
            continue
        if not (provider.get("apiKey") or "").strip():
            continue
        return True
    return False


def setup_status(db) -> dict:
    """Whether the setup wizard should be shown, and why."""
    configured = has_usable_provider(db)
    dismissed = False
    try:
        dismissed = bool(db.get_setting(SETUP_COMPLETED_KEY))
    except Exception:
        dismissed = False

    return {
        # The wizard appears when there is no usable channel. A dismissed
        # wizard does not come back on its own — the user said "later".
        "needsSetup": not configured and not dismissed,
        "configured": configured,
        "dismissed": dismissed,
        # The reason, so the frontend can show a different headline for
        # 「还没配」 and 「配了但被跳过」.
        "reason": "no-provider" if not configured else "ok",
    }


def mark_setup_completed(db, completed: bool = True) -> dict:
    """Record that the wizard ran (or was dismissed).

    The flag is a **tri-state**, not a boolean:

    * unset    —— the user has never seen the wizard;
    * ``"1"``  —— the wizard ran and the channel was saved;
    * ``"0"``  —— the user dismissed it ("later").

    The dismiss case has to be distinguishable from the "never ran" case,
    otherwise a dismissed wizard comes back on every reload — which is
    exactly the nagging the dismiss button exists to stop.
    """
    try:
        db.set_setting(SETUP_COMPLETED_KEY, "1" if completed else "0")
    except Exception:
        pass
    return setup_status(db)


def normalize_base_url(raw: str, api_format: str = "openai") -> str:
    """Normalize a user-typed base URL.

    Reuses ``api_config.normalize_model_api_base_url`` — the same
    function the settings panel uses, so the wizard and the settings
    panel can never disagree about what a URL means.
    """
    value = (raw or "").strip()
    if not value:
        return ""
    # A scheme-less address is read as https — the same rule the settings
    # panel's endpoint field applies (``normalizeEndpointUrl``). Without
    # it, ``example.com`` is stored as ``example.com/v1`` and every
    # request fails with an opaque "unsupported URL scheme".
    if not re.match(r"^[a-z][a-z\d+\-.]*://", value, flags=re.IGNORECASE):
        value = "https://" + value
    # Gemini and Anthropic keep the address exactly as it was typed
    # (their paths are not ``/v1``-shaped) — the same rule the settings
    # panel applies (see ``gallery._normalize_base_url_for_format``).
    if (api_format or "").strip().lower() != "openai":
        return value
    return api_config.normalize_model_api_base_url(value)


def build_probe_provider(base_url: str, api_key: str, api_format: str = "openai",
                         auth_type: str = "bearer"):
    """A throwaway provider record for the connectivity probe.

    It is *not* stored — the probe must not leave a half-configured
    channel behind when it fails.
    """
    return {
        "id": "setup-wizard-probe",
        "name": "向导探测",
        "providerType": "openai-compatible",
        "authType": auth_type,
        "apiFormat": api_format,
        "baseUrl": normalize_base_url(base_url, api_format),
        "apiKey": (api_key or "").strip(),
        "enabled": True,
        "extraHeaders": {},
        "models": [],
    }


def probe(base_url: str, api_key: str, api_format: str = "openai",
          auth_type: str = "bearer") -> dict:
    """Probe the upstream for reachability and credential validity.

    Thin wrapper over ``api_config.test_provider`` — the same call the
    settings panel's 测速 button makes.
    """
    provider = build_probe_provider(base_url, api_key, api_format, auth_type)
    if not provider["baseUrl"]:
        return {"ok": False, "error": "请先填写 API 地址", "latency": None}
    if not provider["apiKey"]:
        return {"ok": False, "error": "请先填写 API Key", "latency": None}
    try:
        result = api_config.test_provider(provider)
    except Exception as exc:
        return {"ok": False, "error": "探测失败：%s" % exc, "latency": None}
    return {
        "ok": bool(result.get("ok")),
        "error": result.get("error") or "",
        "latency": result.get("latency"),
        "url": result.get("url") or "",
    }


def discover(base_url: str, api_key: str, api_format: str = "openai",
             auth_type: str = "bearer") -> dict:
    """Fetch the upstream model list for the wizard's model picker.

    Thin wrapper over ``api_config.discover_models``.
    """
    provider = build_probe_provider(base_url, api_key, api_format, auth_type)
    if not provider["baseUrl"]:
        return {"ok": False, "error": "请先填写 API 地址", "models": []}
    if not provider["apiKey"]:
        return {"ok": False, "error": "请先填写 API Key", "models": []}
    try:
        result = api_config.discover_models(provider)
    except Exception as exc:
        return {"ok": False, "error": "拉取模型失败：%s" % exc, "models": []}
    return {
        "ok": bool(result.get("ok")),
        "error": result.get("error") or "",
        "models": result.get("models") or [],
    }


def _model_entry(model_id: str, capability: str = "") -> dict:
    """One model row for the channel's ``models`` list."""
    name = (model_id or "").strip()
    if not name:
        return {}
    resolved = capability or api_config.guess_capability(name)
    return {"name": name, "capability": resolved}


def apply_setup(db, base_url: str, api_key: str, model: str = "",
                api_format: str = "openai", auth_type: str = "bearer",
                provider_name: str = "", provider_id: str = "",
                image_model: str = "", text_model: str = "",
                models=None) -> dict:
    """Persist the wizard's answer.

    Writes:

    1. a provider (the channel) with the base URL, the key and the models;
    2. the active preset's image / text routes, so the composer and the
       conversation assistant both have a model from the first launch.

    The channel is written to the **default** provider profile when the
    wizard is filling it in for the first time, so the seeded default
    channel becomes usable instead of a second, parallel one.
    """
    resolved_format = api_config.normalize_api_format(api_format)
    normalized = normalize_base_url(base_url, resolved_format)
    secret = (api_key or "").strip()
    if not normalized:
        return {"ok": False, "error": "请先填写 API 地址"}
    if not secret:
        return {"ok": False, "error": "请先填写 API Key"}

    resolved_format = api_config.normalize_api_format(api_format)

    # The model list: the user's pick, plus anything the wizard discovered.
    entries = []
    seen = set()
    for raw in list(models or []) + [model, image_model, text_model]:
        if not raw:
            continue
        # The client sends ``providerId::model`` in some paths — take the
        # bare model name.
        decoded = api_config.decode_channel_model(str(raw))
        name = decoded["model"] if decoded else str(raw).strip()
        if not name or name in seen:
            continue
        seen.add(name)
        entries.append(_model_entry(name))

    target_id = provider_id or "default"
    existing = None
    try:
        existing = db.get_provider(target_id)
    except Exception:
        existing = None

    provider = api_config.create_provider_profile(
        provider_id=target_id, index=0,
        name=provider_name or (existing or {}).get("name") or "默认渠道")
    if existing:
        # Keep everything the user already configured — the wizard only
        # fills in what is missing.
        provider.update({
            key: value for key, value in existing.items()
            if key not in ("id", "apiKey")
        })
        provider["id"] = target_id

    provider["baseUrl"] = normalized
    provider["apiKey"] = secret
    provider["providerType"] = "openai-compatible"
    provider["authType"] = auth_type or "bearer"
    provider["apiFormat"] = resolved_format
    provider["enabled"] = True
    if entries:
        # The wizard **adds** to the channel's model list — it must not
        # wipe the models the user already added by hand. The list only
        # grows.
        merged = list(existing.get("models") or []) if existing else []
        known = {
            (entry.get("name") if isinstance(entry, dict) else entry)
            for entry in merged
        }
        for entry in entries:
            if entry.get("name") in known:
                continue
            merged.append(entry)
            known.add(entry.get("name"))
        provider["models"] = merged

    try:
        stored = db.upsert_provider(provider)
    except Exception as exc:
        return {"ok": False, "error": "保存渠道失败：%s" % exc}

    # The routes. The composer and the conversation assistant resolve their
    # model through the **active preset**, so the wizard has to write it
    # there — otherwise the first launch still has no usable model.
    routes = {
        "imageRoute": (image_model or model or "").strip(),
        "textRoute": (text_model or "").strip(),
    }
    preset_id = None
    try:
        presets = db.list_presets()
    except Exception:
        presets = []
    active = next((p for p in presets if p.get("active")), None)
    if active:
        preset_id = active.get("id")
        updates = dict(active)
        if routes["imageRoute"]:
            updates["imageRoute"] = routes["imageRoute"]
        if routes["textRoute"]:
            updates["textRoute"] = routes["textRoute"]
        try:
            db.upsert_preset(updates)
        except Exception:
            preset_id = None

    try:
        db.set_setting(SETUP_COMPLETED_KEY, "1")
    except Exception:
        pass

    return {
        "ok": True,
        "provider": api_config.public_provider(stored),
        "presetId": preset_id,
        "models": [entry.get("name") for entry in entries],
        "status": setup_status(db),
    }


def decode_model(value: str):
    """``providerId::model`` → ``{"channelId", "model"}``.

    Re-exported so the frontend's contract test can assert the wizard
    uses the same decoding the rest of the app uses.
    """
    return api_config.decode_channel_model(value)
