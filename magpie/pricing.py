#!/usr/bin/env python3
"""
Magpie Pricing Service — ported from OpenTu 1.1.29 ``model-pricing-service.ts``.

OpenTu reads upstream pricing from two different wire protocols:

  * **TuZi protocol** — ``GET {origin}/api/pricing`` returns
    ``{data: {group_info: {...}, model_info: [...]}}``. Each model carries a
    per-group entry with ``quota_type`` / ``model_ratio`` /
    ``model_completion_ratio`` / ``model_price``.

  * **new-api protocol** — the same endpoint but with a flat
    ``{data: [...], group_ratio, usable_group, group_info, group_model_pricing}``
    shape, where ``group_model_pricing`` may override prices per group.

Both protocols are normalised here into the same public shape:

    {
      "groups":  [{"id": "default", "name": "默认分组", "ratio": 1.0}],
      "prices":  {"gpt-4o": {"inputCnyMtok": …, "outputCnyMtok": …,
                             "flatCny": …, "billingType": "token"}},
    }
"""

import json
import re
import time

try:
    import httpx
except ImportError:  # pragma: no cover - httpx is a hard dependency at runtime
    httpx = None

try:
    from . import image_http
except ImportError:  # pragma: no cover - loose-script execution
    import image_http


# ── Constants ──────────────────────────────────────────────────────────

PRICING_TIMEOUT = 12.0

# The cache lifetime depends on the upstream: TuZi's price sheet changes
# rarely, everybody else's changes often.
TUZI_PRICING_TTL = 24 * 60 * 60
DEFAULT_PRICING_TTL = 5 * 60

# The default CNY per USD rate. TuZi bills in CNY-denominated credits that
# are sold at a discount, so its default differs from the plain rate.
TUZI_DEFAULT_CNY_PER_USD = 0.7
DEFAULT_CNY_PER_USD = 1

# TuZi / new-api quotas are expressed in "credits" where 1 credit == 1 USD
# of nominal price. The token price is therefore
# ``model_ratio * 2 * group_ratio`` USD per 1M tokens.
QUOTA_UNITS_PER_MTOK = 2

BILLING_TYPE_TOKEN = "token"
BILLING_TYPE_FLAT = "flat"
BILLING_TYPE_SECOND = "second"
BILLING_TYPE_TIERED = "tiered"


# ── URL helpers ────────────────────────────────────────────────────────

def normalize_pricing_url(url):
    """Normalise a user-supplied pricing URL.

    Adds a missing scheme and strips trailing slashes. An empty value
    yields an empty string (the caller then derives one).
    """
    normalized = (url or "").strip()
    if not normalized:
        return ""
    if not re.match(r"^https?://", normalized, flags=re.IGNORECASE):
        normalized = "https://" + normalized
    return normalized.rstrip("/")


def derive_pricing_url(base_url):
    """Derive the pricing endpoint from a provider base URL.

    ``https://api.tu-zi.com/v1`` → ``https://api.tu-zi.com/api/pricing``.
    """
    normalized = (base_url or "").strip()
    if not normalized:
        return ""
    match = re.match(r"^(https?://[^/?#]+)", normalized, flags=re.IGNORECASE)
    if not match:
        return ""
    return f"{match.group(1).rstrip('/')}/api/pricing"


def _is_tuzi_url(url):
    value = (url or "").lower()
    return "tu-zi.com" in value


def resolve_provider_pricing_config(provider):
    """Resolve the pricing configuration for a provider.

    When the provider has no explicit pricing URL the endpoint is derived
    from the base URL. ``cnyPerUsd`` falls back to 0.7 for TuZi and 1 for
    everything else.
    """
    base_url = (provider.get("baseUrl") or "").strip()
    explicit = normalize_pricing_url(provider.get("pricingUrl"))
    pricing_url = explicit or derive_pricing_url(base_url)

    raw_rate = provider.get("cnyPerUsd")
    try:
        cny_per_usd = float(raw_rate)
    except (TypeError, ValueError):
        cny_per_usd = 0.0
    if cny_per_usd <= 0:
        cny_per_usd = TUZI_DEFAULT_CNY_PER_USD if _is_tuzi_url(pricing_url or base_url) \
            else DEFAULT_CNY_PER_USD

    return {
        "pricingUrl": pricing_url,
        "cnyPerUsd": cny_per_usd,
        "group": (provider.get("pricingGroup") or "").strip(),
        "isTuzi": _is_tuzi_url(pricing_url or base_url),
    }


