#!/usr/bin/env python3
"""The node failover of an image submission — ported from OpenTu 1.2.16.

OpenTu ``packages/drawnix/src/services/provider-routing/provider-transport.ts``:

* ``getTuziFallbackBaseUrls`` — only the **trusted** TuZi nodes take part
  in the failover, the version suffix (``/v1``) is carried over to the new
  node, and **exactly one** fallback node is used
  (``.slice(0, 1)``).
* ``shouldRetryTuziResponse`` — a submission is resent only when the
  upstream says so explicitly: ``X-Tuzi-Request-Accepted: false`` **and**
  ``X-Tuzi-Request-Retryable: true``. A 5xx or a 429 alone is **not**
  enough — the upstream may already be rendering, and a resend would be
  paid for twice.
* ``allowsNetworkFallback`` — the generic transport does **not** replay a
  request across nodes; the recovery service does that instead.

That last point is the important one: a broken connection means the
upstream may still be generating, so the request is not resent — the
result recovery picks the picture up instead. Only a rejection the
upstream explicitly declares retryable is resent.
"""

import re

try:
    from . import tuzi
except ImportError:  # pragma: no cover - loose-script execution
    import tuzi


# OpenTu ``getTuziFallbackBaseUrls`` — ``.slice(0, 1)``: exactly ONE
# fallback node, not a chain of them.
MAX_FAILOVER_NODES = 1

# The upstream headers that declare a submission retryable.
ACCEPTED_HEADER = "X-Tuzi-Request-Accepted"
RETRYABLE_HEADER = "X-Tuzi-Request-Retryable"

# OpenTu ``TUZI_IMAGE_SUBMISSION_PATH_PATTERN`` — the paths a recoverable
# image submission may use.
IMAGE_SUBMISSION_PATH_PATTERN = re.compile(
    r"^/(?:(?:v\d+(?:beta\d*)?/)?images/(?:generations|edits)"
    r"|api/v3/images/generations)/?$",
    re.IGNORECASE,
)

# OpenTu ``TUZI_IMAGE_RECOVERY_PATH_PATTERN`` — the result query path.
IMAGE_RECOVERY_PATH_PATTERN = re.compile(
    r"^/(?:v\d+(?:beta\d*)?/)?images/generations/result/?$", re.IGNORECASE)


def _endpoint_origin(entry):
    """The origin of an endpoint entry (a string or a dict).

    Kept for the callers that still accept a mixed list of strings and
    dicts — the failover chain itself no longer reads the channel's own
    endpoint list (see :func:`candidate_base_urls`).
    """
    if isinstance(entry, dict):
        return entry.get("origin") or entry.get("url") or ""
    return entry or ""

def is_image_submission_path(path):
    """Whether ``path`` is a recoverable image submission.

    Ported from OpenTu ``TUZI_IMAGE_SUBMISSION_PATH_PATTERN``.
    """
    request_path = str(path or "").split("?")[0].split("#")[0] or ""
    return bool(IMAGE_SUBMISSION_PATH_PATTERN.match(request_path))


def is_image_recovery_path(path):
    """Whether ``path`` is the result query.

    Ported from OpenTu ``TUZI_IMAGE_RECOVERY_PATH_PATTERN``.
    """
    request_path = str(path or "").split("?")[0].split("#")[0] or ""
    return bool(IMAGE_RECOVERY_PATH_PATTERN.match(request_path))


def candidate_base_urls(provider, current_base_url):
    """The nodes a submission may be retried on.

    Only the trusted TuZi nodes take part — a third-party channel must
    not have its request sent to somebody else's server.

    Ported from OpenTu ``getTuziFallbackBaseUrls``. The candidates are
    **bare origins** there (``loadTuziApiEndpointBaseUrls`` returns
    ``https://api.tu-zi.com`` and friends), and the version suffix is
    appended afterwards — so a candidate that already carries a
    ``/v1`` must not get a second one.

    The channel's own ``endpointUrls`` used to come first, but that field
    is gone: the endpoints a user adds by hand are session state on the
    client (OpenTu's ``customEndpointOptions``), and OpenTu's failover
    chain comes from the published site list alone.
    """
    provider = provider or {}
    candidates = []
    for endpoint in tuzi.TUZI_API_FALLBACK_ENDPOINTS:
        candidates.append(endpoint["origin"])

    current = tuzi.normalize_origin(current_base_url)
    seen, ordered = set(), []
    for url in candidates:
        origin = tuzi.normalize_origin(url)
        if not origin or origin in seen or origin == current:
            continue
        if not tuzi.is_trusted_tuzi_origin(origin):
            continue
        seen.add(origin)
        ordered.append(url)
    return ordered


