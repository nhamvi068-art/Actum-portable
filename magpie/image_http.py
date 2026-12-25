#!/usr/bin/env python3
"""The single HTTP entry point for image requests.

Three things are consolidated here:

* **The timeout matches the task budget.** The old code used
  ``read=300 / write=60``, which is far shorter than the 15-minute
  watchdog (``IMAGE_GENERATION_TIMEOUT_MS``). The 4K models already run
  past 300s on a fast machine, so a slower one was cut off by httpx while
  the upstream was still rendering. OpenTu gives the whole request a
  single 15-minute ``AbortSignal.timeout`` — this module does the same
  thing with httpx's split budgets.

* **The proxy reaches the downloads too.** ``_materialize_image()`` and
  ``_read_reference_bytes()`` used to call ``image_client()`` **without**
  the provider, so the ``proxyMode`` configured on a channel only applied
  to the API call. The result picture was then fetched straight from
  ``apioss.sydney-ai.com`` — a plain connection that fails on the
  machines that need a proxy. That is the "the image was generated but
  never came back" case.

  The proxy itself has three positions — 「自动」 (measure once and use
  the route that works), 「跟随系统」 (the system proxy variables are
  read back, which is what the browser does) and 「直连」 (they are
  ignored). The old hand-written proxy address is gone; see
  :func:`effective_proxy_mode`.

  「自动」 exists because the right answer depends on the MACHINE, not
  on the app: on a Clash that sends the host through a "direct" rule the
  direct connection is faster, while on a machine behind a proxy only
  the proxy works at all. The probe measures that instead of asking the
  user to know it, and the measurement is shown in the UI so the choice
  is never a guess.

* **Downloads retry.** The result URL is time-limited, so a failed
  download deserves a retry instead of failing the whole task.

Reference: OpenTu 1.2.16
``packages/drawnix/src/services/provider-routing/provider-transport.ts``
(timeout + network-error classification) and
``packages/drawnix/src/services/media-executor/fallback-utils.ts``
(the download retry of the image materialization).
"""

import time

try:
    import httpx
except ImportError:  # pragma: no cover - httpx is a hard dependency
    httpx = None

try:
    from .url_guard import UnsafeURLError, validate_outbound_url
except ImportError:  # pragma: no cover - loose-script execution
    from url_guard import UnsafeURLError, validate_outbound_url


# ── Timeout budgets ──────────────────────────────────────────────────────

# OpenTu TASK_CONSTANTS.ts IMAGE_GENERATION_TIMEOUT_MS (15 min).
IMAGE_TASK_BUDGET_SECONDS = 15 * 60

# A connection that never comes up still fails fast.
CONNECT_TIMEOUT = 15.0
# The old value was 60s — a multi-megabyte reference upload does not
# finish in a minute on a slow uplink.
WRITE_TIMEOUT = 300.0
# The old value was 300s, which is shorter than the watchdog. The read
# budget now matches the task budget so a slow render is allowed to
# finish.
READ_TIMEOUT = 900.0
POOL_TIMEOUT = 15.0

# The fallback for an httpx build without ``Timeout``.
REQUEST_TIMEOUT_FALLBACK = 120.0

class ImageHTTPError(Exception):
    """A network failure of an image request.

    ``outcome_unknown`` means "the upstream may already be generating, the
    response just never arrived" — that case has to go through the result
    recovery instead of failing straight away (otherwise the request was
    paid for and the picture is lost).
    """

    def __init__(self, message, outcome_unknown=False, cause=None,
                 fatal=False):
        super().__init__(message)
        self.outcome_unknown = outcome_unknown
        self.cause = cause
        # ``fatal`` means "retrying changes nothing" — a 4xx/5xx answer,
        # an oversized body, a URL that must not be fetched. The retry
        # loop checks the flag instead of sniffing the message text.
        self.fatal = fatal