# ── Protocol parsing ───────────────────────────────────────────────────

def _to_float(value, default=0.0):
    try:
        result = float(value)
    except (TypeError, ValueError):
        return default
    return result


def _parse_tuzi_protocol(payload):
    """Parse the TuZi ``/api/pricing`` response.

    Returns ``(groups, prices)`` where ``groups`` maps the group key to
    ``{"id", "name", "ratio"}`` and ``prices`` maps the model name to its
    raw per-group pricing entry.
    """
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        return {}, {}

    groups = {}
    group_info = data.get("group_info")
    if isinstance(group_info, dict):
        for key, entry in group_info.items():
            if not isinstance(entry, dict):
                continue
            groups[str(key)] = {
                "id": str(key),
                "name": entry.get("DisplayName") or entry.get("display_name") or str(key),
                "ratio": _to_float(entry.get("GroupRatio"), 1.0) or 1.0,
            }

    prices = {}
    model_info = data.get("model_info")
    if isinstance(model_info, list):
        for entry in model_info:
            if not isinstance(entry, dict):
                continue
            model_name = entry.get("model_name") or entry.get("modelName")
            if not model_name:
                continue
            price_info = entry.get("price_info")
            group_prices = {}
            if isinstance(price_info, dict):
                groups_map = price_info.get("group")
                if isinstance(groups_map, dict):
                    for group_key, price_entry in groups_map.items():
                        if not isinstance(price_entry, dict):
                            continue
                        group_prices[str(group_key)] = price_entry
            prices[str(model_name)] = {
                "groups": group_prices,
                "quotaType": _extract_quota_type(group_prices),
                "modelRatio": _extract_model_ratio(group_prices),
                "completionRatio": _extract_completion_ratio(group_prices),
                "modelPrice": _extract_model_price(group_prices),
            }

    return groups, prices


# Fields that live inside ``group_model_pricing[group]`` as
# ``{field: {model: value}}``. Anything not listed here is ignored, because
# the table also carries bookkeeping keys (``pricing_source``) and maps that
# are not numeric prices (``billing_expr``).
_NEW_API_GROUP_FIELD = "model_"

# The per-model keys a group override can carry, mapped onto the flat key the
# price computation uses. new-api names them ``<field>_ratio`` in the group
# table but ``<field>`` on the model itself.
_GROUP_OVERRIDE_FIELDS = {
    "quota_type": "quota_type",
    "model_quota_type": "quota_type",
    "model_ratio": "model_ratio",
    "model_completion_ratio": "model_completion_ratio",
    "model_price": "model_price",
    "model_cache_ratio": "model_cache_ratio",
    "model_create_cache_ratio": "model_create_cache_ratio",
    "model_create_cache_ratio_5m": "model_create_cache_ratio_5m",
    "model_create_cache_ratio_1h": "model_create_cache_ratio_1h",
    "model_image_ratio": "model_image_ratio",
    "model_audio_ratio": "model_audio_ratio",
    "model_audio_completion_ratio": "model_audio_completion_ratio",
    "model_audio_cache_ratio": "model_audio_cache_ratio",
    "billing_expr": "billing_expr",
}


def _new_api_base_entry(entry):
    """The flat pricing fields of one model, read off its own object."""
    return {
        "model_ratio": entry.get("model_ratio"),
        "model_completion_ratio": entry.get("completion_ratio"),
        "model_cache_ratio": entry.get("cache_ratio"),
        "model_create_cache_ratio": entry.get("create_cache_ratio"),
        "model_image_ratio": entry.get("image_ratio"),
        "model_audio_ratio": entry.get("audio_ratio"),
        "model_audio_completion_ratio": entry.get("audio_completion_ratio"),
        "model_price": entry.get("model_price"),
        "quota_type": entry.get("quota_type", 0),
        "billing_expr": entry.get("billing_expr"),
    }