def preserve_version_suffix(target_base_url, source_base_url):
    """Carry the ``/v1`` suffix over to another node.

    Ported from OpenTu ``getTuziFallbackBaseUrls``::

        const versionSuffix = /\\/v\\d+(?:beta\\d*)?\\/?$/i.test(baseUrl.trim())
          ? baseUrl.trim().match(/(\\/v\\d+(?:beta\\d*)?)\\/?$/i)?.[1] || ''
          : '';
        ...
        .map((candidate) => `${candidate}${versionSuffix}`);

    The candidate is a **bare origin** in OpenTu, so the suffix is
    appended to it. A candidate that already carries a version segment
    keeps its own — appending a second one would produce
    ``/v1/v1``.
    """
    version = ""
    match = re.search(r"(/v\d+(?:beta\d*)?)/?$",
                      str(source_base_url or "").strip())
    if match:
        version = match.group(1)
    target = str(target_base_url or "").rstrip("/")
    if not version:
        return target
    if re.search(r"/v\d+(?:beta\d*)?$", target, re.IGNORECASE):
        return target
    return target + version


def should_retry_response(response):
    """Whether the upstream declared the submission retryable.

    Ported from OpenTu ``shouldRetryTuziResponse``::

        request.allowImageSubmissionRetry !== false &&
        isRecoverableTuziImageSubmission(context, request) &&
        response.headers.get('X-Tuzi-Request-Accepted') === 'false' &&
        response.headers.get('X-Tuzi-Request-Retryable') === 'true'

    A 5xx or a 429 is **not** enough on its own — the upstream may
    already be rendering, and a resend would be paid for twice. The
    caller checks ``is_recoverable_submission`` separately.
    """
    headers = getattr(response, "headers", {}) or {}
    accepted = str(headers.get(ACCEPTED_HEADER) or "").strip().lower()
    retryable = str(headers.get(RETRYABLE_HEADER) or "").strip().lower()
    return accepted == "false" and retryable == "true"


def is_recoverable_submission(path, method, request_id=None,
                              allow_outcome_recovery=True):
    """Whether the submission may be recovered / resent.

    Ported from OpenTu ``isRecoverableTuziImageSubmission``:

        request.allowImageSubmissionOutcomeRecovery !== false &&
        isTuziRequestIdSubmission(context, request) &&
        isPostRequestMethod(request.method) &&
        TUZI_IMAGE_SUBMISSION_PATH_PATTERN.test(requestPath)
    """
    if not allow_outcome_recovery:
        return False
    if not request_id:
        return False
    if str(method or "GET").upper() != "POST":
        return False
    return is_image_submission_path(path)


def failover_urls(provider, current_base_url, limit=MAX_FAILOVER_NODES):
    """The full URLs a submission may be retried on.

    Exactly one node — OpenTu ``.slice(0, 1)``.
    """
    candidates = candidate_base_urls(provider, current_base_url)
    return [
        preserve_version_suffix(candidate, current_base_url)
        for candidate in candidates[:max(0, int(limit))]
    ]


__all__ = [
    "ACCEPTED_HEADER",
    "IMAGE_RECOVERY_PATH_PATTERN",
    "IMAGE_SUBMISSION_PATH_PATTERN",
    "MAX_FAILOVER_NODES",
    "RETRYABLE_HEADER",
    "candidate_base_urls",
    "failover_urls",
    "is_image_recovery_path",
    "is_image_submission_path",
    "is_recoverable_submission",
    "preserve_version_suffix",
    "should_retry_response",
]