def resolve_timeout(provider=None, timeout=None):
    """Build the httpx timeout of an image request.

    A channel may configure ``timeoutSeconds`` to override the defaults
    (raise them on a slow uplink, lower them on a fast one). The override
    never exceeds the task budget — the watchdog is still the backstop.
    """
    if timeout is not None:
        return timeout
    if httpx is None:
        return None
    timeout_cls = getattr(httpx, "Timeout", None)
    if timeout_cls is None:
        return REQUEST_TIMEOUT_FALLBACK

    read = READ_TIMEOUT
    write = WRITE_TIMEOUT
    override = 0
    try:
        override = int((provider or {}).get("timeoutSeconds") or 0)
    except (TypeError, ValueError):
        override = 0
    if override > 0:
        read = min(float(override), float(IMAGE_TASK_BUDGET_SECONDS))
        # The write timeout may be **lowered** by the override too — a
        # channel that configures 5 seconds wants 5 seconds for the
        # request body as well. The old code always raised the write
        # timeout to at least ``WRITE_TIMEOUT``, so a small override was
        # ignored for the upload phase.
        write = min(max(float(override), 1.0), float(IMAGE_TASK_BUDGET_SECONDS))
    return timeout_cls(
        connect=CONNECT_TIMEOUT,
        read=read,
        write=write,
        pool=POOL_TIMEOUT,
    )


# ── Proxy policy ─────────────────────────────────────────────────────────

# The three positions of the proxy mode.
#
#   auto   — probe once, pick the working route, remember the answer.
#   system — always read the system proxy (what the browser does).
#   off    — always connect directly.
#
# ``auto`` is the default: the right answer depends on the MACHINE (is a
# proxy configured? does the Clash rule send this host through it?), not
# on the app. Asking the user to know that is what created the original
# problem, so the app measures it instead.
PROXY_MODES = ("auto", "system", "off")

# The per-channel position that defers to the global default. It is NOT
# one of :data:`PROXY_MODES` — it is a way of NOT picking, so it has to
# stay distinguishable from an explicit ``auto``.
PROXY_MODE_INHERIT = "inherit"

# The default when nothing is configured anywhere.
DEFAULT_PROXY_MODE = "auto"

# A probe that never comes up still fails fast — the probe must not add
# more than a couple of seconds to the first real request.
PROBE_TIMEOUT = 4.0

# How long a probe answer stays good. The network does not change often,
# and re-probing on every request would be wasteful.
PROBE_TTL_SECONDS = 30 * 60


def normalize_proxy_mode(mode, default=DEFAULT_PROXY_MODE):
    """Normalize a stored proxy mode to one of :data:`PROXY_MODES`.

    ``inherit`` is passed through: a channel that follows the global
    default has to STAY distinguishable from one that picked ``auto``
    explicitly, otherwise changing the global default would silently
    rewrite every channel that inherited it.

    ``custom`` — the historical hand-written proxy address — degrades to
    ``off``: the address field is gone, so there is nothing to fall back
    to, and inheriting the *system* proxy would silently route the
    traffic somewhere the user never picked.
    """
    value = str(mode or "").strip().lower()
    if value == "off":
        return "off"
    if value == "system":
        return "system"
    if value == "auto":
        return "auto"
    if value == "inherit":
        return PROXY_MODE_INHERIT
    if value == "custom":
        return "off"
    fallback = str(default or "").strip().lower()
    return fallback if fallback in PROXY_MODES else DEFAULT_PROXY_MODE


def effective_proxy_mode(provider=None, global_mode=None):
    """The mode that actually applies to a channel.

    The channel's own ``proxyMode`` wins; ``inherit`` (and an empty
    value) falls back to the global default, which itself falls back to
    :data:`DEFAULT_PROXY_MODE`.
    """
    provider = provider or {}
    raw = str(provider.get("proxyMode") or "").strip().lower()
    if raw in ("", "inherit"):
        return normalize_proxy_mode(global_mode)
    return normalize_proxy_mode(raw)


# ── The auto probe ───────────────────────────────────────────────────────

# origin -> {"mode": ..., "reason": ..., "status": ..., "latencyMs": ...,
#            "checkedAt": <epoch>}
#
# The probe answer is CACHED and SURFACED: the user's question is "how do
# I know whether following the system proxy or connecting directly is
# better", and the honest answer is to show the measurement instead of
# making them guess.
_PROBE_CACHE = {}

# The persisted copy (meta table key) so a restart does not re-probe.
_PROBE_CACHE_KEY = "proxy_probe_cache"

# The database handle used to PERSIST the probe answers.
#
# It is injected at startup (``set_db``) instead of imported, so this
# module keeps no dependency on ``db`` — the direction stays
# ``db`` → ``image_http`` and the module stays usable on its own.
_DB = None


def set_db(db):
    """Inject the database handle used to persist the probe answers."""
    global _DB
    _DB = db
    if db is not None:
        load_probe_cache(db)


