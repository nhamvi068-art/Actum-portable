#!/usr/bin/env python3
"""
Magpie TuZi Integration — ported from OpenTu 1.1.29.

Two concerns live here:

  * **Endpoint discovery** (``services/provider-routing/tuzi-api-endpoints.ts``)
    TuZi runs a fleet of interchangeable API sites. The canonical list is
    published at ``GET https://api.tu-zi.com/api/status``; Magpie falls
    back to a built-in table of six known sites when that call fails.

  * **Account & token management** (``tuzi-token-auth.ts`` /
    ``tuzi-session-api.ts`` / ``tuzi-managed-providers.ts``)
    The TuZi account exposes its groups and tokens through the
    ``/api/opentu/*`` endpoints. Those are optional — a third-party
    deployment may not implement them — so every call degrades gracefully.
"""

import hashlib
import json
import re
import time
from concurrent.futures import ThreadPoolExecutor

try:
    import httpx
except ImportError:  # pragma: no cover - httpx is a hard dependency at runtime
    httpx = None

try:
    from . import image_http
except ImportError:  # pragma: no cover - loose-script execution
    import image_http


# ── Endpoint table ─────────────────────────────────────────────────────

# The six built-in TuZi API sites (OpenTu tuzi-api-endpoints.ts).
TUZI_API_FALLBACK_ENDPOINTS = [
    {
        "id": "tuzi-primary",
        "name": "主站点",
        "origin": "https://api.tu-zi.com",
        "description": "主站点",
    },
    {
        "id": "tuzi-backup-1-cdn",
        "name": "备用站点1-cdn",
        "origin": "https://apius.tu-zi.com",
        "description": "备用站点",
    },
    {
        "id": "tuzi-backup-2-cdn",
        "name": "备用站点 2-cdn",
        "origin": "https://apicdn.tu-zi.com",
        "description": "cdn站",
    },
    {
        "id": "tuzi-us",
        "name": "美国地址（无前端）-cdn",
        "origin": "https://api.sydney-ai.com",
        "description": "无前端地址（代理商用）",
    },
    {
        "id": "tuzi-guangzhou",
        "name": "广州地址（无前端）",
        "origin": "https://api.ourzhishi.top",
        "description": "广州地址",
    },
    {
        "id": "tuzi-shenzhen",
        "name": "深圳地址（无前端）",
        "origin": "https://apisz.ourzhishi.top",
        "description": "深圳地址",
    },
]

# Only these origins may be used as model endpoints. Anything else found
# in the upstream status payload is discarded.
TUZI_ENDPOINT_ORIGIN_ALLOWLIST = {
    "https://api.tu-zi.com",
    "https://apius.tu-zi.com",
    "https://apicdn.tu-zi.com",
    "https://api.sydney-ai.com",
    "https://api.ourzhishi.top",
    "https://apisz.ourzhishi.top",
}

# The public request-id nodes (OpenTu
# ``TUZI_API_REQUEST_ID_CORS_ENDPOINTS``). They carry the ``X-Request-Id``
# header across origins, so the result recovery can query them.
#
# Ported from OpenTu ``tuzi-api-endpoints.ts:11-32``.
TUZI_API_REQUEST_ID_CORS_ENDPOINTS = [
    {
        "id": "tuzi-request-id-1",
        "name": "公网请求 ID 节点 1",
        "origin": "https://bus.tu-zi.com",
        "description": "公网跨域请求 ID 主节点",
    },
    {
        "id": "tuzi-request-id-2",
        "name": "公网请求 ID 节点 2",
        "origin": "https://bus2.tu-zi.com",
        "description": "公网跨域请求 ID 备用节点",
    },
    {
        "id": "tuzi-request-id-3",
        "name": "公网请求 ID 节点 3",
        "origin": "https://bus3.tu-zi.com",
        "description": "公网跨域请求 ID 备用节点",
    },
    {
        "id": "tuzi-request-id-4",
        "name": "公网请求 ID 节点 4",
        "origin": "https://business.tu-zi.com",
        "description": "公网跨域请求 ID 备用节点",
    },
]

# The trusted origins — the single source of truth for "is this a TuZi
# node?".
#
# OpenTu builds this set from the fallback endpoints **and** the
# request-id CORS endpoints
# (``tuzi-api-endpoints.ts:82-86``)::