def _group_override_for(group_table, model_name):
    """Collect one model's overrides from ``group_model_pricing[group]``.

    ``group_table`` is ``{field: {model: value}}``. Returns a flat dict of the
    fields that name this model, or ``None`` when it has no override.
    """
    if not isinstance(group_table, dict):
        return None

    override = {}
    for field, values in group_table.items():
        target = _GROUP_OVERRIDE_FIELDS.get(field)
        if target is None or not isinstance(values, dict):
            continue
        if model_name not in values:
            continue
        override[target] = values[model_name]

    return override or None


def _new_api_group_names(payload):
    """Every group the payload knows about.

    Mirrors ``getNewApiGroupNames`` (model-pricing-service.ts:451-461): the
    union of ``group_ratio`` / ``usable_group`` / ``group_info`` /
    ``group_model_pricing`` keys plus the per-model ``enable_groups`` — minus
    the synthetic ``all`` marker.
    """
    names = []
    for key in ("group_ratio", "usable_group", "group_info", "group_model_pricing"):
        value = payload.get(key)
        if isinstance(value, dict):
            for name in value:
                if name not in names:
                    names.append(str(name))

    for model in payload.get("data") or []:
        if not isinstance(model, dict):
            continue
        for name in _new_api_enable_groups(model):
            if name and name != "all" and name not in names:
                names.append(str(name))

    return names


def _new_api_enable_groups(model):
    """``enable_groups`` with the legacy singular ``enable_group`` fallback."""
    groups = model.get("enable_groups") or model.get("enable_group") or []
    if isinstance(groups, str):
        return [groups]
    if not isinstance(groups, (list, tuple)):
        return []
    return [str(name) for name in groups]


def _new_api_group_display_name(payload, name):
    """Display label for a group (``getNewApiGroupDisplayName``:466-475)."""
    usable = payload.get("usable_group")
    if isinstance(usable, dict):
        label = usable.get(name)
        if label:
            return str(label)

    info = payload.get("group_info")
    if isinstance(info, dict) and name in info:
        entry = info[name]
        if isinstance(entry, str):
            return entry
        if isinstance(entry, (int, float)):
            return name
        if isinstance(entry, dict):
            for key in ("DisplayName", "display_name", "name"):
                if entry.get(key):
                    return str(entry[key])
    return name


def _new_api_group_ratio(payload, name):
    """Group ratio (``getNewApiGroupRatio``:478-490)."""
    ratio = payload.get("group_ratio")
    if isinstance(ratio, dict) and isinstance(ratio.get(name), (int, float)):
        return float(ratio[name])

    info = payload.get("group_info")
    if isinstance(info, dict) and name in info:
        entry = info[name]
        if isinstance(entry, (int, float)):
            return float(entry)
        if isinstance(entry, dict):
            for key in ("GroupRatio", "group_ratio", "ratio"):
                value = entry.get(key)
                if isinstance(value, (int, float)):
                    return float(value)
    return 1.0


def _new_api_effective_group(payload, requested):
    """The group to bill ``requested`` under, or the first known one."""
    names = _new_api_group_names(payload)
    if requested and requested in names:
        return requested
    return names[0] if names else (requested or "")


def _new_api_model_effective_group(payload, model, requested):
    """Which group this model is billed under (``resolveNewApiModelEffectiveGroup``).

    Returns ``None`` when the model is not available in the requested group —
    in that case the model must be left out of the price table entirely,
    rather than shown at another group's price.
    """
    names = _new_api_group_names(payload)
    enabled = _new_api_enable_groups(model)
    in_requested = bool(requested) and requested in names

    if not enabled or "all" in enabled:
        return _new_api_effective_group(payload, requested)

    if in_requested:
        return requested if requested in enabled else None

    for name in names:
        if name in enabled:
            return name
    return None