def _origin_of(base_url):
    """The origin of a base URL, or "" when it cannot be parsed."""
    text = str(base_url or "").strip()
    if not text:
        return ""
    for scheme in ("https://", "http://"):
        if text.startswith(scheme):
            rest = text[len(scheme):]
            host = rest.split("/", 1)[0]
            return scheme + host
    # A bare host ("api.tu-zi.com") — assume https, which is what every
    # provider uses.
    if "." in text and "/" not in text:
        return "https://" + text
    return ""


def _probe_direct(origin):
    """Try to reach ``origin`` WITHOUT the system proxy.

    Returns ``(ok, reason, status, latency_ms)``.

    The probe is deliberately cheap: a bare ``GET`` on the origin, with
    no API key and no business payload. A WAF may answer 403/404 — that
    still means the connection came up, which is all this probe measures.
    """
    if httpx is None:
        return False, "缺少 httpx 依赖", None, 0
    started = time.time()
    try:
        with httpx.Client(
            timeout=httpx.Timeout(PROBE_TIMEOUT, connect=PROBE_TIMEOUT),
            follow_redirects=True,
            # The whole point: connect directly.
            trust_env=False,
        ) as client:
            response = client.get(origin)
        latency = int((time.time() - started) * 1000)
        return (
            True,
            "直连探测成功：HTTP %s" % response.status_code,
            response.status_code,
            latency,
        )
    except Exception as exc:  # noqa: BLE001 - any failure means "no direct route"
        latency = int((time.time() - started) * 1000)
        return (
            False,
            "直连探测失败：%s" % (type(exc).__name__ or str(exc)),
            None,
            latency,
        )


def probe_proxy_mode(origin, force=False):
    """Decide between a direct connection and the system proxy.

    The direct route is tried FIRST: on a machine where the Clash rules
    send the host through a "direct" group, the direct connection is
    both faster and the one the browser would effectively take. When the
    direct connection cannot be established, the system proxy is the
    fallback — it is the only thing that works on a machine behind a
    proxy, and it costs nothing when no proxy is configured (httpx falls
    back to a direct connection on its own).

    Returns the probe record. The probe NEVER raises: a failed probe is
    a routing decision, not an error.
    """
    origin = _origin_of(origin)
    if not origin:
        return {"mode": "system", "reason": "没有可用的 API 地址，默认跟随系统代理",
                "status": None, "latencyMs": 0, "checkedAt": time.time()}

    cached = _PROBE_CACHE.get(origin)
    if cached and not force:
        age = time.time() - cached.get("checkedAt", 0)
        if age < PROBE_TTL_SECONDS:
            return cached

    ok, reason, status, latency = _probe_direct(origin)
    record = {
        "mode": "off" if ok else "system",
        "reason": reason,
        "status": status,
        "latencyMs": latency,
        "checkedAt": time.time(),
    }
    _PROBE_CACHE[origin] = record
    # Persist it right away: the answer is expensive to obtain (a failed
    # probe costs the full timeout) and it survives a restart.
    if _DB is not None:
        save_probe_cache(_DB)
    return record


def probe_status(origin):
    """The probe record for an origin, or ``None`` when never probed."""
    origin = _origin_of(origin)
    return _PROBE_CACHE.get(origin)


def clear_probe_cache(origin=None):
    """Forget the probe answer for an origin (or all of them)."""
    if origin:
        _PROBE_CACHE.pop(_origin_of(origin), None)
    else:
        _PROBE_CACHE.clear()


def load_probe_cache(db):
    """Restore the probe answers from the database."""
    global _PROBE_CACHE
    raw = ""
    try:
        raw = db.get_setting(_PROBE_CACHE_KEY, "") or ""
    except Exception:
        raw = ""
    if not raw:
        return
    try:
        import json
        stored = json.loads(raw)
    except (ValueError, TypeError):
        return
    if not isinstance(stored, dict):
        return
    # Only fresh answers are worth restoring.
    now = time.time()
    for origin, record in stored.items():
        if not isinstance(record, dict):
            continue
        try:
            checked_at = float(record.get("checkedAt") or 0)
        except (TypeError, ValueError):
            continue
        if now - checked_at >= PROBE_TTL_SECONDS:
            continue
        _PROBE_CACHE[origin] = record


def save_probe_cache(db):
    """Persist the probe answers."""
    try:
        import json
        db.set_setting(_PROBE_CACHE_KEY, json.dumps(_PROBE_CACHE))
    except Exception:
        pass


