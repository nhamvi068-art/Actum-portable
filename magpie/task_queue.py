#!/usr/bin/env python3
"""
Magpie persistent AI task queue — ported from OpenTu 1.1.29.

OpenTu runs its queue in the browser (ServiceWorker + IndexedDB). Magpie has
no browser-side runtime, so the same state machine is re-implemented on the
server while keeping OpenTu's semantics:

  * ``TaskStatus`` — pending / processing / completed / failed / cancelled
    (OpenTu ``core.types.ts:44-58``)
  * ``TaskExecutionPhase`` — submitting / polling / downloading
    (OpenTu ``core.types.ts:80-86``)
  * ``TASK_CONSTANTS`` — concurrency 20, 15 min image timeout, 100 retained
    tasks, 5 s duplicate-submission window
    (OpenTu ``constants/TASK_CONSTANTS.ts``)

Unlike OpenTu, Magpie performs the upstream call from the server so API keys
never reach the browser and CORS does not apply. Completed images are handed
back to the gallery through ``ImageDB.import_image``.
"""

import base64
import binascii
import json
import os
import re
import tempfile
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor

try:
    import httpx
except ImportError:  # pragma: no cover - httpx is a hard dependency at runtime
    httpx = None

try:
    from .api_config import decode_channel_model
except ImportError:  # pragma: no cover - loose-script execution
    from api_config import decode_channel_model

try:
    from . import manual_http as manual_http_module
except ImportError:  # pragma: no cover - loose-script execution
    import manual_http as manual_http_module

try:
    from . import task_events
except ImportError:  # pragma: no cover - loose-script execution
    import task_events

try:
    from . import task_result
except ImportError:  # pragma: no cover - loose-script execution
    import task_result

try:
    from . import image_errors
except ImportError:  # pragma: no cover - loose-script execution
    import image_errors

try:
    from . import api_config as api_config_module
except ImportError:  # pragma: no cover - loose-script execution
    import api_config as api_config_module

try:
    from . import gemini_image_size
except ImportError:  # pragma: no cover - loose-script execution
    import gemini_image_size

try:
    from . import flux_3_image
except ImportError:  # pragma: no cover - loose-script execution
    import flux_3_image

try:
    from . import image_params
except ImportError:  # pragma: no cover - loose-script execution
    import image_params

try:
    from . import image_http
except ImportError:  # pragma: no cover - loose-script execution
    import image_http

try:
    from . import url_guard
except ImportError:  # pragma: no cover - loose-script execution
    import url_guard

try:
    from . import image_recovery
except ImportError:  # pragma: no cover - loose-script execution
    import image_recovery

try:
    from . import image_model_alias
except ImportError:  # pragma: no cover - loose-script execution
    import image_model_alias

try:
    from . import image_failover
except ImportError:  # pragma: no cover - loose-script execution
    import image_failover

try:
    from . import reference_budget
except ImportError:  # pragma: no cover - loose-script execution
    import reference_budget

try:
    from . import gpt_image_26
except ImportError:  # pragma: no cover - loose-script execution
    import gpt_image_26

try:
    from . import seedream_image
except ImportError:  # pragma: no cover - loose-script execution
    import seedream_image

try:
    from . import layers as layers_module
except ImportError:  # pragma: no cover - loose-script execution
    import layers as layers_module

try:
    from . import reference_hints
except ImportError:  # pragma: no cover - loose-script execution
    import reference_hints

try:
    from . import task_prefill
except ImportError:  # pragma: no cover - loose-script execution
    import task_prefill

try:
    from .styles import compiler as style_compiler
    from .styles import store as style_store
except ImportError:  # pragma: no cover - loose-script execution
    try:
        from styles import compiler as style_compiler  # type: ignore
        from styles import store as style_store  # type: ignore
    except Exception:  # pragma: no cover
        style_compiler = None  # type: ignore
        style_store = None  # type: ignore


# ── OpenTu core.types.ts parity ────────────────────────────────────────

TASK_STATUS_PENDING = "pending"
TASK_STATUS_PROCESSING = "processing"
TASK_STATUS_COMPLETED = "completed"
TASK_STATUS_FAILED = "failed"
TASK_STATUS_CANCELLED = "cancelled"

TASK_STATUSES = [
    TASK_STATUS_PENDING,
    TASK_STATUS_PROCESSING,
    TASK_STATUS_COMPLETED,
    TASK_STATUS_FAILED,
    TASK_STATUS_CANCELLED,
]

# OpenTu core.types.ts:506-509 TERMINAL_STATUSES
TERMINAL_STATUSES = [TASK_STATUS_COMPLETED, TASK_STATUS_FAILED, TASK_STATUS_CANCELLED]

# OpenTu core.types.ts:515-520 RETRYABLE_STATUSES
RETRYABLE_STATUSES = [TASK_STATUS_FAILED, TASK_STATUS_CANCELLED]

# OpenTu core.types.ts:523-529 ACTIVE_STATUSES
ACTIVE_STATUSES = [TASK_STATUS_PENDING, TASK_STATUS_PROCESSING]

# OpenTu core.types.ts:61-77 TaskType
# Magpie keeps the image/text subset that the gallery can import, plus
# video/audio which are surfaced as links in the queue panel.
TASK_TYPE_IMAGE = "image"
TASK_TYPE_TEXT = "text"
TASK_TYPE_VIDEO = "video"
TASK_TYPE_AUDIO = "audio"
TASK_TYPES = [TASK_TYPE_IMAGE, TASK_TYPE_TEXT, TASK_TYPE_VIDEO, TASK_TYPE_AUDIO]

# Types whose result is a file that the gallery can import directly.
IMPORTABLE_TASK_TYPES = [TASK_TYPE_IMAGE]

# OpenTu core.types.ts:80-86 TaskExecutionPhase
PHASE_SUBMITTING = "submitting"
PHASE_POLLING = "polling"
PHASE_DOWNLOADING = "downloading"

# The finer-grained phases Magpie adds. The three OpenTu phases cannot
# tell "the upstream is still rendering" apart from "the result picture
# could not be fetched" — and that difference is exactly what makes a
# slow task impossible to diagnose (the plan: 「把『卡在上游』和『卡在
# 下载』区分开」).
PHASE_UPLOADING = "uploading"
PHASE_WAITING_UPSTREAM = "waiting_upstream"
PHASE_RECOVERING = "recovering"
TASK_PHASES = [
    PHASE_SUBMITTING,
    PHASE_POLLING,
    PHASE_DOWNLOADING,
    PHASE_UPLOADING,
    PHASE_WAITING_UPSTREAM,
    PHASE_RECOVERING,
]

# The phase labels of a timeout report. The frontend shows the phase
# name, so it has to be a sentence a user can act on.
TASK_PHASE_LABELS = {
    PHASE_SUBMITTING: "提交中",
    PHASE_POLLING: "等待上游结果",
    PHASE_DOWNLOADING: "下载图片",
    PHASE_UPLOADING: "上传参考图",
    PHASE_WAITING_UPSTREAM: "等待上游渲染",
    PHASE_RECOVERING: "恢复结果中",
}


# ── OpenTu TASK_CONSTANTS parity ───────────────────────────────────────

# OpenTu TASK_CONSTANTS.ts AI_GENERATION_CONCURRENCY_LIMIT
AI_GENERATION_CONCURRENCY_LIMIT = 20

# OpenTu TASK_CONSTANTS.ts IMAGE_GENERATION_TIMEOUT_MS
IMAGE_GENERATION_TIMEOUT_MS = 15 * 60 * 1000

# OpenTu TASK_CONSTANTS.ts TASK_TIMEOUT
TASK_TIMEOUT = {
    "image": IMAGE_GENERATION_TIMEOUT_MS,
    "video": 90 * 60 * 1000,
    "audio": 30 * 60 * 1000,
}

# OpenTu TASK_CONSTANTS.ts DUPLICATE_SUBMISSION_WINDOW
DUPLICATE_SUBMISSION_WINDOW = 5 * 1000

# ── 阶段二.3：接近超时的任务标为「疑似卡住」─────────────────────────
#
# The 15-minute budget is one answer for two very different situations:
# 「慢但成功」and 「彻底卡死」. The user waits the whole 15 minutes before
# the watchdog says anything, and by then the picture that was coming is
# gone.
#
# The threshold below is the point where a task is *probably* stuck: it
# has used most of its budget and has not moved on. At that moment the
# row is flagged, the user can retry it early, and the old attempt is
# cancelled instead of running in the background.
#
# The threshold is a fraction of the budget, not a fixed number of
# minutes — a video task has 90 minutes, an image task 15.
STALLED_TASK_RATIO = 0.75

# OpenTu TASK_CONSTANTS.ts STORAGE_LIMITS.MAX_RETAINED_TASKS
MAX_RETAINED_TASKS = 100

# OpenTu queue-utils.ts createQueueTask() — ``config.maxCount`` caps how many
# tasks a single submission may fan out into.
MAX_BATCH_SIZE = 10

# The generation parameters a task row may carry. OpenTu keeps the whole
# set on ``GenerationParams`` (``core.types.ts``); the composer sends them
# inside ``params`` and older callers still use the flat form.
_TASK_PARAM_KEYS = (
    "size",
    "width",
    "height",
    "aspectRatio",
    "resolution",
    "count",
    "quality",
    "systemPrompt",
    "reasoningEffort",
    "duration",
    "seed",
    "style",
    "negativePrompt",
    "voice",
    "format",
    "speed",
    "background",
    "outputFormat",
    "outputCompression",
    "inputFidelity",
    "generationMode",
    "maskImage",
    "title",
    "tags",
    # The composer's spelling of the advanced image fields — the GPT Image
    # family understands them (OpenTu ``tuzi-gpt-image-adapter.ts``). The
    # camelCase spelling above is kept for the older callers.
    "user",
    "response_format",
    "responseFormat",
    "output_format",
    "output_compression",
    "moderation",
    "n",
    # The OpenTu 「保留原图」 switch — a per-task override of the global
    # preference (OpenTu ``AI_KEEP_ORIGINAL_IMAGE_ENABLED``).
    "keepOriginalImage",
    # Where the task was submitted: gallery or a specific image preview.
    # It is routing metadata, but it travels flat like the other task fields.
    "surface",
)

# OpenTu TASK_CONSTANTS.ts UPDATE_INTERVALS.STATUS_POLL
STATUS_POLL_INTERVAL = 5 * 1000

# OpenTu useTaskExecutor.ts — small delay before the first dispatch so a
# burst of submissions is grouped into a single upstream round-trip.
TASK_START_DELAY = 2.0

REQUEST_TIMEOUT = 120.0
POLL_INTERVAL = 3.0

# The bounded retry of a *poll* query. A deterministic 4xx is not
# retried at all (see ``_poll_for_result``) — only a broken connection
# or a 5xx earns one of these attempts (OpenTu ``video-api.ts:397``
# ``maxConsecutiveErrors = 10``).
POLL_TRANSIENT_MAX_RETRIES = 5
POLL_BACKOFF_MAX_SECONDS = 30.0

# OpenTu useTaskExecutor.ts checkTimeouts() — the watchdog ticks every 10 s
# and fails any task that ran past its type-specific budget.
TIMEOUT_CHECK_INTERVAL = 10.0

# OpenTu useTaskExecutor.ts TaskError.code — machine-readable failure codes.
ERROR_CODE_TIMEOUT = "TIMEOUT"
ERROR_CODE_RECOVERY_TIMEOUT = "RECOVERY_TIMEOUT"
ERROR_CODE_API_ERROR = "API_ERROR"
ERROR_CODE_INTERRUPTED = "INTERRUPTED"
ERROR_CODE_CANCELLED = "CANCELLED"


class TaskError(Exception):
    """Raised when a task cannot be executed.

    ``details`` carries the machine-readable extras of the failure — the
    raw provider answer, the request id, the provider error code. It
    travels into the task row so the details tooltip can show it while
    the row itself stays a sentence (OpenTu ``TaskError.details``).
    """

    def __init__(self, message, code=ERROR_CODE_API_ERROR, details=None):
        super().__init__(message)
        self.code = code
        self.details = details or {}


class DuplicateTaskError(TaskError):
    """Raised when an identical task was submitted within the dedupe window."""

    def __init__(self, message):
        super().__init__(message, code="DUPLICATE")


class TaskTransientError(TaskError):
    """Raised when a request failed for a reason that may pass on its own.

    A broken connection or a timeout on an **idempotent** request (a poll)
    is not a verdict — the upstream may still be rendering, and the query
    can simply be asked again. The distinction matters: a 4xx is
    deterministic and must fail at once, while a connection that broke
    mid-flight only asks for another try.

    It is a :class:`TaskError`, so the callers that do not care about the
    difference keep working.
    """

    def __init__(self, message, details=None):
        super().__init__(message, code=ERROR_CODE_API_ERROR, details=details)


class TaskCancelledError(TaskError):
    """Raised when a task was cancelled while running."""

    def __init__(self, message="任务已取消"):
        super().__init__(message, code=ERROR_CODE_CANCELLED)


# ── Provider request helpers ───────────────────────────────────────────

def _auth_headers(provider):
    """Mirror ``api_config._auth_headers``."""
    api_key = (provider.get("apiKey") or "").strip()
    headers = {"Accept": "application/json", "Content-Type": "application/json"}
    for key, value in (provider.get("extraHeaders") or {}).items():
        headers[str(key)] = str(value)

    auth_type = provider.get("authType") or "bearer"
    if not api_key:
        return headers, None
    if auth_type == "header":
        headers["X-Api-Key"] = api_key
    elif auth_type == "query":
        return headers, ("api_key", api_key)
    elif auth_type == "custom":
        headers["Authorization"] = api_key
    else:
        headers["Authorization"] = f"Bearer {api_key}"
    return headers, None




def _gemini_generation_config(params, model, base_url, tier=None):
    """The ``generationConfig`` of a Gemini image request.

    Ported from OpenTu ``generateImageDirect``
    (``packages/drawnix/src/utils/gemini-api/services.ts:329-341``)::

        imageConfig: {
          ...(normalizeAspectRatio(options.size)
            ? { aspectRatio: normalizeAspectRatio(options.size) }
            : {}),
          ...(imageSize ? { imageSize } : {}),
        },

    Both fields matter:

    * ``imageSize`` — the resolution tier (``1K`` / ``2K`` / ``4K``). The
      TuZi gateway reads the tier from the pixel ``size``, so the two have
      to agree (OpenTu ``utils/gemini-api/services.ts:386-393``).
    * ``aspectRatio`` — the ratio itself. Carrying it only as a pixel
      ``size`` is not enough: an upstream that recomputes the size from
      the tier (instead of from the pixel size) then loses the ratio and
      answers with its own default shape.

    The extension is only sent to a TuZi gateway — a third-party upstream
    may reject an unknown field (OpenTu
    ``image-inspection-api.ts:113-124``).
    """
    if not gemini_image_size.is_tuzi_base_url(base_url):
        return None

    image_config = {}
    aspect_ratio = gemini_image_size.gemini_aspect_ratio(params, model)
    if aspect_ratio:
        image_config["aspectRatio"] = aspect_ratio

    if tier is None:
        tier = gemini_image_size.resolve_gemini_image_tier(params, model)
    image_size = gemini_image_size.normalize_google_image_size(tier)
    if image_size:
        image_config["imageSize"] = image_size

    if not image_config:
        return None
    return {"imageConfig": image_config}


def build_api_url(base_url, path):
    """Mirror ``api_config.build_api_url`` — ensure a ``/v1`` segment."""
    normalized = (base_url or "").strip().rstrip("/")
    if not normalized:
        return ""
    api_base = normalized if normalized.lower().endswith("/v1") else f"{normalized}/v1"
    return f"{api_base}{path}"


def _request_path(url):
    """The path of an absolute request URL.

    Ported from OpenTu's ``request.path.split(/[?#]/, 1)[0]`` — the
    pattern check (``TUZI_IMAGE_SUBMISSION_PATH_PATTERN``) looks at the
    path alone, without the query and the fragment.
    """
    text = str(url or "")
    match = re.match(r"^[a-z][a-z\d+\-.]*://[^/?#]+(.*)$", text, re.IGNORECASE)
    path = match.group(1) if match else text
    return path.split("?")[0].split("#")[0] or "/"


def _failover_attempt_url(original_url, failover_base_url, source_base_url=None):
    """The submission URL on the fallback node.

    ``image_failover.failover_urls`` returns the **bare origin** of the
    fallback node (with the ``/v1`` suffix carried over) — that is what
    OpenTu's ``getTuziFallbackBaseUrls`` produces. But the submission
    path lives on it: a bare origin would POST to the node's root and
    get a 404 there, so the fallback never actually worked.

    The path **relative to the channel's base URL** is therefore appended
    to the fallback base URL — ``/v1/images/generations`` on
    ``https://api.tu-zi.com/v1`` stays ``/v1/images/generations`` on
    ``https://apius.tu-zi.com/v1`` (the version suffix is already part
    of the fallback base URL, so it must not be appended twice).
    """
    base = str(failover_base_url or "").strip().rstrip("/")
    if not base:
        return original_url
    path = _request_path(original_url)
    if not path or path == "/":
        return base

    # The path of the channel's own base URL — the version prefix.
    source_path = _request_path(source_base_url or "")
    if source_path and source_path != "/" and path.startswith(source_path):
        path = path[len(source_path):] or "/"

    return base + path


def image_timeout(provider=None):
    """The timeout of an image request.

    The four budgets are split: a connection that never comes up fails
    fast, while a slow render is allowed the full read budget. The
    watchdog (``IMAGE_GENERATION_TIMEOUT_MS``) still ends a task that
    hangs forever.

    The budgets live in :mod:`magpie.image_http` now — the read budget
    used to be 300s while the watchdog allows 15 minutes, so a 4K render
    that took 339s on a fast machine was cut off by httpx on a slower
    one.
    """
    return image_http.resolve_timeout(provider)


def image_client(provider=None, timeout=None, follow_redirects=True):
    """An HTTP client for an image request.

    The proxy handling lives in :mod:`magpie.image_http` now. It has two
    positions only — 「直连」 (``trust_env`` off) and 「跟随系统」 (``trust_env``
    on, which is what the browser does and therefore the default).

    ``follow_redirects=False`` is used by the fetches that validate every
    hop themselves (``safe_get``).
    """
    try:
        return image_http.build_client(
            provider, timeout, follow_redirects=follow_redirects)
    except image_http.ImageHTTPError as exc:
        raise TaskError(str(exc))


def _decode_b64(data_url_or_b64):
    """Decode a base64 payload that may carry a data-URL prefix."""
    value = data_url_or_b64 or ""
    if value.startswith("data:"):
        _, _, value = value.partition(",")
    value = value.strip()
    if not value:
        return None
    try:
        return base64.b64decode(value, validate=False)
    except (binascii.Error, ValueError):
        return None


def _image_suffix_from_data_url(data_url_or_b64):
    """The file suffix of a base64 payload, taken from its media type.

    The generic ``.png`` suffix would mislabel a JPEG answer, so the media
    type of the data URL decides (the Flux 3 endpoint answers in JPEG or
    WebP when it says so).
    """
    value = str(data_url_or_b64 or "")
    if not value.startswith("data:"):
        return None
    media_type = value[5:].split(";", 1)[0].strip().lower()
    suffix = {
        "image/jpeg": ".jpg",
        "image/jpg": ".jpg",
        "image/webp": ".webp",
        "image/gif": ".gif",
        "image/avif": ".avif",
        "image/svg+xml": ".svg",
    }.get(media_type)
    return suffix or (".png" if media_type == "image/png" else None)


def _read_image_dimensions(record):
    """The pixel size a response entry reports (OpenTu ``readImageDimensions``).

    Ported from OpenTu ``gpt-image-adapter.ts:416-444``: the ``width`` /
    ``height`` pair wins, a ``size`` string is accepted as a fallback, and
    a ratio token is not a pixel size.
    """
    if not isinstance(record, dict):
        return None

    width = _as_int(record.get("width"), 0)
    height = _as_int(record.get("height"), 0)
    if width > 0 and height > 0:
        return width, height

    size = record.get("size")
    if not isinstance(size, str):
        return None
    match = re.match(r"^\s*(\d+)\s*[x×]\s*(\d+)\s*$", size, re.IGNORECASE)
    if not match:
        return None
    width = int(match.group(1))
    height = int(match.group(2))
    if width <= 32 or height <= 32:
        return None
    return width, height


def _flux_3_response_dimensions(data):
    """The pixel size the Flux 3 response reports.

    Ported from OpenTu ``parseGPTImageResponse``
    (``gpt-image-adapter.ts:458-481``): the size of the first image wins,
    and the size of the response envelope is the fallback for an entry
    that does not report its own.
    """
    if not isinstance(data, dict):
        return None
    entries = data.get("data")
    if not isinstance(entries, list):
        return None
    envelope = _read_image_dimensions(data)
    for entry in entries:
        dimensions = _read_image_dimensions(entry) or envelope
        if dimensions:
            return dimensions
    return None


# ── Reference images (OpenTu AIInputBar reference binding) ────────────

# The Flux 3 failure modes that are decided by the raw response body
# (OpenTu ``tuzi-flux-3-image-adapter.ts:120-138``).
_FLUX_3_PAYLOAD_TOO_LARGE = re.compile(
    r"FUNCTION_PAYLOAD_TOO_LARGE|Request Entity Too Large|HTTP\s+413\b",
    re.IGNORECASE)
_FLUX_3_HTML_PAGE = re.compile(r"^\s*(?:<!doctype|<html)", re.IGNORECASE)

# Longest edge used when an aspect ratio has to be turned into a pixel size.
_ASPECT_LONG_EDGE = 1024
# Ratios whose long edge is narrower than 1024 in the upstream APIs we target.
_ASPECT_SHORT_EDGE = 1024

# OpenTu media-api/utils.ts VALID_IMAGE_SIZES — the aspect ratios the
# composer offers. A ratio that is not on this list is snapped to the
# closest one (``normalizeToClosestImageSize``), which is what keeps a
# stale size from reaching the provider verbatim.
VALID_IMAGE_SIZES = (
    "auto",
    "1x1",
    "1x4",
    "4x1",
    "1x8",
    "8x1",
    "16x9",
    "9x16",
    "3x2",
    "2x3",
    "4x3",
    "3x4",
)

# OpenTu image-size-quality-resolver.ts KNOWN_GPT_IMAGE_RATIOS — the extra
# ratios the GPT Image family understands on top of the generic list.
KNOWN_GPT_IMAGE_RATIOS = (
    "1x1",
    "2x3",
    "3x2",
    "3x4",
    "4x3",
    "4x5",
    "5x4",
    "9x16",
    "16x9",
    "21x9",
)

# OpenTu image-size-quality-resolver.ts LEGACY_RESOLUTION_VALUES — the
# resolution tiers a model may ask for.
RESOLUTION_TIERS = ("1k", "2k", "4k")

# OpenTu image-size-quality-resolver.ts GPT_IMAGE_2_SIZE_MATRIX — the
# official pixel sizes of the GPT Image family, per resolution tier and
# aspect ratio.
GPT_IMAGE_2_SIZE_MATRIX = {
    "1k": {
        "1x1": "1024x1024",
        "2x3": "832x1248",
        "3x2": "1248x832",
        "3x4": "880x1184",
        "4x3": "1184x880",
        "4x5": "912x1152",
        "5x4": "1152x912",
        "9x16": "768x1360",
        "16x9": "1360x768",
        "21x9": "1568x672",
    },
    "2k": {
        "1x1": "2048x2048",
        "2x3": "1680x2512",
        "3x2": "2512x1680",
        "3x4": "1776x2368",
        "4x3": "2368x1776",
        "4x5": "1824x2288",
        "5x4": "2288x1824",
        "9x16": "1536x2736",
        "16x9": "2736x1536",
        "21x9": "3136x1344",
    },
    "4k": {
        "1x1": "2880x2880",
        "2x3": "2352x3520",
        "3x2": "3520x2352",
        "3x4": "2480x3312",
        "4x3": "3312x2480",
        "4x5": "2576x3216",
        "5x4": "3216x2576",
        "9x16": "2160x3840",
        "16x9": "3840x2160",
        "21x9": "3840x1632",
    },
}

# OpenTu image-size-quality-resolver.ts GPT_IMAGE_2K_BILLING_SIZES — the
# 2K tier is billed per pixel, so it uses smaller sizes than the raw matrix.
GPT_IMAGE_2K_BILLING_SIZES = {
    "1x1": "1920x1920",
    "2x3": "1536x2304",
    "3x2": "2304x1536",
    "3x4": "1632x2176",
    "4x3": "2176x1632",
    "4x5": "1664x2080",
    "5x4": "2080x1664",
    "9x16": "1440x2560",
    "16x9": "2560x1440",
    "21x9": "2912x1248",
}

# OpenTu image-size-quality-resolver.ts LEGACY_GPT_IMAGE_SIZE_BY_RATIO — the
# GPT Image 1 / 1.5 family only knows three sizes.
LEGACY_GPT_IMAGE_SIZE_BY_RATIO = {
    "1x1": "1024x1024",
    "2x3": "1024x1536",
    "3x2": "1536x1024",
}

# The GPT Image model families (OpenTu model-config.ts).
GPT_IMAGE_2_MODEL_IDS = (
    "gpt-image-2-vip",
    "gpt-image-2",
    "gpt-image2-vip",
    "gpt-image2",
    "gpt-image-2.5",
    "gpt-image-2.5-vip",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.5-flare",
)

GPT_IMAGE_25_MODEL_IDS = ("gpt-image-2.5-1k",)

GPT_IMAGE_25_EXTENDED_MODEL_IDS = (
    "gpt-image-2.5",
    "gpt-image-2.5-vip",
    "gpt-image-2.5-sunburst",
    "gpt-image-2.5-flare",
)

LEGACY_GPT_IMAGE_MODEL_IDS = ("gpt-image-1", "gpt-image-1.5")


def _parse_pixel_size(value):
    """Split a ``"1024x768"`` string into ``(1024, 768)``.

    Ported from OpenTu ``parsePixelSize``
    (``services/model-adapters/image-size-quality-resolver.ts``). The
    pattern is strict — only digits joined by an ``x`` — so an aspect ratio
    ("16:9") is never mistaken for a tiny pixel size.
    """
    text = str(value or "").strip().lower()
    match = re.match(r"^(\d+)x(\d+)$", text)
    if not match:
        return None
    try:
        width = int(match.group(1))
        height = int(match.group(2))
    except (TypeError, ValueError):
        return None
    if width <= 0 or height <= 0:
        return None
    return width, height


def _is_pixel_size(value):
    """Whether ``value`` is a usable pixel size (OpenTu ``isPixelSize``)."""
    parsed = _parse_pixel_size(value)
    if not parsed:
        return False
    width, height = parsed
    return width > 32 or height > 32


def _gcd(a, b):
    """Greatest common divisor (OpenTu's local ``gcd`` helper)."""
    while b:
        a, b = b, a % b
    return a


def _size_token_to_ratio(token):
    """Turn a size token into a numeric ratio (OpenTu ``sizeTokenToRatio``)."""
    parsed = _parse_pixel_size(token)
    if parsed:
        width, height = parsed
        return width / height
    text = str(token or "").strip().lower()
    if ":" in text:
        raw_w, _, raw_h = text.partition(":")
        try:
            width = float(raw_w)
            height = float(raw_h)
        except (TypeError, ValueError):
            return None
        if width <= 0 or height <= 0:
            return None
        return width / height
    return None


def _parse_aspect_ratio_value(value):
    """The numeric ratio of ``value`` (OpenTu ``parseAspectRatioValue``)."""
    parsed = _parse_pixel_size(value)
    if parsed:
        width, height = parsed
        return width / height
    text = str(value or "").strip().lower()
    if ":" in text:
        raw_w, _, raw_h = text.partition(":")
        try:
            width = float(raw_w)
            height = float(raw_h)
        except (TypeError, ValueError):
            return None
        if width <= 0 or height <= 0:
            return None
        return width / height
    return None


def normalize_to_closest_image_size(size, default_size="auto"):
    """Snap ``size`` to the closest supported ratio.

    Ported from OpenTu ``normalizeToClosestImageSize``
    (``services/media-api/utils.ts``). The order of the checks matters:

    1. an exact match on the valid list wins,
    2. a pixel size larger than 32px is kept verbatim,
    3. ``"16:9"`` is rewritten to ``"16x9"`` and re-checked,
    4. anything else is snapped to the closest ratio on the valid list.
    """
    if not size:
        return default_size
    text = str(size).strip()
    if not text:
        return default_size

    lowered = text.lower()
    if lowered in VALID_IMAGE_SIZES:
        return lowered

    if _is_pixel_size(lowered):
        return lowered

    colon_to_x = lowered.replace(":", "x")
    if colon_to_x in VALID_IMAGE_SIZES:
        return colon_to_x

    target_ratio = _parse_aspect_ratio_value(text)
    if target_ratio is None:
        return default_size

    best_match = default_size
    best_diff = float("inf")
    for candidate in VALID_IMAGE_SIZES:
        if candidate == "auto":
            continue
        candidate_ratio = _size_token_to_ratio(candidate)
        if candidate_ratio is None:
            continue
        diff = abs(target_ratio - candidate_ratio)
        if diff < best_diff:
            best_diff = diff
            best_match = candidate
    return best_match


def resolve_known_aspect_ratio(size):
    """Map ``size`` onto one of the known GPT Image ratios.

    Ported from OpenTu ``resolveKnownAspectRatio``
    (``services/model-adapters/image-size-quality-resolver.ts``). A pixel
    size is reduced by its greatest common divisor, so ``"2048x1024"``
    becomes ``"2x1"`` — which is not a known ratio and therefore falls
    back to ``16x9`` / ``9x16`` / ``1x1``.
    """
    normalized = str(size or "").strip().lower().replace(":", "x")
    if not normalized or normalized == "auto":
        return None
    if normalized in KNOWN_GPT_IMAGE_RATIOS:
        return normalized

    parsed = _parse_pixel_size(normalized)
    if not parsed:
        return None
    width, height = parsed
    divisor = _gcd(width, height)
    ratio_key = f"{width // divisor}x{height // divisor}"
    if ratio_key in KNOWN_GPT_IMAGE_RATIOS:
        return ratio_key
    if width == height:
        return "1x1"
    return "16x9" if width > height else "9x16"


def _is_gpt_image2_model(model):
    """Whether ``model`` belongs to the GPT Image 2 family (OpenTu)."""
    value = str(model or "").strip().lower()
    return value in GPT_IMAGE_2_MODEL_IDS


def _is_gpt_image25_model(model):
    """Whether ``model`` belongs to the GPT Image 2.5 family (OpenTu)."""
    value = str(model or "").strip().lower()
    return value in GPT_IMAGE_25_MODEL_IDS


