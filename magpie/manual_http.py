#!/usr/bin/env python3
"""自定义 HTTP 接口的模板引擎 — ported from OpenTu 1.1.29.

OpenTu lets the user attach a fully custom request definition to a single
model: a submit path, an HTTP method, a request-body template, optional
FormData fields, extra headers, and a set of *response paths* that tell the
runtime where to find the result (or the task id, when the upstream answers
asynchronously).

The reference implementation lives in
``packages/drawnix/src/services/provider-routing/manual-http-template.ts``.
This is the same semantics expressed in Python, because Magpie performs the
upstream call on the server rather than in the browser.

Two ideas carry the whole module:

  * **Templates** — a body template is JSON (or raw text) that may contain
    ``{{variable}}`` placeholders. A placeholder that spans the *entire*
    string is replaced by the *typed* value (``{{messages}}`` becomes a real
    list, not its JSON text); a placeholder inside a larger string is
    replaced by its stringified form.

  * **Paths** — a response path is a dotted path into the upstream JSON
    (``choices.0.message.content``). A ``*`` segment matches every element of
    an array, so ``data.*.url`` collects all result URLs at once.
"""

import json
import os
import re

# OpenTu manual-http-template.ts MAX_PATH_DEPTH / MAX_PATH_RESULTS
MAX_PATH_DEPTH = 16
MAX_PATH_RESULTS = 64

# OpenTu manual-http-template.ts MAX_FORM_FIELDS / MAX_FORM_FILE_ITEMS
MAX_FORM_FIELDS = 64
MAX_FORM_FILE_ITEMS = 16

_TEMPLATE_EXPR_RE = re.compile(r"^\s*\{\{\s*([^}]+?)\s*\}\}\s*$")
_TEMPLATE_TOKEN_RE = re.compile(r"\{\{\s*([^}]+?)\s*\}\}")

_PATH_TOKEN_RE = re.compile(r"([^[.\]]+)|\[(\d+|\*)\]")


class ManualHttpError(Exception):
    """Raised when a custom-interface request cannot be built or answered."""


# ── Path resolution ─────────────────────────────────────────────────────

def _normalize_path_token(token):
    result = []
    for match in _PATH_TOKEN_RE.finditer(token):
        result.append(match.group(1) if match.group(1) is not None else match.group(2))
    return result


def tokenize_path(path):
    """Split a dotted response path into its tokens.

    ``data[0].url`` → ``['data', '0', 'url']`` and ``data.*.url`` →
    ``['data', '*', 'url']``.
    """
    parts = []
    for part in str(path or "").strip().split("."):
        parts.extend(_normalize_path_token(part))
    return [part for part in parts if part][:MAX_PATH_DEPTH]


def get_path_values(data, path):
    """Return every value reachable through ``path``.

    A ``*`` token fans out over the items of an array (or the values of an
    object), which is how ``data.*.url`` collects all result URLs.
    """
    if not str(path or "").strip():
        return []

    current = [data]
    for token in tokenize_path(path):
        nxt = []
        for item in current:
            if token == "*":
                if isinstance(item, list):
                    nxt.extend(item[: max(0, MAX_PATH_RESULTS - len(nxt))])
                elif isinstance(item, dict):
                    nxt.extend(list(item.values())[: max(0, MAX_PATH_RESULTS - len(nxt))])
            elif isinstance(item, list) and token.isdigit():
                index = int(token)
                if index < len(item):
                    nxt.append(item[index])
            elif isinstance(item, dict):
                if token in item:
                    nxt.append(item[token])
            if len(nxt) >= MAX_PATH_RESULTS:
                break
        current = nxt
        if not current:
            break
    return current[:MAX_PATH_RESULTS]


def get_by_path(data, path):
    """Resolve a path to a single value (or a list when it contains ``*``)."""
    values = get_path_values(data, path)
    if "*" in str(path or ""):
        return values
    return values[0] if len(values) <= 1 else values


# ── Template rendering ──────────────────────────────────────────────────