def _parse_new_api_protocol(payload):
    """Parse the ``new-api`` ``/api/pricing`` response.

    Mirrors ``buildNewApiProviderCache`` (model-pricing-service.ts:747-808):
    every model is filed under the group it is actually billed in, with that
    group's overrides layered on top of the model's own pricing fields.
    """
    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, list):
        return {}, {}

    groups = {}
    for name in _new_api_group_names(payload):
        groups[name] = {
            "id": name,
            "name": _new_api_group_display_name(payload, name),
            "ratio": _new_api_group_ratio(payload, name),
        }

    group_tables = payload.get("group_model_pricing")
    if not isinstance(group_tables, dict):
        group_tables = {}

    prices = {}
    for entry in data:
        if not isinstance(entry, dict):
            continue
        model_name = entry.get("model_name") or entry.get("modelName")
        if not model_name:
            continue
        model_name = str(model_name)

        base = _new_api_base_entry(entry)
        enabled = _new_api_enable_groups(entry)
        tiered_expr = entry.get("billing_expr") or ""

        group_prices = {}
        for group_key, group_table in group_tables.items():
            # A group override is only applied when the model is really
            # available in that group. Without this check a model that is
            # enabled for 「默认」 only would still be billed at the
            # override price of 「Codex」 — the price table would show a
            # price for a group the model cannot be used in.
            if enabled and "all" not in enabled and str(group_key) not in enabled:
                continue
            override = _group_override_for(group_table, model_name)
            if override is None:
                continue
            merged = dict(base)
            merged.update(override)
            merged["enable_groups"] = enabled
            group_prices[str(group_key)] = merged

        # Every group the model is enabled for gets an entry — a group the
        # model has an override for uses the override, the others fall back
        # to the model's own pricing. Without this a model that is overridden
        # in exactly one group would vanish from all the others.
        for group_key in enabled or ["default"]:
            if str(group_key) in group_prices:
                continue
            merged = dict(base)
            merged["enable_groups"] = enabled
            group_prices[str(group_key)] = merged

        for merged in group_prices.values():
            if tiered_expr and not merged.get("billing_expr"):
                merged["billing_expr"] = tiered_expr

        prices[model_name] = {
            "groups": group_prices,
            "quotaType": _extract_quota_type(group_prices),
            "modelRatio": _extract_model_ratio(group_prices),
            "completionRatio": _extract_completion_ratio(group_prices),
            "modelPrice": _extract_model_price(group_prices),
            "enableGroups": enabled,
            "tieredExpr": tiered_expr,
            "description": entry.get("description") or "",
        }
    return groups, prices

def _extract_quota_type(group_prices, group=None):
    """The billing mode of the model — from the **selected** group.

    The old code walked the groups in dict order and took the first one
    that had the field, so the reported mode belonged to an arbitrary
    group. Two groups can bill the same model differently (one per
    token, the other per second), and the flat summary then showed the
    wrong mode.
    """
    entry = _selected_group_entry(group_prices, group)
    if entry is not None and entry.get("quota_type") is not None:
        return _to_float(entry.get("quota_type"), 0)
    for candidate in group_prices.values():
        if isinstance(candidate, dict) and candidate.get("quota_type") is not None:
            return _to_float(candidate.get("quota_type"), 0)
    return 0


def _extract_model_ratio(group_prices, group=None):
    entry = _selected_group_entry(group_prices, group)
    if entry is not None and entry.get("model_ratio") is not None:
        return _to_float(entry.get("model_ratio"), 0)
    for candidate in group_prices.values():
        if isinstance(candidate, dict) and candidate.get("model_ratio") is not None:
            return _to_float(candidate.get("model_ratio"), 0)
    return 0


def _extract_completion_ratio(group_prices, group=None):
    entry = _selected_group_entry(group_prices, group)
    if entry is not None and entry.get("model_completion_ratio") is not None:
        return _to_float(entry.get("model_completion_ratio"), 0)
    for candidate in group_prices.values():
        if isinstance(candidate, dict) and candidate.get("model_completion_ratio") is not None:
            return _to_float(candidate.get("model_completion_ratio"), 0)
    return 0