def _is_legacy_gpt_image_model(model):
    """Whether ``model`` belongs to the GPT Image 1 / 1.5 family (OpenTu)."""
    value = str(model or "").strip().lower()
    return value in LEGACY_GPT_IMAGE_MODEL_IDS


# OpenTu ``isGPTImage25ModelId`` / ``isGPTImage2ModelId``
# (``constants/model-config.ts:2115-2124``) — the GPT Image 2 family is
# matched by its id, and the 2.5 models are *not* part of it.
_GPT_IMAGE_25_ID_PATTERN = re.compile(
    r"^(?:gpt-?)?image-?2\.5(?:[-.]|$)", re.IGNORECASE)
_GPT_IMAGE_2_ID_PATTERN = re.compile(
    r"^(?:gpt-?)?image-?2(?:-|$)", re.IGNORECASE)


def _is_gpt_image25_id(model):
    """Whether ``model`` is a GPT Image 2.5 id (OpenTu ``isGPTImage25ModelId``)."""
    return bool(_GPT_IMAGE_25_ID_PATTERN.match(str(model or "").strip()))


def _is_gpt_image2_id(model):
    """Whether ``model`` is a GPT Image 2 id (OpenTu ``isGPTImage2ModelId``).

    The 2.5 models are excluded — they are a separate family with their own
    size matrix. The GPT Image 2.6 channel model is excluded as well: it is
    an isolated model that only knows its own verified sizes (OpenTu's
    regex is ``image-?2(?:-|$)``, so it matches neither "gpt-image-2.6-1k"
    nor "gpt-image-2.6").
    """
    text = str(model or "").strip()
    if _is_gpt_image25_id(text):
        return False
    if gpt_image_26.is_gpt_image_26_model(text):
        return False
    return bool(_GPT_IMAGE_2_ID_PATTERN.match(text))


def resolve_image_resolution_tier(params):
    """The resolution tier of a task (OpenTu ``resolveImageResolutionTier``).

    The tier may arrive as ``resolution`` or, for older callers, as
    ``quality``.
    """
    for key in ("resolution", "quality"):
        value = str((params or {}).get(key) or "").strip().lower()
        if value in RESOLUTION_TIERS:
            return value
    return None


# OpenTu image-size-quality-resolver.ts OFFICIAL_GPT_IMAGE_QUALITY_VALUES
# (43-49) — the official quality values of the GPT Image family.
OFFICIAL_GPT_IMAGE_QUALITY_VALUES = ("auto", "low", "medium", "high", "xhigh", "max")


def resolve_official_gpt_image_quality(params, model=None):
    """The official GPT Image quality of a request.

    Ported from OpenTu ``resolveOfficialGPTImageQuality``
    (``packages/drawnix/src/services/model-adapters/image-size-quality-resolver.ts:283-308``)::

        const quality = normalizeOfficialGPTImageQuality(params?.quality);
        if (quality !== 'xhigh' && quality !== 'max') {
          return quality;
        }
        return modelId &&
          EXTENDED_GPT_IMAGE_QUALITY_MODEL_IDS.has(modelId.trim().toLowerCase())
          ? quality
          : undefined;

    The two top qualities ("xhigh" / "max") are reserved for the extended
    GPT Image 2.5 models — every other model silently drops them, so a
    stale task can never ask an older model for a quality it does not
    know.

    The GPT Image 2.6 family carries its own quality tier
    (auto / low / medium / high) — it is neither part of the extended 2.5
    list nor of the GPT Image 2 family, so the generic rule gives it
    exactly the four tiers it knows (OpenTu
    ``gpt-image-26-request.ts:145-147``).
    """
    value = str((params or {}).get("quality") or "").strip().lower()
    if value not in OFFICIAL_GPT_IMAGE_QUALITY_VALUES:
        return None
    if value in ("xhigh", "max"):
        model_id = str(model or "").strip().lower()
        if model_id not in GPT_IMAGE_25_EXTENDED_MODEL_IDS:
            return None
    return value


def resolve_gpt_image_automatic_ratio(model, params):
    """Whether the request keeps the automatic ratio of the GPT Image 2 family.

    Ported from OpenTu ``tuzi-gpt-image-adapter.ts:121-147``::

        const useAutomaticRatio =
          GPT_IMAGE_2_MODEL_IDS.includes(model.toLowerCase()) &&
          requestedSize?.trim().toLowerCase() === 'auto';

    With an automatic ratio the tier no longer travels as a pixel size —
    it travels as ``generationConfig.imageSize`` instead, because the
    upstream picks the ratio itself.
    """
    model_id = str(model or "").strip().lower()
    if model_id not in GPT_IMAGE_2_MODEL_IDS:
        return False
    requested = (params or {}).get("size")
    if not requested:
        requested = (params or {}).get("aspectRatio")
    return str(requested or "").strip().lower() == "auto"


def supports_transparent_background(model):
    """Whether the model accepts a transparent background.

    Ported from OpenTu ``buildTuziGPTImageRequestOptions``
    (``tuzi-gpt-image-adapter.ts:156-161``)::

        background:
          background === 'auto' ||
          (background === 'transparent' && !isImage2) ||
          background === 'opaque'
            ? background
            : undefined;

    A transparent background is kept for every model except the GPT Image 2
    family — for those the upstream would reject the value. The GPT Image
    2.5 models are *not* part of that family here: OpenTu's
    ``isGPTImage2ModelId`` excludes them (``constants/model-config.ts:
    2119-2124``), so they do support a transparent background.
    """
    model_id = str(model or "").strip()
    if not model_id:
        return True
    return not _is_gpt_image2_id(model_id)


def resolve_official_gpt_image_size(model, size, params=None):
    """The official GPT Image pixel size for a ratio and resolution tier.

    Ported from OpenTu ``resolveOfficialGPTImageSize``
    (``services/model-adapters/image-size-quality-resolver.ts``). The GPT
    Image family does not accept an arbitrary ``WxH`` — it only knows the
    sizes of its matrix, so a ratio has to be mapped onto the official size
    of the selected tier.

    Returns ``None`` for every model that is not a GPT Image model, so the
    caller can fall back to the generic pixel size.
    """
    params = params or {}
    model_id = str(model or "").strip().lower()
    if not model_id:
        return None

    # The GPT Image 2.6 family has its own size dialect: the ``-1k``
    # channel only knows its six verified sizes, the other three models
    # combine a ratio with a resolution tier (OpenTu
    # ``image-size-quality-resolver.ts:147-185`` / ``:357``).
    if gpt_image_26.is_gpt_image_26_model(model_id):
        if gpt_image_26.supports_gpt_image_26_resolution(model_id):
            return gpt_image_26.resolve_gpt_image_26_raster_size(
                size, resolve_image_resolution_tier(params))
        return gpt_image_26.resolve_gpt_image_26_size(size)

    is_image25 = _is_gpt_image25_model(model_id)
    is_image2 = _is_gpt_image2_model(model_id)
    is_legacy = _is_legacy_gpt_image_model(model_id)
    if not (is_image25 or is_image2 or is_legacy):
        return None

    normalized = str(size or "").strip().lower().replace(":", "x")
    use_extended = model_id in GPT_IMAGE_25_EXTENDED_MODEL_IDS

    resolution = resolve_image_resolution_tier(params)
    if use_extended and str(params.get("resolution") or "").strip().lower() in (
        "auto", "billing-1k"):
        # The business 1K tier keeps the automatic sizing of the UI.
        resolution = None

    if normalized == "auto":
        # An explicit "auto" stays independent of the selected tier.
        return None

    if use_extended and resolution:
        aspect_ratio = "1x1" if not normalized else resolve_known_aspect_ratio(normalized)
        if aspect_ratio:
            if resolution == "2k":
                return GPT_IMAGE_2K_BILLING_SIZES.get(aspect_ratio)
            return GPT_IMAGE_2_SIZE_MATRIX.get(resolution, {}).get(aspect_ratio)

    if not normalized or normalized == "auto":
        return None

    parsed = _parse_pixel_size(normalized)
    if parsed and _is_pixel_size(normalized):
        width, height = parsed
        if is_image25:
            return normalized if normalized in LEGACY_GPT_IMAGE_SIZE_BY_RATIO.values() else None
        if is_image2:
            if _is_valid_gpt_image2_pixel_size(width, height):
                return normalized
        elif is_legacy and normalized in LEGACY_GPT_IMAGE_SIZE_BY_RATIO.values():
            return normalized

    aspect_ratio = resolve_known_aspect_ratio(normalized)
    if not aspect_ratio:
        return None

    if is_legacy or is_image25:
        return LEGACY_GPT_IMAGE_SIZE_BY_RATIO.get(_to_legacy_aspect_ratio(aspect_ratio))

    if not use_extended and is_image2 and resolution == "2k":
        return GPT_IMAGE_2K_BILLING_SIZES.get(aspect_ratio)

    return GPT_IMAGE_2_SIZE_MATRIX.get(resolution or "1k", {}).get(aspect_ratio)


# OpenTu image-size-quality-resolver.ts OFFICIAL_GPT_IMAGE_EDIT_SIZES
# (125-130) — the sizes the edit endpoint of the legacy family accepts.
OFFICIAL_GPT_IMAGE_EDIT_SIZES = ("auto", "1024x1024", "1536x1024", "1024x1536")


def resolve_official_gpt_image_edit_size(model, size, params=None):
    """The official size of a GPT Image *edit* request.

    Ported from OpenTu ``resolveOfficialGPTImageEditSize``
    (``packages/drawnix/src/services/model-adapters/image-size-quality-resolver.ts:401-444``).

    The edit endpoint of the legacy family only knows three sizes, so
    every ratio collapses onto the closest one. The GPT Image 2 / 2.5
    families use the same matrix as the generation endpoint.

    Only the GPT Image family speaks this dialect. OpenTu never reaches
    the legacy branch for another model because the function is called
    from inside the GPT Image adapter alone
    (``services/model-adapters/gpt-image-adapter.ts:122-132``) — the
    Gemini adapter never uses it. Magpie resolves the size for *every*
    model that carries references, so the legacy collapse has to be
    guarded explicitly: without it a ratio such as "16x9" would be
    parsed as the pixel size ``16x9`` and collapse onto
    ``1536x1024`` — a 3:2 image instead of the requested 16:9.
    """
    model_id = str(model or "").strip().lower()
    # The GPT Image 2.6 family uses its own verified sizes for the edit
    # route as well (OpenTu ``image-size-quality-resolver.ts:432``).
    if gpt_image_26.is_gpt_image_26_model(model_id):
        if gpt_image_26.supports_gpt_image_26_resolution(model_id):
            return gpt_image_26.resolve_gpt_image_26_raster_size(
                size, resolve_image_resolution_tier(params))
        return gpt_image_26.resolve_gpt_image_26_size(size)
    if _is_gpt_image2_model(model_id) or _is_gpt_image25_model(model_id):
        return resolve_official_gpt_image_size(model_id, size, params)

    if not _is_legacy_gpt_image_model(model_id):
        # Not a GPT Image model — the caller falls back to the generic
        # (tier-aware) pixel size of the model.
        return None

    normalized = str(size or "").strip().lower().replace(":", "x")
    if not normalized or normalized == "auto":
        return None

    if normalized in OFFICIAL_GPT_IMAGE_EDIT_SIZES:
        return normalized

    parsed = _parse_pixel_size(normalized)
    if parsed:
        width, height = parsed
        if width == height:
            return "1024x1024"
        return "1536x1024" if width > height else "1024x1536"

    aspect_ratio = resolve_known_aspect_ratio(normalized)
    if not aspect_ratio:
        return None
    if aspect_ratio == "1x1":
        return "1024x1024"
    if aspect_ratio in ("2x3", "3x4", "4x5", "9x16"):
        return "1024x1536"
    return "1536x1024"


def _to_legacy_aspect_ratio(aspect_ratio):
    """Map a known ratio onto the legacy ratio (OpenTu ``toLegacyAspectRatio``).

    The GPT Image 1 / 1.5 family only knows a square and two portrait
    sizes, so every landscape ratio collapses onto "3x2" and every portrait
    ratio onto "2x3".
    """
    if aspect_ratio == "1x1":
        return "1x1"
    if aspect_ratio in ("2x3", "3x4", "4x5", "9x16"):
        return "2x3"
    return "3x2"


def _is_valid_gpt_image2_pixel_size(width, height):
    """Whether a pixel size is acceptable for GPT Image 2 (OpenTu)."""
    long_edge = max(width, height)
    short_edge = min(width, height)
    total_pixels = width * height
    if long_edge > 3840:
        return False
    if width % 16 != 0 or height % 16 != 0:
        return False
    if short_edge == 0 or long_edge / short_edge > 3:
        return False
    return 655_360 <= total_pixels <= 8_294_400


def _aspect_to_pixel_size(aspect):
    """Turn ``"16:9"`` into ``"1024x576"`` (OpenTu ``SizeDropdown``).

    The composer offers aspect ratios, but ``/images/generations`` expects a
    ``WxH`` string. Square ratios map to ``1024x1024``; every other ratio gets a
    1024-long side and a proportionally derived short side, rounded to a
    multiple of 64 as OpenTu's preset sizes do. A portrait ratio keeps its
    orientation — ``"9:16"`` becomes ``"576x1024"``.
    """
    text = str(aspect or "").strip()
    if not text or ":" not in text:
        return text
    try:
        ratio_w, ratio_h = text.split(":", 1)
        ratio_w = float(ratio_w)
        ratio_h = float(ratio_h)
    except (TypeError, ValueError):
        return text
    if ratio_w <= 0 or ratio_h <= 0:
        return text
    if abs(ratio_w - ratio_h) < 1e-6:
        return f"{_ASPECT_LONG_EDGE}x{_ASPECT_LONG_EDGE}"

    if ratio_w >= ratio_h:
        # Landscape — the long edge is the width.
        width = _ASPECT_LONG_EDGE
        height = _ASPECT_LONG_EDGE * (ratio_h / ratio_w)
    else:
        # Portrait — the long edge is the *height*, so the orientation the
        # user picked survives ("9:16" is a tall frame, not a wide one).
        width = _ASPECT_LONG_EDGE * (ratio_w / ratio_h)
        height = _ASPECT_LONG_EDGE

    def _round(value):
        # Round to the nearest multiple of 64, then clamp to a sane minimum.
        rounded = int(round(value / 64.0)) * 64
        return max(64, rounded)

    return f"{_round(width)}x{_round(height)}"


# OpenTu media-api/utils.ts ASPECT_RATIO_TO_SIZE (141-156) — the pixel size
# of every ratio the composer offers. The synchronous image API sends these
# sizes (``buildImageRequestBody``, image-api.ts:91).
ASPECT_RATIO_TO_SIZE = {
    "1x1": "1024x1024",
    "1x4": "512x2048",
    "4x1": "2048x512",
    "1x8": "256x2048",
    "8x1": "2048x256",
    "16x9": "1792x1024",
    "9x16": "1024x1792",
    "4x3": "1536x1152",
    "3x4": "1152x1536",
    "3x2": "1536x1024",
    "2x3": "1024x1536",
    "4x5": "1024x1280",
    "5x4": "1280x1024",
    "21x9": "1792x768",
}

# OpenTu media-api/utils.ts aspectRatioToSize (163-187) — the canonical
# spelling of the ratios, so "16:9" and "16x9" reach the same size.
_ASPECT_RATIO_CANONICAL = {
    "1:1": "1x1",
    "1:4": "1x4",
    "4:1": "4x1",
    "1:8": "1x8",
    "8:1": "8x1",
    "2:3": "2x3",
    "3:2": "3x2",
    "3:4": "3x4",
    "4:3": "4x3",
    "4:5": "4x5",
    "5:4": "5x4",
    "9:16": "9x16",
    "16:9": "16x9",
    "21:9": "21x9",
}


def aspect_ratio_to_size(aspect_ratio):
    """The pixel size of a ratio (OpenTu ``aspectRatioToSize``).

    Ported from OpenTu ``packages/drawnix/src/services/media-api/utils.ts:163-187``.

    ``"16:9"`` and ``"16x9"`` both become ``"1792x1024"``; a ratio the table
    does not carry is returned unchanged, so the upstream can still make
    sense of it.
    """
    if not aspect_ratio or aspect_ratio == "auto":
        return None
    normalized = _ASPECT_RATIO_CANONICAL.get(aspect_ratio) or aspect_ratio
    return ASPECT_RATIO_TO_SIZE.get(normalized) or aspect_ratio


def _size_to_pixel_dimensions(size):
    """Turn a size token into ``(width, height)`` pixels.

    Ported from OpenTu's size handling: a ratio token ("16:9" / "16x9") is
    scaled to a 1024-long edge (rounded to a multiple of 64), while a real
    pixel size ("1280x720") is taken as-is. The two are told apart by
    ``isPixelSize`` — a token whose edges are both 32px or smaller is a
    ratio, not a size.
    """
    text = str(size or "").strip()
    if not text:
        return None

    lowered = text.lower()
    if _is_pixel_size(lowered):
        parsed = _parse_pixel_size(lowered)
        if parsed:
            return parsed

    ratio = _parse_aspect_ratio_value(lowered)
    if ratio is None:
        return None
    if abs(ratio - 1.0) < 1e-6:
        return _ASPECT_LONG_EDGE, _ASPECT_LONG_EDGE

    def _round(value):
        rounded = int(round(value / 64.0)) * 64
        return max(64, rounded)

    if ratio >= 1.0:
        # Landscape — the long edge is the width.
        width = _ASPECT_LONG_EDGE
        height = _ASPECT_LONG_EDGE / ratio
    else:
        # Portrait — the long edge is the *height*. Swapping the two here
        # would ask the upstream for a landscape image ("9:16" would become
        # 1024x576), and OpenTu keeps the orientation:
        # ``parseSizeToPixels`` returns ``width: defaultWidth`` with
        # ``height: round(defaultWidth * (ratioHeight / ratioWidth))``
        # (utils/size-ratio.ts:25-27), so "9x16" is 400x711 — a portrait.
        width = _ASPECT_LONG_EDGE * ratio
        height = _ASPECT_LONG_EDGE

    return _round(width), _round(height)


def resolve_upstream_image_size(model, params, task_type=None):
    """The pixel size the upstream should be asked for.

    The composer offers aspect ratios ("16:9") while most upstream APIs
    want a pixel size ("1024x1024"), and the GPT Image family only accepts
    the official sizes of its own matrix. This resolves the requested size
    into the string that goes into the request payload, without touching the
    stored ``params`` — the ratio stays available for the composer refills.

    The Gemini / Nano Banana family is tier-aware: the Tuzi gateway
    classifies the upstream tier from the ``size`` field, so a 2K request
    that carries a 1K pixel size comes back as a 1K image. The tier is
    therefore resolved *before* the ratio is turned into pixels
    (OpenTu ``resolveGeminiImageRequestSize``,
    ``packages/drawnix/src/utils/gemini-image-size.ts:64-82``).

    Every other model uses OpenTu's fixed ratio table
    (``aspectRatioToSize``, ``services/media-api/utils.ts:163-187``), so
    ``"16:9"`` becomes ``"1792x1024"`` rather than a size derived from the
    ratio.
    """
    params = params or {}
    # OpenTu ``buildImageRequestBody`` (``services/media-api/image-api.ts:78``)
    # reads the requested size as ``params.size || params.aspectRatio`` —
    # the ``size`` field comes **first**. Magpie had the opposite order,
    # so a task that carried both (the composer fills both in) sent the
    # ratio even when ``size`` held the concrete choice.
    raw_size = params.get("size")
    raw_ratio = params.get("aspectRatio")

    # The GPT Image family speaks the official-size dialect.
    if model and (task_type is None or task_type == TASK_TYPE_IMAGE):
        official = resolve_official_gpt_image_size(
            model, raw_size or raw_ratio, params)
        if official:
            return official

    # The Gemini family speaks the tier-aware dialect: the resolution tier
    # picks the pixel size of the ratio.
    if model and (task_type is None or task_type == TASK_TYPE_IMAGE):
        tier = gemini_image_size.resolve_gemini_image_tier(params, model)
        if tier:
            requested = raw_size or raw_ratio
            resolved = gemini_image_size.resolve_gemini_image_request_size(
                requested, tier, model)
            if resolved:
                return resolved

    # The Seedream family speaks its own pixel dialect: the ratio table is
    # the 2K one and the tier scales it (OpenTu ``resolveSeedreamSize`` /
    # ``resolveSeedream55Size``). Without this branch the
    # ``seedream_quality`` the user picked was silently dropped and every
    # Seedream request fell back to the generic 1024-based table.
    if model and (task_type is None or task_type == TASK_TYPE_IMAGE):
        if seedream_image.is_seedream_55_model(model):
            # 5.5 keeps the tier in ``size`` and the ratio in
            # ``aspect_ratio`` — its own spelling, next to the generic
            # ``aspectRatio``.
            resolved = seedream_image.resolve_seedream_55_size(
                raw_size, params.get("aspect_ratio") or raw_ratio)
            if resolved:
                return resolved
        elif seedream_image.is_seedream_flash_model(model):
            # Flash only knows the native tiers — there is no pixel size to
            # derive, the upstream reports the real dimensions itself
            # (OpenTu ``seedream-flash-adapter.ts:50-73``).
            try:
                return seedream_image.resolve_seedream_flash_size(raw_size)
            except seedream_image.SeedreamParameterError:
                return None
        elif seedream_image.is_seedream_model(model):
            resolved = seedream_image.resolve_seedream_legacy_size(
                raw_size or raw_ratio,
                str(params.get("seedream_quality") or "2k").strip().lower())
            if resolved:
                return resolved

    # A ratio the user picked has to be turned into pixels.
    if raw_size and _is_ratio_token(raw_size):
        mapped = aspect_ratio_to_size(raw_size)
        if mapped:
            return mapped
        dimensions = _size_to_pixel_dimensions(raw_size)
        if dimensions:
            return f"{int(dimensions[0])}x{int(dimensions[1])}"

    if raw_size:
        return raw_size

    if raw_ratio:
        mapped = aspect_ratio_to_size(raw_ratio)
        if mapped:
            return mapped
        dimensions = _size_to_pixel_dimensions(raw_ratio)
        if dimensions:
            return f"{int(dimensions[0])}x{int(dimensions[1])}"

    return None


def _is_ratio_token(value):
    """Whether ``value`` is an aspect ratio rather than a pixel size.

    A ratio token carries a colon ("16:9") or two small numbers ("16x9"),
    while a pixel size has both edges above 32px ("1024x1024"). OpenTu draws
    the same line (``isPixelSize`` in
    ``services/media-adapters/image-size-quality-resolver.ts``).
    """
    text = str(value or "").strip().lower()
    if not text:
        return False
    if ":" in text:
        return True
    parsed = _parse_pixel_size(text)
    if not parsed:
        return False
    width, height = parsed
    # Both edges above 32px means it is a real pixel size, not a ratio.
    return not (width > 32 and height > 32)


def _normalize_size_params(params, task_type=None, model=None):
    """Normalise the size-related parameters of a task (OpenTu parity).

    OpenTu's ``GenerationParams`` keeps the requested size in three
    complementary fields (``core.types.ts``):

    * ``size``   — the aspect ratio ("16:9") or a pixel size ("1024x1024"),
    * ``width``  — the pixel width,
    * ``height`` — the pixel height,

    plus ``resolution`` (the 1K/2K/4K tier) and ``quality`` (the official
    GPT Image quality). ``TaskItem.tsx`` renders ``result.width`` /
    ``result.height`` when the image is back and falls back to
    ``params.width`` / ``params.height`` while the task is still running, so
    the requested pixel size has to be part of the task row.

    This function returns the extra keys that should be merged into the
    task's ``params``:

    * ``aspectRatio`` — the ratio the user picked, kept verbatim so the
      composer can be refilled with it,
    * ``width`` / ``height`` — the requested pixel size,
    * ``size`` — the pixel size the upstream is asked for.
    """
    result = {}

    raw_size = params.get("size")
    raw_ratio = params.get("aspectRatio")
    raw_width = _as_int(params.get("width"), 0)
    raw_height = _as_int(params.get("height"), 0)

    # A ratio the user picked: keep it so the composer can be refilled with
    # the very same value later. An explicit ``aspectRatio`` wins over a
    # ``size`` that happens to look like a ratio.
    ratio = None
    for candidate in (raw_ratio, raw_size, params.get("aspect_ratio")):
        text = str(candidate or "").strip()
        if not text or not _is_ratio_token(text):
            continue
        ratio = text.replace(":", "x").lower()
        break
    if ratio:
        result["aspectRatio"] = ratio

    # The pixel size the upstream should be asked for.
    dimensions = None
    if raw_width > 0 and raw_height > 0:
        dimensions = (raw_width, raw_height)
    else:
        source = raw_size if raw_size else ratio

        # The task row has to describe the image that is actually coming, so
        # the size is resolved the same way the upstream request is.
        if model and (task_type is None or task_type == TASK_TYPE_IMAGE):
            if gpt_image_26.is_gpt_image_26_model(model):
                # The 2.6 family's "16x9" / "9x16" are size *markers* the
                # upstream accepts, not pixel sizes — deriving 16x9 pixels
                # from them would show a wrong size in the task row. Only
                # the real pixel sizes are carried over; the real
                # dimensions come from the returned picture.
                resolved = gpt_image_26.resolve_gpt_image_26_effective_size(
                    model, source, params)
            else:
                resolved = resolve_upstream_image_size(
                    model, params, task_type=task_type)
            if resolved:
                dimensions = _parse_pixel_size(resolved)

        if not dimensions and not gpt_image_26.is_gpt_image_26_model(model):
            dimensions = _size_to_pixel_dimensions(source)

    if dimensions:
        width, height = dimensions
        result["width"] = int(width)
        result["height"] = int(height)
    elif ratio:
        # Only a ratio is known and it cannot be turned into pixels (an
        # unusual ratio the upstream may still understand).
        pass

    # The resolution tier (1k / 2k / 4k) is a Magpie/OpenTu model parameter
    # that travels next to the size.
    #
    # 只有**实际生效**的那个档位键写进任务行 —— 两个都写会互相矛盾：
    # 队列面板渲染的是 ``params.resolution``（task-queue.js:2296），于是
    # 一个过期的 ``resolution=1k`` 会让面板显示「1K」，哪怕真正发出去的
    # 是 2K。
    #
    # 档位本身也要按家族取 —— Gemini 家族的档位键是 ``quality``，用通用
    # 的 ``resolve_image_resolution_tier`` 会先撞上那个过期的
    # ``resolution``，取到错的档位。
    if gemini_image_size.is_gemini_image_model(model):
        # The Gemini family's tier key IS ``quality`` — so the task row
        # carries the tier there and nothing else.
        tier = gemini_image_size.resolve_gemini_image_tier(params, model)
        if tier:
            result["quality"] = tier
    else:
        # The GPT Image / Flux families carry their tier under
        # ``resolution``; their ``quality`` is a *different* thing (the
        # official quality low/medium/high) and is kept verbatim.
        tier = resolve_image_resolution_tier(params)
        if tier:
            result["resolution"] = tier
        official_quality = str(params.get("quality") or "").strip()
        if official_quality:
            result["quality"] = official_quality

    return result


def _id_lookup_candidates(value):
    """Yield the id spellings worth trying against the images table.

    ``ImageDB.import_image`` hands back an ``int`` while the composer always
    sends a string, and SQLite compares ``1`` and ``'1'`` as different values,
    so both spellings have to be attempted.
    """
    text = str(value).strip()
    if not text:
        return []
    candidates = [text]
    try:
        candidates.append(int(text))
    except (TypeError, ValueError):
        pass
    return candidates


def _response_text(response):
    """The raw body of a provider answer — or an empty string.

    ``response.text`` raises when the stream is broken, and a failure must
    never be masked by a second failure while the message is built.
    """
    try:
        return response.text or ""
    except Exception:  # pragma: no cover - a broken stream
        return ""


def _compiled_kit_snapshot(kit):
    """任务行里的风格快照：只留编译所需字段，剔除 url 等易失字段。"""
    if not isinstance(kit, dict):
        return {}
    return {
        "id": kit.get("id") or "",
        "name": kit.get("name") or "",
        "slug": kit.get("slug") or "",
        "category": kit.get("category") or "",
        "version": kit.get("version") or "v1.0",
        "description": kit.get("description") or "",
        "instruction": kit.get("instruction") or (kit.get("guidelines") or {}).get("instruction") or "",
        "references": [
            {"imageId": r.get("imageId"), "subjectType": r.get("subjectType") or "style_reference"}
            for r in (kit.get("references") or []) if isinstance(r, dict)],
        "adaptiveLayout": dict(kit.get("adaptiveLayout") or {}),
        "guidelines": dict(kit.get("guidelines") or {}),
        "colors": list(kit.get("colors") or []),
        "typography": dict(kit.get("typography") or {}),
        "avoidRules": kit.get("avoidRules") or "",
        "lockProfile": kit.get("lockProfile") or {},
        "outputOptions": dict(kit.get("outputOptions") or {}),
        "apiDefaults": dict(kit.get("apiDefaults") or {}),
    }


def _upstream_prompt(task):
    """The prompt as it goes to the provider.

    The composer keeps the machine-written reference block beside the
    prompt (``params.referenceBlock``) and the two are joined here, right
    before the upstream call. A task created by an older build still has the
    block glued onto its prompt, so that one is split apart first and the
    block is taken from there — otherwise the block would be sent twice.
    """
    prompt = str((task or {}).get("prompt") or "")
    params = (task or {}).get("params") or {}

    user_prompt, legacy_block = reference_hints.split_reference_block(prompt)
    block = params.get("referenceBlock") or legacy_block or ""
    if not block:
        return user_prompt
    block = str(block).strip()
    if not block:
        return user_prompt
    return user_prompt + "\n\n" + block