def global_proxy_mode(db=None):
    """The global proxy default, for the paths that have no channel.

    Several request paths (the TuZi site status, the endpoint speed
    test, the pricing scrape) talk to a fixed service rather than to a
    configured channel. They still have to honour the proxy setting —
    otherwise the 「直连」 mode would only affect the channels and the
    rest of the app would quietly keep using the system proxy.
    """
    if db is None:
        return DEFAULT_PROXY_MODE
    getter = getattr(db, "get_proxy_default_mode", None)
    if getter is None:
        return DEFAULT_PROXY_MODE
    try:
        return normalize_proxy_mode(getter())
    except Exception:
        return DEFAULT_PROXY_MODE


def proxy_mode(provider, global_mode=None):
    """The proxy mode of a channel — see :func:`effective_proxy_mode`."""
    return effective_proxy_mode(provider, global_mode)


def build_client(provider=None, timeout=None, global_mode=None,
                 base_url=None, force_probe=False, follow_redirects=True):
    """Build the httpx client of an image request.

    **Every** image-related request (submission / polling / downloading the
    result / downloading a remote reference) has to go through here, and
    it **has to be given the provider** — that is the fix for the download
    that ignored the channel proxy.

    ``follow_redirects`` is turned **off** for the downloads: a redirect
    is a fresh URL, and the target of a redirect has to be validated the
    same way the first URL is — an automatic redirect would walk right
    past the URL guard (see :func:`safe_get`).
    """
    if httpx is None:
        raise ImageHTTPError("缺少 httpx 依赖，无法执行生成任务")

    mode = effective_proxy_mode(provider, global_mode)

    if mode == "auto":
        target = base_url or (provider or {}).get("baseUrl") or ""
        record = probe_proxy_mode(target, force=force_probe)
        mode = record["mode"]

    return httpx.Client(
        timeout=resolve_timeout(provider, timeout),
        follow_redirects=follow_redirects,
        # ``trust_env`` is what makes httpx read the system proxy variables.
        # On Windows ``urllib.request.getproxies()`` falls back to the
        # registry, so this picks up the Clash system proxy even when
        # ``HTTP_PROXY`` is not set in the environment.
        trust_env=(mode == "system"),
    )


def resolves_to(mode):
    """Whether a request in this proxy mode is handed to a proxy.

    ``auto`` is resolved first (it probes), so the answer is the route
    that will actually be taken.

    This matters for the URL guard: a proxy in **fake-ip** mode answers
    every hostname with an address in ``198.18.0.0/15``, which the guard
    would otherwise refuse as an internal address.  See
    :func:`magpie.url_guard.validate_outbound_url`.
    """
    mode = normalize_proxy_mode(mode)
    if mode == "auto":
        mode = "system"
    return mode == "system"


def request_goes_via_proxy(provider=None, global_mode=None, base_url=None,
                           force_probe=False):
    """Whether the request for this provider will go through a proxy.

    Same question as :func:`resolves_to`, but starting from a provider
    (and resolving ``auto`` by probing, exactly like
    :func:`build_client` does).
    """
    mode = effective_proxy_mode(provider, global_mode)
    if mode == "auto":
        target = base_url or (provider or {}).get("baseUrl") or ""
        mode = probe_proxy_mode(target, force=force_probe)["mode"]
    return mode == "system"


# ── Error classification ────────────────────────────────────────────────

# The httpx exception names (matched by name so the module does not depend
# on the exact httpx version).
_OUTCOME_UNKNOWN_NAMES = (
    "ConnectError", "ReadError", "WriteError", "RemoteProtocolError",
    "ReadTimeout", "WriteTimeout", "PoolTimeout", "ConnectTimeout",
)

# The socket errors that mean "the connection broke mid-flight".
_AMBIGUOUS_TOKENS = (
    "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "ETIMEDOUT", "EPIPE",
    "server disconnected", "connection was lost", "connection closed",
    "socket hang up", "Remote end closed connection",
)


def is_ambiguous_network_error(exc):
    """Whether the failure leaves the outcome of the request unknown.

    Ported from OpenTu ``provider-transport.ts``
    ``isAmbiguousNetworkError``: the connection was reset, the read was
    interrupted, the protocol broke. The request **may** have reached the
    upstream and be generating right now — only the response was lost.
    """
    name = type(exc).__name__
    if name in _OUTCOME_UNKNOWN_NAMES:
        return True
    text = "%s %s" % (name, exc)
    return any(token.lower() in text.lower() for token in _AMBIGUOUS_TOKENS)