#     const TRUSTED_TUZI_API_ORIGINS = new Set(
#       [...TUZI_API_FALLBACK_ENDPOINTS, ...TUZI_API_REQUEST_ID_CORS_ENDPOINTS].map(
#         (endpoint) => normalizeTuziApiEndpointUrl(endpoint.url)
#       )
#     );
#
# Magpie had the list in two places — ``api_config.is_tuzi_base_url()``
# only knew ``*.tu-zi.com`` while ``gemini_image_size.TUZI_API_HOSTS``
# knew the six fallback nodes. The gap was not cosmetic: the six
# fallback nodes are the ones that serve the API, so a request to
# ``api.sydney-ai.com`` (the address the ``default`` channel uses) was
# not recognised as a TuZi node and took a slower route than it had to.
TUZI_TRUSTED_ORIGINS = frozenset(
    TUZI_ENDPOINT_ORIGIN_ALLOWLIST
    | {entry["origin"] for entry in TUZI_API_REQUEST_ID_CORS_ENDPOINTS}
)

# The API hosts — the six nodes that serve the TuZi API.
#
# Ported from OpenTu ``image-inspection-api.ts:104-111``
# (``TUZI_API_HOSTS``). This set answers "does the gateway read the tier
# from the ``generationConfig`` extension", so it is deliberately
# narrower than :data:`TUZI_TRUSTED_ORIGINS` — the request-id CORS nodes
# do not serve the image API.
TUZI_API_HOSTS = frozenset(
    origin.split("://", 1)[1]
    for origin in TUZI_ENDPOINT_ORIGIN_ALLOWLIST
)


def is_tuzi_api_host(url):
    """Whether the address is one of the six API hosts.

    Ported from OpenTu ``isTuziProviderProfile``
    (``image-inspection-api.ts:113-124``) — it compares the *hostname*,
    so the port and the path do not matter.
    """
    origin = normalize_origin(url)
    if not origin:
        return False
    host = origin.split("://", 1)[1].split(":")[0].lower()
    return host in TUZI_API_HOSTS


def normalize_origin(url):
    """The bare origin of a URL — ``https://host`` without the path.

    Ported from OpenTu ``normalizeTuziApiEndpointUrl``.
    """
    text = str(url or "").strip().rstrip("/")
    if not text:
        return ""
    match = re.match(r"^[a-z][a-z\d+\-.]*://([^/?#\s]+)", text, re.IGNORECASE)
    if not match:
        match = re.match(r"^([^/?#\s]+)", text)
    if not match:
        return ""
    return ("https://" + match.group(1)).lower()


def is_trusted_tuzi_origin(url):
    """Whether the address is one of the trusted TuZi nodes."""
    origin = normalize_origin(url)
    if not origin:
        return False
    if origin in TUZI_TRUSTED_ORIGINS:
        return True
    # The upstream status payload occasionally lists a regional variant
    # (``apicdn2.tu-zi.com``) — a subdomain of a trusted host counts.
    for allowed in TUZI_TRUSTED_ORIGINS:
        host = allowed.split("://", 1)[1]
        if origin.endswith("." + host):
            return True
    return False

TUZI_STATUS_URL = "https://api.tu-zi.com/api/status"

# Speed-test thresholds (OpenTu tuzi-api-endpoints.ts).
SPEED_TEST_TIMEOUT = 4.5
LATENCY_FAST_MS = 300
LATENCY_SLOW_MS = 800


_JSON_LIKE_KEY_RE = re.compile(r"([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)")
_JSON_LIKE_STRING_RE = re.compile(r"'([^'\\]*(?:\\.[^'\\]*)*)'")
_JSON_LIKE_TRAILING_COMMA_RE = re.compile(r",\s*([}\]])")


def _normalize_json_like_text(text):
    """Port of OpenTu's ``normalizeJsonLikeString``.

    The upstream ``api_address_list`` is a JavaScript object literal, not
    JSON: keys are unquoted and strings use single quotes::

        [{name:'主站点',url:'https://api.tu-zi.com',description:'主站点'}]

    Plain :func:`json.loads` cannot read that, so quote the keys, convert
    the single-quoted strings and drop trailing commas first.
    """
    text = _JSON_LIKE_KEY_RE.sub(r'\1"\2"\3', text)
    text = _JSON_LIKE_STRING_RE.sub(
        lambda match: json.dumps(match.group(1).replace("\\'", "'")), text
    )
    return _JSON_LIKE_TRAILING_COMMA_RE.sub(r"\1", text)