def _normalize_reference_images(raw, db=None, max_count=None):
    """Normalise composer reference images into ``[{kind, value}, ...]``.

    Accepts the shapes the UI can produce:

    * ``["#12", "#13"]`` / ``[12, 13]``  — library image ids
    * ``["https://…"]``                   — already-absolute URLs
    * ``[{"id": 12}, {"url": "…"}]``     — explicit objects
    * ``[{"kind": "id", "value": 12}]``   — what the composer sends back

    Entries whose library id cannot be resolved are dropped so a stale
    reference never blocks the whole task; ids that do resolve keep their
    ``path`` so the executor can read the bytes without another DB round-trip.

    ``max_count`` caps how many references survive — the composer applies the
    same ceiling from the model's declared limit, so this is the backstop for
    a request that bypasses the UI.
    """
    if not raw:
        return []
    if isinstance(raw, (str, bytes)):
        raw = [raw]

    refs = []
    seen = set()
    for entry in raw:
        if entry is None:
            continue
        kind = None
        value = entry
        name = ""
        width = 0
        height = 0
        mask_image = ""
        if isinstance(entry, dict):
            # An explicit ``kind``/``value`` pair is honoured first — that is
            # the exact shape the input bar posts back.
            if entry.get("value") not in (None, ""):
                kind = entry.get("kind") or None
                value = entry.get("value")
            elif entry.get("id") not in (None, ""):
                kind, value = "id", entry.get("id")
            elif entry.get("url"):
                kind, value = "url", entry.get("url")
            elif entry.get("path"):
                kind, value = "path", entry.get("path")
            else:
                continue
            if kind is None:
                kind = "url" if str(value).startswith(("http://", "https://", "data:")) else "id"
            # The composer also sends the display name and the pixel size, so
            # the provider payload can carry them alongside the image.
            name = str(entry.get("name") or "")
            try:
                width = int(entry.get("width") or 0)
            except (TypeError, ValueError):
                width = 0
            try:
                height = int(entry.get("height") or 0)
            except (TypeError, ValueError):
                height = 0
            mask_image = str(
                entry.get("maskImage") or entry.get("mask_image") or "").strip()
        elif isinstance(entry, str):
            text = entry.strip()
            if not text:
                continue
            if text.startswith("#"):
                kind, value = "id", text[1:]
            elif text.startswith(("http://", "https://", "data:")):
                kind, value = "url", text
            else:
                kind, value = "id", text
        elif isinstance(entry, int):
            kind, value = "id", str(entry)
        else:
            continue

        value = str(value).strip()
        if not value:
            continue
        key = (kind, value)
        if key in seen:
            continue
        seen.add(key)

        record = {"kind": kind, "value": value}
        if mask_image:
            record["maskImage"] = mask_image
        if name:
            record["name"] = name
        if width:
            record["width"] = width
        if height:
            record["height"] = height
        if kind == "id" and db is not None:
            image = None
            # ``import_image`` yields an int id while the composer always sends
            # a string; SQLite will not coerce between the two, so try both.
            for candidate in _id_lookup_candidates(value):
                try:
                    image = db.get_image(candidate)
                except Exception:
                    image = None
                if image:
                    break
            if image:
                record["path"] = image.get("filepath")
                record["filename"] = image.get("filename")
                record["mime"] = _image_mime(image.get("format"))
            else:
                # Unknown library id — nothing to send upstream.
                continue
        refs.append(record)
        if max_count and len(refs) >= int(max_count):
            break
    return refs


def _image_mime(fmt):
    """Map a stored format string onto a MIME type."""
    normalized = str(fmt or "").strip().lower()
    if normalized in ("jpg", "jpeg"):
        return "image/jpeg"
    if normalized == "png":
        return "image/png"
    if normalized == "webp":
        return "image/webp"
    if normalized == "gif":
        return "image/gif"
    if normalized in ("svg", "svg+xml"):
        return "image/svg+xml"
    if normalized == "avif":
        return "image/avif"
    if normalized in ("bmp",):
        return "image/bmp"
    if normalized in ("tif", "tiff"):
        return "image/tiff"
    return "image/png"


def _read_reference_bytes(ref, provider=None, keep_original=False):
    """Return ``(bytes, mime)`` for a normalised reference entry.

    Local library paths are read straight off disk; ``data:`` URLs and remote
    URLs are fetched lazily so a reference is only transferred when the
    upstream request actually needs it.

    ``provider`` is required for a remote reference: the download has to go
    through the channel's proxy, otherwise a machine that needs the proxy
    cannot fetch the reference at all. The old code called
    ``image_client()`` without the provider, so the channel's proxy mode
    was ignored.

    ``keep_original`` is the OpenTu 「保留原图」 switch — with it on, the
    picture travels as it is. Otherwise the **submission copy** is fitted
    into the 1 MB budget (OpenTu ``blobToBase64ForAI``); the file in the
    library is never touched.
    """
    kind = ref.get("kind")
    value = ref.get("value") or ""

    if kind == "path" or (kind == "id" and ref.get("path")):
        # A ``path`` reference carries the file location in ``path``; a
        # plain reference may carry it in ``value``. Without the fallback
        # a missing ``path`` used to raise a bare ``TypeError`` instead of
        # the readable error below.
        path = ref.get("path") or (value if kind == "path" else None)
        if not path:
            raise TaskError("参考图路径为空")
        try:
            with open(path, "rb") as fh:
                data = fh.read()
        except OSError as exc:
            raise TaskError(f"读取参考图失败：{exc}")
        return _fit_reference(data, ref.get("mime") or "image/png",
                              keep_original)

    if kind == "url" and value.startswith("data:"):
        header, _, payload = value.partition(",")
        mime = header[5:].split(";")[0] or "image/png"
        decoded = _decode_b64(value)
        if not decoded:
            raise TaskError("参考图数据无法解码")
        return _fit_reference(decoded, mime, keep_original)

    if kind == "url" and value.startswith(("http://", "https://")):
        if httpx is None:
            raise TaskError("缺少 httpx 依赖，无法读取参考图")
        # The reference URL is user-supplied, so it is checked before the
        # fetch: without the check a reference could point at
        # ``http://169.254.169.254/`` (the cloud metadata) or at a service
        # on the user's own machine that is only reachable from there.
        #
        # ``via_proxy`` relaxes only the fake-ip range — a proxy in
        # fake-ip mode answers every hostname with an address in
        # ``198.18.0.0/15``, and refusing that would break every
        # reference image on such a machine.
        via_proxy = image_http.request_goes_via_proxy(provider)
        try:
            url_guard.validate_outbound_url(
                value, allowed_ports=None, via_proxy=via_proxy)
        except url_guard.UnsafeURLError as exc:
            raise TaskError(f"参考图地址不安全：{exc}")
        try:
            with image_client(provider, follow_redirects=False) as client:
                response = image_http.safe_get(
                    client,
                    value,
                    # OpenTu sends ``referrerPolicy: 'no-referrer'`` on every
                    # remote fetch (``fallback-utils.ts:81``) — a signed
                    # reference URL is rejected by a CDN that validates the
                    # Referer.
                    headers={"Referer": ""},
                    via_proxy=via_proxy)
        except image_http.ImageHTTPError as exc:
            raise TaskError(f"参考图下载失败：{exc}")
        except Exception as exc:
            raise TaskError(f"参考图下载失败：{exc}")
        if response.status_code >= 400:
            raise TaskError(f"参考图下载失败：{response.status_code}")
        mime = (response.headers.get("content-type") or "").split(";")[0].strip()
        return _fit_reference(response.content, mime or "image/png",
                              keep_original)

    raise TaskError("参考图格式不受支持")


def _fit_reference(data, mime, keep_original=False):
    """Fit a reference into the submission budget.

    Ported from OpenTu ``fallback-utils.ts`` ``blobToBase64ForAI``: a
    reference bigger than 1 MB is compressed for the submission, unless
    the 「保留原图」 switch is on.

    The returned MIME always describes the returned bytes: an untouched
    PNG stays ``image/png``, a compressed picture becomes ``image/jpeg``.
    The MIME the caller detected is only a fallback for bytes that cannot
    be sniffed (OpenTu ``normalizeGoogleImageData``).
    """
    if not data:
        return data, mime
    try:
        fitted, mime_out = reference_budget.fit_reference_image(
            data, keep_original=keep_original, mime=mime)
    except reference_budget.ReferenceBudgetError as exc:
        raise TaskError(str(exc))
    _record_reference_compression(len(data), len(fitted))
    return fitted, mime_out or mime


# The compression report of the running task. The queue worker is a
# thread pool, so the report is keyed by the thread — the reference
# materialisation and the report live in the same call stack.
_reference_compression = threading.local()


def _reference_compression_report():
    """The compression report of the current thread, if any."""
    return getattr(_reference_compression, "entries", None)


def _reset_reference_compression():
    """Start a fresh compression report for the current thread."""
    _reference_compression.entries = []


def _record_reference_compression(before, after):
    """Note that a reference was compressed for the submission."""
    entries = getattr(_reference_compression, "entries", None)
    if entries is None:
        return
    entries.append({"from": int(before), "to": int(after)})


def _reference_data_url(ref, provider=None, keep_original=False, index=None):
    """Return a ``data:`` URL for a reference entry (image-to-image bodies).

    ``index`` is the 1-based position of the reference in the request; with
    it a broken picture is reported by its number (OpenTu
    ``apiCalls.ts:296-305``) instead of a bare error.
    """
    if index is None:
        data, mime = _read_reference_bytes(ref, provider, keep_original)
    else:
        data, mime = _read_reference_for_upload(
            ref, provider, keep_original, index=index)
    return f"data:{mime};base64," + base64.b64encode(data).decode("ascii")


def _unsupported_reference_mime(mime):
    """Whether a MIME type may not travel as a reference image.

    OpenTu ``normalizeGoogleImageData`` accepts everything that starts
    with ``image/`` and rejects the rest with a readable message
    (``apiCalls.ts:234-238``):

        if (!mimeType.startsWith('image/')) {
          throw new Error(
            `无法识别参考图片格式（MIME: ${parsed.mimeType || '未知'}），
             请转换为 PNG、JPEG、WebP、GIF 或 AVIF 后重试`
          );
        }

    The reference formats the upstream actually accepts are the ones in
    :data:`reference_budget.SUPPORTED_REFERENCE_MIME_TYPES`.
    """
    normalized = str(mime or "").strip().lower()
    if not normalized:
        return True
    return normalized not in reference_budget.SUPPORTED_REFERENCE_MIME_TYPES


def _read_reference_for_upload(ref, provider=None, keep_original=False,
                               index=None):
    """Read one reference for an upstream upload.

    Returns ``(bytes, mime)``. Unlike
    :func:`_read_reference_bytes` this never swallows a problem: a
    reference that cannot be read, or whose format the upstream would
    reject, raises a :class:`TaskError` that names the picture
    (``第 N 张参考图…``).

    The callers used to ``continue`` on a failure, which silently dropped
    the picture — the request went out with fewer references than the
    user attached and the upstream answered as if nothing were missing.
    OpenTu reports the broken picture instead
    (``apiCalls.ts:296-305``).
    """
    try:
        data, mime = _read_reference_bytes(ref, provider, keep_original)
    except TaskError as exc:
        if index is None:
            raise
        raise TaskError("第 %d 张参考图处理失败：%s" % (index, exc))

    if _unsupported_reference_mime(mime):
        if index is None:
            raise TaskError(
                "无法识别参考图片格式（MIME: %s），请转换为 PNG、JPEG、WebP、"
                "GIF 或 AVIF 后重试" % (mime or "未知"))
        raise TaskError(
            "第 %d 张参考图处理失败：无法识别参考图片格式（MIME: %s），"
            "请转换为 PNG、JPEG、WebP、GIF 或 AVIF 后重试"
            % (index, mime or "未知"))
    return data, mime


def _resolve_mask_reference(refs, db=None):
    """The mask image of an edit request, if there is one.

    OpenTu attaches the mask to the single reference image
    (``task_prefill`` keeps it on the reference entry), and the edit
    endpoint sends it as its own ``mask`` part
    (``buildTuziGPTImageEditFormData``,
    ``services/model-adapters/tuzi-gpt-image-adapter.ts:239-276``).

    The mask may be given as a library id, a URL or a local path — the same
    spellings a reference image accepts.
    """
    for ref in refs or []:
        if not isinstance(ref, dict):
            continue
        raw = ref.get("maskImage") or ref.get("mask_image")
        if not raw:
            continue
        text = str(raw).strip()
        if not text:
            continue
        if text.startswith(("http://", "https://", "data:")):
            return {"kind": "url", "value": text}
        if os.path.isfile(text):
            return {"kind": "path", "value": text}
        if text.startswith("#"):
            text = text[1:]
        # A library id — the path has to be looked up, the same way a
        # reference image resolves it.
        if db is not None:
            for candidate in _id_lookup_candidates(text):
                try:
                    image = db.get_image(candidate)
                except Exception:
                    image = None
                if image and image.get("filepath"):
                    return {
                        "kind": "path",
                        "value": image["filepath"],
                        "mime": _image_mime(image.get("format")),
                    }
        return {"kind": "id", "value": text}
    return None


def _extract_image_payload(payload):
    """Return ``(kind, value)`` for the first image found in an API payload.

    ``kind`` is either ``"b64"`` or ``"url"``.
    """
    if not isinstance(payload, dict):
        return None, None

    # OpenAI image responses: data[0].b64_json / data[0].url
    data = payload.get("data")
    if isinstance(data, list):
        for entry in data:
            if not isinstance(entry, dict):
                continue
            if entry.get("b64_json"):
                return "b64", entry["b64_json"]
            if entry.get("url"):
                return "url", entry["url"]

    # Gemini: candidates[].content.parts[].inlineData.data
    candidates = payload.get("candidates")
    if isinstance(candidates, list):
        for candidate in candidates:
            content = (candidate or {}).get("content") or {}
            parts = content.get("parts") or []
            for part in parts:
                inline = (part or {}).get("inlineData") or (part or {}).get("inline_data") or {}
                if inline.get("data"):
                    return "b64", inline["data"]

    # Generic fallbacks used by several proxies.
    for key in ("b64_json", "base64", "image_base64", "image"):
        if payload.get(key):
            return "b64", payload[key]
    for key in ("url", "image_url"):
        if payload.get(key):
            return "url", payload[key]
    return None, None


def _extract_all_image_payloads(payload):
    """Every image in an API payload, in answer order.

    A layer decomposition asked of a Gemini-family model comes back as
    one candidate with one ``parts`` entry per layer (background first,
    then transparent cut-outs) when the channel speaks the native
    Gemini dialect (e.g. Apilio), but as ``data[]`` entries when the
    channel translates to the OpenAI shape (e.g. TuZi). Both shapes
    must yield the full list, otherwise only the first picture — the
    background — survives and the cut-outs are silently dropped.

    Returns ``[{"kind": "b64"|"url", "value": str, "entry": dict}]``.
    """
    if not isinstance(payload, dict):
        return []
    found = []
    data = payload.get("data")
    if isinstance(data, list):
        for entry in data:
            if not isinstance(entry, dict):
                continue
            if entry.get("b64_json"):
                found.append({"kind": "b64", "value": entry["b64_json"], "entry": entry})
            elif entry.get("url"):
                found.append({"kind": "url", "value": entry["url"], "entry": entry})
    if found:
        return found
    candidates = payload.get("candidates")
    if isinstance(candidates, list):
        for candidate in candidates:
            content = (candidate or {}).get("content") or {}
            for part in content.get("parts") or []:
                inline = (part or {}).get("inlineData") or (part or {}).get("inline_data") or {}
                if inline.get("data"):
                    found.append({"kind": "b64", "value": inline["data"], "entry": part})
    return found


def _extract_task_id(payload):
    """Extract an async task identifier from a submit response."""
    if not isinstance(payload, dict):
        return None
    for key in ("task_id", "taskId", "id", "request_id", "requestId", "generation_id"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            return value.strip()
    data = payload.get("data")
    if isinstance(data, dict):
        for key in ("task_id", "taskId", "id"):
            value = data.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    result = payload.get("result")
    if isinstance(result, dict):
        for key in ("task_id", "taskId", "id"):
            value = result.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
    return None


def _payload_context_signature(params):
    """The routing part of a task's params, used for duplicate detection.

    Two sends with the same prompt and model but different surfaces must
    remain distinct: a gallery send that references a preview cover and the
    same send from that preview's composer are different user actions.
    """
    if not isinstance(params, dict):
        return ""
    context = params.get("generationContext")
    if isinstance(context, dict):
        return json.dumps(context, ensure_ascii=False, sort_keys=True)
    if params.get("previewEdit") or params.get("local_edit"):
        return json.dumps({
            "surface": "preview",
            "sourceImageId": params.get("sourceImageId") or 0,
        }, ensure_ascii=False, sort_keys=True)
    if params.get("surface") == "gallery" or params.get("generationContext"):
        return '{"surface":"gallery"}'
    return '{"surface":"gallery"}'


def _is_resumable_poll_task(task):
    """Whether a task left over by a dead process can be resumed.

    A picture task that reached the polling phase already has its
    upstream task id on the row (``remoteId``) — the upstream is still
    rendering it and the picture does not have to be paid for twice. The
    poll is simply picked up again (OpenTu ``useTaskStorage.ts:98-137``
    — the startup recovery defers exactly these tasks and keeps their
    original deadline).

    A task that never got that far has no upstream id, so there is
    nothing to resume — it has to be failed and retried by hand.
    """
    if not isinstance(task, dict):
        return False
    if (task.get("type") or TASK_TYPE_IMAGE) != TASK_TYPE_IMAGE:
        return False
    if not (task.get("remoteId") or task.get("remote_id")):
        return False
    return task.get("phase") in (PHASE_POLLING, PHASE_RECOVERING)


def _extract_text(payload):
    """Extract the text output of a chat/completion response."""
    if not isinstance(payload, dict):
        return ""
    choices = payload.get("choices")
    if isinstance(choices, list) and choices:
        message = (choices[0] or {}).get("message") or {}
        content = message.get("content")
        if isinstance(content, str):
            return content
        if isinstance(content, list):
            parts = []
            for part in content:
                if isinstance(part, dict) and isinstance(part.get("text"), str):
                    parts.append(part["text"])
            return "\n".join(parts)
        text = (choices[0] or {}).get("text")
        if isinstance(text, str):
            return text
    candidates = payload.get("candidates")
    if isinstance(candidates, list) and candidates:
        content = (candidates[0] or {}).get("content") or {}
        parts = content.get("parts") or []
        pieces = [p.get("text", "") for p in parts if isinstance(p, dict)]
        return "\n".join(piece for piece in pieces if piece)
    output = payload.get("output_text")
    if isinstance(output, str):
        return output
    return ""


def _video_duration(payload):
    """The length of a video result in seconds (OpenTu ``result.duration``)."""
    if not isinstance(payload, dict):
        return None
    for key in ("duration", "seconds", "duration_seconds", "clip_duration"):
        value = payload.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value)
        if isinstance(value, str) and value.strip().isdigit():
            return int(value.strip())
    return None


def _video_dimensions(payload):
    """The pixel size of a video result (OpenTu ``result.width``/``height``)."""
    if not isinstance(payload, dict):
        return None
    width = payload.get("width")
    height = payload.get("height")
    if not isinstance(width, (int, float)) or not isinstance(height, (int, float)):
        return None
    if isinstance(width, bool) or isinstance(height, bool):
        return None
    width = int(width)
    height = int(height)
    if width <= 0 or height <= 0:
        return None
    return width, height


def _audio_format(params):
    """The audio format of a task (OpenTu ``TaskResult.format``).

    The composer asks for a format ("mp3", "wav", …) and OpenTu stores it on
    the result so the queue row can show it.
    """
    value = str((params or {}).get("format") or "").strip()
    return value or "mp3"


def stalled_task_seconds(task, now=None):
    """How long a running task has been going, and how long it may still run.

    Returns ``(elapsed, remaining)`` in seconds, or ``None`` when the task
    is not running at all (a finished task is never stalled).

    The budget is the type's own ``TASK_TIMEOUT`` — 15 minutes for an
    image, 90 for a video — and the measurement starts when the task
    started (a task that never started is measured from its creation).
    """
    status = task.get("status")
    if status == TASK_STATUS_PROCESSING:
        started = task.get("startedAt") or task.get("createdAt")
    elif status == TASK_STATUS_PENDING:
        started = task.get("createdAt")
    else:
        return None
    started_ts = _parse_timestamp(started)
    if started_ts is None:
        return None
    budget = TASK_TIMEOUT.get(
        task.get("type") or TASK_TYPE_IMAGE,
        IMAGE_GENERATION_TIMEOUT_MS) / 1000
    elapsed = max(0.0, (now if now is not None else time.time()) - started_ts)
    return elapsed, max(0.0, budget - elapsed)


def is_stalled_task(task, now=None):
    """Whether the task is 「疑似卡住」.

    A running task that has used ``STALLED_TASK_RATIO`` of its budget
    without finishing is *probably* stuck — not certainly (a slow 4K
    render is legitimately slow), so the flag is a hint, not a verdict.

    The flag is deliberately **not** written to the database: it is a
    property of the moment the row is read, and it would go stale the
    moment the task finishes.
    """
    measured = stalled_task_seconds(task, now=now)
    if measured is None:
        return False
    elapsed, _remaining = measured
    budget = TASK_TIMEOUT.get(
        task.get("type") or TASK_TYPE_IMAGE,
        IMAGE_GENERATION_TIMEOUT_MS) / 1000
    return elapsed >= budget * STALLED_TASK_RATIO


def backfill_task_size(task, dimensions_lookup=None):
    """Fill the pixel size of a task in so the queue row can show it.

    OpenTu's task row renders the *pixel* size ("1913×822"), never the
    resolution tier ("1K"). Two places provide it:

    * ``result.width`` / ``result.height`` — the real dimensions of the
      finished image. The gallery already stores them, so they are read back
      from the library through ``dimensions_lookup``.
    * ``params.width`` / ``params.height`` — the requested pixel size, shown
      while the task is still running (and used as the fallback for a task
      whose image never made it into the library).

    Tasks queued before this bookkeeping existed carry neither, so both are
    derived on the fly:

    * the finished image's real size is looked up by its ``imageId``,
    * the requested size is derived from the stored size token ("21x9" /
      "16:9" / "1024x1024") through the same resolver the executor uses.

    The task row is only ever read, so the values are filled into the
    returned dict instead of being written back to the database.
    """
    if not task:
        return task

    params = task.get("params")
    params = dict(params) if isinstance(params, dict) else {}
    result = task.get("result")
    result = dict(result) if isinstance(result, dict) else {}

    # The inline media is dropped here, on every read. A row written by an
    # older build still carries the base64 picture inside ``result.raw``,
    # and serialising it into the ``/api/tasks`` answer is what made the
    # browser run out of memory (a 537 MB JSON body) and go grey.
    result = task_result.sanitize_result(result)

    task_type = task.get("type") or TASK_TYPE_IMAGE

    # The requested pixel size — the fallback while the image is pending.
    width = _as_int(params.get("width"), 0)
    height = _as_int(params.get("height"), 0)
    if not (width > 0 and height > 0):
        source = params.get("size") or params.get("aspectRatio")
        # The same resolver the executor uses, so an old task shows the
        # size the request really asked for.
        resolved = None
        if task_type == TASK_TYPE_IMAGE:
            if gpt_image_26.is_gpt_image_26_model(task.get("model")):
                # The 2.6 family's "16x9" / "9x16" are size markers, not
                # pixels — the real size comes from the returned picture.
                resolved = gpt_image_26.resolve_gpt_image_26_effective_size(
                    task.get("model"), source, params)
            else:
                resolved = resolve_upstream_image_size(
                    task.get("model"), params, task_type=task_type)
        dimensions = (
            _parse_pixel_size(resolved) if resolved else None)
        if not dimensions and not gpt_image_26.is_gpt_image_26_model(
                task.get("model")):
            dimensions = _size_to_pixel_dimensions(source)
        if dimensions:
            width, height = int(dimensions[0]), int(dimensions[1])

    if width > 0 and height > 0:
        params["width"] = width
        params["height"] = height

    # The real pixel size of the finished image.
    result_width = _as_int(result.get("width"), 0)
    result_height = _as_int(result.get("height"), 0)
    if not (result_width > 0 and result_height > 0) and dimensions_lookup:
        image_id = result.get("imageId") or task.get("imageId")
        try:
            dimensions = dimensions_lookup(image_id)
        except Exception:
            dimensions = None
        if dimensions:
            result_width, result_height = dimensions

    if task_type == TASK_TYPE_IMAGE and result_width > 0 and result_height > 0:
        result["width"] = result_width
        result["height"] = result_height

    task["params"] = params
    if result:
        task["result"] = result

    # The one-line conclusion of a failure — the sentence the user can
    # act on.
    #
    # The row carries the machine-readable ``errorCode`` and the raw
    # provider answer, but neither of them says what to *do*. The
    # conclusion is computed here (on the server, once per read) so the
    # queue row, the diagnostic panel and any future client all say the
    # same thing about the same failure.
    if task.get("errorCode"):
        verdict = image_errors.human_readable_reason(
            task.get("errorCode"), task.get("errorDetails") or {})
        task["errorReason"] = verdict.get("reason") or ""
        task["errorRetryable"] = bool(verdict.get("retryable"))

    # 删除状态必须基于任务行自己保存的结果 id：完成事件会先写 image_id，
    # 随后才写 generation info；若此时用图片表查询，新建结果图尚未标记完成
    # provenance，就会被误判成“结果图已删除”。真正的删除路径会把任务行
    # 的 image_id 清空，所以这里只检查是否有可引用的结果 id。
    if task_type == TASK_TYPE_IMAGE and task.get("status") == TASK_STATUS_COMPLETED \
            and not task.get("imageId") and not result.get("imageId"):
        task["resultDeleted"] = True
    context = params.get("generationContext")
    if not isinstance(context, dict):
        # 旧任务只写 ``previewEdit`` + ``sourceImageId``。回填时先保留这些
        # 旧字段的语义，再合成为同一套显式上下文：否则新前端按
        # generationContext 优先，会把存量预览任务误判成图库任务并从预览
        # 右栏移除。新任务依旧以原样保存的上下文为准。
        legacy_preview = bool(
            params.get("previewEdit") or params.get("local_edit"))
        legacy_source = _as_int(
            params.get("sourceImageId") or params.get("rootSourceImageId"), 0)
        if legacy_source <= 0:
            legacy_source = _as_int(params.get("stageImageId"), 0)
        if legacy_preview and legacy_source > 0:
            context = {
                "surface": "preview",
                "previewSourceImageId": legacy_source,
                "previewStageImageId": _as_int(
                    params.get("stageImageId"), legacy_source),
                "originImageId": _as_int(
                    params.get("originImageId"), legacy_source),
            }
        else:
            context = {
                "surface": "gallery",
                "previewSourceImageId": 0,
                "previewStageImageId": 0,
                "originImageId": 0,
            }
    if context.get("surface") == "preview":
        task["sourceLabel"] = "预览编辑"
    else:
        task["sourceLabel"] = "图库生成"

    # 「疑似卡住」— a running task that has used most of its budget.
    #
    # The row carries the flag so the queue can show it *and* offer an
    # early retry: the user does not have to wait out the full 15 minutes
    # to find out that the upstream never answered.
    measured = stalled_task_seconds(task)
    if measured is not None:
        elapsed, remaining = measured
        task["elapsedSeconds"] = int(elapsed)
        task["remainingSeconds"] = int(remaining)
        task["stalled"] = is_stalled_task(task)
        # The budget and the threshold travel with the row so the browser
        # can flip the flag on its own, every second, without asking the
        # server again — the flag is a property of the moment.
        task["budgetSeconds"] = int(TASK_TIMEOUT.get(
            task.get("type") or TASK_TYPE_IMAGE,
            IMAGE_GENERATION_TIMEOUT_MS) / 1000)
        task["stalledAfterSeconds"] = int(
            task["budgetSeconds"] * STALLED_TASK_RATIO)
    else:
        task["stalled"] = False

    params["generationContext"] = context
    task["params"] = params
    return task


def _audio_duration(payload):
    """The duration of an audio result in seconds (OpenTu ``result.duration``).

    The upstream reports the length of the generated clip under a handful of
    different keys, so they are probed in order of specificity.
    """
    if not isinstance(payload, dict):
        return None

    def _pick(source, *keys):
        if not isinstance(source, dict):
            return None
        for key in keys:
            value = source.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool):
                return float(value)
            if isinstance(value, str) and value.strip().isdigit():
                return float(value.strip())
        return None

    duration = _pick(payload, "duration", "duration_seconds", "seconds", "length")
    if duration is None:
        data = payload.get("data")
        if isinstance(data, list):
            for item in data:
                duration = _pick(item, "duration", "duration_seconds", "seconds")
                if duration is not None:
                    break
    if duration is None:
        return None
    return int(duration) if duration >= 0 else None


def _extract_media_url(payload):
    """Extract a media (video / audio) URL from an upstream payload.

    Mirrors OpenTu's ``extractInlineVideoUrl`` / audio result extraction:
    the concrete location varies per provider, so the common shapes are
    probed in order of specificity.
    """
    if not isinstance(payload, dict):
        return None

    def _pick(source, *keys):
        if not isinstance(source, dict):
            return None
        for key in keys:
            value = source.get(key)
            if isinstance(value, str) and value.strip():
                return value.strip()
        return None

    # OpenAI-style: data[0].url
    data = payload.get("data")
    if isinstance(data, list):
        for entry in data:
            url = _pick(entry, "url", "video_url", "audio_url", "output_url")
            if url:
                return url

    # OpenAI video task: { id, status, output: [...] }
    output = payload.get("output")
    if isinstance(output, list):
        for entry in output:
            url = _pick(entry, "url", "video_url", "audio_url")
            if url:
                return url

    # Suno / generic: { data: { url } } or { data: { audio_url } }
    if isinstance(data, dict):
        url = _pick(data, "url", "video_url", "audio_url", "output_url")
        if url:
            return url

    # Top-level shapes.
    for key in ("video_url", "audio_url", "output_url", "url"):
        url = _pick(payload, key)
        if url:
            return url

    # Nested "result" / "response" envelopes.
    for key in ("result", "response", "content"):
        nested = payload.get(key)
        if isinstance(nested, dict):
            url = _pick(nested, "url", "video_url", "audio_url", "output_url")
            if url:
                return url

    # Gemini inline data (rarely used for media, but keep parity).
    candidates = payload.get("candidates")
    if isinstance(candidates, list) and candidates:
        parts = ((candidates[0] or {}).get("content") or {}).get("parts") or []
        for part in parts:
            inline = (part or {}).get("inlineData") or (part or {}).get("inline_data") or {}
            if inline.get("data"):
                return "b64:" + inline["data"]
    return None


def _extract_media_b64(payload):
    """Extract inline base64 media data (OpenAI ``audio.data`` style)."""
    if not isinstance(payload, dict):
        return None
    for key in ("audio", "data", "b64_json", "base64"):
        value = payload.get(key)
        if isinstance(value, dict):
            value = value.get("data")
        if isinstance(value, str) and value.strip():
            return value.strip()
    return None


# ── Capability → task type ─────────────────────────────────────────────

def _capability_to_task_type(capability):
    """Map a model capability onto an OpenTu task type."""
    if capability == "text":
        return TASK_TYPE_TEXT
    if capability == "video":
        return TASK_TYPE_VIDEO
    if capability == "audio":
        return TASK_TYPE_AUDIO
    return TASK_TYPE_IMAGE


def _custom_response_kind(task_type):
    """The response kind a custom interface is read with, per task type."""
    if task_type == TASK_TYPE_TEXT:
        return "text"
    if task_type == TASK_TYPE_VIDEO:
        return "task"
    if task_type == TASK_TYPE_AUDIO:
        return "audio"
    return "image"