def _resolve_variable(name, variables):
    normalized = str(name or "").strip()
    if not normalized:
        return None
    if isinstance(variables, dict) and normalized in variables:
        return variables[normalized]
    values = get_path_values(variables, normalized)
    return values[0] if values else None


def _stringify(value):
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    if isinstance(value, (int, float, bool)):
        return str(value)
    return json.dumps(value, ensure_ascii=False)


def render_template(value, variables):
    """Substitute every ``{{placeholder}}`` inside ``value``.

    A placeholder that is the *whole* string yields the typed value (so a
    JSON body can carry a real list); a placeholder embedded in a longer
    string yields its stringified form.
    """
    if isinstance(value, str):
        pure = _TEMPLATE_EXPR_RE.match(value)
        if pure:
            return _resolve_variable(pure.group(1), variables)
        return _TEMPLATE_TOKEN_RE.sub(
            lambda match: _stringify(_resolve_variable(match.group(1), variables)),
            value,
        )
    if isinstance(value, list):
        return [render_template(item, variables) for item in value]
    if isinstance(value, dict):
        return {key: render_template(item, variables) for key, item in value.items()}
    return value


def build_request_body(body_template, variables):
    """Render a body template into the value that is sent upstream.

    Returns ``None`` when there is no template at all.
    """
    if not str(body_template or "").strip():
        return None
    trimmed = body_template.strip()
    try:
        parsed = json.loads(trimmed)
    except ValueError:
        parsed = trimmed
    return render_template(parsed, variables)


# ── Response normalisation ──────────────────────────────────────────────

def _first_string(values):
    for value in values:
        if isinstance(value, str) and value.strip():
            return value.strip()
        if isinstance(value, (int, float, bool)):
            return str(value)
    return None


def _string_list(values):
    result = []
    for value in values:
        if isinstance(value, str) and value.strip():
            result.append(value.strip())
    return result[:MAX_PATH_RESULTS]


def _number_value(values):
    for value in values:
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return value
        if isinstance(value, str):
            match = re.search(r"(\d+(?:\.\d+)?)", value)
            if match:
                return float(match.group(1))
    return None


def normalize_text_response(payload, paths):
    """Pull the text out of an upstream answer."""
    content = _first_string(get_path_values(payload, (paths or {}).get("text")))
    if not content:
        content = _first_string(get_path_values(payload, "choices.0.message.content"))
    if not content:
        content = _first_string(get_path_values(payload, "response"))
    if not content:
        content = _first_string(get_path_values(payload, "text"))
    if not content:
        content = payload if isinstance(payload, str) else json.dumps(payload, ensure_ascii=False)
    return content or ""


def normalize_image_response(payload, paths):
    """Pull the result URLs (and base64 payloads) out of an upstream answer.

    Returns ``(urls, b64_values)``.
    """
    paths = paths or {}
    urls = _string_list(get_path_values(payload, paths.get("imageUrls")))
    urls += _string_list(get_path_values(payload, paths.get("imageUrl")))
    urls += _string_list(get_path_values(payload, "data.*.url"))
    urls += _string_list(get_path_values(payload, "url"))
    b64 = _string_list(get_path_values(payload, paths.get("b64Json")))
    b64 += _string_list(get_path_values(payload, "data.*.b64_json"))
    b64 += _string_list(get_path_values(payload, "b64_json"))

    seen = set()
    unique_urls = []
    for url in urls:
        if url not in seen:
            seen.add(url)
            unique_urls.append(url)
    return unique_urls, b64