def normalize_json_like_string(value):
    """Repair a JSON-ish string that a server may have double-encoded.

    ``api_address_list`` is sometimes returned as a JSON string inside a
    JSON string. This turns ``"{'a': 1}"`` / ``"[1,2]"`` into a real
    Python value, or returns ``None`` when it cannot be repaired.
    """
    if isinstance(value, (list, dict)):
        return value
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    for candidate in (text, _normalize_json_like_text(text)):
        try:
            parsed = json.loads(candidate)
        except (ValueError, TypeError):
            continue
        if isinstance(parsed, (list, dict)):
            return parsed
    return None


def _origin_from_url(url):
    match = re.match(r"^(https?://[^/?#\s\"']+)", str(url or "").strip(), flags=re.IGNORECASE)
    if not match:
        return ""
    return match.group(1).rstrip("/").lower()


def _allowed_origin(origin):
    """Whether an origin is on the endpoint allowlist."""
    if not origin:
        return False
    normalized = origin.lower().rstrip("/")
    if normalized in TUZI_ENDPOINT_ORIGIN_ALLOWLIST:
        return True
    # Allow any subdomain of the known TuZi hosts (the upstream status
    # payload occasionally lists regional variants).
    for allowed in TUZI_ENDPOINT_ORIGIN_ALLOWLIST:
        host = allowed.split("://", 1)[1]
        if normalized.endswith("." + host):
            return True
    return False


def load_tuzi_api_endpoint_sources():
    """Load the TuZi endpoint list.

    Reads ``GET https://api.tu-zi.com/api/status`` (no authentication) and
    extracts ``data.api_address_list``. The field may arrive as a JSON-ish
    string, which :func:`normalize_json_like_string` repairs.

    Returns ``(endpoints, source)`` where ``source`` is ``"remote"`` or
    ``"fallback"``.
    """
    if httpx is None:
        return [dict(item) for item in TUZI_API_FALLBACK_ENDPOINTS], "fallback"

    try:
        with image_http.build_client(
                timeout=SPEED_TEST_TIMEOUT,
                base_url=TUZI_STATUS_URL) as client:
            response = client.get(TUZI_STATUS_URL, headers={"Accept": "application/json"})
        if response.status_code >= 400:
            raise ValueError(f"status {response.status_code}")
        payload = response.json()
    except Exception:
        return [dict(item) for item in TUZI_API_FALLBACK_ENDPOINTS], "fallback"

    data = payload.get("data") if isinstance(payload, dict) else None
    if not isinstance(data, dict):
        return [dict(item) for item in TUZI_API_FALLBACK_ENDPOINTS], "fallback"

    raw_list = data.get("api_address_list")
    parsed = normalize_json_like_string(raw_list)
    if parsed is None:
        return [dict(item) for item in TUZI_API_FALLBACK_ENDPOINTS], "fallback"

    if isinstance(parsed, dict):
        candidates = []
        for key, value in parsed.items():
            if isinstance(value, str):
                candidates.append((key, value))
            elif isinstance(value, dict):
                candidates.append((value.get("name") or key, value.get("url") or value.get("origin") or ""))
    elif isinstance(parsed, list):
        candidates = []
        for item in parsed:
            if isinstance(item, str):
                candidates.append((item, item))
            elif isinstance(item, dict):
                candidates.append((
                    item.get("name") or item.get("id") or "",
                    item.get("url") or item.get("origin") or item.get("address") or "",
                ))
    else:
        candidates = []

    endpoints = []
    seen = set()
    fallback_by_origin = {
        item["origin"]: item for item in TUZI_API_FALLBACK_ENDPOINTS
    }
    for name, url in candidates:
        origin = _origin_from_url(url)
        if not _allowed_origin(origin):
            continue
        if origin in seen:
            continue
        seen.add(origin)
        fallback = fallback_by_origin.get(origin) or {}
        endpoints.append({
            "id": fallback.get("id") or origin.replace("https://", "").replace("/", "-"),
            "name": str(name).strip() or fallback.get("name") or origin.replace("https://", ""),
            "origin": origin,
            "description": fallback.get("description") or "上游状态接口公布",
        })

    if not endpoints:
        return [dict(item) for item in TUZI_API_FALLBACK_ENDPOINTS], "fallback"
    return endpoints, "remote"