def _extract_model_price(group_prices, group=None):
    entry = _selected_group_entry(group_prices, group)
    if entry is not None and entry.get("model_price") is not None:
        return _to_float(entry.get("model_price"), 0)
    for candidate in group_prices.values():
        if isinstance(candidate, dict) and candidate.get("model_price") is not None:
            return _to_float(candidate.get("model_price"), 0)
    return 0


def _selected_group_entry(group_prices, group):
    """The entry of the given group, or ``None``."""
    if not group:
        return None
    entry = group_prices.get(str(group))
    return entry if isinstance(entry, dict) else None


def parse_pricing_payload(payload):
    """Parse either wire protocol into ``(groups, prices)``."""
    if not isinstance(payload, dict):
        return {}, {}

    data = payload.get("data")
    if isinstance(data, dict):
        groups, prices = _parse_tuzi_protocol(payload)
        if groups or prices:
            return groups, prices
    if isinstance(data, list):
        groups, prices = _parse_new_api_protocol(payload)
        if groups or prices:
            return groups, prices
    # Fall back to whichever parser finds something.
    groups, prices = _parse_tuzi_protocol(payload)
    if groups or prices:
        return groups, prices
    return _parse_new_api_protocol(payload)


# ── Price computation ──────────────────────────────────────────────────

def _tiered_seconds(tiered_expr):
    """Extract the seconds multiplier from a ``tiered_expr`` expression.

    new-api tiered pricing looks like ``tier("1s", sec(1))`` or
    ``tier("60s", sec(60))``. Returns ``(label, seconds)`` or ``None``.
    """
    if not tiered_expr:
        return None
    match = re.search(r"tier\(\s*[\"']([^\"']+)[\"']\s*,\s*sec\(\s*([0-9.]+)\s*\)\s*\)",
                       str(tiered_expr))
    if not match:
        return None
    return match.group(1), _to_float(match.group(2), 0)


# OpenTu ``extractTieredPerSecondPrices`` (model-pricing-service.ts:224-246).
# The real TuZi payload uses `tier("label", sec * n)`, but plain `sec(n)` shows
# up too, so accept both. Every tier in the expression is returned — a billing
# expression can carry a peak/off-peak pair, and OpenTu shows both rows.
_TIER_SECOND_PATTERN = re.compile(
    r"tier\(\s*[\"']([^\"']+)[\"']\s*,\s*sec\s*\*\s*(-?\d+(?:\.\d+)?)\s*\)"
    r"|"
    r"tier\(\s*[\"']([^\"']+)[\"']\s*,\s*sec\(\s*(-?\d+(?:\.\d+)?)\s*\)\s*\)"
)


def _tiered_per_second(billing_expr, group_ratio, cny_per_usd):
    """Per-second tiers inside a billing expression, as CNY.

    Returns ``[{"label": …, "perSecondCny": …}, …]`` or ``None`` when the
    expression has no ``sec`` term. ``p`` / ``c`` / ``cr`` token tiers carry no
    per-second price, so they are skipped — OpenTu does the same and falls back
    to the model's own ratio pricing.
    """
    if not billing_expr:
        return None

    tiers = []
    for label, scaled, plain_label, plain_seconds in _TIER_SECOND_PATTERN.findall(str(billing_expr)):
        name = (label or plain_label or "").strip()
        usd_per_second = _to_float(scaled or plain_seconds, 0)
        if not name or not usd_per_second:
            continue
        tiers.append({
            "label": name,
            "perSecondCny": round(usd_per_second * (group_ratio or 1.0) * (cny_per_usd or 1.0), 6),
        })

    return tiers or None