# ── Queue manager ──────────────────────────────────────────────────────

class TaskQueue:
    """Server-side task queue with OpenTu-compatible semantics.

    The queue owns a small thread pool (bounded by
    ``AI_GENERATION_CONCURRENCY_LIMIT``) and persists every transition to the
    ``tasks`` table so state survives a restart.

    Every transition is also published on a :class:`task_events.TaskEventBus`
    so the browser receives the same incremental updates OpenTu's RxJS
    ``taskUpdates$`` provides — that is what makes "submit → watch progress"
    feel instantaneous instead of waiting for the next poll.
    """

    def __init__(self, db, library_path=None, event_bus=None):
        self.db = db
        self.library_path = library_path
        self.events = event_bus if event_bus is not None else task_events.TaskEventBus()
        self._executor = ThreadPoolExecutor(
            max_workers=AI_GENERATION_CONCURRENCY_LIMIT,
            thread_name_prefix="magpie-task")
        # 轮询用的独立线程池。
        #
        # 一个异步任务在上游渲染期间是**在睡觉**的 —— 每隔几秒问一次
        # 「好了吗」，其余时间什么都不干。而这个睡觉是占着一个
        # ``_executor`` 的名额的：20 个并发任务如果全在轮询，生成池的
        # 20 个线程就全被「等着」占住了，第 21 个任务只能在队列里排着，
        # 一个字都写不出去。
        #
        # 轮询挪到这个池子里之后，生成线程只在真正有活干的时候才被占住。
        # **生成并发上限 ``AI_GENERATION_CONCURRENCY_LIMIT`` 的语义不变** ——
        # 真正在生成的任务还是最多 20 个并行。
        self._poll_executor = ThreadPoolExecutor(
            max_workers=AI_GENERATION_CONCURRENCY_LIMIT,
            thread_name_prefix="magpie-poll")
        self._lock = threading.Lock()
        # The cancelled executions — ``(task_id, execution_token)`` pairs.
        #
        # The pair is what makes a retry safe: the cancellation belongs
        # to **one attempt**, so a retry does not revive the old worker
        # (see ``retry_task``).
        self._cancelled = set()
        # The per-thread state of a worker: the execution token of the
        # attempt that is running right now.
        self._local = threading.local()
        self._recent = {}
        # The groups of **intentional** duplicates (see ``_reject_duplicate``).
        # A group id lives here while its submissions are inside the
        # duplicate window; a repeat inside the same group is allowed,
        # a repeat from another group is not.
        self._recent_groups = {}
        self._started = False
        self._watchdog = None
        self._watchdog_stop = threading.Event()
        # The revision of the last snapshot of the tab counters. It grows
        # with every snapshot the queue takes, so the browser can tell a
        # fresh snapshot from a stale one (see ``_counters_extra``).
        self._counts_revision = 0

    # ── lifecycle ────────────────────────────────────────────────────

    def start(self):
        """Resume tasks that were left pending/processing by a previous run."""
        if self._started:
            return
        self._started = True
        resumable = []
        try:
            for task in self.db.list_tasks(status=None, include_archived=False, limit=500):
                if task.get("status") not in ACTIVE_STATUSES:
                    continue
                if _is_resumable_poll_task(task):
                    # The upstream task id is on the row — the poll is
                    # picked up again instead of throwing the (already
                    # paid for) render away.
                    resumable.append(task["id"])
                    continue
                # A previous process died mid-flight — mark it failed so
                # the user can retry explicitly (OpenTu never auto-retries).
                self.db.update_task(
                    task["id"], status=TASK_STATUS_FAILED,
                    error="服务重启，任务已中断",
                    error_code=ERROR_CODE_INTERRUPTED,
                    completed_at=_now())
        except Exception:
            pass
        self._start_watchdog()
        for task_id in resumable:
            self._resume_poll_task(task_id)

    def _resume_poll_task(self, task_id):
        """Pick the poll of a task whose upstream id survived the restart."""
        task = self.db.get_task(task_id)
        if not task:
            return
        remote_task_id = task.get("remoteId") or task.get("remote_id")
        if not remote_task_id:
            return
        provider = self._provider_for(task.get("providerId"))
        if provider is None:
            provider = self._resolve_provider_for_model(task.get("model"))
        if provider is None:
            return

        # The original budget is long gone (the process died with it) — the
        # resume gets a fresh one, otherwise the watchdog fails the task
        # the moment it starts polling.
        self.db.update_task(task_id, status=TASK_STATUS_PROCESSING,
                            started_at=_now())

        def _run():
            try:
                self._raise_if_cancelled(task_id)
                base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
                data = self._poll_in_pool(lambda: self._poll_for_result(
                    task_id, provider, base_url, remote_task_id,
                    provider.get("apiFormat") or "openai"))
                kind, value = _extract_image_payload(data)
                if kind is None:
                    media_url = _extract_media_url(data)
                    if media_url and not str(media_url).startswith("b64:"):
                        kind, value = "url", media_url
                if kind is None:
                    raise TaskError("上游响应中没有找到图片结果")
                self._set_phase(task_id, PHASE_DOWNLOADING, progress=80)
                path = self._materialize_image(kind, value, provider)
                try:
                    image_id = self._import_into_library(path, task)
                finally:
                    self._discard_temp_file(path)
                result = {
                    "type": "image",
                    # The library copy is the durable location — the staging
                    # file is deleted as soon as the import finished.
                    "path": self._library_filepath(image_id) or path,
                    "imageId": image_id,
                    "folderId": self._resolve_folder_id(task),
                    "remoteTaskId": remote_task_id,
                    "raw": data,
                }
                # OpenTu keeps the upstream URL on the result (``TaskResult.url``)
                # and the task row links to it ("· 打开链接") — the same shape
                # the normal image path builds.
                if kind == "url" and value:
                    result["url"] = value
                self._complete(task_id, result)
            except TaskCancelledError:
                self.db.update_task(
                    task_id, status=TASK_STATUS_CANCELLED,
                    error_code=ERROR_CODE_CANCELLED, completed_at=_now())
                self._emit(task_id, task_events.TASK_EVENT_UPDATED)
            except TaskError as exc:
                self._fail(task_id, str(exc),
                           getattr(exc, "code", ERROR_CODE_API_ERROR),
                           getattr(exc, "details", None))
            except Exception as exc:  # noqa: BLE001
                self._fail(task_id, f"任务失败：{exc}", ERROR_CODE_API_ERROR)

        self._executor.submit(_run)

    def _start_watchdog(self):
        """Run the timeout watchdog (OpenTu ``checkTimeouts``)."""
        if self._watchdog is not None:
            return

        def _loop():
            while not self._watchdog_stop.wait(TIMEOUT_CHECK_INTERVAL):
                try:
                    self.check_timeouts()
                except Exception:
                    pass

        self._watchdog_stop.clear()
        self._watchdog = threading.Thread(
            target=_loop, name="magpie-task-watchdog", daemon=True)
        self._watchdog.start()

    def shutdown(self):
        self._watchdog_stop.set()
        self._watchdog = None
        self._executor.shutdown(wait=False)
        self._poll_executor.shutdown(wait=False)

    # ── helpers ──────────────────────────────────────────────────────

    def _provider_for(self, provider_id):
        try:
            return self.db.get_provider(provider_id)
        except Exception:
            return None

    def _ensure_request_id(self, task_id, task, params=None):
        """The request id of a submission, stable across a retry.

        Ported from OpenTu ``image-generation-recovery-service.ts``: the id
        travels in the ``X-Request-Id`` header, so a later query can ask
        the upstream whether this very request produced a picture.

        It is stored on the task row (``request_id``) — a retry of the same
        task reuses it, so the recovery finds the original submission
        instead of a second one.
        """
        existing = (task or {}).get("requestId") or ""
        if existing:
            return existing
        params = params or {}
        existing = str(params.get(image_recovery.SUBMISSION_REQUEST_ID_PARAM)
                       or "").strip()
        if not existing:
            existing = uuid.uuid4().hex
            params[image_recovery.SUBMISSION_REQUEST_ID_PARAM] = existing
        try:
            self.db.update_task(task_id, request_id=existing)
        except Exception:
            pass
        return existing

    def _keep_original_image(self, params=None):
        """Whether the reference images travel uncompressed.

        The OpenTu 「保留原图」 switch. Three sources, in order:

        1. the task's own ``params.keepOriginalImage`` — a per-task
           override;
        2. the channel's ``keepOriginalImage``;
        3. the global AI-config preference.

        With it off (the default), a reference bigger than 1 MB is
        compressed for the submission (OpenTu ``blobToBase64ForAI``).
        """
        if isinstance(params, dict):
            value = params.get("keepOriginalImage")
            if value is not None:
                return bool(value)
        provider = getattr(self, "_current_provider", None) or {}
        if provider.get("keepOriginalImage") is not None:
            return bool(provider.get("keepOriginalImage"))
        try:
            stored = self.db.get_setting(api_config_module.AI_CONFIG_SETTING_KEY)
            if stored:
                import json as _json
                document = _json.loads(stored)
                if isinstance(document, dict):
                    preferences = document.get("preferences") or {}
                    if preferences.get("keepOriginalImage") is not None:
                        return bool(preferences.get("keepOriginalImage"))
                    if document.get("keepOriginalImage") is not None:
                        return bool(document.get("keepOriginalImage"))
        except Exception:
            pass
        return False

    def _is_cancelled(self, task_id):
        """Whether the task was cancelled.

        The cancellation is recorded **per execution**, not per task.

        The old code kept a set of cancelled *task ids*. A retry then
        did ``self._cancelled.discard(task_id)`` — which removed the
        cancellation of the **old** attempt as well, so the old worker
        (which was still running upstream) came back to life and wrote
        its result over the fresh attempt. The user was billed twice
        and the picture of the first attempt replaced the second one.

        The set now holds ``(task_id, execution_token)`` pairs, so a
        retry only clears the cancellation of *its own* (new) execution
        and the old worker stays cancelled.
        """
        with self._lock:
            for cancelled_id, cancelled_token in self._cancelled:
                if cancelled_id != task_id:
                    continue
                if not cancelled_token:
                    # A cancellation without a token belongs to every
                    # execution of the task.
                    return True
                current = self._current_token(task_id)
                if current is None or current == cancelled_token:
                    return True
            return False

    def _cancelled_for(self, task_id):
        """The execution token that was cancelled for ``task_id``."""
        for cancelled_id, token in self._cancelled:
            if cancelled_id == task_id:
                return token
        return None

    def _cancel_execution(self, task_id, token=None):
        """Record the cancellation of one execution."""
        with self._lock:
            self._cancelled.add((task_id, token or ""))

    def _current_token(self, task_id=None):
        """The execution token of the worker that is running right now.

        The queue runs the tasks in a thread pool, so the token of the
        current attempt travels in the thread-local — the same way the
        reference-compression report does. Without it a helper that
        only knows the task id could not tell "this attempt was
        cancelled" from "an earlier attempt of the same task was".
        """
        token = getattr(self._local, "execution_token", None)
        if token:
            return token
        if task_id:
            try:
                task = self.db.get_task(task_id)
            except Exception:
                return None
            if task:
                return task.get("executionToken") or None
        return None

    def _raise_if_cancelled(self, task_id, token=None):
        """Raise when the task (or this very execution of it) was cancelled.

        ``token`` is the execution token of the caller. When it is not
        given, the token of the **running** worker is used (see
        :meth:`_current_token`). Only a cancellation of *that* execution
        counts — the task may have been cancelled and then retried, and
        the new attempt is allowed to run.
        """
        if token is None:
            token = self._current_token(task_id)
        with self._lock:
            for cancelled_id, cancelled_token in self._cancelled:
                if cancelled_id != task_id:
                    continue
                if token is None or cancelled_token == token:
                    raise TaskCancelledError("任务已取消")
                # A cancellation of a *different* execution: the task was
                # cancelled and then retried — this attempt is the new
                # one and may run.
                return

    def _set_phase(self, task_id, phase, progress=None):
        fields = {"phase": phase}
        if progress is not None:
            fields["progress"] = progress
        self.db.update_task(task_id, **fields)
        self._emit(task_id, task_events.TASK_EVENT_UPDATED)

    def _record_timings(self, task_id, total_ms=None, **extra):
        """Store the per-phase durations of a task on its row.

        The three OpenTu phases cannot tell "the upstream is still
        rendering" apart from "the result picture could not be fetched" —
        and that difference is exactly what makes a slow task impossible
        to diagnose. The durations live in ``params.timings`` so the
        diagnostics endpoint can aggregate them.

        The timings are additive: every call merges its own keys into the
        ones already stored.
        """
        try:
            task = self.db.get_task(task_id)
        except Exception:
            return
        if not task:
            return
        params = dict(task.get("params") or {})
        timings = dict(params.get("timings") or {})
        for key, value in extra.items():
            if value is None:
                continue
            timings[key] = (int(value) if isinstance(value, (int, float))
                            else value)
        if total_ms is not None:
            timings["total_ms"] = int(total_ms)
        params["timings"] = timings
        try:
            self.db.update_task(
                task_id, params_json=json.dumps(params, ensure_ascii=False))
        except Exception:
            pass

    def _emit(self, task_id, event_type, reason=None):
        """Publish a task event with the task's current state.

        The event carries the authoritative tab counters as well, so the
        browser's numbers follow the server instead of a local tally of the
        rows it happens to have loaded.
        """
        try:
            task = self.db.get_task(task_id)
        except Exception:
            task = None
        return self.events.publish(
            event_type, self._backfill_task_size(task), reason=reason,
            extra=self._counters_extra())

    def _counters_extra(self):
        """The ``counts`` payload of an event — the counters of every tab.

        The payload carries a ``revision`` as well. The counters are a
        *snapshot* of the database, and two snapshots taken at different
        moments can disagree — the older one has to lose. Without the
        revision the browser would take whichever frame arrived last, so a
        late frame carrying an older snapshot would walk the numbers
        backwards (the 「历史」 tab would suddenly show fewer archived
        tasks than it did a second ago).

        The revision is handed out under the queue's lock, so it grows
        strictly in the order the snapshots were taken.

        A failure here must never break the event itself, so the counters
        are simply left out when they cannot be read.
        """
        try:
            with self._lock:
                self._counts_revision += 1
                revision = self._counts_revision
            return {
                "counts": self.count_tasks_by_tab(),
                "countsRevision": revision,
            }
        except Exception:  # noqa: BLE001 - the counters are a nicety
            return {}

    def _archive_old_tasks(self, max_retained=None):
        """Push the tasks that fell out of the retention window to 「历史」.

        OpenTu keeps the last ``MAX_RETAINED_TASKS`` finished tasks in the
        queue and moves the rest into its history. Magpie does the same with
        the ``archived`` flag on the row.

        The browser counts the tabs from the server, so the archiving has to
        be announced: without an event the counter of 「历史」 would only
        catch up with the next poll, and the rows of the archived tasks
        would stay in the local list as if they were still live.

        ``max_retained`` overrides the retention window — the tests use it
        to archive a task without having to create a hundred of them.
        """
        if max_retained is None:
            max_retained = MAX_RETAINED_TASKS
        try:
            archived, ids = self.db.archive_old_tasks(max_retained)
        except Exception:  # noqa: BLE001 - the archiving is a nicety
            return 0
        if not archived:
            return 0
        # One frame for the whole batch: the counters are the same for all
        # of them, and the browser only needs to know *that* the rows moved.
        self.events.publish(
            task_events.TASK_EVENT_SYNCED,
            {"archived": ids},
            extra=self._counters_extra(),
        )
        return archived

    # ── Pixel size (OpenTu formatImageTaskResultSize) ───────────────────

    def _backfill_task_size(self, task, dimensions_lookup=None):
        """Fill the pixel size of a task in so the row can show it.

        The library lookup is injected so the pure part of the work stays
        testable without a database. A caller that already has the sizes
        of a whole page of tasks (``list_tasks``) passes a dict-backed
        lookup, so one page costs one query instead of one per task.
        """
        return backfill_task_size(task, dimensions_lookup or self._image_dimensions)

    #: ``IN (...)`` 一次最多放多少个 id（老版本 SQLite 的变量上限是 999）。
    _ID_BATCH = 500

    def _image_dimensions_batch(self, image_ids):
        """The pixel size of many library images at once: ``{id: (w, h)}``.

        ``/api/tasks`` reads up to 200 rows through ``list_tasks``, and the
        per-task lookup used to be one ``SELECT`` each. One query for the
        whole page replaces that N+1.
        """
        wanted = []
        seen = set()
        for value in image_ids or ():
            try:
                ident = int(value)
            except (TypeError, ValueError):
                continue
            if ident <= 0 or ident in seen:
                continue
            seen.add(ident)
            wanted.append(ident)
        found = {}
        if not wanted:
            return found
        for start in range(0, len(wanted), self._ID_BATCH):
            chunk = wanted[start:start + self._ID_BATCH]
            placeholders = ",".join("?" * len(chunk))
            try:
                rows = self.db.conn.execute(
                    "SELECT id, width, height FROM images WHERE id IN (%s)"
                    % placeholders,
                    chunk,
                ).fetchall()
            except Exception:  # noqa: BLE001 - 尺寸只是显示用的，查不到就算了
                continue
            for row in rows:
                if not row:
                    continue
                width = _as_int(row[1], 0)
                height = _as_int(row[2], 0)
                if width > 0 and height > 0:
                    found[int(row[0])] = (width, height)
        return found

    # ── execution tokens (OpenTu claimTaskExecution) ────────────────

    def _new_execution_token(self, task_id):
        """Mint a fresh execution token for ``task_id``.

        OpenTu uses a ``symbol`` so a stale execution can detect that it no
        longer owns the task. The server persists the token in the row, which
        gives the same guarantee across threads *and* across a restart.
        """
        token = uuid.uuid4().hex
        self.db.update_task(task_id, execution_token=token)
        return token

    def _is_current_execution(self, task_id, token):
        """Whether ``token`` still owns ``task_id``.

        A retry mints a new token, so the previous attempt's writes are
        ignored instead of overwriting the fresh run.
        """
        if not token:
            return True
        try:
            task = self.db.get_task(task_id)
        except Exception:
            return False
        if not task:
            return False
        return (task.get("executionToken") or "") == token

    # ── public API ───────────────────────────────────────────────────

    def create_task(self, payload):
        """Create and enqueue a task. Mirrors OpenTu ``createTask``.

        ``payload`` accepts ``prompt``, ``model``, ``providerId`` (or
        ``provider``/``channel`` id), ``type``, ``params`` and ``folderId``.

        When the request asks for several outputs (``params.count`` > 1) the
        work is split into one task per output, exactly like OpenTu's
        ``createQueueTask`` "direct-count" branch
        (``packages/drawnix/src/mcp/tools/shared/queue-utils.ts:166-185``).
        The tasks share a ``batchId`` and carry a ``batchIndex`` so the queue
        can show them as one group that finishes together.
        """
        return self._create_tasks(payload)[0]

    def create_tasks(self, payload):
        """Create a task (or a batch of tasks) and return every created task."""
        return self._create_tasks(payload)

    def _create_tasks(self, payload):
        if httpx is None:
            raise TaskError("缺少 httpx 依赖，无法执行生成任务")

        prompt = (payload.get("prompt") or "").strip()
        if not prompt:
            raise TaskError("提示词不能为空")

        provider_id = (
            payload.get("providerId")
            or payload.get("provider")
            or payload.get("channelId")
            or ""
        )
        model = (payload.get("model") or "").strip()

        # The input bar sends the encoded "providerId::model" form produced by
        # api_config.encode_channel_model. Split it so the upstream request
        # only ever carries the bare model name.
        decoded = decode_channel_model(model)
        if decoded:
            model = decoded["model"]
            if not provider_id:
                provider_id = decoded["channelId"]

        provider = self._provider_for(provider_id) if provider_id else None
        if provider is None:
            provider = self._resolve_provider_for_model(model)
        if provider is None:
            raise TaskError("找不到对应的供应商，请先在 API 配置中补全")
        if not (provider.get("baseUrl") or "").strip():
            raise TaskError("供应商缺少 API 地址，请先在 API 配置中补全")
        if not (provider.get("apiKey") or "").strip():
            raise TaskError("供应商缺少 API Key，请先在 API 配置中补全")

        model = model or self._first_model(provider)
        if not model:
            raise TaskError("请选择要使用的模型")

        task_type = payload.get("type") or self._infer_type(provider, model)
        if task_type not in TASK_TYPES:
            task_type = TASK_TYPE_IMAGE

        params = dict(payload.get("params") or {})
        # 来源上下文（图库 / 预览根图 / 当前舞台图）是路由元数据，
        # 后端必须原样保存，不能当成嵌套参数快照丢掉。
        if isinstance(payload.get("generationContext"), dict):
            params["generationContext"] = payload["generationContext"]
        if payload.get("surface") is not None and "surface" not in params:
            params["surface"] = payload["surface"]
        # OpenTu carries the whole generation parameter set on the task
        # (``GenerationParams`` in ``core.types.ts``). The composer sends the
        # user-facing fields inside ``params``; the older flat fields are
        # still accepted for callers that predate that shape.
        for key in _TASK_PARAM_KEYS:
            if payload.get(key) is not None and key not in params:
                params[key] = payload[key]

        # A parameter map that carries a dict / a list is not a parameter
        # map — it is a **nested snapshot**. The composer used to read the
        # previous task's snapshot back out of ``params["params"]`` and
        # hand it to the next submission, so every "恢复编辑 → 再次生成"
        # folded one more level into the new task. The depth grew until
        # serialising the row blew the stack.
        #
        # The snapshot is dropped here — the task row only ever keeps the
        # **flat** generation parameters (plus the reference images and the
        # machine-written reference block, which are added below).
        params = task_prefill.strip_nested_params(params)

        # OpenTu reference-image binding: the composer may attach library
        # images (``refs``) and/or an external URL. Normalise both into a list
        # of ``{"kind": "id"|"url", "value": ...}`` entries so the executor can
        # resolve them into whatever shape the upstream API expects.
        #
        # The ceiling is not a user setting: OpenTu infers the interface
        # binding from the provider type and the model id
        # (``provider-routing/binding-inference.ts``) and reads the limit off
        # its metadata (``text-binding-capabilities.ts:20-30``). The composer
        # applies the same ceiling, so this is the backstop for a request that
        # bypasses the UI.
        # ── StyleKit expansion ───────────────────────────────────────
        # 若提交自带快照（styleKit 字典+styleCleanPrompt，不含 @），说明是
        # 「再次生成」带回的已展开任务：把 cleanPrompt 当 prompt 重编译，
        # 不查库（快照防漂移）。否则扫描 prompt 中的 @风格名查库展开。
        _raw_refs = params.get("refs") or payload.get("refs")
        _ref_limit = self._reference_image_limit(provider, payload.get("model") or model)
        _style_kit = None
        _style_prompt_source = prompt
        _snapshot = params.get("styleKit") if isinstance(params.get("styleKit"), dict) else None
        if _snapshot and (params.get("styleCleanPrompt") or "").strip():
            _style_kit = _snapshot
            _style_prompt_source = "@%s %s" % (
                _snapshot.get("name") or params.get("styleKitName") or "",
                params.get("styleCleanPrompt"))
        elif style_compiler is not None and style_store is not None and "@" in prompt:
            try:
                _known = style_store.list_all_names(self.db)
            except Exception:
                _known = []
            _hits = style_compiler.find_style_names(prompt, _known)
            if _hits:
                # 前端把 @风格 登记在独立的 styleRefs 里（风格图不占图槽）；
                # 若登记的风格名也出现在提示词里，优先展开它，否则按出现顺序取第一个。
                _attached = params.get("styleRefs") if isinstance(params.get("styleRefs"), list) else []
                _attached_names = [str(_a.get("name") or "") for _a in _attached if isinstance(_a, dict)]
                _preferred = next((n for n in _attached_names if n in _hits), None)
                try:
                    _style_kit = style_store.get_style_by_name(self.db, _preferred or _hits[0])
                except Exception:
                    _style_kit = None
                if _style_kit:
                    _style_prompt_source = prompt
        if _style_kit:
            _user_refs = _normalize_reference_images(
                _raw_refs, self.db, max_count=_ref_limit)
            _runtime_locks = params.get("styleLocks") if isinstance(params.get("styleLocks"), dict) else None
            _runtime_strength = (
                params.get("styleStrength") or payload.get("styleStrength") or None)
            # 配额：用户图优先，风格图取 min(5, limit-用户图数)；无上限取满 5
            _all_style_refs = [
                {"kind": "id", "value": str(r.get("imageId"))}
                for r in (_style_kit.get("references") or [])
                if isinstance(r, dict) and r.get("imageId") not in (None, "")]
            # 风格图不占输入栏图槽：_user_refs 只是用户自己的图（图一、图二），
            # 风格参考图排在用户图后面单独补位。同一张图若既是用户图又是风格图，
            # 只保留用户段那一份，避免重复发图、图号错位。
            _user_vals = {str(r.get("value")) for r in _user_refs
                          if isinstance(r, dict) and r.get("kind") == "id" and r.get("value") not in (None, "")}
            _style_candidates = [r for r in _all_style_refs if r["value"] not in _user_vals]
            if _ref_limit:
                _slot = max(0, int(_ref_limit) - len(_user_refs))
                _style_refs = _style_candidates[:min(5, _slot)]
            else:
                _style_refs = _style_candidates[:5]
            _truncated = len(_style_refs) < len(_all_style_refs)
            # 编译只数最终注入的风格图数，保证图号与顺序一致
            _kit_for_compile = dict(_style_kit)
            _kit_for_compile["references"] = [
                {"imageId": r["value"]} for r in _style_refs]
            _known_all = []
            try:
                _known_all = style_store.list_all_names(self.db) if style_store else []
            except Exception:
                _known_all = []
            _compiled = style_compiler.compile_style_request(
                _style_prompt_source, _kit_for_compile,
                user_ref_count=len(_user_refs),
                runtime_locks=_runtime_locks,
                runtime_strength=_runtime_strength,
                known_names=_known_all or [_style_kit.get("name")])
            prompt = _compiled["prompt"]
            params["styleKitId"] = _style_kit.get("id") or ""
            params["styleKitName"] = _style_kit.get("name") or ""
            params["styleKit"] = _compiled_kit_snapshot(_style_kit)
            params["styleCleanPrompt"] = _compiled.get("cleanPrompt") or ""
            params["styleRefCount"] = len(_style_refs)
            params["styleRefTruncated"] = _truncated
            # apiDefaults.aspectRatio 只在用户未显式设置宽高比时回填
            _api_defaults = _compiled.get("apiDefaults") or {}
            _ar = str(_api_defaults.get("aspectRatio") or "").strip()
            if _ar and not (params.get("size") or payload.get("size")
                            or params.get("aspectRatio") or payload.get("aspectRatio")):
                params["size"] = _ar
            params["refs"] = _normalize_reference_images(
                _user_refs + _style_refs, self.db, max_count=_ref_limit)
            if not _snapshot and style_store is not None:
                try:
                    style_store.bump_usage(self.db, _style_kit.get("id"))
                except Exception:
                    pass
        else:
            params["refs"] = _normalize_reference_images(
                _raw_refs, self.db, max_count=_ref_limit)
        # 运行期键消费后剔除，不发给上游（快照 styleKit 留下防漂移）
        for _k in ("styleLocks", "styleStrength", "styleOverride", "styleRefs"):
            params.pop(_k, None)

        # ── Image size parameters (OpenTu parity) ─────────────────────
        #
        # OpenTu keeps three size-ish fields on a generation task:
        #
        #   * ``size``       — the aspect ratio ("16:9") or a pixel size,
        #   * ``width``      — the pixel width,
        #   * ``height``     — the pixel height,
        #
        # plus ``resolution`` (the 1K/2K/4K tier) and ``quality`` (the
        # official GPT Image quality). ``TaskItem.tsx`` renders
        # ``result.width``/``result.height`` when they are known and falls
        # back to ``params.width``/``params.height`` otherwise, so the task
        # row has to carry the requested pixel size even before the image
        # comes back.
        #
        # The composer sends aspect ratios ("16:9") while most upstream APIs
        # want pixel sizes ("1024x576"). Convert whenever ``size`` still
        # looks like a ratio, so a stale ratio never reaches the provider
        # verbatim.
        params.update(
            _normalize_size_params(params, task_type=task_type, model=model))

        # ``duplicateGroup`` —— 调用方声明「这一组里的重复是**故意**的」。
        #
        # 没有这个口子，``_reject_duplicate`` 的 5 秒窗口会把同一张卡
        # 的第 2..N 张当成「用户手抖双击」拒掉 —— 而那正是用户要的
        # 结果（批量画布按「每卡出几张」扇出）。判断「故意」还是
        # 「手抖」的责任在调用方：画布知道自己是在扇出，输入栏不知道。
        #
        # 这个键**不是生成参数** —— 它不进 ``params``，也不会发给上游。
        self._reject_duplicate(provider.get("id"), model, prompt, params,
                               duplicate_group=payload.get("duplicateGroup"))

        # OpenTu queue-utils.ts createQueueTask() — the batch linkage is what
        # lets a group of tasks be tracked (and reported on) as one unit.
        batch_id = payload.get("batchId") or params.get("batchId") or ""
        batch_index = _as_int(payload.get("batchIndex"), 0)
        batch_total = _as_int(payload.get("batchTotal"), 0)
        global_index = _as_int(payload.get("globalIndex"), 0)
        workflow_id = payload.get("workflowId") or params.get("workflowId") or ""
        workflow_step_id = (
            payload.get("workflowStepId") or params.get("workflowStepId") or "")

        # How many outputs does this request want? OpenTu caps the batch at
        # ``config.maxCount`` (10) and creates one task per output.
        requested_count = _as_int(params.get("count"), 1)
        requested_count = max(1, min(requested_count, MAX_BATCH_SIZE))

        # An explicit batchIndex means the caller already decided the slot,
        # so this task is one member of a batch that is being assembled.
        if batch_index:
            requested_count = 1

        if not batch_id:
            # Every task that is not part of an explicit batch still gets a
            # batch id, so the queue can group and report on it uniformly.
            batch_id = f"batch_{uuid.uuid4().hex[:12]}"
        if not batch_total:
            batch_total = requested_count

        created = []
        for slot in range(requested_count):
            task_id = payload.get("id") if slot == 0 and payload.get("id") else \
                f"task-{uuid.uuid4().hex[:12]}"
            slot_index = batch_index if batch_index else slot + 1
            slot_global = global_index if global_index else slot + 1

            record = {
                "id": task_id,
                "type": task_type,
                "status": TASK_STATUS_PENDING,
                "phase": PHASE_SUBMITTING,
                "prompt": prompt,
                "model": model,
                "providerId": provider.get("id") or "",
                "providerName": provider.get("name") or "",
                "baseUrl": provider.get("baseUrl") or "",
                "apiFormat": provider.get("apiFormat") or "openai",
                "params": params,
                "progress": 0,
                "folderId": payload.get("folderId"),
                "createdAt": _now(),
                "workflowId": workflow_id,
                "workflowStepId": workflow_step_id,
                "batchId": batch_id,
                "batchIndex": slot_index,
                "batchTotal": batch_total,
                "globalIndex": slot_global,
            }
            stored = self.db.create_task(record)
            # The token is written after the row exists, so the returned task
            # has to be read back to carry it.
            self._new_execution_token(task_id)
            stored = self.db.get_task(task_id) or stored

            # OpenTu useTaskExecutor.ts — defer the first dispatch slightly so
            # a burst of submissions collapses into one upstream round-trip.
            self._executor.submit(self._delayed_run, task_id)
            # The browser learns about the task right away, so the composer can
            # show it in the queue without waiting for the next poll.
            self._emit(task_id, task_events.TASK_EVENT_CREATED)
            created.append(stored)

        # The task may push an older one out of the retention window.
        # The archived rows move over to the 「历史」 tab, so the
        # browser has to hear about it — the counters of the five tabs
        # are the authoritative ones and they only follow the server.
        #
        # 这一步在**循环外面**：旧代码每个槽位都跑一次
        # ``archive_old_tasks`` —— 而那是一次「扫描整张 tasks 表 +
        # 排序 + executemany UPDATE + commit」。提交 10 个任务就是
        # 10 次全表扫描，而前 9 次的结果和第 10 次**完全一样**
        # （保留窗口是 100，前 9 次一个新任务都没挤出去）。
        #
        # 放在循环外面，提交 10 个任务就只扫一次。
        self._archive_old_tasks()
        return created

    def _delayed_run(self, task_id):
        """Run a task after the start delay.

        The cancellation check happens **after** the sleep and **again**
        right before the task starts. The old code checked only *before*
        the sleep — so a task that was cancelled during the delay still
        ran, and the upstream was asked for a picture nobody wanted
        (and the user was billed for it).
        """
        try:
            if self._is_cancelled(task_id):
                return
            time.sleep(TASK_START_DELAY)
            # The delay is over — the task may have been cancelled while
            # it was running.
            if self._is_cancelled(task_id):
                return
            self._run_task(task_id)
        except Exception:
            pass

    def _can_retry(self, task, allow_stalled=False):
        """Whether this task can be retried, including orphaned results."""
        if not isinstance(task, dict):
            return False
        status = task.get("status")
        if status in RETRYABLE_STATUSES or (allow_stalled and status == TASK_STATUS_PROCESSING):
            return True
        if status == TASK_STATUS_COMPLETED and not task.get("imageId"):
            result_json = task.get("result") or {}
            fallback = result_json.get("imageId") if isinstance(result_json, dict) else None
            if not fallback or not self.db.get_image(fallback):
                return True
        return False

    def retry_task(self, task_id, allow_stalled=False):
        """Retry a failed / cancelled task (OpenTu ``retryTask``).

        A task that is 「疑似卡住」 — still running, but it has used most
        of its time budget without finishing — may also be retried, but
        only when the caller says so (``allow_stalled``). The user asked
        for it explicitly by pressing 「提前重试」, so the queue does not
        decide on its own that a slow render is dead.

        The old attempt is **cancelled**, not merely abandoned: the worker
        that is still waiting upstream must not come back to life and
        write its result over the fresh attempt.
        """
        task = self.db.get_task(task_id)
        if not task:
            raise TaskError("任务不存在")
        status = task.get("status")
        if not self._can_retry(task, allow_stalled):
            raise TaskError("只有失败或已取消的任务可以重试")
        # The **old** execution keeps its cancellation — the worker that
        # was still running upstream must not come back to life. The new
        # attempt gets a fresh token and is therefore unaffected.
        old_token = task.get("executionToken") or ""
        self.db.update_task(
            task_id,
            status=TASK_STATUS_PENDING,
            phase=PHASE_SUBMITTING,
            progress=0,
            error="",
            error_code="",
            error_details_json="{}",
            result_json="",
            started_at=None,
            completed_at=None,
        )
        # A fresh token invalidates whatever the previous attempt was doing.
        self._new_execution_token(task_id)
        with self._lock:
            # The cancellation of the *old* execution is kept, and the
            # one of the new execution (if there was one) is removed.
            self._cancelled = {
                pair for pair in self._cancelled
                if pair[0] != task_id or pair[1] == old_token
            }
        # The old attempt is still running upstream — it has to be told
        # to stop, or it would deliver a picture that nobody wants (and
        # that the user was billed for).
        self._cancel_execution(task_id, old_token)
        self._executor.submit(self._delayed_run, task_id)
        self._emit(task_id, task_events.TASK_EVENT_UPDATED)
        return self._backfill_task_size(self.db.get_task(task_id))

    def cancel_task(self, task_id):
        """Cancel a pending or running task."""
        task = self.db.get_task(task_id)
        if not task:
            raise TaskError("任务不存在")
        if task.get("status") in TERMINAL_STATUSES:
            raise TaskError("任务已结束，无法取消")
        # The cancellation belongs to the **current** execution — a
        # later retry mints a new token and is not affected by it.
        self._cancel_execution(task_id, task.get("executionToken") or "")
        self.db.update_task(
            task_id,
            status=TASK_STATUS_CANCELLED,
            phase=PHASE_SUBMITTING,
            error_code=ERROR_CODE_CANCELLED,
            completed_at=_now(),
        )
        self._emit(task_id, task_events.TASK_EVENT_UPDATED)
        return self._backfill_task_size(self.db.get_task(task_id))

    def delete_task(self, task_id):
        deleted = self.db.delete_task(task_id)
        if deleted:
            self._forget_cancellations(task_id)
            self.events.publish(
                task_events.TASK_EVENT_DELETED, {"id": task_id},
                extra=self._counters_extra())
        return deleted

    def delete_tasks(self, task_ids):
        """Delete several tasks at once (OpenTu ``batchDeleteTasks``)."""
        ids = [tid for tid in (task_ids or []) if tid]
        if not ids:
            return 0
        removed = self.db.delete_tasks(ids)
        for task_id in ids:
            self._forget_cancellations(task_id)
            self.events.publish(
                task_events.TASK_EVENT_DELETED, {"id": task_id},
                extra=self._counters_extra())
        return removed

    def _forget_cancellations(self, task_id):
        """Drop the cancellation records of a task that is gone.

        The set of cancelled executions grew without a bound — every
        cancelled or timed-out task left an entry behind, and the
        entries were never removed. A long-running session ended up
        with thousands of them.
        """
        with self._lock:
            self._cancelled = {
                pair for pair in self._cancelled if pair[0] != task_id
            }

    def retry_tasks(self, task_ids):
        """Retry several tasks (OpenTu ``batchRetryTasks``)."""
        retried = []
        for task_id in task_ids or []:
            try:
                retried.append(self.retry_task(task_id))
            except TaskError:
                continue
        return retried

    def cancel_tasks(self, task_ids):
        """Cancel several tasks (OpenTu ``batchCancelTasks``)."""
        cancelled = []
        for task_id in task_ids or []:
            try:
                cancelled.append(self.cancel_task(task_id))
            except TaskError:
                continue
        return cancelled

    def clear_tasks(self, statuses):
        """Remove every task in one of ``statuses`` (OpenTu clear*Tasks).

        Every removed task gets its own ``taskDeleted`` event, the same way
        ``delete_tasks`` does. The event bus replays its history to every
        browser that connects, so a browser that reloads the page after the
        clear replays these deletions and drops the tasks — instead of
        replaying the stale ``taskFailed`` frame from before the clear and
        putting the deleted task back into the queue.
        """
        removed, ids = self.db.clear_tasks_by_status(statuses)
        for task_id in ids:
            self._forget_cancellations(task_id)
            self.events.publish(
                task_events.TASK_EVENT_DELETED, {"id": task_id},
                extra=self._counters_extra())
        return removed

    def list_tasks(self, status=None, include_archived=False, limit=200,
                   archived_only=False):
        tasks = self.db.list_tasks(
            status=status, include_archived=include_archived,
            limit=limit, archived_only=archived_only)
        return self._backfill_task_page(tasks)

    def _backfill_task_page(self, tasks):
        """Backfill a whole page with one library lookup.

        Each row that lacks its pixel size asks for its image's dimensions;
        collecting the ids first turns that into a single ``SELECT`` for
        the page instead of one per task.
        """
        tasks = list(tasks or [])
        if not tasks:
            return tasks
        wanted = []
        for task in tasks:
            if not task:
                continue
            result = task.get("result")
            if isinstance(result, dict) and (
                    _as_int(result.get("width"), 0) > 0
                    and _as_int(result.get("height"), 0) > 0):
                continue
            image_id = None
            if isinstance(result, dict):
                image_id = result.get("imageId")
            image_id = image_id or task.get("imageId")
            if image_id:
                wanted.append(image_id)
        sizes = self._image_dimensions_batch(wanted) if wanted else {}

        def lookup(image_id):
            try:
                return sizes.get(int(image_id))
            except (TypeError, ValueError):
                return None

        return [self._backfill_task_size(task, lookup) for task in tasks]

    def count_tasks(self, status=None):
        return self.db.count_tasks(status=status)

    def count_tasks_by_tab(self):
        """The counters of the queue panel — one number per tab.

        The browser renders the tab counters from this, not from the rows
        it happens to have loaded. A local tally would report the size of
        the *page* (the browser asks for at most ``limit`` rows) and not
        the size of the *queue*.

        The five tabs map onto the statuses like this:

            全部     every task that is not archived
            生成中   pending + processing
            失败     failed
            已完成   completed
            历史     every archived task

        A cancelled task counts towards 「全部」 only — there is no tab for
        it, exactly like in OpenTu.
        """
        by_status, archived = self.db.count_tasks_by_status()
        active = sum(by_status.get(status, 0) for status in ACTIVE_STATUSES)
        return {
            "all": sum(by_status.values()),
            "active": active,
            "failed": by_status.get(TASK_STATUS_FAILED, 0),
            "completed": by_status.get(TASK_STATUS_COMPLETED, 0),
            "archived": archived,
        }

    def counts_snapshot(self):
        """The tab counters *and* the revision of the snapshot.

        The HTTP answer carries both, so the browser can compare the
        counters of the list with the counters of an event and keep the
        newer of the two — the list and the event stream are two
        independent channels, and their snapshots are taken at different
        moments.
        """
        with self._lock:
            self._counts_revision += 1
            revision = self._counts_revision
        try:
            counts = self.count_tasks_by_tab()
        except Exception:  # noqa: BLE001 - the counters are a nicety
            counts = {}
        return counts, revision

    def get_task(self, task_id):
        return self._backfill_task_size(self.db.get_task(task_id))

    def list_batch_tasks(self, batch_id):
        """Every task in a batch (OpenTu ``batchId`` linkage)."""
        return self._backfill_task_page(self.db.list_batch_tasks(batch_id))

    def list_workflow_tasks(self, workflow_id):
        """Every task spawned by a workflow (OpenTu ``workflowId`` linkage)."""
        return self._backfill_task_page(self.db.list_workflow_tasks(workflow_id))

    def check_timeouts(self):
        """Fail tasks that ran past their type's time budget.

        Mirrors OpenTu ``useTaskExecutor.checkTimeouts()``: the watchdog walks
        the running tasks and fails the ones that exceeded
        ``TASK_TIMEOUT`` with a distinct timeout error code so the UI can
        tell a timeout apart from an ordinary failure.

        The watchdog covers **two** statuses:

        * ``processing`` — the task is running and blew its budget;
        * ``pending`` — the task never started at all. It was accepted
          but the worker never picked it up (the queue was saturated, or
          the worker died). Without this check such a task stayed
          ``pending`` **forever**: it showed no progress, no error and
          no timeout, and the user could only cancel it by hand.
        """
        now = time.time()
        expired = []
        # 只取**可能超时**的那两种状态。
        #
        # 旧代码每十秒把 500 行任务全拉出来，然后在 Python 里一个一个
        # 判断状态 —— 其中绝大多数是 completed / failed，它们根本不会
        # 超时，却每次都要从磁盘上读出来、组装成字典、再扔掉。
        #
        # 现在过滤在 SQL 里做。走 ``idx_tasks_status``，只取真正可能
        # 超时的那两行。
        for task in self.db.list_tasks(
            status=None, include_archived=False, limit=500,
            statuses=(TASK_STATUS_PROCESSING, TASK_STATUS_PENDING),
        ):
            status = task.get("status")
            if status == TASK_STATUS_PROCESSING:
                # The budget of a running task is measured from the
                # moment it started.
                started = task.get("startedAt") or task.get("createdAt")
                budget = TASK_TIMEOUT.get(
                    task.get("type") or "image",
                    IMAGE_GENERATION_TIMEOUT_MS) / 1000
            elif status == TASK_STATUS_PENDING:
                # A task that never started is measured from the moment
                # it was created. It gets the **same** budget — a task
                # that has not started after fifteen minutes is never
                # going to.
                started = task.get("createdAt")
                budget = TASK_TIMEOUT.get(
                    task.get("type") or "image",
                    IMAGE_GENERATION_TIMEOUT_MS) / 1000
            else:
                continue
            started_ts = _parse_timestamp(started)
            if started_ts is None:
                continue
            if now - started_ts < budget:
                continue
            expired.append((task, budget, started))

        for task, budget, started in expired:
            task_id = task["id"]
            # The cancellation belongs to the execution that was running
            # when the timeout hit — a later retry is not affected by it.
            self._cancel_execution(task_id, task.get("executionToken") or "")
            # Which segment the task was stuck in — the phase is the only
            # thing that tells "the upstream is still rendering" apart from
            # "the picture could not be fetched" (and the two need very
            # different fixes).
            phase = task.get("phase") or ""
            phase_label = TASK_PHASE_LABELS.get(phase, phase)
            details = {
                "phase": phase,
                "phaseLabel": phase_label,
                "timeoutSeconds": int(budget),
                "startedAt": started,
            }
            self.db.update_task(
                task_id,
                status=TASK_STATUS_FAILED,
                error="任务执行超时" + (f"（{phase_label}）" if phase_label else ""),
                error_code=ERROR_CODE_TIMEOUT,
                error_details_json=json.dumps(details, ensure_ascii=False),
                completed_at=_now(),
            )
            self._emit(task_id, task_events.TASK_EVENT_FAILED)
        return len(expired)

    # ── internals ────────────────────────────────────────────────────

    def _reject_duplicate(self, provider_id, model, prompt, params,
                          duplicate_group=None):
        """OpenTu rejects identical submissions inside a 5 s window.

        ``duplicate_group`` —— 调用方声明「这一组里的重复是**故意**的」。

        为什么需要它：批量画布按「每卡出几张」扇出时，同一张卡的
        N 个请求参数**完全一样**。没有这个口子，队列的 5 秒保护会把
        第 2..N 个当成「用户手抖双击」拒掉 —— 而那正是用户要的。

        但口子不能开太大：组与组之间（用户手抖点了两次「批量生成
        全部」）照样拒，否则用户会为同一批图付两次钱。所以规则是：

            * 同一个组里的重复 —— 放行（但只放行**一次**）；
            * 别的组来的重复 —— 照旧拒。

        放行一次就够了：N 个请求里第 2 个放行、第 3 个起就该被拒
        —— 不对，那会把 count=4 砍成 2。所以这个组内的重复要**全部**
        放行，但只对**同一个组**放行；组用完就从窗口里移除。

        实现上：组内第一个请求登记组名，之后同组的重复只要组还在
        窗口里就放行（并刷新组的时间戳，让整组一起过期）。
        """
        signature = json.dumps(
            [provider_id or "", model, prompt, params,
             _payload_context_signature(params)],
            ensure_ascii=False, sort_keys=True)
        now = time.time()
        with self._lock:
            for key, stamp in list(self._recent.items()):
                if now - stamp > DUPLICATE_SUBMISSION_WINDOW / 1000:
                    self._recent.pop(key, None)
            for key, stamp in list(self._recent_groups.items()):
                if now - stamp > DUPLICATE_SUBMISSION_WINDOW / 1000:
                    self._recent_groups.pop(key, None)

            if signature in self._recent:
                group = str(duplicate_group or "")
                if group and group in self._recent_groups:
                    # 同一个组里的重复 —— 放行。刷新组的时间戳，
                    # 让整组跟着这次提交一起过期。
                    self._recent_groups[group] = now
                    self._recent[signature] = now
                    return
                raise DuplicateTaskError("相同任务刚刚提交过，请稍后再试")

            self._recent[signature] = now
            if duplicate_group:
                self._recent_groups[str(duplicate_group)] = now

    def _resolve_provider_for_model(self, model):
        """Find the provider that owns ``model`` (model may be ``id::name``)."""
        name = model
        if "::" in model:
            name = model.split("::", 1)[1]
        try:
            providers = self.db.list_providers()
        except Exception:
            return None
        # A stopped supplier owns no model. OpenTu never routes a request to a
        # disabled profile (model-grouping.ts:118-122 drops its bucket from
        # the picker), so a task that names one of its models must not land
        # there either — it has to fall through to a supplier that is
        # actually enabled.
        enabled = [p for p in providers if p.get("enabled", True)]
        for provider in enabled:
            for entry in provider.get("models") or []:
                entry_name = entry.get("name") if isinstance(entry, dict) else entry
                if entry_name == name:
                    return provider
        return enabled[0] if enabled else None

    def _first_model(self, provider):
        models = provider.get("models") or []
        for entry in models:
            name = entry.get("name") if isinstance(entry, dict) else entry
            if name:
                return name
        return ""

    def _infer_type(self, provider, model):
        """Map a model name onto an OpenTu task type."""
        try:
            from . import api_config as api_config_module
        except ImportError:
            import api_config as api_config_module
        for entry in provider.get("models") or []:
            entry_name = entry.get("name") if isinstance(entry, dict) else entry
            if entry_name == model:
                capability = entry.get("capability") if isinstance(entry, dict) else None
                return _capability_to_task_type(capability)
        return _capability_to_task_type(api_config_module.guess_capability(model))

    def _binding_for(self, provider, model):
        """Return the hand-configured interface binding of ``model``.

        A model added through 「自定义模型」 may carry its own submit path,
        request template and response paths. When it does, the task runs
        through that custom interface instead of the built-in routes.
        """
        for entry in provider.get("models") or []:
            if not isinstance(entry, dict):
                continue
            if entry.get("name") != model:
                continue
            binding = entry.get("binding")
            if isinstance(binding, dict) and binding.get("submitPath"):
                return binding
        return None

    def _seedream_binding(self, provider, model):
        """The interface binding of ``model`` on ``provider``.

        The API configuration is the single source of truth for the route
        a model is called on (OpenTu
        ``provider-routing/binding-inference.ts``): Seedream 5.5 on a Tuzi
        profile reaches the v3 endpoint, every other Seedream model stays
        on ``/images/generations``.
        """
        try:
            from . import api_config as api_config_module
        except ImportError:  # pragma: no cover - the flat import layout
            import api_config as api_config_module
        binding = api_config_module.infer_binding_for_model(
            provider, model, "image")
        return binding if isinstance(binding, dict) else {}

    def _reference_image_limit(self, provider, model):
        """How many reference images ``model`` accepts.

        OpenTu derives the ceiling from the interface binding, never from a
        user setting: the binding is inferred from the provider type and the
        model id (``provider-routing/binding-inference.ts``) and the limit is
        read off its metadata (``text-binding-capabilities.ts:20-30``).

        A model the user configured by hand keeps its own binding — and its
        own declared ceiling — because that binding wins over the inference.
        """
        try:
            from . import api_config as api_config_module
        except ImportError:
            import api_config as api_config_module
        if not provider:
            return None
        model_id = model or ""
        capability = self._model_capability(provider, model_id)
        binding = api_config_module.infer_binding_for_model(
            provider, model_id, capability)
        if not binding:
            return None
        return api_config_module.get_binding_max_image_count(binding)

    def _model_capability(self, provider, model):
        """The capability recorded for ``model`` on ``provider``."""
        for entry in provider.get("models") or []:
            if not isinstance(entry, dict):
                continue
            if entry.get("name") == model:
                return entry.get("capability")
        return None

    # ── execution ────────────────────────────────────────────────────

    def _run_task(self, task_id):
        task = self.db.get_task(task_id)
        if not task:
            return
        provider = self._provider_for(task.get("providerId"))
        if provider is None:
            provider = self._resolve_provider_for_model(task.get("model"))
        if provider is None:
            self._fail(task_id, "找不到对应的供应商", ERROR_CODE_API_ERROR)
            return

        # The token is minted at creation/retry time. If it no longer matches
        # the row, a retry has superseded this attempt and every write below
        # must be dropped (OpenTu ``isCurrentTaskExecution``).
        token = task.get("executionToken") or ""
        if not self._is_current_execution(task_id, token):
            return

        # The token travels with the worker — every helper that only
        # knows the task id can then tell "this attempt was cancelled"
        # from "an earlier attempt of the same task was".
        self._local.execution_token = token

        self.db.update_task(task_id, status=TASK_STATUS_PROCESSING, started_at=_now())
        self._emit(task_id, task_events.TASK_EVENT_STATUS)
        started = time.time()
        try:
            # The cancellation is checked against **this** execution. A
            # task that was cancelled and then retried is not cancelled
            # any more — the new attempt has to run.
            self._raise_if_cancelled(task_id, token)
            task_type = task.get("type") or TASK_TYPE_IMAGE
            # A model with a hand-configured interface runs through that
            # interface — the built-in routes are skipped entirely.
            binding = self._binding_for(provider, task.get("model"))
            if binding:
                result = self._run_custom_task(task_id, provider, task, binding, task_type)
            elif task_type == TASK_TYPE_TEXT:
                result = self._run_text_task(task_id, provider, task)
            elif task_type == TASK_TYPE_VIDEO:
                result = self._run_video_task(task_id, provider, task)
            elif task_type == TASK_TYPE_AUDIO:
                result = self._run_audio_task(task_id, provider, task)
            elif self._is_async_image_task(provider, task):
                # The provider asked for the asynchronous picture route
                # (``/v1/videos`` + polling).
                result = self._run_async_image_task(task_id, provider, task)
            else:
                result = self._run_image_task(task_id, provider, task)
            self._raise_if_cancelled(task_id, token)
            # A retry may have replaced the task while this attempt was
            # running — the stale result must not be written.
            if not self._is_current_execution(task_id, token):
                return
            self._record_timings(task_id, total_ms=int((time.time() - started) * 1000))
            self._complete(task_id, result)
        except TaskCancelledError:
            self.db.update_task(
                task_id, status=TASK_STATUS_CANCELLED,
                error_code=ERROR_CODE_CANCELLED, completed_at=_now())
            self._emit(task_id, task_events.TASK_EVENT_UPDATED)
        except TaskError as exc:
            self._fail(task_id, str(exc), getattr(exc, "code", ERROR_CODE_API_ERROR),
                       getattr(exc, "details", None))
        except Exception as exc:  # noqa: BLE001 - surface any upstream failure
            self._fail(task_id, f"任务失败：{exc}", ERROR_CODE_API_ERROR)

    def _fail(self, task_id, message, code=ERROR_CODE_API_ERROR, details=None):
        self.db.update_task(
            task_id,
            status=TASK_STATUS_FAILED,
            error=message,
            error_code=code,
            error_details_json=json.dumps(details or {}, ensure_ascii=False),
            completed_at=_now(),
        )
        self._emit(task_id, task_events.TASK_EVENT_FAILED)

    def _complete(self, task_id, result):
        fields = {
            "status": TASK_STATUS_COMPLETED,
            "phase": PHASE_DOWNLOADING,
            "progress": 100,
            "completed_at": _now(),
        }
        if result.get("imageId"):
            fields["image_id"] = result["imageId"]
        if result.get("folderId"):
            fields["folder_id"] = result["folderId"]
        if result.get("remoteTaskId"):
            fields["remote_id"] = result["remoteTaskId"]
        # 完成事件先把结果图 id 推给前端；generation info（含 hidden_in_gallery）
        # 随后才写入。若前端在这两步之间刷新详情，旧任务会因 image_id 为空
        # 被误判为“结果已删除”，所以这里只按任务行自身判断，不查图片表。
        stored = task_result.sanitize_result(result)
        self.db.update_task(task_id, result_json=json.dumps(stored, ensure_ascii=False), **fields)
        self._emit(task_id, task_events.TASK_EVENT_COMPLETED)

    def _run_custom_task(self, task_id, provider, task, binding, task_type):
        """Run a task through a hand-configured interface.

        This is the server-side counterpart of OpenTu's
        ``manual-http-template.ts``: the request body is rendered from the
        user's template, sent to the configured path, and the answer is read
        back through the configured response paths. An upstream that answers
        with a task id is polled until it produces a result.
        """
        manual_http = (binding.get("metadata") or {}).get("manualHttp") or {}
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        submit_path = str(binding.get("submitPath") or "").strip()
        if not submit_path:
            raise TaskError("自定义接口缺少请求地址")
        strategy = binding.get("baseUrlStrategy") or "preserve"
        url = manual_http_module.resolve_submit_url(base_url, submit_path, strategy)

        params = task.get("params") or {}
        upstream_prompt = _upstream_prompt(task)
        mask_ref_custom = _resolve_mask_reference(
            params.get("refs") or [], db=getattr(self, "db", None))
        mask_image_var = None
        if mask_ref_custom is not None:
            try:
                mask_image_var = _reference_data_url(
                    mask_ref_custom, provider, False, index=1)
            except Exception:
                mask_image_var = str(mask_ref_custom.get("value") or "")
        variables = manual_http_module.build_variables(
            model=task.get("model"),
            prompt=upstream_prompt,
            messages=[{"role": "user", "content": upstream_prompt}],
            images=params.get("images") or [],
            mask_image=mask_image_var,
            size=params.get("size"),
            width=params.get("width"),
            height=params.get("height"),
            aspect_ratio=params.get("aspectRatio"),
            resolution=params.get("resolution"),
            quality=params.get("quality"),
            duration=params.get("duration"),
            params=params,
        )

        self._set_phase(task_id, PHASE_SUBMITTING, progress=10)
        headers, query_extra = _auth_headers(provider)
        for key, value in (manual_http.get("headers") or {}).items():
            headers[str(key)] = str(value)

        body_type = manual_http.get("bodyType") or "json"
        data = self._request_custom(
            url, method=manual_http.get("method") or "POST",
            headers=headers, query_extra=query_extra,
            manual_http=manual_http, variables=variables, provider=provider,
            body_type=body_type,
        )

        response_paths = manual_http.get("responsePaths") or {}
        poll_response_paths = manual_http.get("pollResponsePaths") or {}
        response_kind = manual_http.get("responseKind") or _custom_response_kind(task_type)

        # An async upstream answers with a task id instead of a result — poll
        # it until the configured poll path yields the media. The polling
        # answer is read through the *poll* response paths, which may point
        # at a different field than the initial answer (e.g. `result.url`
        # rather than `url`).
        poll_path = str(binding.get("pollPathTemplate") or "").strip()
        if poll_path:
            remote_task_id = manual_http_module.normalize_task_response(
                data, response_paths).get("taskId")
            if remote_task_id:
                data, poll_response_paths = self._poll_custom(
                    task_id, provider, base_url, poll_path, remote_task_id,
                    strategy, manual_http, response_paths, task_type)

        if response_kind == "text":
            text = manual_http_module.normalize_text_response(data, response_paths)
            self._set_phase(task_id, PHASE_DOWNLOADING, progress=90)
            return {"type": "text", "text": text, "raw": data}

        if response_kind == "image":
            urls, b64_values = manual_http_module.normalize_image_response(
                data, poll_response_paths or response_paths)
            if not urls and not b64_values:
                raise TaskError("自定义接口未按配置返回图片结果")
            if b64_values and not urls:
                kind, value = "b64", b64_values[0]
            else:
                kind, value = "url", urls[0]
            self._set_phase(task_id, PHASE_DOWNLOADING, progress=80)
            path = self._materialize_image(kind, value, provider)
            try:
                image_id = self._import_into_library(path, task)
            finally:
                # The staging file is redundant once the picture is in the
                # library.
                self._discard_temp_file(path)
            return {
                "type": "image",
                "path": self._library_filepath(image_id) or path,
                "imageId": image_id,
                "folderId": self._resolve_folder_id(task),
                "raw": data,
            }

        # Video / audio — the result is a media link the queue surfaces.
        normalized = manual_http_module.normalize_task_response(
            data, poll_response_paths or response_paths)
        media_url = normalized.get("resultUrl") or normalized.get("audioUrl")
        if not media_url:
            raise TaskError("自定义接口未按配置返回媒体结果")
        self._set_phase(task_id, PHASE_DOWNLOADING, progress=90)
        return {
            "type": "audio" if response_kind == "audio" else "video",
            "url": media_url,
            "raw": data,
        }

    def _poll_custom(self, task_id, provider, base_url, poll_path, remote_task_id,
                     strategy, manual_http, response_paths, task_type):
        """Poll a custom interface until it exposes the result."""
        url = manual_http_module.resolve_poll_url(
            base_url, poll_path, remote_task_id, strategy)
        headers, query_extra = _auth_headers(provider)
        for key, value in (manual_http.get("headers") or {}).items():
            headers[str(key)] = str(value)

        deadline = time.time() + (TASK_TIMEOUT.get(task_type, IMAGE_GENERATION_TIMEOUT_MS) / 1000)
        progress = 40
        poll_paths = manual_http.get("pollResponsePaths") or response_paths
        while time.time() < deadline:
            self._raise_if_cancelled(task_id)
            time.sleep(POLL_INTERVAL)
            data = self._request_custom(
                url, method="GET", headers=headers, query_extra=query_extra,
                manual_http=manual_http, variables={"taskId": remote_task_id},
                provider=provider, body_type="none",
            )
            normalized = manual_http_module.normalize_task_response(data, poll_paths)
            if normalized.get("resultUrl") or normalized.get("audioUrl"):
                return data, poll_paths
            status = str(normalized.get("status") or "").lower()
            if status in ("failed", "error", "cancelled"):
                raise TaskError(normalized.get("error") or "上游任务失败")
            if status in ("completed", "succeeded"):
                return data, poll_paths
            progress = min(progress + 5, 95)
            self._set_phase(task_id, PHASE_POLLING, progress=progress)
        raise TaskError("上游任务超时")

    def _request_custom(self, url, method, headers, query_extra, manual_http,
                        variables, provider, body_type):
        """Send a custom-interface request and return the decoded answer."""
        if httpx is None:
            raise TaskError("缺少 httpx 依赖，无法执行生成任务")
        params = {}
        if query_extra:
            params[query_extra[0]] = query_extra[1]
        request_headers = dict(headers or {})
        request_headers.pop("Content-Type", None)

        body = None
        if body_type == "form-data":
            fields = manual_http.get("formFields") or []
            # The attachments of a FormData request have to live inside the
            # library — a template must not be able to attach an arbitrary
            # file of the machine.
            library_root = os.path.dirname(os.path.abspath(self.db.db_path))
            data = manual_http_module.build_form_data(
                fields, variables, library_root=library_root)
            body = data
        elif body_type in ("json", "raw"):
            rendered = manual_http_module.build_request_body(
                manual_http.get("bodyTemplate"), variables)
            if rendered is not None:
                if isinstance(rendered, str):
                    body = rendered.encode("utf-8")
                    request_headers["Content-Type"] = (
                        "text/plain;charset=UTF-8" if body_type == "raw"
                        else "application/json")
                else:
                    body = json.dumps(rendered, ensure_ascii=False).encode("utf-8")
                    request_headers["Content-Type"] = "application/json"

        try:
            with image_http.build_client(provider, timeout=REQUEST_TIMEOUT) as client:
                response = client.request(
                    str(method or "POST").upper(), url,
                    headers=request_headers, params=params or None, data=body,
                )
        except Exception as exc:
            raise TaskError(f"请求失败：{exc}")
        if response.status_code >= 400:
            raise self._upstream_error(response, None)
        try:
            return response.json()
        except ValueError:
            raise TaskError("上游返回的不是合法 JSON")

    def _run_text_task(self, task_id, provider, task):
        """Chat / completion call (OpenAI-compatible ``/chat/completions``).

        Reference images attached to the composer travel with the prompt, the
        way OpenTu builds a multimodal user message
        (fallback-executor.ts:1140-1156):

        * OpenAI-compatible: the user message content becomes an array of
          parts — a ``text`` part followed by one ``image_url`` part per
          reference.
        * Gemini: the content parts become ``inline_data`` blocks.

        A text model that does not accept images still gets the plain string
        content, so nothing breaks for providers without vision support.
        """
        self._set_phase(task_id, PHASE_SUBMITTING, progress=10)
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        api_format = provider.get("apiFormat") or "openai"
        params = task.get("params") or {}
        refs = params.get("refs") or []

        if api_format == "gemini":
            url = f"{base_url}/models/{task.get('model')}:generateContent"
        else:
            url = build_api_url(base_url, "/chat/completions")

        # Materialise the references once: a gallery id resolves to the file
        # on disk, an uploaded image is already a data URL.
        keep_original = self._keep_original_image(params)
        images = []
        for index, ref in enumerate(refs):
            # A reference that cannot be read is reported by its number
            # instead of being dropped silently (OpenTu
            # ``apiCalls.ts:296-305``).
            data, mime = _read_reference_for_upload(
                ref, provider, keep_original, index=index + 1)
            images.append({
                "data_url": "data:" + mime + ";base64," + base64.b64encode(data).decode("ascii"),
                "base64": base64.b64encode(data).decode("ascii"),
                "mime": mime,
            })

        messages = []
        system_prompt = params.get("systemPrompt")
        if system_prompt:
            messages.append({"role": "system", "content": system_prompt})

        upstream_prompt = _upstream_prompt(task)
        if images:
            # OpenAI-compatible multimodal message: a text part plus one
            # image_url part per reference (fallback-executor.ts:1141-1148).
            content = [{"type": "text", "text": upstream_prompt}]
            for image in images:
                content.append({"type": "image_url", "image_url": {"url": image["data_url"]}})
            messages.append({"role": "user", "content": content})
        else:
            messages.append({"role": "user", "content": upstream_prompt})

        payload = {"model": task.get("model"), "messages": messages}
        headers, query_extra = _auth_headers(provider)
        if api_format == "gemini":
            headers["x-goog-api-key"] = (provider.get("apiKey") or "").strip()
            # Gemini takes the same parts under its own key names.
            parts = [{"text": upstream_prompt}]
            for image in images:
                parts.append({
                    "inline_data": {
                        "mime_type": image["mime"],
                        "data": image["base64"],
                    }
                })
            payload = {"contents": [{"parts": parts}]}

        data = self._request(url, headers, query_extra, payload, provider)
        text = _extract_text(data)
        self._set_phase(task_id, PHASE_DOWNLOADING, progress=90)
        return {"type": "text", "text": text, "raw": data}

    def _is_async_image_task(self, provider, task):
        """Whether this picture task must take the asynchronous route.

        The provider-level 「图片优先使用异步接口」 switch turns every
        picture model it serves into an asynchronous one (OpenTu
        ``binding-inference.ts:187-192``). The inferred binding is the
        single source of truth — the same one the composer reads its
        reference-image ceiling from.
        """
        if (task.get("type") or TASK_TYPE_IMAGE) != TASK_TYPE_IMAGE:
            return False
        if not provider.get("preferAsyncImageEndpoint"):
            return False
        try:
            from . import api_config as api_config_module
        except ImportError:  # pragma: no cover - the flat import layout
            import api_config as api_config_module
        binding = api_config_module.infer_binding_for_model(
            provider, task.get("model"), TASK_TYPE_IMAGE)
        return bool(binding) and binding.get("protocol") == "openai.async.media"

    def _run_async_image_task(self, task_id, provider, task):
        """Asynchronous picture generation (``/v1/videos`` + polling).

        Mirrors OpenTu's ``openai.async.media`` dialect
        (``binding-inference.ts:539-552``): the submission answers with a
        remote task id, and the picture is polled from ``/videos/{taskId}``
        until the provider exposes it.
        """
        self._set_phase(task_id, PHASE_SUBMITTING, progress=10)
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        params = task.get("params") or {}
        refs = params.get("refs") or []
        keep_original = self._keep_original_image(params)

        # The model id the upstream is asked for — the Tuzi gateway knows
        # the models under their canonical spelling (see
        # ``magpie/image_model_alias.py``).
        submit_model = image_model_alias.resolve_submit_model(
            task.get("model"), provider)

        url = build_api_url(base_url, "/videos")
        payload = {
            "model": submit_model,
            "prompt": _upstream_prompt(task),
        }

        # The references travel as data URLs inside the body — the same
        # shape the Tuzi JSON dialect uses (``tuzi.image.gpt-edit-json``).
        if refs:
            self._set_phase(task_id, PHASE_UPLOADING, progress=5)
            images = []
            for index, ref in enumerate(refs):
                images.append(
                    _reference_data_url(ref, provider, keep_original,
                                        index=index + 1))
            if images:
                payload["image"] = images

        upstream_size = resolve_upstream_image_size(
            task.get("model"), params, task_type="image")
        if upstream_size:
            payload["size"] = upstream_size

        requested_count = image_params.resolve_image_count(params.get("n"))
        if requested_count:
            payload["n"] = requested_count

        try:
            image_params.validate_output_combination(params)
        except image_params.ImageParameterError as exc:
            raise TaskError(str(exc))
        payload.update(image_params.build_advanced_image_fields(
            params,
            model=task.get("model"),
            supports_transparent=supports_transparent_background(
                task.get("model")),
        ))

        headers, query_extra = _auth_headers(provider)
        data = self._request(url, headers, query_extra, payload, provider)

        media_url = _extract_media_url(data)
        remote_task_id = _extract_task_id(data)
        if media_url is None and remote_task_id:
            self.db.update_task(task_id, remote_id=remote_task_id)
            self._set_phase(task_id, PHASE_POLLING, progress=40)
            data = self._poll_in_pool(lambda: self._poll_for_media_result(
                task_id, provider, base_url, remote_task_id, "/videos"))
            media_url = _extract_media_url(data)

        if media_url is None:
            raise TaskError("上游响应中没有找到图片结果")

        self._set_phase(task_id, PHASE_DOWNLOADING, progress=90)
        # The picture has to be **downloaded and imported** — the upstream
        # URL alone is not the result. The sync path does the same
        # (``_run_image_task``), and without the import the gallery stayed
        # empty: the task said 「完成」 but the picture was nowhere.
        download_started = time.time()
        path = self._materialize_image("url", media_url, provider)
        self._record_timings(
            task_id, download_ms=int((time.time() - download_started) * 1000))
        try:
            image_id = self._import_into_library(path, task)
        finally:
            # The temporary file was only a staging area — the picture now
            # lives in the library (``image_id``).
            self._discard_temp_file(path)
        return {
            "type": "image",
            "url": media_url,
            "path": self._library_filepath(image_id) or path,
            "imageId": image_id,
            "folderId": self._resolve_folder_id(task),
            "remoteTaskId": remote_task_id,
            "raw": data,
        }

    def _run_image_task(self, task_id, provider, task):
        """Image generation call (OpenAI-compatible ``/images/generations``).

        When the composer attached reference images the call is redirected to
        ``/images/edits`` (multipart, OpenTu ``image-mask-submission.ts``
        behaviour): a task without references must stay on the pure-generation
        endpoint so text-to-image providers keep working unchanged.
        """
        self._set_phase(task_id, PHASE_SUBMITTING, progress=10)
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        api_format = provider.get("apiFormat") or "openai"
        params = task.get("params") or {}
        refs = params.get("refs") or []
        # The OpenTu 「保留原图」 switch: with it off (the default) a
        # reference bigger than 1 MB is compressed for the submission.
        keep_original = self._keep_original_image(params)
        # The model id the upstream is asked for. On a TuZi gateway the
        # ``gemini-3.1-flash-image-preview-<tier>`` spelling loses the
        # aspect ratio (the gateway answers with its own default shape no
        # matter what the body says) — the equivalent
        # ``nano-banana-2-<tier>`` spelling forwards it. The two are the
        # same model and are billed in the same group, so the mapping
        # costs the user nothing (see ``magpie/image_model_alias.py``).
        submit_model = image_model_alias.resolve_submit_model(
            task.get("model"), provider)
        upload_started = time.time()
        if refs:
            self._set_phase(task_id, PHASE_UPLOADING, progress=5)
        _reset_reference_compression()

        upstream_prompt = _upstream_prompt(task)
        # Set when the request asks for the native Seedream layer
        # decomposition — the answer then carries one entry per layer
        # instead of a single picture.
        seedream_layer_mode = False
        if api_format == "gemini":
            url = f"{base_url}/models/{submit_model}:generateContent"
            mask_ref_gemini = _resolve_mask_reference(refs, db=getattr(self, "db", None))
            gemini_prompt = upstream_prompt
            if mask_ref_gemini is not None:
                gemini_prompt += (
                    "\n\n[局部编辑蒙版说明]\n"
                    "最后一张图是与原图逐像素对齐的黑白蒙版，不是照片：纯白色区域是唯一允许修改的范围，"
                    "纯黑色区域是原图的对应像素，必须逐像素100%保持原样，严禁重绘、改色、移动或模糊黑色区域的任何内容"
                    "（背景、其他物体、构图、文字与细节全部不变）。只在白色区域内按上述要求调整，"
                    "并让白色区域边缘与原图自然过渡；不得在黑色区域留下任何改动痕迹。"
                )
            parts = [{"text": gemini_prompt}]
            reference_count = 0
            for ref in refs:
                # A reference that cannot be read, or whose format the
                # upstream would reject, is reported by its number
                # instead of being dropped silently (OpenTu
                # ``apiCalls.ts:296-305``).
                reference_count += 1
                data, mime = _read_reference_for_upload(
                    ref, provider, keep_original, index=reference_count)
                parts.append({
                    "inline_data": {"mime_type": mime, "data": base64.b64encode(data).decode("ascii")}
                })
            if mask_ref_gemini is not None:
                mask_data_g, mask_mime_g = _read_reference_for_upload(
                    mask_ref_gemini, provider, keep_original, index=reference_count + 1)
                parts.append({
                    "inline_data": {"mime_type": mask_mime_g, "data": base64.b64encode(mask_data_g).decode("ascii")}
                })
            # OpenTu validates the Nano Banana 2.1 parameters before the
            # request is sent, so an unsupported value produces a clear
            # message instead of an opaque upstream error
            # (``utils/gemini-api/services.ts:269-279``).
            try:
                gemini_image_size.validate_nano_banana_21_params(
                    params, task.get("model"), reference_count)
            except gemini_image_size.GeminiImageParameterError as exc:
                raise TaskError(str(exc))
            # NB3: 原始 refs 超限零提交（params.refs 已被截断，需用截断前计数）
            try:
                gemini_image_size.validate_nano_banana_3_params(
                    params, task.get("model"), len(refs))
            except gemini_image_size.GeminiImageParameterError as exc:
                raise TaskError(str(exc))
            payload = {"contents": [{"parts": parts}]}
            # Native Gemini endpoints classify the *pixel tier* from the
            # top-level ``size`` field. ``generationConfig.imageConfig``
            # alone is metadata: without ``size`` the gateway silently
            # answers 1K even when the composer asked for 2K/4K.
            upstream_size = resolve_upstream_image_size(
                task.get("model"), params, task_type="image")
            if upstream_size and upstream_size != "auto":
                payload["size"] = upstream_size
            # The Gemini endpoint carries the ratio and the resolution tier
            # in its ``generationConfig`` (OpenTu
            # ``packages/drawnix/src/utils/gemini-api/services.ts:329-341``).
            payload["generationConfig"] = (
                gemini_image_size.build_gemini_image_config(
                    params, task.get("model")))
        elif flux_3_image.is_flux_3_model(task.get("model")):
            # Flux 3 does not speak the generic image dialect: it wants the
            # ratio under ``aspect_ratio`` and the tier under
            # ``resolution``. The references travel as JSON, not as a
            # multipart edit (OpenTu
            # ``services/model-adapters/tuzi-flux-3-image-adapter.ts``).
            url = build_api_url(base_url, "/images/generations")
            references = []
            for index, ref in enumerate(refs):
                references.append(
                    _reference_data_url(ref, provider, keep_original,
                                        index=index + 1))
            try:
                payload = flux_3_image.build_flux_3_image_request_body(
                    params, upstream_prompt, task.get("model"),
                    reference_images=references)
            except flux_3_image.Flux3Error as exc:
                raise TaskError(str(exc))
        elif refs and gemini_image_size.is_gemini_image_model(
                task.get("model")):
            # The Gemini family carries its references *inside* the JSON body
            # (``image: [urls]``) and still submits to
            # ``/images/generations`` — it never speaks the multipart edit
            # dialect of the GPT Image family (OpenTu
            # ``services/model-adapters/default-adapters.ts:162-243`` and
            # ``utils/gemini-api/services.ts:378-388``).
            #
            # Sending it to ``/images/edits`` instead would both change the
            # endpoint the upstream expects and push the request through the
            # GPT Image edit sizes, which only know three sizes and collapse
            # every landscape ratio onto ``1536x1024`` (3:2).
            url = build_api_url(base_url, "/images/generations")
            mask_ref_json = _resolve_mask_reference(refs, db=getattr(self, "db", None))
            json_prompt = upstream_prompt
            if mask_ref_json is not None:
                json_prompt += (
                    "\n\n[局部编辑蒙版说明]\n"
                    "最后一张图是与原图逐像素对齐的黑白蒙版，不是照片：纯白色区域是唯一允许修改的范围，"
                    "纯黑色区域是原图的对应像素，必须逐像素100%保持原样，严禁重绘、改色、移动或模糊黑色区域的任何内容"
                    "（背景、其他物体、构图、文字与细节全部不变）。只在白色区域内按上述要求调整，"
                    "并让白色区域边缘与原图自然过渡；不得在黑色区域留下任何改动痕迹。"
                )
            payload = {
                "model": submit_model,
                "prompt": json_prompt,
            }
            references = []
            for index, ref in enumerate(refs):
                references.append(
                    _reference_data_url(ref, provider, keep_original,
                                        index=index + 1))
            if mask_ref_json is not None:
                references.append(
                    _reference_data_url(mask_ref_json, provider, keep_original,
                                        index=len(references) + 1))
            payload["image"] = references

            # The pixel size the upstream should be asked for. The Gemini
            # family is tier-aware: the Tuzi gateway classifies the tier
            # from the ``size`` field, so the ratio has to be resolved for
            # the selected tier (OpenTu
            # ``utils/gemini-image-size.ts:64-82``).
            #
            # An automatic ratio is not sent at all — the upstream picks the
            # ratio itself (OpenTu ``utils/gemini-api/services.ts:377-382``).
            upstream_size = resolve_upstream_image_size(
                task.get("model"), params, task_type="image")
            if upstream_size and upstream_size != "auto":
                payload["size"] = upstream_size

            # The count travels as ``n`` — the same way the reference-free
            # branch sends it (OpenTu ``utils/gemini-api/services.ts:395-401``).
            requested_count = image_params.resolve_image_count(
                params.get("n"))
            if requested_count:
                payload["n"] = requested_count

            # The resolution tier travels as ``quality`` and is repeated in
            # ``generationConfig.imageSize`` — the gateway reads the tier
            # from the pixel ``size``, so both have to agree (OpenTu
            # ``utils/gemini-api/services.ts:386-393``).
            tier = gemini_image_size.resolve_gemini_image_tier(
                params, task.get("model"))
            if tier:
                payload["quality"] = tier
                generation_config = _gemini_generation_config(
                    params, task.get("model"), base_url, tier)
                if generation_config:
                    payload["generationConfig"] = generation_config
        elif seedream_image.is_seedream_model(task.get("model")):
            # The Seedream family speaks its own dialect: the references
            # travel inside the JSON body (``image``), never as a
            # multipart upload, and the pixel size comes from the ratio
            # table of the requested tier (OpenTu
            # ``services/model-adapters/seedream-adapter.ts``).
            #
            # The route is not hard-coded here — the API configuration is
            # the single source of truth: the binding inference knows
            # whether the model reaches the Tuzi v3 endpoint
            # (``POST /api/v3/images/generations`` with the trailing
            # ``/v1`` stripped — ``baseUrlStrategy: 'trim-v1'``) or the
            # ordinary ``/images/generations`` (OpenTu
            # ``services/provider-routing/binding-inference.ts:416-490``).
            references = []
            for index, ref in enumerate(refs):
                references.append(
                    _reference_data_url(ref, provider, keep_original,
                                        index=index + 1))

            binding = self._seedream_binding(provider, task.get("model"))
            submit_path = str(binding.get("submitPath")
                              or "/images/generations")
            # Without an explicit strategy the address keeps its ``/v1``
            # segment — that is what the ordinary image route expects.
            base_url_strategy = str(binding.get("baseUrlStrategy")
                                    or "ensure-v1")
            url = manual_http_module.resolve_submit_url(
                base_url, submit_path, base_url_strategy)

            if seedream_image.is_seedream_flash_model(task.get("model")):
                # Seedream 5.0 Flash has its own dialect (OpenTu
                # ``services/model-adapters/seedream-flash-adapter.ts``).
                try:
                    payload = seedream_image.build_seedream_flash_body(
                        task.get("model"), upstream_prompt,
                        params.get("size"), params, references)
                except seedream_image.SeedreamParameterError as exc:
                    raise TaskError(str(exc))
            elif (seedream_image.is_seedream_55_model(task.get("model"))
                  and seedream_image.read_boolean(
                      params.get("layer_decomposition"))):
                # The native layer decomposition (OpenTu
                # ``services/layer-decomposition/provider.ts:628-666``):
                # exactly one source picture, and the answer carries one
                # entry per layer.
                try:
                    payload = seedream_image.build_seedream_55_layer_body(
                        task.get("model"), upstream_prompt, references,
                        max_layers=params.get("layer_max_layers"),
                        text_recognition=seedream_image.read_boolean(
                            params.get("layer_text_recognition")))
                except seedream_image.SeedreamParameterError as exc:
                    raise TaskError(str(exc))
                seedream_layer_mode = True
            elif seedream_image.is_seedream_55_model(task.get("model")):
                try:
                    size = seedream_image.resolve_seedream_55_size(
                        params.get("size"), params.get("aspect_ratio"))
                    payload = seedream_image.build_seedream_55_body(
                        task.get("model"), upstream_prompt, size, params,
                        references)
                except seedream_image.SeedreamParameterError as exc:
                    # An unsupported value is rejected *before* the
                    # request is sent, so the user gets a clear message
                    # instead of an opaque upstream HTTP 400.
                    raise TaskError(str(exc))
            else:
                size = seedream_image.resolve_seedream_legacy_size(
                    params.get("size") or params.get("aspectRatio"),
                    params.get("seedream_quality"))
                payload = seedream_image.build_seedream_legacy_body(
                    task.get("model"), upstream_prompt, size, params,
                    references)
        elif refs:
            # Which dialect does this provider speak?
            #
            # OpenTu routes a reference image to ``/images/edits`` only
            # when a mask is present (or a GIF edit is asked for);
            # everything else is a JSON ``/images/generations`` request
            # with ``image: [...]`` (OpenTu
            # ``tuzi-gpt-image-adapter.ts:342-349`` and
            # ``docs/PROVIDER_IMAGE_ENDPOINT_404_LESSONS.md``).
            #
            # The Tuzi gateway answers a multipart upload on
            # ``/images/edits`` with a stall or a 404 — the request body
            # is several megabytes — while the very same picture as JSON
            # sails through. That is why text-to-image worked on every
            # machine while image-to-image timed out everywhere.
            compatibility = api_config_module.resolve_image_api_compatibility(
                provider, task.get("model"))
            mask_ref = _resolve_mask_reference(
                refs, db=getattr(self, "db", None))
            gif_edit = gpt_image_26.is_gpt_image_26_gif_edit_request(
                params, upstream_prompt, has_reference_images=True)
            if (compatibility == "tuzi-gpt-image"
                    and mask_ref is None and not gif_edit):
                # The JSON dialect: the references travel as data URLs
                # inside the body.
                url = build_api_url(base_url, "/images/generations")
                payload = {
                    "model": submit_model,
                    "prompt": upstream_prompt,
                }
                images = []
                for index, ref in enumerate(refs):
                    images.append(
                        _reference_data_url(ref, provider, keep_original,
                                            index=index + 1))
                if images:
                    payload["image"] = images

                upstream_size = resolve_upstream_image_size(
                    task.get("model"), params, task_type="image")
                if upstream_size:
                    payload["size"] = upstream_size

                requested_count = image_params.resolve_image_count(
                    params.get("n"))
                if requested_count:
                    payload["n"] = requested_count

                official_quality = resolve_official_gpt_image_quality(
                    params, task.get("model"))
                if official_quality:
                    payload["quality"] = official_quality

                # The input fidelity only travels when the request
                # actually carries a reference image — the upstream has
                # nothing to compare against otherwise (OpenTu
                # ``tuzi-gpt-image-adapter.ts:264-266``):
                #
                #   if (isGPTImage26ModelId(options.model) &&
                #       request.referenceImages?.length &&
                #       request.inputFidelity) {
                #     body.input_fidelity = request.inputFidelity;
                #   }
                #
                # The model condition matters: for the older GPT Image
                # family the fidelity belongs to the **edit** endpoint
                # only, and the JSON generation body must not carry it.
                if images and gpt_image_26.is_gpt_image_26_model(
                        task.get("model")):
                    fidelity = image_params.resolve_input_fidelity(
                        params.get("input_fidelity")
                        or params.get("inputFidelity"))
                    if fidelity:
                        payload["input_fidelity"] = fidelity

                # The random seed. It is optional — an empty field lets
                # the upstream pick one.
                seed = image_params.resolve_seed(params.get("seed"))
                if seed is not None:
                    payload["seed"] = seed

                try:
                    image_params.validate_output_combination(params)
                except image_params.ImageParameterError as exc:
                    raise TaskError(str(exc))
                payload.update(image_params.build_advanced_image_fields(
                    params,
                    model=task.get("model"),
                    supports_transparent=supports_transparent_background(
                        task.get("model")),
                ))
            else:
                # Official OpenAI (and every masked edit) keeps the
                # multipart dialect.
                url = build_api_url(base_url, "/images/edits")
                payload = None  # multipart; see below
        elif gpt_image_26.is_gpt_image_26_model(task.get("model")):
            # The GPT Image 2.6 family has its own request dialect: the
            # verified parameters only, ``response_format`` for the ``-1k``
            # channel alone, and the parameter GIF always with
            # ``size=auto`` (OpenTu ``gpt-image-26-request.ts:68-205``).
            url = build_api_url(base_url, "/images/generations")
            try:
                payload = gpt_image_26.build_gpt_image_26_body(
                    task.get("model"), upstream_prompt,
                    params.get("size") or params.get("aspectRatio"),
                    params)
            except gpt_image_26.GPTImage26ParameterError as exc:
                # An unsupported combination is rejected *before* the
                # request is sent, so the user gets a clear message
                # instead of an opaque upstream HTTP 400.
                raise TaskError(str(exc))
        else:
            url = build_api_url(base_url, "/images/generations")
            payload = {
                "model": submit_model,
                "prompt": upstream_prompt,
            }
            upstream_size = resolve_upstream_image_size(
                task.get("model"), params, task_type="image")
            if upstream_size:
                payload["size"] = upstream_size

            # OpenTu never turns the composer's ``count`` into the upstream
            # ``n`` — the count has already been split into one task per
            # output (OpenTu ``queue-utils.ts:165-185``), and the MCP tool
            # asserts that the count is *not* passed as the adapter's ``n``
            # (``mcp/tools/__tests__/image-generation.test.ts:256-285``).
            # Magpie stores a single image per task, so sending ``n`` as
            # well would make the upstream produce images that are thrown
            # away. Only an explicit ``n`` reaches the upstream, and only
            # within the 1..10 window the endpoint accepts (OpenTu
            # ``getRequestedCount``, ``tuzi-gpt-image-adapter.ts:80-88``).
            requested_count = image_params.resolve_image_count(
                params.get("n"))
            if requested_count:
                payload["n"] = requested_count

            # The random seed. The upstream picks one when the field is
            # absent, so it only travels when the user actually set it
            # (OpenTu keeps the seed on ``GenerationParams``,
            # ``core.types.ts:221``).
            seed = image_params.resolve_seed(params.get("seed"))
            if seed is not None:
                payload["seed"] = seed

            # The GPT Image 2 family keeps its automatic ratio when the
            # composer picked "自动": the upstream picks the ratio itself and
            # the tier travels as ``generationConfig.imageSize`` instead of
            # as a pixel size (OpenTu ``tuzi-gpt-image-adapter.ts:121-147,
            # 198-203``).
            if resolve_gpt_image_automatic_ratio(task.get("model"), params):
                payload["size"] = "auto"
                tier = resolve_image_resolution_tier(params)
                generation_config = _gemini_generation_config(
                    params, task.get("model"), base_url, tier)
                if generation_config:
                    payload["generationConfig"] = generation_config

            # The Gemini family sends its resolution tier as ``quality`` and
            # repeats it in ``generationConfig.imageSize`` — the Tuzi gateway
            # reads the tier from the pixel ``size``, so both have to agree
            # (OpenTu ``utils/gemini-api/services.ts:377-393`` and
            # ``services/model-adapters/tuzi-gpt-image-adapter.ts:198-203``).
            #
            # The GPT Image family uses ``quality`` for its own official
            # quality (low / medium / high), which must not be overwritten.
            tier = gemini_image_size.resolve_gemini_image_tier(
                params, task.get("model"))
            if tier and gemini_image_size.is_gemini_image_model(
                    task.get("model")):
                payload["quality"] = tier
                generation_config = _gemini_generation_config(
                    params, task.get("model"), base_url, tier)
                if generation_config:
                    payload["generationConfig"] = generation_config
            else:
                # The GPT Image family carries its own official quality, and
                # the two top levels are reserved for the extended 2.5
                # models (OpenTu ``resolveOfficialGPTImageQuality``).
                official_quality = resolve_official_gpt_image_quality(
                    params, task.get("model"))
                if official_quality:
                    payload["quality"] = official_quality

            # The advanced image fields of the GPT Image family
            # (``response_format`` / ``background`` / ``output_format`` /
            # ``output_compression`` / ``moderation`` / ``user``). The
            # composer offers all of them, so they have to travel with the
            # request — otherwise the user picks an option that never
            # reaches the upstream (OpenTu ``buildTuziGPTImageRequestBody``,
            # ``tuzi-gpt-image-adapter.ts:186-230``).
            try:
                image_params.validate_output_combination(params)
            except image_params.ImageParameterError as exc:
                raise TaskError(str(exc))
            payload.update(image_params.build_advanced_image_fields(
                params,
                model=task.get("model"),
                supports_transparent=supports_transparent_background(
                    task.get("model")),
            ))

        headers, query_extra = _auth_headers(provider)
        if api_format == "gemini":
            headers["x-goog-api-key"] = (provider.get("apiKey") or "").strip()

        # The request id — the upstream can be asked later whether this
        # very request produced a picture (OpenTu
        # ``image-generation-recovery-service.ts``). It is stored on the
        # task row so a restart can still look the result up.
        request_id = self._ensure_request_id(task_id, task, params)

        # The reference materialisation (reading + compressing) is the
        # upload phase; the submission itself is the upstream wait.
        upload_ms = int((time.time() - upload_started) * 1000)
        upstream_started = time.time()
        self._set_phase(task_id, PHASE_WAITING_UPSTREAM, progress=20)

        if payload is None:
            data = self._request_image_edits(
                url, headers, query_extra, provider, task, refs,
                request_id=request_id, task_id=task_id)
        elif flux_3_image.is_flux_3_model(task.get("model")):
            data = self._request_flux_3(
                url, headers, query_extra, payload, provider,
                request_id=request_id, task_id=task_id)
        else:
            data = self._request(url, headers, query_extra, payload, provider,
                                 request_id=request_id, task_id=task_id)

        upstream_ms = int((time.time() - upstream_started) * 1000)
        self._record_timings(task_id, upload_ms=upload_ms,
                             upstream_ms=upstream_ms)
        compressed_refs = _reference_compression_report()
        if compressed_refs:
            self._record_timings(task_id, compressedRefs=compressed_refs)

        # The Flux 3 endpoint answers with its own envelope — the images have
        # to be picked out of it before the generic extractor looks at it
        # (OpenTu ``tuzi-flux-3-image-adapter.ts:152-177``).
        if flux_3_image.is_flux_3_model(task.get("model")):
            images = flux_3_image.normalize_flux_3_response(data)
            if not images:
                raise TaskError("Tuzi Flux 3 API 未返回有效的图片数据")
            data = dict(data)
            data["data"] = images

        # Seedream 5.0 Flash answers with exactly one ordinary picture — a
        # layer answer must not be mistaken for one (OpenTu
        # ``seedream-flash-adapter.ts:428-436``).
        if seedream_image.is_seedream_flash_model(task.get("model")):
            entries = data.get("data") if isinstance(data, dict) else None
            if (not isinstance(entries, list) or len(entries) != 1
                    or not isinstance(entries[0], dict)
                    or entries[0].get("z_index") is not None):
                raise TaskError(
                    "Seedream Flash 普通生成应返回一张有效图片，"
                    "不能将图层响应作为普通图片处理")

        # Async providers answer with a task id — poll until the result is
        # available (OpenTu TaskExecutionPhase.POLLING).
        remote_task_id = _extract_task_id(data)
        kind, value = _extract_image_payload(data)
        if kind is None and remote_task_id:
            # Persist the upstream id so a restart can resume the poll
            # (OpenTu ``Task.remoteId``).
            self.db.update_task(task_id, remote_id=remote_task_id)
            self._set_phase(task_id, PHASE_POLLING, progress=40)
            data = self._poll_in_pool(lambda: self._poll_for_result(
                task_id, provider, base_url, remote_task_id, api_format))
            kind, value = _extract_image_payload(data)

        # The native Seedream layer decomposition answers with one entry per
        # layer — the background (``z_index = 0``) is the main picture and
        # every other layer is a cut-out (OpenTu
        # ``layer-decomposition/contract.ts:294-390``).
        seedream_layers = []
        layer_notice = None
        if seedream_layer_mode:
            try:
                seedream_layers = seedream_image.parse_seedream_layer_response(
                    data)
            except seedream_image.SeedreamParameterError as exc:
                raise TaskError(str(exc))
            background = next(
                (layer for layer in seedream_layers
                 if layer.get("zIndex") == 0), None)
            if background is None:
                raise TaskError("上游响应中没有找到背景图层")
            kind, value = "url", background["url"]
            if len(seedream_layers) < 2:
                # A layered answer was asked for, but only one picture came
                # back: say so instead of silently importing it as an
                # ordinary image.
                layer_notice = "模型只返回了一张图，未返回图层"

        if kind is None:
            raise TaskError("上游响应中没有找到图片结果")

        self._set_phase(task_id, PHASE_DOWNLOADING, progress=80)
        download_started = time.time()
        path = self._materialize_image(kind, value, provider)
        self._record_timings(
            task_id, download_ms=int((time.time() - download_started) * 1000))
        try:
            image_id = self._import_into_library(path, task)
        finally:
            # The temporary file was only a staging area — the picture now
            # lives in the library (``image_id``). Leaving it behind grew
            # the temp folder by a gigabyte over a few hundred pictures.
            self._discard_temp_file(path)
        result = {
            "type": "image",
            # The library copy is the durable location — the staging file
            # is deleted as soon as the import finished.
            "path": self._library_filepath(image_id) or path,
            "imageId": image_id,
            "folderId": self._resolve_folder_id(task),
            "raw": data,
        }
        # OpenTu keeps the upstream URL on the result (``TaskResult.url``)
        # and the task row links to it ("· 打开链接"), so it is preserved
        # here next to the local copy.
        if kind == "url" and value:
            result["url"] = value
        if layer_notice:
            result["layerNotice"] = layer_notice
        # Flux 3 can answer with several images at once — the download menu
        # offers all of them (OpenTu ``parseGPTImageResponse`` returns every
        # output of the response).
        if flux_3_image.is_flux_3_model(task.get("model")):
            urls = []
            for entry in (data.get("data") or []):
                if not isinstance(entry, dict):
                    continue
                url = entry.get("url")
                b64 = entry.get("b64_json")
                if isinstance(url, str) and url.strip():
                    urls.append(url.strip())
                elif isinstance(b64, str) and b64.strip():
                    urls.append(b64.strip())
            if urls:
                result["urls"] = urls
        # The GPT Image 2.6 channel answers with the original media: the
        # format comes from the *bytes* (a GIF stays a GIF even though the
        # response may claim "png"), and every output of the response is
        # kept so the download menu can offer all of them (OpenTu
        # ``parseGPTImageResponse``, gpt-image-adapter.ts:468-505).
        if gpt_image_26.is_gpt_image_26_model(task.get("model")):
            media = gpt_image_26.parse_gpt_image_26_response(data)
            if media["format"]:
                result["format"] = media["format"]
            if media["width"] and media["height"]:
                result["width"] = media["width"]
                result["height"] = media["height"]
            # The channel answers with the bytes, so there is no upstream
            # URL to keep. The picture is already in the library, and the
            # library file is the durable URL of the result — the download
            # menu points at it.
            #
            # The inline base64 must *not* travel in the row: an animated
            # answer is megabytes of text, and the row is serialised into
            # every ``/api/tasks`` answer (the 537 MB JSON incident).
            if media["urls"] and image_id:
                result["urls"] = ["/api/file/%s" % image_id]
        # The native Seedream layer decomposition produces several
        # pictures: the background is the main image and every foreground
        # layer is a cut-out. Only the background gets a library row; the
        # cut-outs are attached files of that picture (``layerFile``), so
        # the gallery shows one tile per decomposition instead of one per
        # layer. The task row keeps the structure of the answer (OpenTu
        # ``layer-decomposition/contract.ts:294-390``).
        if seedream_layers:
            layer_entries = []
            layer_urls = []
            layer_failed = 0
            for layer_index, layer in enumerate(seedream_layers):
                url = str(layer.get("url") or "").strip()
                if not url:
                    # Keep the slot so later layers do not shift into it.
                    layer_failed += 1
                    layer_entries.append({
                        "groupId": task_id, "url": "", "missing": True,
                        "zIndex": layer.get("zIndex"),
                    })
                    continue
                layer_image_id = None
                layer_file = None
                if layer.get("zIndex") == 0 and image_id:
                    # The background is the main picture — it is already in
                    # the library, it must not be downloaded a second time.
                    layer_image_id = image_id
                    layer_url = "/api/file/%s" % image_id
                else:
                    try:
                        layer_path = self._materialize_image("url", url, provider)
                    except TaskError:
                        layer_failed += 1
                        layer_entries.append({
                            "groupId": task_id, "url": "", "missing": True,
                            "zIndex": layer.get("zIndex"),
                        })
                        continue
                    try:
                        layer_file = self.db.import_layer_file(
                            layer_path, image_id, index=layer_index)
                    except Exception:  # noqa: BLE001 - fall back below
                        layer_file = None
                    finally:
                        self._discard_temp_file(layer_path)
                    if layer_file and image_id:
                        layer_url = "/api/layer-file/%s/%s" % (image_id, layer_file)
                    else:
                        layer_url = url
                if layer_url:
                    layer_urls.append(layer_url)
                entry = {
                    "groupId": task_id,
                    "url": layer_url,
                    "zIndex": layer.get("zIndex"),
                }
                if layer_image_id:
                    entry["imageId"] = layer_image_id
                if layer_file:
                    entry["layerFile"] = layer_file
                if layer.get("boundingBox") is not None:
                    entry["boundingBox"] = layer["boundingBox"]
                if layer.get("textRecognition") is not None:
                    entry["textRecognition"] = layer["textRecognition"]
                layer_entries.append(entry)
            if layer_entries:
                result["layers"] = layer_entries
                result["urls"] = layer_urls
                result["layerCount"] = len(seedream_layers)
                if layer_failed:
                    result["layerFailedCount"] = layer_failed
        # Multi-image answers outside the Seedream layer mode (e.g. Nano
        # Banana 3 asked to 分层): the channel may return background plus
        # cut-outs as OpenAI ``data[]`` (TuZi) or as Gemini
        # ``candidates[].content.parts[]`` (Apilio native dialect).
        # ``_extract_all_image_payloads`` normalises both shapes; every
        # entry beyond the main picture is kept as an attached layer
        # file of the main picture, otherwise the user only ever sees
        # the first image.
        if not seedream_layers and isinstance(data, dict):
            all_payloads = _extract_all_image_payloads(data)
            if len(all_payloads) == 1 and seedream_image.read_boolean(
                    params.get("layer_decomposition")):
                # A layered answer was asked for but the model returned
                # one picture: say so instead of silently importing it.
                # An ordinary single-image generation is not a failed
                # decomposition, so it must not carry the notice.
                result["layerNotice"] = "模型只返回了一张图，未返回图层"
            if len(all_payloads) > 1:
                layer_entries = [{
                    "groupId": task_id,
                    "url": result.get("url") or ("/api/file/%s" % image_id if image_id else ""),
                    "zIndex": 0,
                    "imageId": image_id,
                }]
                layer_urls = []
                if layer_entries[0]["url"]:
                    layer_urls.append(layer_entries[0]["url"])
                extra_failed = 0
                seen_main = False
                for item in all_payloads:
                    entry = item.get("entry") if isinstance(item.get("entry"), dict) else {}
                    e_kind = item.get("kind")
                    e_value = item.get("value")
                    if not seen_main:
                        seen_main = True
                        # first entry is the main picture in answer order
                        continue
                    try:
                        if e_kind == "url" and e_value:
                            e_path = self._materialize_image("url", str(e_value).strip(), provider)
                        elif e_kind == "b64" and e_value:
                            e_path = self._materialize_image("b64", str(e_value).strip(), provider)
                        else:
                            extra_failed += 1
                            layer_entries.append({
                                "groupId": task_id, "url": "", "missing": True,
                                "zIndex": len(layer_entries)})
                            continue
                    except TaskError:
                        extra_failed += 1
                        layer_entries.append({
                            "groupId": task_id, "url": "", "missing": True,
                            "zIndex": len(layer_entries)})
                        continue
                    e_layer_file = None
                    try:
                        e_layer_file = self.db.import_layer_file(
                            e_path, image_id, index=len(layer_entries))
                    except Exception:  # noqa: BLE001 - fall back below
                        e_layer_file = None
                    finally:
                        self._discard_temp_file(e_path)
                    if e_layer_file and image_id:
                        e_layer_url = "/api/layer-file/%s/%s" % (
                            image_id, e_layer_file)
                    elif e_kind == "url" and e_value:
                        e_layer_url = str(e_value).strip()
                    else:
                        extra_failed += 1
                        layer_entries.append({
                            "groupId": task_id, "url": "", "missing": True,
                            "zIndex": len(layer_entries)})
                        continue
                    layer_urls.append(e_layer_url)
                    e_entry = {
                        "groupId": task_id,
                        "url": e_layer_url,
                        "zIndex": entry.get("z_index") if isinstance(entry.get("z_index"), int) else len(layer_entries),
                    }
                    if e_layer_file:
                        e_entry["layerFile"] = e_layer_file
                    if isinstance(entry.get("bounding_box"), (dict, list)):
                        e_entry["boundingBox"] = entry["bounding_box"]
                    layer_entries.append(e_entry)
                if len(layer_entries) > 1:
                    result["layers"] = layer_entries
                    result["urls"] = layer_urls
                    result["layerCount"] = len(all_payloads)
                    if extra_failed:
                        result["layerFailedCount"] = extra_failed
        # OpenTu stores the real pixel size of the produced image on the
        # result (``TaskResult.width`` / ``TaskResult.height``) and the task
        # row renders it (``formatImageTaskResultSize``). The gallery already
        # knows the dimensions, so they are read back from the library.
        # Persist the layer group on every member picture so the lightbox
        # and the canvas preview can reopen it as one composite image with
        # clickable regions (magpie/layers.py). Best-effort: the task row
        # already carries the group either way.
        if isinstance(result.get("layers"), list) and len(result["layers"]) > 1:
            _source_id = None
            try:
                _params = task.get("params") if isinstance(task, dict) else None
                if isinstance(_params, dict):
                    _source_id = _params.get("sourceImageId")
                if _source_id is None and isinstance(result, dict):
                    _source_id = result.get("sourceImageId")
            except Exception:  # noqa: BLE001
                _source_id = None
            try:
                layers_module.store_layer_group(
                    self.db, result["layers"],
                    filepath_of=self._library_filepath,
                    owner_image_id=image_id,
                    layer_filepath_of=self.db.layer_file_path,
                    source_image_id=_source_id)
            except Exception:  # noqa: BLE001 - provenance must not fail a result
                pass
        dimensions = self._image_dimensions(image_id)
        if not dimensions and flux_3_image.is_flux_3_model(task.get("model")):
            # The Flux 3 answer reports the real dimensions of every output
            # (OpenTu ``readImageDimensions``, gpt-image-adapter.ts:416-444),
            # so they do not have to be guessed from the ratio.
            dimensions = _flux_3_response_dimensions(data)
        if dimensions:
            result["width"] = dimensions[0]
            result["height"] = dimensions[1]
        return result

    def _run_video_task(self, task_id, provider, task):
        """Video generation call (OpenTu ``/v1/videos`` + polling).

        Mirrors OpenTu's ``submitVideoGeneration`` / ``pollVideoUntilComplete``:
        the submission returns a remote task id, the task is then polled
        until the provider reports completion and exposes a media URL.
        """
        self._set_phase(task_id, PHASE_SUBMITTING, progress=10)
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        params = task.get("params") or {}

        url = build_api_url(base_url, "/videos")
        payload = {
            "model": task.get("model"),
            "prompt": _upstream_prompt(task),
        }
        if params.get("size"):
            payload["size"] = params["size"]
        if params.get("duration"):
            payload["seconds"] = params["duration"]
        if params.get("count"):
            payload["n"] = int(params["count"]) if str(params["count"]).isdigit() else 1

        headers, query_extra = _auth_headers(provider)
        data = self._request(url, headers, query_extra, payload, provider)

        media_url = _extract_media_url(data)
        remote_task_id = _extract_task_id(data)
        if media_url is None and remote_task_id:
            self.db.update_task(task_id, remote_id=remote_task_id)
            self._set_phase(task_id, PHASE_POLLING, progress=40)
            data = self._poll_in_pool(lambda: self._poll_for_media_result(
                task_id, provider, base_url, remote_task_id, "/videos"))
            media_url = _extract_media_url(data)

        if media_url is None:
            raise TaskError("上游响应中没有找到视频结果")

        self._set_phase(task_id, PHASE_DOWNLOADING, progress=90)
        video_result = {
            "type": "video",
            "url": media_url,
            "remoteTaskId": remote_task_id,
            "raw": data,
        }
        # OpenTu stores the length of the produced clip on the result
        # (``TaskResult.duration``) and shows it as a tag.
        duration = _video_duration(data)
        if duration is None:
            duration = _as_int(params.get("duration"), 0) or None
        if duration is not None:
            video_result["duration"] = duration
        # The resolution of the clip travels along so the queue row can show
        # it (``TaskResult.width`` / ``TaskResult.height``).
        dimensions = _video_dimensions(data)
        if dimensions:
            video_result["width"] = dimensions[0]
            video_result["height"] = dimensions[1]
        return video_result

    def _run_audio_task(self, task_id, provider, task):
        """Audio generation call (OpenAI-compatible ``/audio/speech``)."""
        self._set_phase(task_id, PHASE_SUBMITTING, progress=10)
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        params = task.get("params") or {}

        url = build_api_url(base_url, "/audio/speech")
        payload = {
            "model": task.get("model"),
            "input": _upstream_prompt(task),
        }
        if params.get("voice"):
            payload["voice"] = params["voice"]
        if params.get("format"):
            payload["response_format"] = params["format"]
        if params.get("speed"):
            payload["speed"] = params["speed"]

        headers, query_extra = _auth_headers(provider)
        headers["Content-Type"] = "application/json"

        # Speech endpoints answer with binary audio, not JSON — read the raw
        # body and store it directly when the upstream returns audio bytes.
        audio_bytes, payload = self._request_binary(url, headers, query_extra, payload, provider)
        if audio_bytes is not None:
            self._set_phase(task_id, PHASE_DOWNLOADING, progress=90)
            path = self._store_media_bytes(audio_bytes, ".mp3")
            return {
                "type": "audio",
                "path": path,
                "format": _audio_format(params),
                "duration": _audio_duration(payload),
                "raw": payload,
            }

        media_url = _extract_media_url(payload)
        if media_url is None:
            inline = _extract_media_b64(payload)
            if inline:
                data = _decode_b64(inline)
                if not data:
                    raise TaskError("上游返回的音频数据无法解码")
                self._set_phase(task_id, PHASE_DOWNLOADING, progress=90)
                path = self._store_media_bytes(data, ".mp3")
                return {
                    "type": "audio",
                    "path": path,
                    "format": _audio_format(params),
                    "duration": _audio_duration(payload),
                    "raw": payload,
                }
            raise TaskError("上游响应中没有找到音频结果")

        self._set_phase(task_id, PHASE_DOWNLOADING, progress=90)
        return {
            "type": "audio",
            "url": media_url,
            "format": _audio_format(params),
            "duration": _audio_duration(payload),
            "raw": payload,
        }

    # ── Upstream failures ──────────────────────────────────────────────

    def _upstream_error(self, response, payload=None):
        """The failure of an upstream request, as a ``TaskError``.

        The raw provider answer used to be pasted into the task row, so a
        400 showed up as a wall of provider JSON. The answer is now
        classified (OpenTu ``image-error-details.ts``): the row carries a
        sentence, the machine-readable code and the diagnostics, and the
        raw answer stays in the details.
        """
        try:
            body = response.text
        except Exception:  # pragma: no cover - a broken stream
            body = ""
        model = None
        if isinstance(payload, dict):
            model = payload.get("model")
        error = image_errors.create_image_api_error(
            response.status_code, body, model=model, endpoint=response.url)
        return TaskError(error.message, error.code, error.details)

    def _submission_chain(self, url, provider, headers=None, request_id=None,
                          method="POST"):
        """The (headers, attempts) of a submission — the failover chain.

        The chain is the same for every submission shape — the JSON
        ``/images/generations``, the multipart ``/images/edits`` and the
        Flux 3 dialect all go through it. It used to live only inside
        :meth:`_request`, so the two other paths had **no** failover at
        all: a retryable rejection from the upstream failed the task even
        though a second node was standing right there.

        Returns:

        * ``headers`` — the headers of the request, with the request id
          attached when the submission is recoverable;
        * ``attempts`` — the URLs to try, the primary one first.
        """
        method = str(method or "POST").upper()
        headers = dict(headers or {})

        # The request id — only for a recoverable image submission on a
        # trusted TuZi node (OpenTu ``canAttachProviderRequestIdHeader``).
        #
        # A GET is never a submission, so it never carries the id and
        # never joins the failover chain.
        recoverable = method == "POST" and \
            image_failover.is_recoverable_submission(
                _request_path(url), method, request_id) and \
            api_config_module.is_tuzi_base_url(
                provider.get("baseUrl") or "")
        if request_id and recoverable:
            headers[image_recovery.REQUEST_ID_HEADER] = request_id

        # The fallback node — exactly one (OpenTu ``.slice(0, 1)``).
        attempts = [url]
        if recoverable:
            try:
                attempts += [
                    _failover_attempt_url(
                        url, candidate, provider.get("baseUrl") or "")
                    for candidate in image_failover.failover_urls(
                        provider, provider.get("baseUrl") or "")
                ]
            except Exception:
                attempts = [url]

        return headers, attempts

    def _send_with_failover(self, url, provider, request_id, task_id, send,
                            headers=None):
        """Send a submission through the failover chain.

        ``send(client, attempt_url)`` performs the actual request and
        returns the response. The chain decides whether a second node
        may take over:

        * a rejection the upstream explicitly declares retryable
          (``X-Tuzi-Request-Accepted: false`` **and**
          ``X-Tuzi-Request-Retryable: true``) is resent on the next
          node — this is OpenTu ``shouldRetryTuziResponse``;
        * a 5xx or a 429 alone is **not** enough: the upstream may
          already be rendering, and a resend would be paid for twice;
        * a broken connection means the outcome is unknown — the
          request is **not** resent, the result is recovered instead
          (OpenTu ``allowsNetworkFallback`` returns false for a POST).

        Returns ``(response, ambiguous_exc)`` — the second value is
        non-``None`` when the connection broke and the outcome is
        unknown, so the caller can go and look for the result.
        """
        headers, attempts = self._submission_chain(
            url, provider, headers=headers, request_id=request_id)

        last_exc = None
        response = None
        ambiguous_exc = None

        # The **index** of the attempt, not the URL, decides whether the
        # fallback node may take over. Comparing the *value* was wrong:
        # when the failover list contained the same URL twice (the
        # primary node is also the fallback — a very common setup with a
        # single TuZi node), the comparison was false on the **first**
        # attempt as well, so the retryable response was never retried.
        for attempt_index, attempt_url in enumerate(attempts):
            is_last_attempt = attempt_index == len(attempts) - 1
            try:
                with image_client(provider) as client:
                    response = send(client, attempt_url)
            except Exception as exc:
                last_exc = exc
                if image_http.is_ambiguous_network_error(exc):
                    # The outcome is unknown: the upstream may be
                    # generating right now. Do not resend — go and look
                    # for the result instead.
                    ambiguous_exc = exc
                    response = None
                    break
                if image_http.is_retryable_network_error(exc):
                    continue
                raise TaskError(f"请求失败：{exc}")
            if response.status_code < 400:
                break
            # The upstream rejected the request. It may still declare it
            # retryable — then the fallback node takes over.
            if (not is_last_attempt
                    and image_failover.should_retry_response(response)):
                continue
            break

        if response is None and ambiguous_exc is None and last_exc is not None:
            # Every attempt failed on the connection itself, and none of
            # the failures left the outcome in doubt — so there is
            # nothing to recover: the request never reached the upstream.
            raise TaskError(f"请求失败：{last_exc or '未知错误'}")

        return response, ambiguous_exc

    def _request(self, url, headers, query_extra, payload, provider,
                 request_id=None, task_id=None, method="POST"):
        """Send an image request, with a node failover and a result recovery.

        ``method`` is ``"POST"`` for a submission and ``"GET"`` for a
        query. The poll of an async task is a GET — the upstream answers
        a POST to the same path with 404 — so the method is a parameter
        instead of a hard-coded ``client.post``.

        Three layers, ported from OpenTu 1.2.16:

        1. **The request id** — a ``X-Request-Id`` header lets the upstream
           answer a later query about the very same request
           (``image-generation-recovery-service.ts``). The header is only
           attached when the request is a recoverable image submission on a
           trusted TuZi node (OpenTu ``canAttachProviderRequestIdHeader``).

        2. **The node failover** — the request is sent to another trusted
           TuZi node **only** when the upstream explicitly declares it
           retryable: ``X-Tuzi-Request-Accepted: false`` **and**
           ``X-Tuzi-Request-Retryable: true`` (OpenTu
           ``shouldRetryTuziResponse``).

           A 5xx or a 429 alone is **not** enough. The upstream may
           already be rendering, and a resend would be paid for twice —
           so OpenTu does not resend it.

        3. **The result recovery** — a broken connection means the upstream
           may still be rendering, so the request is **not** resent (that
           would be paid for twice). Instead the result is polled at
           ``/images/generations/result?request_id=...`` and the picture
           that was already produced is picked up.
        """
        if httpx is None:
            raise TaskError("缺少 httpx 依赖，无法执行生成任务")
        method = str(method or "POST").upper()
        params = {}
        if query_extra:
            params[query_extra[0]] = query_extra[1]

        headers, attempts = self._submission_chain(
            url, provider, headers=headers, request_id=request_id, method=method)

        last_exc = None
        response = None
        ambiguous_exc = None

        for attempt_index, attempt_url in enumerate(attempts):
            is_last_attempt = attempt_index == len(attempts) - 1
            try:
                with image_client(provider) as client:
                    if method == "GET":
                        response = client.get(
                            attempt_url, headers=headers,
                            params=params or None)
                    else:
                        response = client.post(
                            attempt_url, headers=headers,
                            params=params or None, json=payload)
            except Exception as exc:
                last_exc = exc
                if method == "GET":
                    # A query is idempotent — the outcome is never in
                    # doubt, so a broken connection is simply retried.
                    #
                    # The submission path cannot do this: there the
                    # upstream may be rendering the picture right now, and
                    # a resend would be paid for twice (OpenTu
                    # ``allowsNetworkFallback`` returns false for a POST).
                    # A query has no such risk, and treating its timeout
                    # as an "unknown outcome" would send it down the
                    # submission-recovery road — the wrong endpoint for
                    # a poll, and a 600-second detour.
                    continue
                if image_http.is_ambiguous_network_error(exc):
                    # The outcome is unknown: the upstream may be
                    # generating right now. Do not resend — go and look
                    # for the result instead (OpenTu
                    # ``allowsNetworkFallback`` returns false: the
                    # transport never replays a request across nodes).
                    ambiguous_exc = exc
                    response = None
                    break
                if image_http.is_retryable_network_error(exc):
                    continue
                raise TaskError(f"请求失败：{exc}")
            if response.status_code < 400:
                break
            # The upstream rejected the request. It may still declare it
            # retryable — then the fallback node takes over.
            if (not is_last_attempt
                    and image_failover.should_retry_response(response)):
                continue
            break

        if response is None and ambiguous_exc is not None:
            # The connection broke mid-flight. Before giving up, try to
            # recover the picture that the upstream may already have
            # produced (OpenTu ``image-generation-recovery-service.ts``).
            recovered = self._recover_image_result(
                provider, url, request_id, task_id)
            if recovered is not None:
                return recovered
            raise TaskError(
                f"请求失败：{ambiguous_exc}",
                ERROR_CODE_API_ERROR,
                {"outcomeUnknown": True, "requestId": request_id},
            )

        if response is None:
            # Every attempt failed on the connection itself.
            if method == "GET":
                # A query that never reached the upstream is transient —
                # the caller decides whether to ask again.
                raise TaskTransientError(
                    f"请求失败：{last_exc or '未知错误'}")
            raise TaskError(f"请求失败：{last_exc or '未知错误'}")
        if response.status_code >= 400:
            # The Tuzi gateway dropped the legacy aliases ("image-2" /
            # "image2") at some point — a request with one of them is
            # answered with ``model_not_found``. The request is retried
            # once with the canonical id (OpenTu
            # ``shouldRetryTuziGPTImageAlias``).
            body = _response_text(response)
            if api_config_module.should_retry_tuzi_gpt_image_alias(
                    response.status_code, body, payload.get("model")
                    if isinstance(payload, dict) else None):
                canonical = api_config_module.normalize_tuzi_gpt_image_model_id(
                    payload.get("model") if isinstance(payload, dict) else None)
                if canonical and canonical != (
                        payload.get("model") if isinstance(payload, dict) else None):
                    retry_payload = dict(payload)
                    retry_payload["model"] = canonical
                    try:
                        with image_client(provider) as client:
                            retry = client.post(
                                url, headers=headers,
                                params=params or None,
                                json=retry_payload)
                    except Exception as exc:
                        raise TaskError(f"请求失败：{exc}")
                    if retry.status_code < 400:
                        response = retry
                    else:
                        raise self._upstream_error(retry, retry_payload)
            if response.status_code >= 400:
                raise self._upstream_error(response, payload)
        try:
            return response.json()
        except ValueError:
            raise TaskError("上游返回的不是合法 JSON")

    def _recover_image_result(self, provider, url, request_id, task_id=None):
        """Look for the picture of a request whose connection broke.

        Ported from OpenTu ``image-generation-recovery-service.ts``: the
        upstream is polled at ``/images/generations/result`` and the
        picture that was already produced is returned. Only the trusted
        TuZi nodes serve that endpoint, so a third-party channel keeps
        the old behaviour (``isTuziRequestRecoveryBaseUrl``).

        Returns the decoded answer, or ``None`` when nothing was
        recovered.
        """
        if not request_id:
            return None
        base_url = (provider.get("baseUrl") or "").strip().rstrip("/")
        if not api_config_module.is_tuzi_base_url(base_url):
            return None
        result_url = image_recovery.build_result_url(base_url, request_id)
        if not result_url:
            return None

        if task_id:
            self._set_phase(task_id, PHASE_RECOVERING, progress=70)

        def _poll(target):
            with image_client(provider) as client:
                answer = client.get(
                    target,
                    headers={"Accept": "application/json"},
                    timeout=image_http.resolve_timeout(provider))
            if answer.status_code >= 400:
                return None
            try:
                return answer.json()
            except ValueError:
                return None

        outcome, value = image_recovery.recover_result(
            result_url, request_id, _poll,
            deadline_seconds=image_recovery.DEFAULT_MAX_BACKOFF * 10)
        if outcome == "succeeded" and value:
            return {"data": [{"url": item} for item in value]}
        if outcome == "failed":
            raise TaskError(str(value))
        return None

    def _request_flux_3(self, url, headers, query_extra, payload, provider=None,
                        request_id=None, task_id=None):
        """POST a Flux 3 image request and return the decoded answer.

        Ported from OpenTu ``tuziFlux3ImageAdapter.generateImage``
        (``tuzi-flux-3-image-adapter.ts:116-152``): the raw body is needed
        because the failure modes are decided by the body itself — an HTML
        page, a payload that is not JSON at all, a payload that is too
        large, or a provider error that carries its own message.

        The request goes through the **same** failover chain as the
        ordinary JSON submission (OpenTu ``provider-transport.ts``): a
        retryable rejection is resent on the next trusted TuZi node.
        Before this, the Flux 3 path had no failover at all — it was the
        only submission shape that failed outright when the primary node
        was down.
        """
        if httpx is None:
            raise TaskError("缺少 httpx 依赖，无法执行生成任务")
        params = {}
        if query_extra:
            params[query_extra[0]] = query_extra[1]

        chain_headers, attempts = self._submission_chain(
            url, provider or {}, headers=headers, request_id=request_id)

        last_exc = None
        response = None
        ambiguous_exc = None

        for attempt_index, attempt_url in enumerate(attempts):
            is_last_attempt = attempt_index == len(attempts) - 1
            try:
                with image_client(provider) as client:
                    response = client.post(
                        attempt_url, headers=chain_headers,
                        params=params or None, json=payload)
            except Exception as exc:
                last_exc = exc
                if image_http.is_ambiguous_network_error(exc):
                    # The outcome is unknown — the upstream may be
                    # rendering right now. Do not resend.
                    ambiguous_exc = exc
                    response = None
                    break
                if image_http.is_retryable_network_error(exc):
                    continue
                raise TaskError(f"请求失败：{exc}")
            if response.status_code < 400:
                break
            if (not is_last_attempt
                    and image_failover.should_retry_response(response)):
                continue
            break

        if response is None and ambiguous_exc is not None:
            recovered = self._recover_image_result(
                provider or {}, url, request_id, task_id)
            if recovered is not None:
                return recovered
            raise TaskError(
                f"请求失败：{ambiguous_exc}",
                ERROR_CODE_API_ERROR,
                {"outcomeUnknown": True, "requestId": request_id},
            )

        if response is None:
            raise TaskError(f"请求失败：{last_exc or '未知错误'}")

        text = response.text or ""
        content_type = response.headers.get("content-type") or ""

        if response.status_code == 413 or _FLUX_3_PAYLOAD_TOO_LARGE.search(text):
            raise TaskError(
                "Flux 3 参考图片请求超过上游大小限制，"
                "请压缩图片或减少参考图后重试")

        if "text/html" in content_type or _FLUX_3_HTML_PAGE.match(text):
            raise TaskError(
                "Tuzi Flux 3 接口返回 HTML 网页，无法解析图片。"
                "请检查服务地址并使用 /v1/images/generations")

        try:
            data = json.loads(text)
        except ValueError:
            raise TaskError(
                f"Tuzi Flux 3 接口未返回 JSON (HTTP {response.status_code})")

        if response.status_code >= 400:
            raise TaskError(flux_3_image.flux_3_error_from_response(
                response.status_code, text, data))
        return data

    def _request_image_edits(self, url, headers, query_extra, provider, task, refs,
                              request_id=None, task_id=None):
        """POST a multipart image-to-image request to ``/images/edits``.

        Mirrors OpenTu ``submitImageEdit``: the prompt and scalar parameters
        travel as form fields while each reference becomes a repeated
        ``image`` part, so providers that accept several inputs work unchanged.
        """
        if httpx is None:
            raise TaskError("缺少 httpx 依赖，无法执行生成任务")

        params = task.get("params") or {}
        files = []
        submit_model = image_model_alias.resolve_submit_model(
            task.get("model"), provider)
        fields = {"model": submit_model, "prompt": _upstream_prompt(task)}
        is_image26 = gpt_image_26.is_gpt_image_26_model(task.get("model"))
        keep_original = self._keep_original_image(params)
        mask_ref = _resolve_mask_reference(refs, db=getattr(self, "db", None))
        if is_image26:
            # The 2.6 family has its own multipart fields: the verified
            # parameters only, ``response_format`` for the ``-1k`` channel
            # alone (OpenTu ``gpt-image-26-request.ts:68-205``).
            try:
                fields = gpt_image_26.build_gpt_image_26_form_fields(
                    task.get("model"), _upstream_prompt(task),
                    params.get("size") or params.get("aspectRatio"), params,
                    has_reference_images=bool(refs),
                    has_mask=mask_ref is not None)
            except gpt_image_26.GPTImage26ParameterError as exc:
                raise TaskError(str(exc))
        else:
            # The edit endpoint has its own official sizes (OpenTu
            # ``resolveOfficialGPTImageEditSize``), so the edit path must not
            # reuse the generation size.
            upstream_size = resolve_official_gpt_image_edit_size(
                task.get("model"), params.get("size") or params.get("aspectRatio"),
                params)
            if not upstream_size:
                upstream_size = resolve_upstream_image_size(
                    task.get("model"), params, task_type="image")
            if upstream_size:
                fields["size"] = upstream_size

            # The count has already been split into one task per output, so it
            # is not repeated as the upstream ``n`` — only an explicit ``n``
            # travels (OpenTu ``getRequestedCount``,
            # ``tuzi-gpt-image-adapter.ts:80-88``).
            requested_count = image_params.resolve_image_count(params.get("n"))
            if requested_count:
                fields["n"] = str(requested_count)

            # The random seed travels with the edit as well — an absent
            # field lets the upstream pick one.
            seed = image_params.resolve_seed(params.get("seed"))
            if seed is not None:
                fields["seed"] = str(seed)

            # The resolution tier travels with the edit request as well: the
            # gateway classifies the tier from the pixel ``size``, so a 2K edit
            # has to carry the 2K pixel size (OpenTu
            # ``services/model-adapters/tuzi-gpt-image-adapter.ts:239-276``).
            tier = gemini_image_size.resolve_gemini_image_tier(
                params, task.get("model"))
            if tier and gemini_image_size.is_gemini_image_model(task.get("model")):
                fields["quality"] = tier
                generation_config = _gemini_generation_config(
                    params, task.get("model"), provider.get("baseUrl"), tier)
                if generation_config:
                    fields["generationConfig"] = json.dumps(generation_config)
            else:
                official_quality = resolve_official_gpt_image_quality(
                    params, task.get("model"))
                if official_quality:
                    fields["quality"] = official_quality

            # The advanced image fields travel as form fields on the edit
            # endpoint (OpenTu ``buildTuziGPTImageEditFormData``,
            # ``tuzi-gpt-image-adapter.ts:239-276``).
            try:
                image_params.validate_output_combination(params)
            except image_params.ImageParameterError as exc:
                raise TaskError(str(exc))
            fields.update(image_params.build_form_fields(
                params,
                model=task.get("model"),
                supports_transparent=supports_transparent_background(
                    task.get("model")),
            ))

        for index, ref in enumerate(refs):
            # A reference that cannot be read is reported by its number
            # instead of being dropped silently.
            data, mime = _read_reference_for_upload(
                ref, provider, keep_original, index=index + 1)
            name = ref.get("filename") or f"reference-{index + 1}.png"
            # OpenTu appends the references as ``image[]`` (OpenTu
            # ``gpt-image-adapter.ts:340`` / ``tuzi-gpt-image-adapter.ts:310``).
            part = "image[]" if is_image26 else "image"
            files.append((part, (name, data, mime)))

        # The mask rides along with a single reference — a mask only makes
        # sense for one image (OpenTu ``buildTuziGPTImageEditFormData``,
        # ``tuzi-gpt-image-adapter.ts:239-276``). It travels as its own
        # ``mask`` part next to the reference images.
        #
        # (``mask_ref`` was already resolved above — the 2.6 branch needs it
        # to reject an SVG request with a mask before the request is sent.)
        if mask_ref is not None:
            try:
                mask_data, mask_mime = _read_reference_bytes(
                    mask_ref, provider, keep_original)
            except TaskError:
                mask_ref = None
            if mask_ref is not None:
                files.append(("mask", ("mask.png", mask_data, mask_mime)))

        if not files:
            # Every reference failed to materialise — fall back to text-to-image
            # rather than posting an empty multipart body.
            return self._request(
                build_api_url((provider.get("baseUrl") or "").strip().rstrip("/"), "/images/generations"),
                headers,
                query_extra,
                fields,
                provider,
            )

        request_headers = {k: v for k, v in headers.items() if k.lower() != "content-type"}
        query = {}
        if query_extra:
            query[query_extra[0]] = query_extra[1]

        # The multipart edit goes through the **same** failover chain as
        # the JSON submission (OpenTu ``provider-transport.ts``): a
        # rejection the upstream declares retryable is resent on the
        # next trusted TuZi node.
        #
        # Before this, the edit path had no failover at all — a masked
        # edit on a down node failed outright, even though the very same
        # picture as a JSON request would have been picked up by the
        # fallback node.
        chain_headers, attempts = self._submission_chain(
            url, provider, headers=request_headers, request_id=request_id)

        last_exc = None
        response = None
        ambiguous_exc = None

        for attempt_index, attempt_url in enumerate(attempts):
            is_last_attempt = attempt_index == len(attempts) - 1
            try:
                with image_client(provider) as client:
                    response = client.post(
                        attempt_url,
                        headers=chain_headers,
                        params=query or None,
                        data=fields,
                        files=files,
                    )
            except Exception as exc:
                last_exc = exc
                if image_http.is_ambiguous_network_error(exc):
                    # The outcome is unknown — the upstream may be
                    # rendering right now. Do not resend.
                    ambiguous_exc = exc
                    response = None
                    break
                if image_http.is_retryable_network_error(exc):
                    continue
                raise TaskError(f"请求失败：{exc}")
            if response.status_code < 400:
                break
            if (not is_last_attempt
                    and image_failover.should_retry_response(response)):
                continue
            break

        if response is None and ambiguous_exc is not None:
            recovered = self._recover_image_result(
                provider, url, request_id, task_id)
            if recovered is not None:
                return recovered
            raise TaskError(
                f"请求失败：{ambiguous_exc}",
                ERROR_CODE_API_ERROR,
                {"outcomeUnknown": True, "requestId": request_id},
            )

        if response is None:
            raise TaskError(f"请求失败：{last_exc or '未知错误'}")

        if response.status_code >= 400:
            raise self._upstream_error(response, None)
        try:
            return response.json()
        except ValueError:
            raise TaskError("上游返回的不是合法 JSON")

    def _poll_in_pool(self, poll):
        """Run a poll in the **poll pool** and wait for its answer.

        A poll is mostly *waiting* — it asks the upstream every few
        seconds whether the picture is ready, and sleeps in between. If
        that sleep happened on a generation thread, it would hold one of
        the ``AI_GENERATION_CONCURRENCY_LIMIT`` slots for the whole
        render: 20 async tasks would fill the pool with nothing but
        sleepers and the 21st task would not even start.

        So the poll runs on the dedicated poll pool, and the generation
        thread waits for the answer here. The generation limit still
        counts the tasks that are *being* generated — the limit's meaning
        is unchanged — but a waiting task no longer blocks the queue.

        The exceptions of the poll are re-raised on the calling thread,
        so the error handling around the call site does not change at all.
        """
        future = self._poll_executor.submit(poll)
        return future.result()

    def _poll_for_result(self, task_id, provider, base_url, remote_task_id,
                         api_format, path_prefix=None):
        """Poll an async upstream task until it produces a result.

        The upstream keeps the async tasks under ``/v1/videos/{id}``
        (OpenTu ``binding-inference.ts:546`` — ``pollPathTemplate:
        '/videos/{taskId}'``), and the query is a **GET** — a POST to the
        same path answers 404 (measured against the live gateway).

        A 4xx is a hard failure: the path is wrong or the task does not
        exist, and polling it for another fifteen minutes would only
        delay the report (OpenTu ``image-api.ts:325-327`` throws on a
        non-2xx query answer). A 5xx or a broken connection is transient
        and gets a bounded number of retries with a backoff.

        ``path_prefix`` overrides the poll path (the video route uses it
        too); it defaults to ``/videos``.
        """
        if path_prefix:
            url = build_api_url(base_url, f"{path_prefix}/{remote_task_id}")
        elif api_format == "gemini":
            url = f"{base_url}/models/{remote_task_id}"
        else:
            url = build_api_url(base_url, f"/videos/{remote_task_id}")
        headers, query_extra = _auth_headers(provider)
        if api_format == "gemini" and not path_prefix:
            headers["x-goog-api-key"] = (provider.get("apiKey") or "").strip()

        deadline = time.time() + (IMAGE_GENERATION_TIMEOUT_MS / 1000)
        progress = 40
        transient_failures = 0
        while time.time() < deadline:
            self._raise_if_cancelled(task_id)
            time.sleep(POLL_INTERVAL)
            try:
                data = self._request(url, headers, query_extra, None, provider,
                                     method="GET")
            except TaskTransientError as exc:
                # The query never reached the upstream (a broken connection,
                # a timeout). Nothing is decided yet — the upstream may be
                # rendering, so the query is simply asked again.
                transient_failures += 1
                if transient_failures > POLL_TRANSIENT_MAX_RETRIES:
                    raise TaskError(f"查询上游任务失败：{exc}")
                # Bounded exponential backoff — OpenTu
                # ``video-api.ts:435-438`` (``interval * 1.5 ** n``).
                time.sleep(min(
                    POLL_INTERVAL * (1.5 ** (transient_failures - 1)),
                    POLL_BACKOFF_MAX_SECONDS))
                continue
            except TaskError:
                # The upstream rejected the query. A 4xx is deterministic —
                # retrying it would only burn the budget (and it is exactly
                # what the wrong poll path produced: a 404 every three
                # seconds for fifteen minutes).
                raise
            except Exception as exc:  # noqa: BLE001 - a broken connection
                transient_failures += 1
                if transient_failures > POLL_TRANSIENT_MAX_RETRIES:
                    raise TaskError(f"查询上游任务失败：{exc}")
                # Bounded exponential backoff — OpenTu
                # ``video-api.ts:435-438`` (``interval * 1.5 ** n``).
                time.sleep(min(
                    POLL_INTERVAL * (1.5 ** (transient_failures - 1)),
                    POLL_BACKOFF_MAX_SECONDS))
                continue

            transient_failures = 0
            kind, _value = _extract_image_payload(data)
            if kind is None:
                # The async picture answer carries the URL in ``video_url``
                # (the ``/v1/videos/{id}`` envelope) — ``_extract_image_payload``
                # only knows ``url`` / ``b64_json``, so the media extractor
                # has to be asked as well.
                media_url = _extract_media_url(data)
                if media_url and not str(media_url).startswith("b64:"):
                    kind = "url"
            if kind is not None:
                return data
            status = str(data.get("status") or data.get("state") or "").lower()
            if status in ("failed", "error", "cancelled"):
                raise TaskError(data.get("error") or "上游任务失败")
            progress = min(progress + 5, 95)
            self._set_phase(task_id, PHASE_POLLING, progress=progress)
        raise TaskError("上游任务超时")



    def _request_binary(self, url, headers, query_extra, payload, provider):
        """POST and handle both JSON and binary (audio) responses.

        Returns ``(binary_bytes_or_None, json_payload_or_None)``. Speech
        endpoints answer with raw audio bytes, while some providers wrap the
        result in a JSON envelope.
        """
        if httpx is None:
            raise TaskError("缺少 httpx 依赖，无法执行生成任务")
        params = {}
        if query_extra:
            params[query_extra[0]] = query_extra[1]
        try:
            with image_http.build_client(provider, timeout=REQUEST_TIMEOUT) as client:
                response = client.post(
                    url, headers=headers, params=params or None, json=payload)
        except Exception as exc:
            raise TaskError(f"请求失败：{exc}")
        if response.status_code >= 400:
            raise self._upstream_error(response, payload)

        content_type = (response.headers.get("content-type") or "").lower()
        if "json" in content_type:
            try:
                return None, response.json()
            except ValueError:
                raise TaskError("上游返回的不是合法 JSON")

        # Binary payload (e.g. mp3/wav audio).
        if not response.content:
            raise TaskError("上游返回了空内容")
        return response.content, None

    def _store_media_bytes(self, data, suffix=".bin"):
        """Write raw media bytes into a temporary file and return its path."""
        handle, path = tempfile.mkstemp(prefix="magpie-task-", suffix=suffix)
        with os.fdopen(handle, "wb") as fh:
            fh.write(data)
        return path

    def _poll_for_media_result(self, task_id, provider, base_url, remote_task_id, path_prefix):
        """Poll an async media task until it exposes a result URL.

        The query is a **GET** — the upstream answers a POST to the same
        path with 404 (measured against the live gateway), and a 404
        every three seconds is what turned every async picture into a
        fifteen-minute timeout.

        A 4xx is deterministic and fails at once; a broken connection is
        transient and gets a bounded number of retries (OpenTu
        ``image-api.ts:325-327`` throws on a non-2xx query answer).
        """
        url = build_api_url(base_url, f"{path_prefix}/{remote_task_id}")
        headers, query_extra = _auth_headers(provider)

        deadline = time.time() + (IMAGE_GENERATION_TIMEOUT_MS / 1000)
        progress = 40
        transient_failures = 0
        while time.time() < deadline:
            self._raise_if_cancelled(task_id)
            time.sleep(POLL_INTERVAL)
            try:
                data = self._request(url, headers, query_extra, None, provider,
                                     method="GET")
            except TaskTransientError as exc:
                # The query never reached the upstream — the upstream may
                # still be rendering, so the query is simply asked again.
                transient_failures += 1
                if transient_failures > POLL_TRANSIENT_MAX_RETRIES:
                    raise TaskError(f"查询上游任务失败：{exc}")
                time.sleep(min(
                    POLL_INTERVAL * (1.5 ** (transient_failures - 1)),
                    POLL_BACKOFF_MAX_SECONDS))
                continue
            except TaskError:
                # The upstream rejected the query. A 4xx is deterministic —
                # retrying it would only burn the budget.
                raise
            except Exception as exc:  # noqa: BLE001 - a broken connection
                transient_failures += 1
                if transient_failures > POLL_TRANSIENT_MAX_RETRIES:
                    raise TaskError(f"查询上游任务失败：{exc}")
                time.sleep(min(
                    POLL_INTERVAL * (1.5 ** (transient_failures - 1)),
                    POLL_BACKOFF_MAX_SECONDS))
                continue

            transient_failures = 0
            if _extract_media_url(data) is not None:
                return data
            status = str(data.get("status") or data.get("state") or "").lower()
            if status in ("failed", "error", "cancelled"):
                raise TaskError(data.get("error") or "上游任务失败")
            if status in ("completed", "succeeded"):
                return data
            progress = min(progress + 5, 95)
            self._set_phase(task_id, PHASE_POLLING, progress=progress)
        raise TaskError("上游任务超时")

    def _materialize_image(self, kind, value, provider=None):
        """Write the upstream image into a temporary file."""
        if kind == "b64":
            data = _decode_b64(value)
            if not data:
                raise TaskError("上游返回的图片数据无法解码")
            # The suffix follows the media type of the payload, so a JPEG
            # answer is not stored under a PNG name (the Flux 3 endpoint
            # reports its own ``output_format``).
            suffix = _image_suffix_from_data_url(value) or ".png"
            # The *bytes* decide: the upstream may announce "png" while it
            # answers with a GIF — an animated result has to be stored as
            # ``.gif`` or the library loses the animation (OpenTu
            # ``gpt-image-adapter.ts:410-416``).
            suffix = gpt_image_26.infer_image_suffix_from_bytes(data) or suffix
            handle, path = tempfile.mkstemp(prefix="magpie-task-", suffix=suffix)
            with os.fdopen(handle, "wb") as fh:
                fh.write(data)
            return path

        url = value
        if httpx is None:
            raise TaskError("缺少 httpx 依赖，无法下载图片")
        # The provider matters: the download has to go through the
        # channel's proxy. The old code called ``image_client()`` without
        # it, so the channel's proxy mode was ignored and the result
        # picture was fetched straight from the CDN — a plain connection
        # that fails on the machines that need the proxy. That is the "the
        # image was generated but never came back" case.
        try:
            content, _content_type = image_http.download_bytes(
                url, provider)
        except image_http.ImageHTTPError as exc:
            # The upstream URL stays in the error details so the picture
            # can still be fetched by hand.
            raise TaskError(f"图片下载失败：{exc}", ERROR_CODE_API_ERROR,
                            {"url": url, "reason": str(exc)})
        suffix = os.path.splitext(url.split("?")[0])[1] or ".png"
        if len(suffix) > 6 or "/" in suffix:
            suffix = ".png"
        handle, path = tempfile.mkstemp(prefix="magpie-task-", suffix=suffix)
        with os.fdopen(handle, "wb") as fh:
            fh.write(content)
        return path

    def _discard_temp_file(self, path):
        """Remove a staging file that is not needed anymore.

        The generated picture is copied into the library, so the temporary
        copy the download wrote is redundant. Without this the temp folder
        grew by the size of every generated picture — a gigabyte after a
        few hundred generations.
        """
        if not path:
            return
        try:
            if os.path.exists(path):
                os.unlink(path)
        except OSError:
            pass

    def _resolve_folder_id(self, task):
        """The folder the generated picture belongs to.

        The task remembers the folder the user was looking at when they hit
        send. A folder that was deleted while the task was running falls
        back to the unfiled library instead of failing the import.
        """
        folder_id = task.get("folderId")
        if folder_id is None:
            return None
        try:
            if not self.db.folder_exists(folder_id):
                return None
        except Exception:
            return None
        return folder_id

    def _trim_transparent_product(self, path):
        """「提取物体」入库后处理：按透明像素自动紧裁剪（只裁剪，不重画）。

        提示词只负责让模型同帧删背景出真透明；紧裁由这里完成，避免再用
        “紧裁剪居中放大”之类措辞逼模型重新摆拍改角度。无透明像素（全不透明
        或全透明）时原样返回，不毁图。
        """
        try:
            from PIL import Image
        except ImportError:
            return
        if not os.path.isfile(path):
            return
        with Image.open(path) as img:
            rgba = img.convert("RGBA")
            alpha = rgba.getchannel("A")
            lo, hi = alpha.getextrema()
            if lo == 255 or hi == 0:
                return
            bbox = alpha.getbbox()
            if not bbox:
                return
            w, h = rgba.size
            if bbox == (0, 0, w, h):
                return
            pad = max(4, int(round(max(w, h) * 0.01)))
            left = max(0, bbox[0] - pad)
            top = max(0, bbox[1] - pad)
            right = min(w, bbox[2] + pad)
            bottom = min(h, bbox[3] + pad)
            if (left, top, right, bottom) == (0, 0, w, h):
                return
            trimmed = rgba.crop((left, top, right, bottom))
            tmp = path + ".trimmed.png"
            trimmed.save(tmp, format="PNG")
            os.replace(tmp, path)

    def _composite_masked_result(self, path, task):
        """把生成结果的蒙版黑区逐像素贴回原图（硬兜底）。

        nb3/Gemini 这类多图模型并不像素级遵守黑白蒙版，提示词再强也会
        整图重绘。这里在结果回库前按蒙版合成：白色区域取生成图，黑色
        区域取原图，边缘做窄羽化避免硬缝。无蒙版时原样返回。
        """
        try:
            from PIL import Image, ImageFilter
        except ImportError:
            return
        params = task.get("params") or {}
        # 提取物体 / 移除背景：结果本身就是透明底 PNG，绝不能按蒙版把原图
        # 黑区（原底图）贴回去，否则背景会被还原、透明失效。
        # 操作类型可能在 variadic 标量 params.subjectOp 里（字典被清洗时的兜底），两种写法都认。
        _local = params.get("local_edit") or {}
        _op = str(params.get("subjectOp") or "")
        if not _op and isinstance(_local, dict):
            _op = str(_local.get("subjectOp") or "")
        if _op == "remove-bg":
            return
        if _op == "extract":
            self._trim_transparent_product(path)
            return
        refs = params.get("refs") or []
        mask_ref = _resolve_mask_reference(refs, db=getattr(self, "db", None))
        if mask_ref is None:
            local = params.get("local_edit") or {}
            mask_path = str(local.get("maskPath") or "").strip() if isinstance(local, dict) else ""
            if mask_path and os.path.isfile(mask_path):
                mask_ref = {"kind": "path", "value": mask_path}
            else:
                return
        # 原图路径: 首个参考图解析出的本地路径
        src_path = ""
        for ref in refs:
            if not isinstance(ref, dict):
                continue
            if ref.get("maskImage") or ref.get("mask_image"):
                if ref.get("path"):
                    src_path = ref["path"]
                    break
                if ref.get("kind") == "path" and ref.get("value"):
                    src_path = str(ref["value"])
                    break
                if ref.get("kind") == "id" and getattr(self, "db", None) is not None:
                    for cand in _id_lookup_candidates(str(ref.get("value") or "")):
                        try:
                            img = self.db.get_image(cand)
                        except Exception:
                            img = None
                        if img and img.get("filepath"):
                            src_path = img["filepath"]
                            break
                    if src_path:
                        break
        if not src_path or not os.path.isfile(src_path) or not os.path.isfile(path):
            return
        mask_path = str(mask_ref.get("value") or "")
        if mask_ref.get("kind") == "url":
            data, _mime = _read_reference_bytes(mask_ref, None, keep_original=True)
            if not data:
                return
            import io as _io
            mask_img = Image.open(_io.BytesIO(data))
        elif os.path.isfile(mask_path):
            mask_img = Image.open(mask_path)
        else:
            return
        with Image.open(path) as result, Image.open(src_path) as source:
            result = result.convert("RGB")
            source = source.convert("RGB").resize(result.size, Image.LANCZOS)
            mask = mask_img.convert("L").resize(result.size, Image.LANCZOS)
            # 白色占比异常(全白/全黑)说明蒙版无效,跳过合成避免毁图
            hist = mask.histogram()
            total = sum(hist) or 1
            white_frac = sum(hist[128:]) / total
            if white_frac < 0.0005 or white_frac > 0.9995:
                return
            feather = max(2, min(result.size) // 160)
            if feather > 1:
                mask = mask.filter(ImageFilter.GaussianBlur(feather))
            merged = Image.composite(result, source, mask)
            fmt = result.format or ("PNG" if str(path).lower().endswith(".png") else "JPEG")
            tmp = path + ".composited"
            if fmt == "JPEG":
                merged.save(tmp, format="JPEG", quality=96)
            else:
                merged.save(tmp, format=fmt)
            os.replace(tmp, path)

    def _import_into_library(self, path, task):
        """Hand the generated image back to the Magpie gallery.

        The generation provenance (prompt, model, provider and the reference
        images the request was built from) is recorded on the image row so
        the gallery can show it in the lightbox later on.

        The image lands in the folder the task was created for — the folder
        the user was looking at when they hit send.
        """
        folder_id = self._resolve_folder_id(task)
        # 硬兜底：有蒙版的局部编辑在入库前按蒙版把黑区贴回原图，
        # 保证框外像素与原图一致（模型本身不保证像素级遵守蒙版）。
        # 失败不阻断：合成异常时仍按原生成图入库。
        try:
            self._composite_masked_result(path, task)
        except Exception:
            pass
        try:
            image_id = self.db.import_image(path, folder_id=folder_id, mode="managed")
        except Exception as exc:
            raise TaskError(f"结果导入图库失败：{exc}")
        if image_id is None:
            raise TaskError("结果导入图库失败")
        if folder_id is not None:
            # ``import_image`` returns the row of an identical picture that is
            # already in the library instead of a new one — and that row keeps
            # the folder it was in. The picture belongs to the folder the user
            # was looking at, so it is moved there.
            try:
                self.db.set_folder(image_id, folder_id)
            except Exception:  # noqa: BLE001 - the picture is still usable
                pass
        try:
            self._record_generation_info(image_id, task)
        except Exception:  # noqa: BLE001 - provenance is a nice-to-have
            pass
        return image_id

    def _record_generation_info(self, image_id, task):
        """Store the prompt / model / reference images on the image row."""
        params = task.get("params") or {}
        refs = self._generation_refs_manifest(params.get("refs") or [])
        # 预览里发起的编辑（局部编辑或预览编辑模式下的输入栏发送）：
        # 结果仍然落盘、任务仍然链接到它，但不作为独立图库图片出现，
        # 只挂在被编辑原图的右侧生成信息里回看。
        context = params.get("generationContext")
        if isinstance(context, dict) and str(context.get("surface") or ""):
            preview_edit = context.get("surface") == "preview"
        else:
            preview_edit = bool(params.get("previewEdit")) or bool(params.get("local_edit"))
        # 提取物体 / 移除背景生成的是可复用的透明 PNG 资产，应作为独立图片进入图库网格，
        # 不能像其它预览编辑那样 hidden_in_gallery 只挂在原图右侧。
        _local = params.get("local_edit") or {}
        _op = str(params.get("subjectOp") or "")
        if not _op and isinstance(_local, dict):
            _op = str(_local.get("subjectOp") or "")
        if _op in ("extract", "remove-bg"):
            preview_edit = False
        self.db.set_generation_info(
            image_id,
            prompt=task.get("prompt") or "",
            model=task.get("model") or "",
            provider=task.get("providerName") or "",
            refs=refs,
            hidden_in_gallery=True if preview_edit else None,
        )

    def _generation_refs_manifest(self, refs):
        """Turn the normalised references into a storable manifest.

        A gallery reference (``kind="id"``) stays an id — the gallery serves
        it through the thumbnail endpoint. An uploaded reference
        (``kind="url"`` with a data URL) is written next to the library so
        the lightbox can show it without embedding a base64 blob into the
        database. A remote reference keeps its URL.
        """
        manifest = []
        for index, ref in enumerate(refs):
            if not isinstance(ref, dict):
                continue
            kind = ref.get("kind")
            value = str(ref.get("value") or "").strip()
            if not value:
                continue
            entry = {
                "kind": kind or "id",
                "name": ref.get("name") or "",
                "width": int(ref.get("width") or 0),
                "height": int(ref.get("height") or 0),
            }
            if kind == "id":
                entry["value"] = value
            elif kind == "url" and value.startswith("data:"):
                saved = self._save_generation_ref_blob(value, index)
                if saved:
                    entry["kind"] = "file"
                    entry["value"] = saved
                else:
                    entry["value"] = value
            else:
                entry["value"] = value
            manifest.append(entry)
        return manifest

    def _save_generation_ref_blob(self, data_url, index):
        """Write an inline reference image into the library's ``refs`` folder.

        Returns the file name, or ``None`` when the reference could not be
        written (the manifest then keeps the original value).
        """
        try:
            header, _, payload = data_url.partition(",")
            if not payload:
                return None
            try:
                raw = base64.b64decode(payload, validate=False)
            except (binascii.Error, ValueError):
                return None
            if not raw:
                return None
            mime = header[5:].split(";")[0].strip().lower()
            ext = {
                "image/png": ".png",
                "image/jpeg": ".jpg",
                "image/jpg": ".jpg",
                "image/webp": ".webp",
                "image/gif": ".gif",
            }.get(mime, ".png")
            refs_dir = os.path.join(os.path.dirname(self.db.db_path), "refs")
            os.makedirs(refs_dir, exist_ok=True)
            name = f"ref-{uuid.uuid4().hex[:12]}{ext}"
            with open(os.path.join(refs_dir, name), "wb") as fh:
                fh.write(raw)
            return name
        except OSError:
            return None

    def _library_filepath(self, image_id):
        """The file of a picture in the library, or ``None``.

        The library keeps the managed copy of every picture, so it is the
        durable location — the temporary staging file the download wrote
        is gone as soon as the import finished.
        """
        if not image_id:
            return None
        try:
            image = self.db.get_image(image_id)
        except Exception:
            return None
        if not image:
            return None
        filepath = image.get("filepath") or image.get("path")
        return filepath or None

    def _image_dimensions(self, image_id):
        """The pixel size of a library image, or ``None``.

        OpenTu reads the real dimensions of a finished image so the task row
        can show them (``TaskResult.width`` / ``TaskResult.height``). The
        gallery already stores them, so the queue just reads them back.
        """
        if not image_id:
            return None
        try:
            image = self.db.get_image(image_id)
        except Exception:
            return None
        if not image:
            return None
        width = _as_int(image.get("width"), 0)
        height = _as_int(image.get("height"), 0)
        if width > 0 and height > 0:
            return width, height
        return None


def _now():
    return time.strftime("%Y-%m-%d %H:%M:%S")


def _as_int(value, fallback=0):
    """Coerce ``value`` into an int, falling back when it is not numeric."""
    try:
        if value is None or value == "":
            return int(fallback)
        return int(value)
    except (TypeError, ValueError):
        return int(fallback)


def _parse_timestamp(value):
    """Parse a stored timestamp into a POSIX timestamp.

    The queue stores ``YYYY-MM-DD HH:MM:SS`` in *local* time (SQLite's
    ``datetime('now','localtime')``), so the string is parsed as local time
    and converted back to a POSIX timestamp.
    """
    if not value:
        return None
    if isinstance(value, (int, float)):
        return float(value)
    text = str(value).strip()
    if text.endswith("Z"):
        text = text[:-1]
    for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%dT%H:%M:%S.%f"):
        try:
            return time.mktime(time.strptime(text, fmt))
        except ValueError:
            continue
    return None
