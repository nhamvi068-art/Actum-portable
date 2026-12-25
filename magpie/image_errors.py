#!/usr/bin/env python3
"""The failure of an image request — parsed into something the user can act on.

Ported from OpenTu 1.2.15:

* ``packages/drawnix/src/utils/image-error-details.ts``
  (``createImageApiError`` / ``readImageApiError`` /
  ``extractImageErrorDiagnostics`` / ``toImageTaskError`` /
  ``getImageFailureDetails``)

OpenTu splits an upstream failure into three layers:

* ``message`` — a short line the task list can show as it is;
* ``code`` — a machine-readable classification;
* ``details.originalError`` — the raw provider answer, kept for the
  details tooltip.

Magpie used to put the raw provider body straight into the task row, so a
400 showed up as a wall of provider JSON. This module turns it back into
a sentence, and it knows the parameter failures of the image APIs by
heart:

* ``Unknown parameter: 'response_format'`` — a legacy field the official
  upstream rejects (OpenTu ``IMAGE_GENERATION_API_PARAMS_LESSONS.md``,
  problem 1).
* ``No supported sheet fits N GIF frames at size 'WxH'`` — the GIF sprite
  sheet exceeds the 3840 px long-edge limit (OpenTu
  ``add-gpt-image-2-6-1k/validation.md``).
* ``service_error`` — the channel group does not offer the requested
  feature (the official GIF / SVG groups).
"""

import json
import re

# The machine-readable codes (OpenTu ``TaskError.code``).
ERROR_CODE_API_ERROR = "API_ERROR"
ERROR_CODE_UPSTREAM_REJECTED = "UPSTREAM_REJECTED"
ERROR_CODE_UNKNOWN_PARAMETER = "UNKNOWN_PARAMETER"
ERROR_CODE_OUTPUT_LIMIT = "OUTPUT_LIMIT"
ERROR_CODE_GROUP_UNSUPPORTED = "GROUP_UNSUPPORTED"
ERROR_CODE_CONTENT_FILTERED = "CONTENT_FILTERED"
ERROR_CODE_RATE_LIMITED = "RATE_LIMITED"
ERROR_CODE_SERVICE_UNAVAILABLE = "SERVICE_UNAVAILABLE"

# How much of the raw provider answer is kept (OpenTu reads a preview, not
# the whole body — a provider error can be huge).
ERROR_DETAIL_LIMIT = 2000