def compute_model_price(model_entry, group, cny_per_usd, group_ratio=1.0):
    """Compute the price of one model inside one group.

    Mirrors OpenTu ``computeNewApiModelPrice`` (model-pricing-service.ts:247-350)
    so the API 配置 panel shows the same numbers as OpenTu.

    ``quota_type`` selects the billing mode:

      * ``0`` — per request (``model_price`` credits)
      * ``1`` — per token (input and output priced separately)
      * ``2`` — per second

    Returns ``None`` when the model cannot be billed in ``group`` — OpenTu
    leaves such models out of the price table rather than showing another
    group's price (tsx:766-775).
    """
    if not isinstance(model_entry, dict):
        return None

    group_prices = model_entry.get("groups") or {}
    price_entry = None
    if group:
        price_entry = group_prices.get(str(group))
    if price_entry is None and not group:
        price_entry = group_prices.get("default")
    if not isinstance(price_entry, dict):
        # The model is not billed in this group. OpenTu drops it from the
        # price table entirely instead of borrowing another group's price.
        return None

    effective_ratio = group_ratio if group_ratio else 1.0
    cny = cny_per_usd if cny_per_usd else 1.0

    result = {
        "inputCnyMtok": None,
        "outputCnyMtok": None,
        "cacheReadCnyMtok": None,
        "cacheCreateCnyMtok": None,
        "imageInputCnyMtok": None,
        "audioInputCnyMtok": None,
        "audioOutputCnyMtok": None,
        "flatCny": None,
        "billingType": BILLING_TYPE_TOKEN,
        "description": model_entry.get("description") or None,
    }

    def to_cny(usd):
        return round(usd * cny, 6)

    # `billing_mode: 'tiered_expr'` — new-api ships an expression instead of a
    # single ratio. OpenTu extracts every `tier("label", sec * n)` it finds and
    # shows them as separate per-second rows (tsx:224-246).
    tiered = _tiered_per_second(price_entry.get("billing_expr"), effective_ratio, cny)
    if tiered:
        result["billingType"] = BILLING_TYPE_TIERED
        result["flatCny"] = None
        result["tieredCny"] = tiered
        return result

    quota_type = _to_float(price_entry.get("quota_type"), 0)
    model_ratio = _to_float(price_entry.get("model_ratio"), 0)
    model_price = _to_float(price_entry.get("model_price"), 0)

    # ``quota_type == 2`` means "per second". The mode is decided by the
    # flag, **not** by the presence of a price — a per-second model that
    # happens to cost nothing is still a per-second model. The old code
    # only took this branch when ``model_price`` was positive, so such a
    # model fell through to the token branch and was reported as a token
    # model (and its ``model_ratio`` was billed per 1M tokens).
    if quota_type == 2:
        result["billingType"] = BILLING_TYPE_SECOND
        # ``model_price`` is the price of **one second** in credits; the
        # group's ratio scales it.
        result["flatCny"] = to_cny(model_price * effective_ratio) if model_price > 0 else 0.0
        return result

    # business.tu-zi.com lists token models with quota_type=1, but some
    # responses omit the flag while still billing by model_ratio.
    if model_ratio > 0:
        completion_ratio = _to_float(price_entry.get("model_completion_ratio"), 1)
        input_usd = model_ratio * QUOTA_UNITS_PER_MTOK * effective_ratio
        output_usd = input_usd * completion_ratio

        result["billingType"] = BILLING_TYPE_TOKEN
        result["inputCnyMtok"] = to_cny(input_usd)
        result["outputCnyMtok"] = to_cny(output_usd)

        cache_ratio = price_entry.get("model_cache_ratio")
        if cache_ratio is not None:
            result["cacheReadCnyMtok"] = to_cny(input_usd * _to_float(cache_ratio))
        create_cache_ratio = price_entry.get("model_create_cache_ratio")
        if create_cache_ratio is not None:
            result["cacheCreateCnyMtok"] = to_cny(input_usd * _to_float(create_cache_ratio))
        image_ratio = price_entry.get("model_image_ratio")
        if image_ratio is not None:
            result["imageInputCnyMtok"] = to_cny(input_usd * _to_float(image_ratio))
        audio_ratio = price_entry.get("model_audio_ratio")
        if audio_ratio is not None:
            result["audioInputCnyMtok"] = to_cny(input_usd * _to_float(audio_ratio))
            audio_completion = price_entry.get("model_audio_completion_ratio")
            if audio_completion is not None:
                result["audioOutputCnyMtok"] = to_cny(
                    input_usd * _to_float(audio_ratio) * _to_float(audio_completion)
                )
        return result

    result["billingType"] = BILLING_TYPE_FLAT
    result["flatCny"] = to_cny(model_price * effective_ratio)
    return result


