#!/usr/bin/env python3
"""Keep the inline media out of the task rows.

A generation task keeps the upstream answer under ``result.raw`` so the
provenance of a picture survives (the mime type, the model revision, the
usage counters). What must *not* survive is the payload itself: an inline
base64 image is tens of megabytes, and 300 of them turn the library
database into half a gigabyte.

The consequence of storing it was not just a big database. ``GET /api/tasks``
serialised every row and answered with **537 MB** of JSON, the browser ran
out of memory while parsing it, and the page went grey with
``DevTools was disconnected from the page``. The same payload was replayed
over the SSE stream on every reconnect.

So the inline media is stripped on the way in (the row keeps the shape of
the answer, without the bytes) and stripped again on the way out (so a row
written by an older build can never flood the browser either).

The stripped payload is replaced by a small marker that keeps the size, so
the row still shows that *something* was there.

Reference: the upstream keeps the media as a file, not as a base64 string
in the task record (``packages/drawnix/src/services/media-api``).
"""

import json
import re


# The keys that carry an inline media payload under a well-known name.
_INLINE_MEDIA_KEYS = (
    "b64_json",
    "b64",
    "base64",
    "image_base64",
    "audio_base64",
    "bytes_base64_encoded",
    "bytesbase64encoded",
)

# The keys whose value is a container of an inline media payload. Their
# ``data`` member is the payload; their siblings (the mime type) are
# metadata and must survive.
_INLINE_CONTAINER_KEYS = (
    "inline_data",
    "inlinedata",
    "inline_image",
    "inlineimage",
)

# The keys that hold a media URL. The URL can be an inline data URL — the
# payload the upstream answered with — and that must not survive in a task
# row (it is megabytes of text).
_INLINE_URL_KEYS = (
    "url",
    "urls",
    "image_url",
    "image_urls",
    "media_url",
    "media_urls",
)

# A base64 blob of an image is far longer than this — anything shorter is
# metadata (a mime type, a short id) and stays untouched.
_MIN_INLINE_LENGTH = 256

# The fallback for an unknown key: a string this long is a payload, not
# metadata.
_LARGE_STRING_LENGTH = 64 * 1024

_BASE64_RE = re.compile(r"^[A-Za-z0-9+/\s=_-]+$")

# The longest whitespace-separated run a base64 payload has.
#
# A payload is one long run (or a few long lines) — the words of an
# English sentence are short. The longest run is therefore what tells a
# payload apart from prose.
_MIN_BASE64_RUN = 64

# How much of the string may be whitespace. A base64 blob carries its
# line breaks and nothing else; prose is roughly 15% whitespace.
_MAX_BASE64_WHITESPACE_RATIO = 0.05

# An inline media payload dressed up as a data URL
# (``data:image/gif;base64,....``). It is the payload just as much as the
# bare base64 is — a picture that the upstream answered with is megabytes
# of text, and it must not end up in a task row.
_DATA_URL_RE = re.compile(r"^data:[^;,]+;base64,", re.IGNORECASE)


def _looks_like_base64(value):
    """Whether a string is a base64 payload rather than prose.

    A long English sentence consists of base64 characters too — every
    letter and every space is in the alphabet — so the alphabet alone
    does not tell a payload apart from prose. The *shape* does: a payload
    is a very long run without a break, and it carries (almost) no
    whitespace.
    """
    if not value:
        return False
    stripped = "".join(value.split())
    if len(stripped) < _MIN_INLINE_LENGTH:
        return False
    if not _BASE64_RE.match(stripped):
        return False

    # The longest run of characters without a whitespace — the payload
    # has one, prose has none.
    runs = [len(run) for run in value.split()]
    longest = max(runs) if runs else 0
    if longest < _MIN_BASE64_RUN:
        return False

    # A payload is nearly all payload — a sentence with a few long words
    # in it is still prose.
    whitespace = len(value) - len(stripped)
    if whitespace > len(value) * _MAX_BASE64_WHITESPACE_RATIO:
        return False
    return True


def _is_data_url(value):
    """Whether a string is an inline media payload in data-URL shape."""
    if not isinstance(value, str):
        return False
    if not _DATA_URL_RE.match(value.strip()):
        return False
    # The payload behind the header must be a real payload — a short data
    # URL is metadata (an inline SVG icon, a tiny placeholder).
    payload = value.strip().split(",", 1)[-1]
    return len(payload) >= _MIN_INLINE_LENGTH


def _is_inline_payload(value):
    """Whether a value under a media key is the payload itself.

    A media key holds the payload — but a short value is metadata (an id,
    a flag), and it has to survive.
    """
    if not isinstance(value, str):
        return False
    if len(value) < _MIN_INLINE_LENGTH:
        return False
    return True