def speed_test_endpoint(origin, timeout=SPEED_TEST_TIMEOUT):
    """Measure the latency of a single endpoint.

    A plain ``GET {origin}`` without authentication. Returns a dict with
    ``ok`` / ``latency`` / ``state`` where ``state`` is ``fast``, ``slow``
    or ``failed``.
    """
    if httpx is None:
        return {"ok": False, "latency": None, "state": "failed", "error": "缺少 httpx 依赖"}

    started = time.time()
    try:
        # The speed test goes through the proxy policy too — a machine
        # that reaches the site through the proxy would otherwise report
        # every endpoint as failed.
        with image_http.build_client(timeout=timeout, base_url=origin) as client:
            client.get(origin)
    except Exception as exc:
        return {"ok": False, "latency": None, "state": "failed", "error": str(exc)}

    latency = int((time.time() - started) * 1000)
    if latency < LATENCY_FAST_MS:
        state = "fast"
    elif latency < LATENCY_SLOW_MS:
        state = "slow"
    else:
        state = "slow"
    return {"ok": True, "latency": latency, "state": state, "error": ""}


def speed_test_endpoints(endpoints, timeout=SPEED_TEST_TIMEOUT):
    """Speed-test every endpoint in the list.

    The probes run concurrently. Testing them one after another meant the
    request took as long as the sum of every timeout — a single unreachable
    endpoint stalled the whole run for ``SPEED_TEST_TIMEOUT`` seconds, and
    the browser sat there with no feedback that long. In parallel the run
    costs about one timeout in total.
    """
    endpoints = list(endpoints or [])
    if not endpoints:
        return []

    def probe(endpoint):
        outcome = speed_test_endpoint(endpoint.get("origin"), timeout=timeout)
        return {
            "id": endpoint.get("id"),
            "name": endpoint.get("name"),
            "origin": endpoint.get("origin"),
            "description": endpoint.get("description"),
            "latency": outcome.get("latency"),
            "state": outcome.get("state"),
            "ok": outcome.get("ok"),
            "error": outcome.get("error", ""),
        }

    # `ThreadPoolExecutor` keeps the result order stable (same as the
    # sequential implementation) while running the probes side by side.
    with ThreadPoolExecutor(max_workers=min(len(endpoints), 8)) as pool:
        return list(pool.map(probe, endpoints))


def select_best_endpoint(endpoints, latencies=None):
    """Pick the endpoint that should be used automatically.

    The lowest measured latency wins. When nothing has been measured the
    first entry of the list is used; when the list is empty the primary
    TuZi site is returned.
    """
    entries = list(endpoints or [])
    if not entries:
        return dict(TUZI_API_FALLBACK_ENDPOINTS[0])

    latencies = latencies or {}
    best = None
    best_latency = None
    for endpoint in entries:
        origin = endpoint.get("origin")
        measurement = latencies.get(origin) or latencies.get(endpoint.get("id"))
        if not measurement:
            continue
        latency = measurement.get("latency") if isinstance(measurement, dict) else measurement
        if latency is None:
            continue
        if best_latency is None or latency < best_latency:
            best = endpoint
            best_latency = latency
    if best is not None:
        return best
    return entries[0]


# ── Account / token management ─────────────────────────────────────────

TUZI_SYSTEM_TOKEN_KEY = "tuzi_system_token"
TUZI_SYSTEM_USER_ID_KEY = "tuzi_system_user_id"

# The TuZi groups that Magpie seeds on first run.
TUZI_DEFAULT_GROUPS = [
    {"group": "default", "displayName": "default 分组"},
    {"group": "原价分组", "displayName": "原价分组"},
    {"group": "gemini-mix", "displayName": "gemini-mix 分组"},
    {"group": "codex", "displayName": "codex 分组"},
    {"group": "Business", "displayName": "Business 分组"},
]


def token_fingerprint(api_key):
    """A stable, non-reversible fingerprint for an API key.

    The plaintext key is stripped of its ``sk-`` prefix and hashed, so two
    providers that use the same key can be detected as duplicates without
    ever storing or comparing the secret itself.
    """
    key = (api_key or "").strip()
    if key.lower().startswith("sk-"):
        key = key[3:]
    if not key:
        return ""
    return hashlib.sha256(key.encode("utf-8")).hexdigest()


def _session_headers(db):
    """Headers for the TuZi session API (system token + user id)."""
    headers = {"Accept": "application/json"}
    token = ""
    user_id = ""
    if db is not None:
        token = db.get_setting(TUZI_SYSTEM_TOKEN_KEY, "") or ""
        user_id = db.get_setting(TUZI_SYSTEM_USER_ID_KEY, "") or ""
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if user_id:
        headers["New-Api-User"] = str(user_id)
    return headers, token, user_id