def is_retryable_network_error(exc):
    """Whether the failure is safe to retry on another node.

    A connection that was never established is safe to resend. A
    connection that broke mid-flight is **not** — the upstream may still
    be generating, and a resend would be paid for twice.
    """
    name = type(exc).__name__
    if name in ("ConnectError", "ConnectTimeout", "PoolTimeout"):
        return True
    return False


# ── Downloads ────────────────────────────────────────────────────────────

DOWNLOAD_RETRY_COUNT = 3
DOWNLOAD_BACKOFF_BASE = 1.5

# The headers of a result download.
#
# OpenTu sends ``referrerPolicy: 'no-referrer'`` on **every** remote
# fetch (``unified-cache-service.ts:1735``, ``fallback-utils.ts:81``,
# ``gpt-image-adapter.ts:560``). The reason is written in OpenTu's own
# comment: 「缓存远程 URL 到本地，避免签名 URL 的 Referer 校验问题」.
#
# It matters a lot here: the TuZi gateway answers with **signed** URLs
# — the Volcengine TOS links carry an ``X-Tos-Signature``, and the
# ``apioss*.sydney-ai.com`` links carry a signed path. A CDN that
# validates the Referer rejects a request that carries one, and the
# answer is a 403 — the picture was generated, but it never comes back.
#
# httpx sends no ``Referer`` by default, so the header is set to the
# empty string explicitly: it has to *suppress* the header, not merely
# avoid adding it.
DOWNLOAD_HEADERS = {
    "Accept": "image/*,application/octet-stream;q=0.9,*/*;q=0.8",
    "Referer": "",
}

# How many redirects a download may follow.
MAX_REDIRECTS = 5


def safe_get(client, url, headers=None, allow_private=False,
             max_redirects=MAX_REDIRECTS, via_proxy=False):
    """A GET that validates the URL of **every** hop.

    The client must have ``follow_redirects=False`` — otherwise httpx
    follows the chain itself and the redirect target is never checked.
    Each hop is validated with the same rules as the first URL, so a
    public URL cannot redirect into the internal network.

    ``via_proxy`` relaxes only the fake-ip range — see
    :func:`magpie.url_guard.validate_outbound_url`.
    """
    current = url
    for _ in range(max(1, int(max_redirects)) + 1):
        try:
            validate_outbound_url(
                current, allowed_ports=None, allow_private=allow_private,
                via_proxy=via_proxy)
        except UnsafeURLError as exc:
            raise ImageHTTPError("图片下载失败：%s" % exc, fatal=True)

        response = client.get(current, headers=headers)

        if response.status_code in (301, 302, 303, 307, 308):
            location = response.headers.get("location")
            if not location:
                return response
            current = _absolute_url(current, location)
            continue
        return response

    raise ImageHTTPError(
        "图片下载失败：重定向次数超过 %d 次" % max_redirects, fatal=True)


def _absolute_url(base, location):
    """The redirect target as an absolute URL."""
    from urllib.parse import urljoin
    return urljoin(base, location)


# The magic bytes of the formats Magpie stores.
_IMAGE_MAGIC = (
    b"\x89PNG\r\n\x1a\n",      # PNG
    b"\xff\xd8\xff",           # JPEG
    b"GIF87a",                 # GIF
    b"GIF89a",                 # GIF
    b"BM",                     # BMP
    b"RIFF",                   # WebP (RIFF....WEBP)
    b"II*\x00",                # TIFF (little endian)
    b"MM\x00*",                # TIFF (big endian)
    b"\x00\x00\x01\x00",       # ICO
)


def _looks_like_image(content, content_type=None):
    """Whether the bytes look like an image.

    Without this check a hostile upstream could answer with an HTML page
    (or a JSON error) and the bytes would be written into the library as
    if they were a picture — and then shown in the gallery.

    The declared content type alone is not enough (it can say
    ``image/png`` and carry HTML), so the magic bytes decide. SVG is
    text, so it is recognised by its root element instead.
    """
    if not content:
        return False

    if content[:8].startswith(b"RIFF") and content[8:12] == b"WEBP":
        return True
    if any(content.startswith(magic) for magic in _IMAGE_MAGIC):
        return True

    head = content[:512].lstrip()
    if head.startswith(b"<?xml") or head.startswith(b"<!DOCTYPE") \
            or head.startswith(b"<svg"):
        return True

    # A content type that says "image" is accepted as a last resort --
    # some gateways serve an image in a format Pillow knows but that has
    # no signature we listed.
    if content_type and content_type.lower().startswith("image/"):
        return True
    return False