class ImageAPIError(Exception):
    """An upstream failure that carries its own classification.

    ``str(error)`` is the short message for the task list; ``code`` is the
    machine-readable classification; ``details`` keeps the raw provider
    answer and the diagnostics (request id, provider error code).
    """

    def __init__(self, message, code=ERROR_CODE_API_ERROR, details=None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.details = details or {}


# ── The diagnostics ───────────────────────────────────────────────────────

_REQUEST_ID_PATTERN = re.compile(
    r"\brequest[\s_-]*id\s*[:=]\s*([\w.:-]+)", re.IGNORECASE)


def _parse(value):
    """The parsed body of a provider answer — or the raw text."""
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except (ValueError, TypeError):
        return value


def _object(value):
    """``value`` as a dictionary — or an empty one."""
    if isinstance(value, dict):
        return value
    return {}


def _text(value):
    """The trimmed text of a value — or ``None``."""
    if isinstance(value, str):
        return value.strip() or None
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        return str(value)
    return None


def extract_image_error_diagnostics(value):
    """The diagnostics of a provider answer.

    Ported from OpenTu ``extractImageErrorDiagnostics``
    (``image-error-details.ts:49-72``): the request id, the provider error
    code and the remote task id are picked out of the answer, wherever
    the provider put them.
    """
    parsed = _parse(value)
    body = _object(parsed)
    error = _object(body.get("error"))
    data = _object(body.get("data"))

    embedded = None
    for candidate in (error.get("message"), body.get("message"),
                       body.get("error")):
        if isinstance(candidate, str):
            match = _REQUEST_ID_PATTERN.search(candidate)
            if match:
                embedded = match.group(1)
                break
    if embedded is None and isinstance(value, str):
        match = _REQUEST_ID_PATTERN.search(value)
        embedded = match.group(1) if match else None

    return {
        "requestId": (
            embedded
            or _text(body.get("request_id"))
            or _text(body.get("requestId"))
            or _text(error.get("request_id"))
            or _text(error.get("requestId"))
            or _text(data.get("request_id"))
            or _text(data.get("requestId"))
        ),
        "apiErrorCode": _text(error.get("code")) or _text(body.get("code")),
        "remoteId": (
            _text(body.get("task_id")) or _text(body.get("taskId"))
            or _text(error.get("task_id")) or _text(error.get("taskId"))
            or _text(data.get("task_id")) or _text(data.get("taskId"))
        ),
        "errorType": _text(error.get("type")),
    }


def _defined(mapping):
    """The entries of ``mapping`` that actually carry a value."""
    return {key: value for key, value in mapping.items() if value is not None}


# ── The classification ────────────────────────────────────────────────────

# The known parameter failures. Each entry is (code, matcher, message).
_KNOWN_FAILURES = (
    (
        ERROR_CODE_UNKNOWN_PARAMETER,
        re.compile(
            r"unknown parameter[:：]\s*['\"]?(?P<param>[\w.\-]+)['\"]?",
            re.IGNORECASE),
        "上游不接受参数「{param}」。该参数属于兼容层字段，当前渠道走的是官方上游；"
        "请改用其他参数组合或更换渠道。",
    ),
    (
        ERROR_CODE_OUTPUT_LIMIT,
        re.compile(
            r"no supported sheet fits|longest edge must be less than or equal to",
            re.IGNORECASE),
        "GIF 雪碧图超出渠道尺寸上限（最长边 3840）。请减少帧数或改用自动尺寸。",
    ),
    (
        ERROR_CODE_GROUP_UNSUPPORTED,
        re.compile(
            r"service_error|服务暂时不可用|当前分组不支持|分组.*不支持",
            re.IGNORECASE),
        "当前渠道分组不支持该请求能力（如参数 GIF / SVG）。"
        "请改用其他输出方式或使用支持该能力的分组。",
    ),
    (
        ERROR_CODE_CONTENT_FILTERED,
        re.compile(
            r"content_policy|内容审核|safety system|敏感|违规",
            re.IGNORECASE),
        "请求被上游内容策略拒绝。请调整提示词后重试。",
    ),
    (
        ERROR_CODE_RATE_LIMITED,
        re.compile(
            r"rate[_ ]limit|too many requests|请求过于频繁|限流",
            re.IGNORECASE),
        "上游触发了限流。请稍后重试，或降低并发数量。",
    ),
    (
        ERROR_CODE_SERVICE_UNAVAILABLE,
        re.compile(
            r"service unavailable|502|503|504|upstream.*unavailable",
            re.IGNORECASE),
        "上游服务暂时不可用。请稍后重试。",
    ),
)


def classify_image_error(status, body, model=None):
    """The short message and the code of an upstream failure.

    ``body`` is the raw provider answer — a JSON document or plain text.
    The known parameter failures are recognised first (they carry an
    actionable hint), the provider's own message is used next, and the
    HTTP status is the last resort.
    """
    parsed = _parse(body)
    record = _object(parsed)
    error_body = _object(record.get("error"))

    provider_message = (
        _text(error_body.get("message"))
        or _text(record.get("message"))
        or _text(record.get("error") if isinstance(record.get("error"), str)
                else None)
    )
    if not provider_message and isinstance(parsed, str):
        stripped = parsed.strip()
        if stripped and not stripped.lower().startswith(("<!doctype", "<html")):
            provider_message = stripped

    diagnostics = extract_image_error_diagnostics(body)
    haystack = " ".join(filter(None, [
        provider_message or "",
        diagnostics.get("apiErrorCode") or "",
        diagnostics.get("errorType") or "",
        str(body or "")[:600],
    ]))

    for code, matcher, template in _KNOWN_FAILURES:
        match = matcher.search(haystack)
        if not match:
            continue
        params = match.groupdict() if match.groupdict() else {}
        message = template.format(**params)
        if code == ERROR_CODE_SERVICE_UNAVAILABLE:
            message = provider_message or message
        return message, code, diagnostics

    if provider_message:
        message = provider_message
        if len(message) > 300:
            message = message[:300] + "…"
        code = diagnostics.get("apiErrorCode") or ERROR_CODE_API_ERROR
        return message, code, diagnostics

    return ("上游返回 HTTP %s，未附带错误说明。" % status,
            ERROR_CODE_UPSTREAM_REJECTED, diagnostics)


def create_image_api_error(status, body, model=None, endpoint=""):
    """The failure of an upstream image request.

    Ported from OpenTu ``createImageApiError``
    (``image-error-details.ts:79-113``): the message is the short line
    for the task list, and the raw answer travels in the details.
    """
    message, code, diagnostics = classify_image_error(status, body, model)

    details = _defined({
        "originalError": str(body or "")[:ERROR_DETAIL_LIMIT],
        "httpStatus": status,
        "modelId": model,
        "endpoint": endpoint,
        **diagnostics,
    })
    return ImageAPIError(message, code, details)


def to_image_task_error(error, code=None, model=None):
    """The task-error record of an upstream failure.

    Ported from OpenTu ``toImageTaskError``
    (``image-error-details.ts:139-162``): the message, the code and the
    diagnostics — the raw answer stays in ``details.originalError``.
    """
    if isinstance(error, ImageAPIError):
        message = error.message
        details = dict(error.details)
        code = code or error.code
    else:
        message = str(error)
        details = _defined(extract_image_error_diagnostics(message))
        code = code or ERROR_CODE_API_ERROR

    diagnostics = _defined({
        **extract_image_error_diagnostics(message),
        **extract_image_error_diagnostics(details.get("originalError")),
        **details,
    })
    if model:
        diagnostics.setdefault("modelId", model)

    return {
        "code": code,
        "message": message,
        "details": diagnostics,
    }


# ── The human-readable layer ─────────────────────────────────────────────
#
# ``classify_image_error`` answers "what happened" in a shape a machine
# can switch on. The person reading the queue needs "so what do I do
# now" — a sentence they can act on, and the knowledge whether a retry
# is worth the money.
#
# The codes that arrive here come from two places:
#
#   * ``image_errors`` itself (the parameter / limit / filter failures);
#   * ``magpie.task_queue`` (TIMEOUT / RECOVERY_TIMEOUT / INTERRUPTED /
#     CANCELLED) — the queue's own codes, so they are named here as
#     plain strings instead of importing the queue (that would be a
#     cycle: the queue already imports this module).
#
# Every code must produce a sentence. A code that falls through to the
# generic branch still gets one — an empty reason would leave the user
# staring at a bare error code with nothing to do about it.

# The codes of the queue (``magpie.task_queue``).
ERROR_CODE_TIMEOUT = "TIMEOUT"
ERROR_CODE_RECOVERY_TIMEOUT = "RECOVERY_TIMEOUT"
ERROR_CODE_INTERRUPTED = "INTERRUPTED"
ERROR_CODE_CANCELLED = "CANCELLED"

# code -> (the sentence, whether a retry can succeed).
#
# The retry flag is what the diagnostic panel uses to decide whether it
# may offer "retry these" for a group of failures. A request that was
# filtered by the upstream, or that carried a parameter the channel does
# not accept, will fail **the same way** when it is sent again — so
# offering a retry there is a trap.
_ERROR_REASONS = {
    ERROR_CODE_TIMEOUT: (
        "上游在 15 分钟内没有返回结果，任务已被看门狗判为超时。"
        "上游可能仍在渲染——重试会沿用同一个请求号，通常能取回结果。",
        True,
    ),
    ERROR_CODE_RECOVERY_TIMEOUT: (
        "请求结果未知，且在 10 分钟内没能向上游追回结果。"
        "重试会沿用同一个请求号，优先走结果回收而不是重新提交。",
        True,
    ),
    ERROR_CODE_INTERRUPTED: (
        "任务在执行途中被中断（服务重启或连接断开）。"
        "重新排队即可，尚未提交到上游的部分不会重复计费。",
        True,
    ),
    ERROR_CODE_CANCELLED: (
        "任务被手动取消。确认要继续时可以直接重试。",
        True,
    ),
    ERROR_CODE_RATE_LIMITED: (
        "上游触发了限流。等一会儿再重试，或降低并发数量。",
        True,
    ),
    ERROR_CODE_SERVICE_UNAVAILABLE: (
        "上游服务暂时不可用（5xx）。稍后重试通常可以恢复。",
        True,
    ),
    ERROR_CODE_API_ERROR: (
        "上游返回了错误，但没给出可识别的说明。"
        "展开「详情」看原始返回；若含 request id，可以拿它去找上游查。",
        True,
    ),
    ERROR_CODE_UPSTREAM_REJECTED: (
        "上游拒绝了这个请求，但没有给出原因。"
        "展开「详情」看原始返回，再对照提示词与参数。",
        False,
    ),
    ERROR_CODE_UNKNOWN_PARAMETER: (
        "请求带了当前渠道不接受的参数。重试不会成功——"
        "请换一组参数或换一个渠道。",
        False,
    ),
    ERROR_CODE_OUTPUT_LIMIT: (
        "输出超过了渠道的尺寸上限。重试不会成功——"
        "请减少 GIF 帧数或改用自动尺寸。",
        False,
    ),
    ERROR_CODE_GROUP_UNSUPPORTED: (
        "当前渠道分组不支持这种输出能力（如 GIF / SVG）。"
        "重试不会成功——请换一个分组。",
        False,
    ),
    ERROR_CODE_CONTENT_FILTERED: (
        "请求被上游的内容策略拒绝了。重试不会成功——"
        "请调整提示词后重新提交。",
        False,
    ),
}

# The generic fallback — a code nobody has seen before (a provider's own
# error code, for instance).
_GENERIC_REASON = (
    "上游返回了一个未识别的错误。展开「详情」看原始返回。",
    False,
)


def human_readable_reason(code, details=None):
    """One actionable sentence for a machine-readable failure code.

    ``code`` is the machine-readable classification (the task's
    ``errorCode``); ``details`` is the task's ``errorDetails`` — it is
    consulted for the few codes whose advice depends on the cause
    (a timeout that never reached the upstream is not the same as one
    that did).

    The answer is a dictionary:

    * ``reason`` — the sentence. It is **never** empty: a code that is
      not in the table still gets the generic sentence, because a bare
      error code with no explanation is worse than a generic one.
    * ``retryable`` — whether sending the same request again can
      succeed. The diagnostic panel uses it to decide whether it may
      offer "retry these" for a whole group of failures.
    """
    key = str(code or "").strip().upper()
    entry = _ERROR_REASONS.get(key)

    if entry is None:
        reason, retryable = _GENERIC_REASON
    else:
        reason, retryable = entry

    details = details if isinstance(details, dict) else {}

    # The timeout carries the phase it was stuck in. A timeout while
    # *submitting* means the request never got through; a timeout while
    # *downloading* means the picture exists but never arrived. The two
    # need different words.
    phase = str(details.get("phase") or "").strip()
    if key == ERROR_CODE_TIMEOUT and phase:
        phase_words = {
            "submitting": "提交阶段",
            "polling": "等待结果阶段",
            "downloading": "下载阶段",
        }
        where = phase_words.get(phase, phase)
        reason = reason + "（卡在" + where + "）"

    # A timeout of the *recovery* means the request id was carried and
    # the upstream was asked — so the picture may well exist.
    if key == ERROR_CODE_RECOVERY_TIMEOUT and details.get("requestId"):
        reason = reason + "（请求号 " + str(details.get("requestId")) + "）"

    return {"reason": reason, "retryable": bool(retryable)}


def is_retryable_code(code):
    """Whether sending the same request again can succeed.

    The narrow form of :func:`human_readable_reason` — used by the
    queue's own bookkeeping and by the diagnostic panel's bulk retry.
    """
    return human_readable_reason(code).get("retryable", False)


def format_image_failure(error_record, fallback=""):
    """The one line the task list shows.

    Ported from OpenTu ``getImageFailureDetails``
    (``image-error-details.ts:165-216``): the status and the provider
    error code are the prefix, and the request id is kept out of the
    sentence (it lives in the details).
    """
    if not error_record:
        return fallback

    if isinstance(error_record, str):
        return error_record or fallback

    message = error_record.get("message") or fallback
    details = error_record.get("details") or {}
    status = details.get("httpStatus")
    api_code = details.get("apiErrorCode")
    prefix = " · ".join(filter(None, [
        "HTTP %s" % status if status else "",
        api_code or "",
    ]))
    if prefix and not message.startswith(prefix):
        message = "[%s] %s" % (prefix, message)
    return message


__all__ = [
    "ERROR_CODE_API_ERROR",
    "ERROR_CODE_UPSTREAM_REJECTED",
    "ERROR_CODE_UNKNOWN_PARAMETER",
    "ERROR_CODE_OUTPUT_LIMIT",
    "ERROR_CODE_GROUP_UNSUPPORTED",
    "ERROR_CODE_CONTENT_FILTERED",
    "ERROR_CODE_RATE_LIMITED",
    "ERROR_CODE_SERVICE_UNAVAILABLE",
    "ERROR_CODE_TIMEOUT",
    "ERROR_CODE_RECOVERY_TIMEOUT",
    "ERROR_CODE_INTERRUPTED",
    "ERROR_CODE_CANCELLED",
    "ImageAPIError",
    "extract_image_error_diagnostics",
    "classify_image_error",
    "create_image_api_error",
    "to_image_task_error",
    "format_image_failure",
    "human_readable_reason",
    "is_retryable_code",
]