def _request(method, url, db=None, json_body=None, timeout=12.0, headers=None):
    """Perform an HTTP request against the TuZi API.

    Returns ``(ok, payload_or_error)``.
    """
    if httpx is None:
        return False, "缺少 httpx 依赖"
    request_headers = headers
    if request_headers is None:
        request_headers, _, _ = _session_headers(db)
    try:
        # The account API (balance, orders, token) reaches the same
        # upstream as the model calls, so it follows the same proxy
        # policy — a machine behind a proxy would otherwise fail here
        # while the rest of the app worked.
        with image_http.build_client(
                timeout=timeout,
                global_mode=image_http.global_proxy_mode(db),
                base_url=url) as client:
            response = client.request(method, url, headers=request_headers, json=json_body)
    except Exception as exc:
        return False, f"请求失败：{exc}"

    if response.status_code == 404:
        return False, "接口不存在"
    if response.status_code >= 400:
        return False, f"上游返回 {response.status_code}"
    try:
        return True, response.json()
    except ValueError:
        return False, "上游返回的不是合法 JSON"


def _tuzi_origin(provider_or_url):
    """The TuZi origin to talk to — the provider's base URL when given."""
    if isinstance(provider_or_url, dict):
        base_url = provider_or_url.get("baseUrl") or ""
    else:
        base_url = provider_or_url or ""
    origin = _origin_from_url(base_url)
    return origin or "https://api.tu-zi.com"


def fetch_account_info(db, provider=None):
    """Fetch the TuZi account profile.

    Calls ``GET /api/user/self`` and ``GET /api/status``. Both are
    optional — a deployment without a session token returns a friendly
    error instead of raising.
    """
    origin = _tuzi_origin(provider)
    headers, token, user_id = _session_headers(db)

    if not token:
        return {
            "ok": False,
            "error": "尚未配置 TuZi 系统令牌",
            "user": None,
            "metrics": {},
        }

    ok, payload = _request("GET", f"{origin}/api/user/self", headers=headers)
    user = None
    if ok and isinstance(payload, dict):
        data = payload.get("data")
        user = data if isinstance(data, dict) else payload

    metrics = {}
    if isinstance(user, dict):
        metrics = {
            "quota": user.get("quota"),
            "usedQuota": user.get("used_quota") or user.get("usedQuota"),
            "requestCount": user.get("request_count") or user.get("requestCount"),
        }

    status_ok, status_payload = _request("GET", f"{origin}/api/status", headers=headers)
    system = {}
    if status_ok and isinstance(status_payload, dict):
        data = status_payload.get("data")
        if isinstance(data, dict):
            system = {
                "version": data.get("version"),
                "quotaPerUnit": data.get("quota_per_unit"),
            }

    return {
        "ok": True,
        "error": "",
        "user": user,
        "userId": user_id,
        "metrics": metrics,
        "system": system,
    }


def fetch_account_groups(db, provider=None):
    """Fetch the TuZi account groups.

    ``GET /api/opentu/provider-groups``. Returns the raw group list; an
    empty list means the deployment does not implement the endpoint.
    """
    origin = _tuzi_origin(provider)
    headers, _, _ = _session_headers(db)
    ok, payload = _request("GET", f"{origin}/api/opentu/provider-groups", headers=headers)
    if not ok:
        return {"ok": False, "error": payload if isinstance(payload, str) else "获取分组失败", "groups": []}

    groups = []
    data = payload.get("data") if isinstance(payload, dict) else payload
    if isinstance(data, list):
        for entry in data:
            if isinstance(entry, str):
                groups.append({"group": entry, "displayName": entry})
            elif isinstance(entry, dict):
                group = entry.get("group") or entry.get("name") or entry.get("id")
                if not group:
                    continue
                groups.append({
                    "group": group,
                    "displayName": entry.get("display_name") or entry.get("displayName") or group,
                    "ratio": entry.get("ratio"),
                    "description": entry.get("description") or "",
                })
    return {"ok": True, "error": "", "groups": groups}