# ── Public API ─────────────────────────────────────────────────────────

def build_pricing_result(groups, prices, group, cny_per_usd):
    """Assemble the public pricing payload for a group.

    Models that are not available in ``group`` are left out entirely, matching
    OpenTu's ``buildNewApiProviderCache`` (model-pricing-service.ts:765-774):
    showing another group's price would be worse than showing nothing.
    """
    group_list = []
    for key in sorted(groups.keys()):
        entry = groups[key]
        group_list.append({
            "id": entry.get("id", key),
            "name": entry.get("name", key),
            "ratio": entry.get("ratio", 1.0),
        })

    # An empty / unknown group falls back to the first known group, the same
    # way OpenTu resolves the effective group.
    effective_group = group
    if group and str(group) not in groups:
        effective_group = group_list[0]["id"] if group_list else ""

    selected = groups.get(str(effective_group)) if effective_group else None
    group_ratio = selected.get("ratio", 1.0) if selected else 1.0

    computed = {}
    for model_name, model_entry in prices.items():
        # The flat summary of the model (``quotaType`` / ``modelRatio`` / …)
        # is re-read from the **selected** group — the groups can bill the
        # same model differently, and the summary must describe the group
        # the user is looking at.
        group_prices = model_entry.get("groups") or {}
        model_entry = dict(model_entry)
        model_entry["quotaType"] = _extract_quota_type(group_prices, effective_group)
        model_entry["modelRatio"] = _extract_model_ratio(group_prices, effective_group)
        model_entry["completionRatio"] = _extract_completion_ratio(group_prices, effective_group)
        model_entry["modelPrice"] = _extract_model_price(group_prices, effective_group)
        price = compute_model_price(
            model_entry, effective_group, cny_per_usd, group_ratio)
        if price is not None:
            computed[model_name] = price

    return {
        "groups": group_list,
        "group": effective_group or "",
        "cnyPerUsd": cny_per_usd,
        "prices": computed,
    }


def _pricing_response_error(payload):
    """The error message a pricing payload carries, or ``None``.

    Both wire protocols answer a bad key with HTTP 200 and a body that says
    what went wrong. Surfacing that message beats reporting an empty price
    table as a successful sync.
    """
    if not isinstance(payload, dict):
        return "上游返回的价格数据格式不受支持"

    success = payload.get("success")
    if success is False:
        error = payload.get("error")
        message = payload.get("message")
        if isinstance(error, dict):
            code = error.get("code") or error.get("type")
            detail = error.get("message") or error.get("msg")
            if code == "invalid_token" or "token" in str(code or "").lower():
                return "API Key 无效或无权限"
            if detail:
                return str(detail)
            if code:
                return str(code)
        elif isinstance(error, str) and error:
            return error
        if message:
            return str(message)
        return "上游拒绝了本次请求"

    return None


