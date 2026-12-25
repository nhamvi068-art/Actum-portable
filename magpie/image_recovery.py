#!/usr/bin/env python3
"""The result recovery of an image submission — ported from OpenTu 1.2.16.

OpenTu ``packages/drawnix/src/services/image-generation-recovery-service.ts``:

The image submission carries an ``X-Request-Id``. When the connection
breaks, the task does **not** fail right away — it polls
``GET /v1/images/generations/result?request_id=...`` and picks up the
picture that the upstream has already produced. Without it a network
hiccup costs the request its money and its picture.

Only the trusted TuZi nodes serve that endpoint
(``isTuziRequestRecoveryBaseUrl``), so a third-party channel keeps the
old behaviour.
"""

import time
import random
import urllib.parse


# OpenTu image-generation-recovery-service.ts
RECOVERY_RESULT_PATH = "/images/generations/result"
DEFAULT_POLL_INTERVAL = 5.0
DEFAULT_MAX_BACKOFF = 60.0
DEFAULT_REQUEST_TIMEOUT = 20.0
MAX_ATTEMPTS = 120          # 5 s * 120 = 10 min

# The jitter of the recovery poll — a fraction of the current interval.
#
# OpenTu adds it so a fleet of recovering tasks does not poll the
# upstream in lockstep (every task of a batch would hit the upstream at
# exactly the same moment, which is what the upstream rate-limits).
JITTER_RATIO = 0.2

# OpenTu ``MAX_RESULT_URLS`` — at most ten result URLs are taken over.
MAX_RESULT_URLS = 10

# The header the upstream reads the request id from.
REQUEST_ID_HEADER = "X-Request-Id"

# OpenTu IMAGE_SUBMISSION_REQUEST_ID_PARAM
SUBMISSION_REQUEST_ID_PARAM = "submissionRequestId"

# OpenTu IMAGE_SUBMISSION_ATTEMPTED_PARAM — the flag that says the
# submission was already attempted, so the recovery must not start a
# second one.
SUBMISSION_ATTEMPTED_PARAM = "imageSubmissionAttempted"


def build_result_url(base_url, request_id):
    """The URL of the result query.

    Ported from OpenTu ``prepareNodeRequest``: the ``ensure-v1`` strategy
    — a base URL without ``/v1`` gets one.
    """
    normalized = (base_url or "").strip().rstrip("/")
    if not normalized or not request_id:
        return ""
    if not normalized.lower().endswith("/v1"):
        normalized = normalized + "/v1"
    return "%s%s?%s" % (
        normalized,
        RECOVERY_RESULT_PATH,
        urllib.parse.urlencode({"request_id": request_id}),
    )


def parse_result(payload, request_id):
    """Parse the answer of the result query.

    Returns ``('succeeded', urls)`` / ``('failed', message)`` /
    ``('processing', None)`` / ``('transient', None)``.

    Ported from OpenTu ``parseResponse``
    (``image-generation-recovery-service.ts:995-1059``):

    * an echoed ``request_id`` that is not ours means the answer belongs
      to another request → still processing;
    * ``processing_or_not_found`` → processing;
    * ``succeeded`` → collect ``data[].url``; without a single URL the
      result is still being written → **transient** (a retry, not a
      failure);
    * ``failed`` → the upstream error;
    * anything else → transient.
    """
    if not isinstance(payload, dict):
        return "transient", None

    status = str(payload.get("status") or "").strip()
    if not status:
        return "transient", None

    for key in ("request_id", "requestId"):
        echoed = payload.get(key)
        if echoed is None:
            continue
        if str(echoed).strip() != str(request_id or "").strip():
            # The answer carries **another** request's id. That is only
            # a problem while the answer is still being worked on —
            # a *terminal* answer (succeeded / failed) that names
            # another request is not ours either way, and it must not
            # be reported as "still processing" (the recovery would
            # then poll for ten minutes and finally time out, hiding
            # the real outcome).
            if status in ("succeeded", "failed"):
                return "transient", None
            return "processing", None

    if status == "processing_or_not_found":
        return "processing", None

    if status == "succeeded":
        urls = []
        for entry in payload.get("data") or []:
            if not isinstance(entry, dict):
                continue
            url = entry.get("url")
            if isinstance(url, str) and url.strip():
                urls.append(url.strip())
        # OpenTu de-duplicates and caps the list.
        unique = list(dict.fromkeys(urls))
        if not unique:
            return "transient", None
        return "succeeded", unique[:MAX_RESULT_URLS]

    if status == "failed":
        error = payload.get("error")
        if isinstance(error, dict):
            message = (error.get("message") or error.get("code")
                       or "上游图片生成失败")
        else:
            message = payload.get("message") or error or "上游图片生成失败"
        return "failed", str(message)

    return "transient", None


def recover_result(url, request_id, request_fn, deadline_seconds=600.0):
    """Poll the result query until it succeeds, fails, or times out.

    ``request_fn(url)`` performs the request and returns the parsed JSON.
    Returns ``('succeeded', urls)`` / ``('failed', message)`` /
    ``('timeout', None)``.

    Ported from OpenTu ``recoverResult``: the poll interval grows with a
    cap of ``DEFAULT_MAX_BACKOFF`` and a jitter, so a fleet of recovering
    tasks does not hammer the upstream in lockstep.
    """
    if not url:
        return "timeout", None
    started = time.time()
    attempt = 0
    interval = DEFAULT_POLL_INTERVAL
    while time.time() - started < deadline_seconds and attempt < MAX_ATTEMPTS:
        attempt += 1
        payload = None
        try:
            payload = request_fn(url)
        except Exception:
            # A failed poll is not a failed recovery — the next round
            # tries again.
            payload = None
        if payload is not None:
            outcome, value = parse_result(payload, request_id)
            if outcome in ("succeeded", "failed"):
                return outcome, value
        # The **last** attempt does not sleep: the loop is about to end
        # anyway, and the sleep only delayed the answer by one more
        # interval (up to 30 seconds) for nothing.
        if attempt >= MAX_ATTEMPTS:
            break
        # OpenTu adds a jitter so a fleet of recovering tasks does not
        # poll the upstream in lockstep. Without it every task of a
        # batch hit the upstream at exactly the same moment.
        time.sleep(interval + random.uniform(0, interval * JITTER_RATIO))
        # OpenTu DEFAULT_MAX_BACKOFF_MS — the backoff is capped.
        interval = min(interval * 1.5, DEFAULT_MAX_BACKOFF)
    return "timeout", None


__all__ = [
    "DEFAULT_MAX_BACKOFF",
    "DEFAULT_POLL_INTERVAL",
    "DEFAULT_REQUEST_TIMEOUT",
    "MAX_ATTEMPTS",
    "MAX_RESULT_URLS",
    "RECOVERY_RESULT_PATH",
    "REQUEST_ID_HEADER",
    "SUBMISSION_ATTEMPTED_PARAM",
    "SUBMISSION_REQUEST_ID_PARAM",
    "build_result_url",
    "parse_result",
    "recover_result",
]