def fetch_account_tokens(db, provider=None):
    """Fetch the TuZi token list.

    ``GET /api/opentu/tokens``. Each token carries its availability
    badges (expired / disabled / quota exhausted / group unavailable /
    model unavailable).
    """
    origin = _tuzi_origin(provider)
    headers, _, _ = _session_headers(db)
    ok, payload = _request("GET", f"{origin}/api/opentu/tokens", headers=headers)
    if not ok:
        return {"ok": False, "error": payload if isinstance(payload, str) else "获取令牌失败", "tokens": []}

    tokens = []
    data = payload.get("data") if isinstance(payload, dict) else payload
    if isinstance(data, list):
        for entry in data:
            if not isinstance(entry, dict):
                continue
            token_id = entry.get("id") or entry.get("token_id")
            if token_id is None:
                continue
            tokens.append({
                "id": str(token_id),
                "name": entry.get("name") or f"令牌 {token_id}",
                "key": entry.get("key") or entry.get("token") or "",
                "status": entry.get("status"),
                "expired": bool(entry.get("expired")),
                "disabled": bool(entry.get("disabled")),
                "quotaExhausted": bool(entry.get("quota_exhausted") or entry.get("quotaExhausted")),
                "groupUnavailable": bool(entry.get("group_unavailable") or entry.get("groupUnavailable")),
                "modelUnavailable": bool(entry.get("model_unavailable") or entry.get("modelUnavailable")),
                "group": entry.get("group") or "",
                "unlimitedQuota": bool(entry.get("unlimited_quota")),
                "remainQuota": entry.get("remain_quota") or entry.get("remainQuota"),
                "usedQuota": entry.get("used_quota") or entry.get("usedQuota"),
                "fingerprint": token_fingerprint(entry.get("key") or entry.get("token") or ""),
            })
    return {"ok": True, "error": "", "tokens": tokens}


def create_account_token(db, provider=None, name="OpenTu 日常使用", groups=None):
    """Create a new TuZi token for the given groups.

    ``POST /api/opentu/tokens``. When the deployment does not implement
    the endpoint the caller falls back to "add a TuZi group" instead.
    """
    origin = _tuzi_origin(provider)
    headers, _, _ = _session_headers(db)
    body = {"name": name, "group": groups or []}
    ok, payload = _request("POST", f"{origin}/api/opentu/tokens", db=db, json_body=body, headers=headers)
    if not ok:
        return {"ok": False, "error": payload if isinstance(payload, str) else "创建令牌失败", "token": None}
    data = payload.get("data") if isinstance(payload, dict) else payload
    if not isinstance(data, dict):
        data = {"token": data}
    token = {
        "id": str(data.get("id") or data.get("token_id") or ""),
        "name": data.get("name") or name,
        "key": data.get("key") or data.get("token") or "",
        "group": data.get("group") or (groups[0] if groups else ""),
        "fingerprint": token_fingerprint(data.get("key") or data.get("token") or ""),
    }
    return {"ok": True, "error": "", "token": token}


def ensure_provider_for_group(db, group, display_name=None, provider=None):
    """Create (or reuse) the provider profile that backs a TuZi group.

    The profile id is ``tuzi-managed-<group>`` and its pricing group is
    the TuZi group key, so the pricing service resolves the right
    multiplier for it.
    """
    provider_id = f"tuzi-managed-{group}"
    existing = db.get_provider(provider_id) if db is not None else None
    origin = _tuzi_origin(provider)
    base_url = f"{origin}/v1"

    if existing:
        return existing

    from . import api_config  # local import to avoid a circular dependency
    try:
        profile = api_config.create_provider_profile(
            provider_id=provider_id,
            index=0,
            name=display_name or f"{group} 分组",
        )
    except ImportError:  # pragma: no cover - loose-script import
        import api_config
        profile = api_config.create_provider_profile(
            provider_id=provider_id,
            index=0,
            name=display_name or f"{group} 分组",
        )

    profile["baseUrl"] = base_url
    profile["pricingGroup"] = group
    profile["imageApiCompatibility"] = "tuzi-gpt-image"
    profile["providerGroup"] = group
    profile["models"] = []
    return db.upsert_provider(profile)


def verify_provider(db, provider_id, api_key=None):
    """Verify that a provider's credentials work.

    ``POST /api/opentu/providers/verify``.
    """
    origin = _tuzi_origin({"baseUrl": "https://api.tu-zi.com/v1"})
    headers, _, _ = _session_headers(db)
    body = {"providerId": provider_id}
    if api_key:
        body["apiKey"] = api_key
    ok, payload = _request("POST", f"{origin}/api/opentu/providers/verify", db=db, json_body=body, headers=headers)
    if not ok:
        return {"ok": False, "error": payload if isinstance(payload, str) else "校验失败"}
    return {"ok": True, "error": "", "result": payload}