def normalize_task_response(payload, paths):
    """Pull the task id / status / result URL out of an async answer."""
    paths = paths or {}
    result_urls = _string_list(get_path_values(payload, paths.get("resultUrls")))
    result_urls += _string_list(get_path_values(payload, paths.get("resultUrl")))
    result_urls += _string_list(get_path_values(payload, "video_url"))
    result_urls += _string_list(get_path_values(payload, "url"))
    result_urls += _string_list(get_path_values(payload, "data.*.url"))
    audio_urls = _string_list(get_path_values(payload, paths.get("audioUrls")))
    audio_urls += _string_list(get_path_values(payload, paths.get("audioUrl")))
    audio_urls += _string_list(get_path_values(payload, "clips.*.audio_url"))

    return {
        "taskId": (
            _first_string(get_path_values(payload, paths.get("taskId")))
            or _first_string(get_path_values(payload, "task_id"))
            or _first_string(get_path_values(payload, "id"))
        ),
        "status": (
            _first_string(get_path_values(payload, paths.get("status")))
            or _first_string(get_path_values(payload, "status"))
            or _first_string(get_path_values(payload, "state"))
        ),
        "progress": _number_value(get_path_values(payload, paths.get("progress"))),
        "resultUrl": result_urls[0] if result_urls else None,
        "resultUrls": result_urls,
        "audioUrl": audio_urls[0] if audio_urls else None,
        "audioUrls": audio_urls,
        "error": (
            _first_string(get_path_values(payload, paths.get("error")))
            or _first_string(get_path_values(payload, "error.message"))
            or _first_string(get_path_values(payload, "error"))
            or _first_string(get_path_values(payload, "message"))
        ),
    }


# ── URL resolution ──────────────────────────────────────────────────────

def apply_base_url_strategy(base_url, strategy):
    """OpenTu provider-transport.ts ``applyBaseUrlStrategy``."""
    normalized = str(base_url or "").rstrip("/")
    if strategy == "trim-v1":
        return re.sub(r"/v1$", "", normalized, flags=re.IGNORECASE)
    if strategy == "ensure-v1":
        if re.search(r"/v1$", normalized, flags=re.IGNORECASE):
            return normalized
        return normalized + "/v1"
    return normalized


def join_url(base_url, path):
    """Join a base URL and a path without duplicating the shared ``/v1``.

    OpenTu provider-transport.ts ``joinUrl``: an absolute path wins outright,
    and a version segment that is already present on the base is collapsed at
    the join boundary.
    """
    if re.match(r"^https?://", str(path or ""), flags=re.IGNORECASE):
        return path
    normalized_base = str(base_url or "").rstrip("/")
    normalized_path = path if str(path or "").startswith("/") else "/" + str(path or "")

    base_match = re.search(r"/(v\d+(?:beta\d*)?)$", normalized_base, flags=re.IGNORECASE)
    path_match = re.match(r"^/(v\d+(?:beta\d*)?)(?:/|$)", normalized_path, flags=re.IGNORECASE)
    if base_match and path_match and base_match.group(1).lower() == path_match.group(1).lower():
        normalized_path = normalized_path[len(path_match.group(1)) + 1:]
    return normalized_base + normalized_path


def resolve_submit_url(base_url, submit_path, base_url_strategy=None):
    """Resolve the absolute URL a custom request is sent to."""
    strategy = base_url_strategy or "preserve"
    return join_url(apply_base_url_strategy(base_url, strategy), submit_path)


def resolve_poll_url(base_url, poll_path_template, task_id, base_url_strategy=None):
    """Resolve the absolute URL of a polling request."""
    template = str(poll_path_template or "")
    if not template:
        return ""
    rendered = template.replace("{{taskId}}", str(task_id or ""))
    rendered = rendered.replace("{taskId}", str(task_id or ""))
    return resolve_submit_url(base_url, rendered, base_url_strategy)


# ── Variables ───────────────────────────────────────────────────────────

def build_variables(model=None, prompt=None, messages=None, images=None,
                    image=None, mask_image=None, size=None, duration=None,
                    task_id=None, params=None, width=None, height=None,
                    aspect_ratio=None, resolution=None, quality=None):
    """OpenTu manual-http-template.ts ``buildManualHttpVariables``.

    The size-related variables are exposed on their own (``width``,
    ``height``, ``aspectRatio``, ``resolution``, ``quality``) so a
    hand-written request template can reference them directly instead of
    digging into ``params``.
    """
    image_list = list(images or [])
    params_map = dict(params or {})
    if width is None:
        width = params_map.get("width")
    if height is None:
        height = params_map.get("height")
    if aspect_ratio is None:
        aspect_ratio = params_map.get("aspectRatio")
    if resolution is None:
        resolution = params_map.get("resolution")
    if quality is None:
        quality = params_map.get("quality")
    return {
        "model": model,
        "prompt": prompt,
        "messages": messages,
        "images": image_list,
        "image": image or (image_list[0] if image_list else None),
        "maskImage": mask_image,
        "size": size,
        "width": width,
        "height": height,
        "aspectRatio": aspect_ratio,
        "resolution": resolution,
        "quality": quality,
        "duration": duration,
        "taskId": task_id,
        "params": params_map,
    }