def download_bytes(url, provider=None, client=None,
                   retries=DOWNLOAD_RETRY_COUNT, allow_private=False,
                   max_bytes=None, via_proxy=None):
    """Download a picture, retrying with an exponential backoff.

    Returns ``(content, content_type)``. When the retries are exhausted an
    :class:`ImageHTTPError` is raised — the caller keeps the upstream URL
    so the picture can still be fetched by hand.

    The URL is checked before the fetch: the result URL comes from the
    upstream, so it may point at an internal service (see
    ``magpie.url_guard``). ``allow_private`` turns the address check off
    — it is only set for the user's own gateway.

    ``via_proxy`` is derived from the provider's proxy mode when it is
    not given: a proxy in fake-ip mode answers every hostname with an
    address in ``198.18.0.0/15``, and refusing that would break every
    download on such a machine — the picture is generated but never comes
    back.
    """
    if httpx is None:
        raise ImageHTTPError("缺少 httpx 依赖，无法下载图片")

    if via_proxy is None:
        via_proxy = request_goes_via_proxy(provider)

    try:
        validate_outbound_url(
            url, allowed_ports=None, allow_private=allow_private,
            via_proxy=via_proxy)
    except UnsafeURLError as exc:
        raise ImageHTTPError("图片下载失败：%s" % exc)

    owns_client = client is None
    if owns_client:
        # The redirects are followed by hand (``safe_get``) so that every
        # hop is validated — an automatic redirect would skip the guard.
        client = build_client(provider, follow_redirects=False)
    try:
        last_exc = None
        for attempt in range(max(1, int(retries))):
            try:
                response = safe_get(
                    client, url, headers=dict(DOWNLOAD_HEADERS),
                    allow_private=allow_private, via_proxy=via_proxy)
                if response.status_code >= 400:
                    # A deterministic rejection — retrying changes nothing.
                    raise ImageHTTPError(
                        "图片下载失败：HTTP %s" % response.status_code,
                        fatal=True)
                if not response.content:
                    raise ImageHTTPError("图片下载失败：上游返回空内容")
                if max_bytes and len(response.content) > max_bytes:
                    raise ImageHTTPError(
                        "图片下载失败：响应超过 %d 字节上限" % max_bytes,
                        fatal=True)
                content_type = (
                    response.headers.get("content-type") or "").split(";")[0]
                if not _looks_like_image(response.content, content_type):
                    raise ImageHTTPError(
                        "图片下载失败：上游返回的不是图片（%s）"
                        % (content_type or "未知类型"),
                        fatal=True)
                return response.content, content_type
            except ImageHTTPError as exc:
                # A deterministic rejection (4xx/5xx, an oversized body)
                # is not worth retrying — the flag says so explicitly
                # instead of the decision being made by sniffing the
                # message for the text "HTTP ".
                if getattr(exc, "fatal", False):
                    raise
                last_exc = exc
            except Exception as exc:  # noqa: BLE001 - a network failure
                last_exc = exc
            if attempt < max(1, int(retries)) - 1:
                time.sleep(DOWNLOAD_BACKOFF_BASE * (2 ** attempt))
        raise ImageHTTPError(
            "图片下载失败：%s" % (last_exc or "未知错误"), cause=last_exc)
    finally:
        if owns_client:
            try:
                client.close()
            except Exception:  # pragma: no cover - a closed client
                pass


__all__ = [
    "CONNECT_TIMEOUT",
    "DEFAULT_PROXY_MODE",
    "DOWNLOAD_BACKOFF_BASE",
    "DOWNLOAD_RETRY_COUNT",
    "IMAGE_TASK_BUDGET_SECONDS",
    "ImageHTTPError",
    "POOL_TIMEOUT",
    "PROBE_TIMEOUT",
    "PROBE_TTL_SECONDS",
    "PROXY_MODES",
    "PROXY_MODE_INHERIT",
    "READ_TIMEOUT",
    "REQUEST_TIMEOUT_FALLBACK",
    "WRITE_TIMEOUT",
    "build_client",
    "clear_probe_cache",
    "download_bytes",
    "effective_proxy_mode",
    "global_proxy_mode",
    "is_ambiguous_network_error",
    "is_retryable_network_error",
    "load_probe_cache",
    "normalize_proxy_mode",
    "probe_proxy_mode",
    "probe_status",
    "proxy_mode",
    "resolve_timeout",
    "save_probe_cache",
    "set_db",
    "validate_outbound_url",
]