def fetch_pricing(provider):
    """Fetch and normalise the upstream pricing payload for a provider."""
    if httpx is None:
        return {"ok": False, "error": "缺少 httpx 依赖，无法拉取价格信息", "groups": [], "prices": {}}

    config = resolve_provider_pricing_config(provider)
    pricing_url = config["pricingUrl"]
    if not pricing_url:
        return {"ok": False, "error": "无法确定价格接口地址", "groups": [], "prices": {}}

    headers = {"Accept": "application/json"}
    api_key = (provider.get("apiKey") or "").strip()
    for key, value in (provider.get("extraHeaders") or {}).items():
        headers[str(key)] = str(value)

    def request(with_auth):
        request_headers = dict(headers)
        if with_auth and api_key:
            request_headers["Authorization"] = f"Bearer {api_key}"
        # The pricing scrape goes to the same upstream as the model
        # calls, so it follows the channel's proxy mode.
        with image_http.build_client(
                provider, timeout=PRICING_TIMEOUT,
                base_url=pricing_url) as client:
            return client.get(pricing_url, headers=request_headers)

    try:
        response = request(bool(api_key))
    except Exception as exc:
        return {"ok": False, "error": f"请求失败：{exc}", "groups": [], "prices": {}}

    if response.status_code >= 400:
        return {
            "ok": False,
            "error": f"上游返回 {response.status_code}",
            "groups": [],
            "prices": {},
            "status": response.status_code,
        }

    try:
        payload = response.json()
    except ValueError:
        return {"ok": False, "error": "上游返回的不是合法 JSON", "groups": [], "prices": {}}

    # The upstream answers an invalid key with HTTP 200 and an error body
    # (``{"success": false, "error": {"code": "invalid_token"}}``). Treating
    # that as a price sheet yields an empty table, and the panel would claim
    # the sync succeeded while showing no prices at all. OpenTu guards the
    # same case in ``isSupportedPricingResponse`` (model-pricing-service.ts:
    # 169-194) and throws "Invalid pricing API response".
    error = _pricing_response_error(payload)
    if error and api_key:
        # new-api gateways (TuZi included) expose ``/api/pricing`` publicly but
        # reject *any* ``Authorization`` header with ``invalid_token`` — even
        # the provider's own key against its own host. The price sheet is the
        # same either way, so retry once without the key before giving up.
        try:
            fallback = request(False)
        except Exception:
            fallback = None
        if fallback is not None and fallback.status_code < 400:
            try:
                fallback_payload = fallback.json()
            except ValueError:
                fallback_payload = None
            if fallback_payload is not None and not _pricing_response_error(fallback_payload):
                payload = fallback_payload
                error = None

    if error:
        return {"ok": False, "error": error, "groups": [], "prices": {}}

    groups, prices = parse_pricing_payload(payload)
    if not groups and not prices:
        return {
            "ok": False,
            "error": "上游返回的价格数据格式不受支持",
            "groups": [],
            "prices": {},
        }

    result = build_pricing_result(groups, prices, config["group"], config["cnyPerUsd"])
    result.update({
        "ok": True,
        "error": "",
        "pricingUrl": pricing_url,
        "sourceSignature": source_signature(provider),
        "fetchedAt": int(time.time() * 1000),
    })
    return result


def source_signature(provider):
    """The cache key for a provider's pricing payload.

    Changing the pricing URL, the group or the exchange rate invalidates
    the cached entry.
    """
    config = resolve_provider_pricing_config(provider)
    return "|".join([
        config["pricingUrl"] or "",
        config["group"] or "",
        f"{config['cnyPerUsd']:.6f}",
    ])


def cache_ttl_for(provider):
    """The cache lifetime for a provider's pricing payload."""
    config = resolve_provider_pricing_config(provider)
    return TUZI_PRICING_TTL if config["isTuzi"] else DEFAULT_PRICING_TTL


def read_cached_pricing(db, provider_id):
    """Read the cached pricing payload for a provider (or ``None``)."""
    if db is None:
        return None
    row = db.get_pricing_cache(provider_id)
    if not row:
        return None
    try:
        payload = json.loads(row.get("payloadJson") or "{}")
    except (ValueError, TypeError):
        return None
    if not isinstance(payload, dict):
        return None
    payload["fetchedAt"] = row.get("fetchedAt")
    payload["sourceSignature"] = row.get("sourceSignature")
    return payload


def write_cached_pricing(db, provider_id, payload, signature):
    """Store a pricing payload in the cache."""
    if db is None:
        return
    db.upsert_pricing_cache(provider_id, payload, signature)


def get_pricing(db, provider, force=False):
    """Return the pricing for a provider, using the cache when possible."""
    signature = source_signature(provider)
    if not force:
        cached = read_cached_pricing(db, provider.get("id"))
        if cached and cached.get("sourceSignature") == signature:
            age = time.time() - (cached.get("fetchedAt") or 0) / 1000.0
            if age < cache_ttl_for(provider):
                cached["cached"] = True
                return cached

    result = fetch_pricing(provider)
    if result.get("ok"):
        write_cached_pricing(db, provider.get("id"), result, signature)
        result["cached"] = False
    return result