# ── FormData ────────────────────────────────────────────────────────────

def parse_form_fields(value):
    """Parse the FormData field template (a JSON array).

    OpenTu settings-dialog.tsx ``parseFormFields``: every entry needs a
    string ``name`` and a string ``value``; ``kind`` may be ``text``,
    ``file`` or ``file-list``.
    """
    try:
        parsed = json.loads(str(value or "").strip() or "[]")
    except ValueError as exc:
        raise ManualHttpError("FormData 字段必须是有效 JSON") from exc
    if not isinstance(parsed, list):
        raise ManualHttpError("FormData 字段必须是 JSON 数组")
    fields = []
    for index, item in enumerate(parsed):
        if not isinstance(item, dict):
            raise ManualHttpError("FormData 第 %d 项格式错误" % (index + 1))
        name = item.get("name")
        field_value = item.get("value")
        if not isinstance(name, str) or not isinstance(field_value, str):
            raise ManualHttpError("FormData 第 %d 项缺少 name 或 value" % (index + 1))
        kind = item.get("kind")
        if kind is not None and kind not in ("text", "file", "file-list"):
            raise ManualHttpError("FormData 第 %d 项 kind 无效" % (index + 1))
        entry = {"name": name, "value": field_value, "kind": kind or "text"}
        if isinstance(item.get("filename"), str):
            entry["filename"] = item["filename"]
        fields.append(entry)
    return fields


def build_form_data(fields, variables, files=None, library_root=None):
    """Build the multipart body of a FormData request.

    ``files`` maps a field name onto the list of local file paths that should
    be uploaded for it; a field whose ``kind`` is ``file`` / ``file-list``
    and that has no file attached is simply skipped, so a text-only request
    never sends an empty part.

    ``library_root`` is the directory the attachments must live in. When it
    is given, a path that points **outside** of it is refused: a template
    may not smuggle an arbitrary file of the machine (a private key, the
    database itself) into an upstream request. The path is resolved first,
    so a ``..`` inside the library cannot escape it either.
    """
    files = files or {}
    data = []
    for field in list(fields or [])[:MAX_FORM_FIELDS]:
        name = str(field.get("name") or "").strip()
        if not name:
            continue
        rendered = render_template(field.get("value", ""), variables)
        kind = field.get("kind") or "text"
        if kind == "text":
            if rendered is None:
                continue
            text = _stringify(rendered)
            if text == "":
                continue
            data.append((name, text))
            continue

        paths = files.get(name) or []
        if isinstance(paths, str):
            paths = [paths]
        for path in list(paths)[:MAX_FORM_FILE_ITEMS]:
            if not path:
                continue
            safe_path = _resolve_library_path(path, library_root)
            if safe_path is None:
                # The attachment points outside of the library — it is
                # refused instead of uploaded.
                raise ManualHttpError(
                    "FormData 文件不在图库目录内：%s" % path)
            data.append((name, ("file", safe_path)))
    return data


def _resolve_library_path(path, library_root):
    """The absolute path of an attachment, or ``None`` when it is refused.

    Without a ``library_root`` every path is accepted — the caller has
    already vouched for it.
    """
    try:
        resolved = os.path.abspath(os.path.expanduser(str(path)))
    except (OSError, ValueError):
        return None
    if not library_root:
        return resolved
    try:
        root = os.path.abspath(os.path.expanduser(str(library_root)))
    except (OSError, ValueError):
        return None
    # ``commonpath`` raises when the two paths are on different drives —
    # that is exactly the "outside the library" case.
    try:
        if os.path.commonpath([resolved, root]) != root:
            return None
    except ValueError:
        return None
    return resolved