def _marker(value):
    """The stand-in that replaces a stripped payload."""
    return "<inline media stripped: %d bytes>" % len(value)


def _strip(node):
    """Walk a payload and drop the inline media from it."""
    if isinstance(node, dict):
        out = {}
        for key, value in node.items():
            lowered = str(key).lower()
            if lowered in _INLINE_MEDIA_KEYS:
                # A short value under a media key is metadata (an id, a
                # flag) — only a real payload is replaced.
                if isinstance(value, str) and _is_inline_payload(value):
                    out[key] = _marker(value)
                    continue
                out[key] = _strip(value)
                continue
            if lowered in _INLINE_CONTAINER_KEYS and isinstance(value, dict):
                # Only the ``data`` member of the container is the payload —
                # the mime type next to it has to survive.
                out[key] = _strip_container(value)
                continue
            # A media URL under a well-known name (``url`` / ``urls`` /
            # ``image_url``) can be an inline data URL — the payload the
            # upstream answered with. It is megabytes of text, so it is
            # stripped exactly like a payload under a media key.
            if lowered in _INLINE_URL_KEYS and _is_data_url(value):
                out[key] = _marker(value)
                continue
            out[key] = _strip(value)
        return out
    if isinstance(node, list):
        return [_strip(item) for item in node]
    if isinstance(node, str):
        # A payload under a key nobody knows about: a string this long
        # that is pure base64 is the media, not metadata.
        if len(node) >= _LARGE_STRING_LENGTH and _looks_like_base64(node):
            return _marker(node)
    return node


def _strip_container(container):
    """Strip the payload of an inline-media container.

    The container holds the mime type next to the data — only the data is
    dropped.
    """
    out = {}
    for key, value in container.items():
        if str(key).lower() == "data":
            if isinstance(value, str) and _is_inline_payload(value):
                out[key] = _marker(value)
                continue
        out[key] = _strip(value)
    return out


def strip_inline_media(payload):
    """Return the payload without its inline media.

    A payload that is not a dict (a plain string, ``None``) is returned
    unchanged — there is nothing to walk.
    """
    if not isinstance(payload, dict):
        return payload
    return _strip(payload)


def sanitize_result(result):
    """Strip the inline media out of a task result.

    The result is the dict stored in ``tasks.result_json``. Its ``raw``
    member holds the upstream answer; every other member is small and
    stays as it is.

    The exception is a media URL: ``url`` / ``urls`` can hold an inline
    data URL — the payload the upstream answered with (a GPT Image 2.6
    channel always answers in base64, and an animated GIF is megabytes of
    text). That payload must not survive in the row either, so the URL
    members are stripped as well.
    """
    if not isinstance(result, dict):
        return result
    out = dict(result)
    if "raw" in result:
        out["raw"] = strip_inline_media(result.get("raw"))
    for key in list(out):
        if str(key).lower() not in _INLINE_URL_KEYS:
            continue
        value = out[key]
        if isinstance(value, str):
            if _is_data_url(value):
                out[key] = _marker(value)
        elif isinstance(value, list):
            out[key] = [
                _marker(item) if _is_data_url(item) else item
                for item in value
            ]
    return out


def sanitize_task(task):
    """Strip the inline media out of a task dict.

    The task is returned unchanged when it carries no result, so the common
    path (a task that is still running) costs nothing.
    """
    if not isinstance(task, dict):
        return task
    result = task.get("result")
    if not isinstance(result, dict) or "raw" not in result:
        return task
    out = dict(task)
    out["result"] = sanitize_result(result)
    return out


def sanitize_result_json(result_json):
    """Strip the inline media out of a stored ``result_json`` string.

    Returns the cleaned string, or ``None`` when the row needs no change
    (no result, unparsable JSON, or no inline media in it).
    """
    if not result_json:
        return None
    try:
        parsed = json.loads(result_json)
    except (TypeError, ValueError):
        return None
    if not isinstance(parsed, dict):
        return None
    cleaned = sanitize_result(parsed)
    if cleaned == parsed:
        return None
    return json.dumps(cleaned, ensure_ascii=False)


def result_size_without_inline_media(result_json):
    """The size a result would have without its inline media.

    Used by the migration that shrinks an existing library: it reports how
    many bytes the row saves without touching it.
    """
    if not result_json:
        return 0
    try:
        parsed = json.loads(result_json)
    except (TypeError, ValueError):
        return 0
    return len(json.dumps(sanitize_result(parsed), ensure_ascii=False))
