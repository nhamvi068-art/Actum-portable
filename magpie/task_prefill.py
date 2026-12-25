#!/usr/bin/env python3
"""
Rebuild a composer payload from a finished task — ported from OpenTu 1.1.29.

OpenTu keeps the queue in the browser, so the "以当前提示词再次生成" button
(``TaskItem.tsx`` → ``RefreshIcon``) can reach into the task row directly and
hand the parameters to the composer through the ``aitu:ai-input-prefill``
custom event:

  * ``packages/drawnix/src/utils/image-task-prefill.ts``
      ``getImageTaskReferenceImages`` / ``buildImageTaskAIInputPrefillData``
  * ``packages/drawnix/src/services/ai-input-ui-events.ts``
      ``requestAIInputPrefill``

Magpie keeps the queue on the server, so the same reconstruction happens here:
the browser asks ``GET /api/tasks/{id}/prefill`` and gets back the payload
the composer should be filled with. The result is byte-for-byte the same
shape the OpenTu event carries, so the browser-side prefill handler is a
straight port of the OpenTu receiver.
"""

try:
    from . import api_config as api_config_module
except ImportError:  # pragma: no cover - loose-script execution
    import api_config as api_config_module

try:
    from . import reference_hints
except ImportError:  # pragma: no cover - loose-script execution
    import reference_hints

import re


# OpenTu ``readStringParams`` 的敏感键过滤
# （``packages/drawnix/src/utils/image-task-prefill.ts:86-88``）：这些键
# **永远不进回填** —— 它们要么是密钥，要么是地址，回填给输入栏等于把
# 凭据发到浏览器里。
_SENSITIVE_PARAM_KEY_RE = re.compile(
    r"api.?key|authorization|password|secret|access.?token|base.?url",
    re.IGNORECASE,
)


# The generation types the composer understands. OpenTu's ``GenerationType``
# also carries ``character`` / ``chat``; Magpie's queue only produces the
# four below (see ``task_queue.TASK_TYPES``).
GENERATION_TYPES = ("image", "video", "audio", "text")


def _read_string(value):
    """A trimmed non-empty string, or ``None`` (OpenTu ``readString``)."""
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def _read_positive_int(value):
    """A positive integer, or ``None`` (OpenTu ``readPositiveInteger``).

    The value may also be a **numeric string**: the count travels
    through the params, and the params are normalised into strings
    (OpenTu ``readStringParams`` turns every scalar into a string), so
    ``"3"`` is what actually arrives. The old code only accepted a
    real ``int``, so every string count was silently dropped — and the
    prefilled task came back with the default count instead of the one
    the user had set.
    """
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value > 0 else None
    if isinstance(value, float):
        return int(value) if value > 0 and value == int(value) else None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        try:
            number = int(text)
        except ValueError:
            try:
                number = float(text)
            except ValueError:
                return None
            if number != int(number):
                return None
            number = int(number)
        return number if number > 0 else None
    return None


def _read_string_params(value):
    """The scalar entries of a nested param map (OpenTu ``readStringParams``).

    Ported from OpenTu ``image-task-prefill.ts:80-102``::

        if ((typeof item === 'string' && item.trim()) ||
            typeof item === 'boolean' ||
            (typeof item === 'number' && Number.isFinite(item))) {
          acc[key] = String(item);
        }

    Three details matter, and Magpie had all three wrong:

    * **Numbers and booleans count.** OpenTu keeps them and stores them as
      strings. Magpie dropped them, so ``seed`` / ``output_compression`` /
      ``n`` were silently lost on every "以当前提示词再次生成" — the
      user picked a seed, regenerated, and got a different picture.

    * **Objects and arrays do not count.** They are dropped here. That is
      what keeps a nested snapshot from being flattened back into the
      next task's params (see ``_sanitized_source_params``).

    * **Secret-looking keys never travel.** OpenTu filters them out with
      ``/api.?key|authorization|password|secret|access.?token|base.?url/i``.
      Magpie had no such filter, so a provider key that ended up in the
      task row would be handed to the composer — and from there to the
      browser.
    """
    if not isinstance(value, dict):
        return {}
    result = {}
    for key, item in value.items():
        if not isinstance(key, str):
            continue
        if _SENSITIVE_PARAM_KEY_RE.search(key):
            continue
        if isinstance(item, bool):
            result[key] = "true" if item else "false"
            continue
        if isinstance(item, str):
            if item.strip():
                result[key] = item
            continue
        if isinstance(item, (int, float)):
            if item == item and item not in (float("inf"), float("-inf")):
                result[key] = _format_number(item)
            continue
        # A dict / a list is a *nested* structure — it is never a
        # generation parameter, and letting it through is what made the
        # old snapshot nest itself over and over.
    return result


def _format_number(value):
    """A number as the string the composer stores it as.

    ``42`` → ``"42"``；``42.0`` → ``"42"``（不写成 ``"42.0"``）。
    """
    if isinstance(value, float) and value.is_integer():
        return str(int(value))
    return str(value)


def _normalize_data_url(value):
    """Turn a bare base64 blob into a data URL (OpenTu ``normalizeImageTaskDataUrl``)."""
    text = (value or "").strip()
    if not text:
        return ""
    if (text.startswith("data:") or text.startswith("blob:")
            or text.startswith("http://") or text.startswith("https://")
            or text.startswith("/") or text.startswith("./")
            or text.startswith("../")):
        return text
    compact = "".join(text.split())
    if not compact or len(compact) < 32:
        return text
    import re
    if not re.fullmatch(r"[A-Za-z0-9+/=]+", compact):
        return text
    return "data:image/png;base64," + compact


def _normalize_reference_image(value, index, label_prefix):
    """One reference image in OpenTu's ``ImageGenerationReferenceImage`` shape."""
    if isinstance(value, str):
        url = _read_string(value)
        if not url:
            return None
        return {"url": _normalize_data_url(url), "name": "%s %d" % (label_prefix, index + 1)}
    if not isinstance(value, dict):
        return None
    url = _read_string(value.get("url")) or _read_string(value.get("base64"))
    if not url:
        return None
    name = _read_string(value.get("name")) or ("%s %d" % (label_prefix, index + 1))
    return {"url": _normalize_data_url(url), "name": name}


def _composer_reference(value, index, label_prefix):
    """One reference image in the composer's own shape.

    The composer stores references as ``{kind, value, name, width, height}``
    where ``kind`` is ``id`` (a gallery id) or ``url`` (an absolute URL /
    data URL). This is Magpie's counterpart of OpenTu's
    ``ImageGenerationReferenceImage``.
    """
    if not isinstance(value, dict):
        return None
    kind = _read_string(value.get("kind"))
    raw = value.get("value")
    if kind not in ("id", "url") or raw in (None, ""):
        return None
    text = str(raw).strip()
    if not text:
        return None
    name = _read_string(value.get("name")) or ("%s %d" % (label_prefix, index + 1))
    reference = {"kind": kind, "value": text, "name": name}
    try:
        reference["width"] = int(value.get("width") or 0)
    except (TypeError, ValueError):
        reference["width"] = 0
    try:
        reference["height"] = int(value.get("height") or 0)
    except (TypeError, ValueError):
        reference["height"] = 0
    # The composer renders the chip from this URL; a gallery id is served
    # through the thumbnail endpoint.
    reference["url"] = ("/api/thumb/" + text + "?w=160") if kind == "id" else text
    # A Flow-style local edit carries the selection mask on its reference
    # (``POST /api/images/{id}/local-edit`` stores the mask path there).
    # Keeping it here is what lets 「再次生成」 replay the same masked edit.
    mask = _read_string(value.get("maskImage") or value.get("mask_image"))
    if mask:
        reference["maskImage"] = mask
    return reference


def _append_reference_images(target, seen_urls, values, label_prefix):
    if not isinstance(values, list):
        return
    for index, value in enumerate(values):
        image = _normalize_reference_image(value, index, label_prefix)
        if not image or image["url"] in seen_urls:
            continue
        seen_urls.add(image["url"])
        target.append(image)


def get_task_reference_images(task):
    """Every reference image of a task, in the composer's own shape.

    Ported from OpenTu ``getImageTaskReferenceImages``
    (``utils/image-task-prefill.ts``). Magpie stores the references under
    ``params.refs`` (the composer's own shape) instead of OpenTu's
    ``uploadedImages`` / ``uploadedImage`` / ``referenceImages`` /
    ``inputReference`` quartet, but the resulting list is the same.
    """
    params = (task or {}).get("params") or {}
    images = []
    seen = set()

    def append(values):
        if not isinstance(values, list):
            return
        for index, value in enumerate(values):
            image = _composer_reference(value, index, "参考图")
            if not image:
                continue
            key = (image["kind"], image["value"])
            if key in seen:
                continue
            seen.add(key)
            images.append(image)

    append(params.get("uploadedImages"))
    append(params.get("refs"))
    append(params.get("referenceImages"))

    for key in ("uploadedImage", "inputReference"):
        single = params.get(key)
        if isinstance(single, (str, dict)):
            append([single])

    # The mask image rides along with a reference.
    #
    # The old code attached it only when there was **exactly one**
    # reference (``len(images) == 1``). A task with two references and a
    # mask lost the mask on the way back — the user reopened the task
    # and the mask was gone, so the edit came out unmasked.
    #
    # The mask is attached to the reference it belongs to: the params
    # may name it (``maskImage``) or carry it per reference (the
    # composer's own shape). A mask that does not point at any of the
    # references is dropped — a mask of a picture that is not there
    # cannot be restored.
    mask_image = (_read_string(params.get("maskImage"))
                  or _read_string(params.get("mask_image")))
    if mask_image and images:
        # The mask is attached to the **first** reference that has no
        # mask of its own — that is the picture the mask belongs to.
        for image in images:
            if not image.get("maskImage"):
                image["maskImage"] = mask_image
                break

    return images


def missing_reference_warning(task):
    """A warning when the task's reference images cannot be restored.

    Ported from OpenTu ``buildImageTaskAIInputPrefillData``
    (``packages/drawnix/src/utils/image-task-prefill.ts:301-311``): a task
    that was an **edit** (it had a mask, an image mode, or a canvas
    reference) but whose reference images are gone cannot be restored —
    the picture would come out of a different input than the user
    expects.

    OpenTu throws. Magpie answers with the payload **and** the warning,
    because the endpoint serves two payloads at once (the "再次生成" one
    and the "编辑" one) and one of them may still be perfectly usable.
    The browser shows the warning next to the button that caused it.
    """
    params = (task or {}).get("params") or {}
    if not isinstance(params, dict):
        return ""

    images = get_task_reference_images(task)
    if images:
        return ""

    was_an_edit = bool(
        _read_string(params.get("maskImage"))
        or _read_string(params.get("mask_image"))
        or _read_string(params.get("generationMode")) in (
            "image_edit", "image_to_image")
    )
    if not was_an_edit:
        # A text-to-image task simply has no reference images — that is
        # not a problem.
        return ""
    return ("原任务的参考图已缺失，无法恢复；"
            "请重新添加原参考图，或使用「以此图修改」")


def _task_model(task):
    """The model a task ran with, in the composer's ``providerId::model`` form.

    OpenTu reads the model from the task's *invocation route* (the provider
    snapshot the task actually used), never from the globally selected model.
    Magpie stores the same snapshot in ``providerId`` + ``model``.
    """
    task = task or {}
    model = _read_string(task.get("model")) or ""
    provider_id = _read_string(task.get("providerId")) or ""
    if not model:
        return ""
    if provider_id:
        return api_config_module.encode_channel_model(provider_id, model)
    return model


def _strip_gallery_refs(prompt, images):
    """Remove the ``[#id] filename`` markers the gallery used to insert.

    The composer attaches the reference images as chips, so the marker is
    redundant — and the file name is noise for the model. Only the exact
    markers of the task's own references are removed, so a prompt that
    mentions an image on purpose is left alone.

    Tasks created before the gallery stopped writing the marker into the
    prompt still carry it, so this also cleans up the "再次生成" round-trip.
    """
    if not prompt:
        return prompt
    text = prompt
    for image in images or []:
        if not isinstance(image, dict):
            continue
        # Only library images ever had a marker; the others were attached
        # by URL.
        if image.get("kind") != "id":
            continue
        value = str(image.get("value") or "").strip()
        if not value:
            continue
        marker = "[#%s]" % value
        name = (image.get("name") or "").strip()
        if name:
            text = text.replace(marker + " " + name, "")
            text = text.replace(marker + name, "")
        text = text.replace(marker, "")
    return text.strip()


def _strip_reference_block(prompt):
    """Remove the machine-written reference mapping from a prompt.

    The block that spells out what ``[图片 1 ]的椅子`` means is written for
    the model. It used to be glued onto the prompt before the task was
    created, so tasks made by an older build still carry it — and the
    "以当前提示词再次生成" button would then fill the composer with the
    user's prompt *plus* that block.

    The block is now stored beside the prompt and joined on the way to the
    provider, so this only has to clean up the tasks of the older build.
    """
    return reference_hints.strip_reference_block(prompt)


def _composer_prompt(task, images):
    """The prompt the composer should show the user again.

    Both the gallery's ``[#id] filename`` marker and the machine-written
    reference block are stripped: neither is something the person wrote.
    """
    prompt = _read_string(task.get("prompt")) or _read_string(
        (task.get("params") or {}).get("prompt")) or ""
    prompt = _strip_gallery_refs(prompt, images)
    prompt = _strip_reference_block(prompt)
    # 风格任务：任务行存的是编译后文本，回填时还原为 @风格名 + 原始提示词，
    # 否则「再次生成」会把整段 [PRIVATE STYLE SYSTEM LOCK] 灌回输入框。
    params = (task.get("params") or {})
    clean = _read_string(params.get("styleCleanPrompt"))
    kit = params.get("styleKit") if isinstance(params.get("styleKit"), dict) else {}
    style_name = _read_string(params.get("styleKitName")) or _read_string(kit.get("name"))
    if clean and style_name:
        return "@%s %s" % (style_name, clean)
    return prompt


# The keys that are **source metadata**, not generation parameters. They
# describe where the task came from, so a new snapshot must not carry
# them — that is exactly what OpenTu does when it drops
# ``generationOrigin`` before storing the next snapshot
# (``services/generation-node-lifecycle.ts:87``).
_SOURCE_METADATA_PARAM_KEYS = (
    "params",
    "sourceTaskId",
    "source_task_id",
    "generationOrigin",
    "generation_origin",
)

_PREVIEW_SOURCE_PARAM_KEYS = (
    "previewEdit",
    "sourceImageId",
    "rootSourceImageId",
    "stageImageId",
)


# The parameters whose value is legitimately a **list**. They are part of
# the request, not a nested snapshot, so the depth guard keeps them.
_LIST_VALUED_PARAM_KEYS = (
    "refs",
    "referenceImages",
    "uploadedImages",
    "canvasAssociations",
    "knowledgeContextRefs",
    "styleRefs",
)

# The parameters whose value is legitimately a **dict** — the same rule.
_DICT_VALUED_PARAM_KEYS = (
    "headers",
    "extra_headers",
    "svg",
    "generationConfig",
    # 预览局部编辑的上下文（tab/subjectOp/maskPath…）：入库合成与图库显隐
    # 都靠它判断操作类型，删掉后提取/移除背景会被误判为普通局部编辑，
    # 重新按蒙版把原底图合成回去。
    "local_edit",
    # 风格库快照与运行期锁： dict 值但不是嵌套参数快照，strip 时保留，
    # 消费后在 task_queue 里剔除运行期键（styleLocks/styleStrength）。
    "styleKit",
    "styleLocks",
    # 任务来源上下文：明确记录这次发送发生在图库还是某张图的预览，
    # 绝不能当成嵌套快照丢掉，否则删除引用图后任务无法回退到正确界面。
    "generationContext",
)


def strip_nested_params(params):
    """Drop every nested structure from a parameter map.

    The last line of defence against the snapshot nesting: a parameter
    map that carries a dict / a list is not a parameter map any more —
    it is a snapshot that is about to become the next snapshot.

    The task row is written by the queue, and the queue writes what the
    browser sent it. So even with the composer fixed, a task that was
    already nested (an older library, an OpenTu-shaped task, a migrated
    database) must be repairable — and the repair has to happen where
    the request body is built, so the nested structure never reaches
    ``json.dumps`` (which is where the recursion used to blow up).
    """
    if not isinstance(params, dict):
        return {}
    cleaned = {}
    for key, value in params.items():
        if key in _SOURCE_METADATA_PARAM_KEYS:
            continue
        if isinstance(value, (dict, list, tuple, set)):
            # A structure that is a *known* parameter (the reference
            # images, the headers) stays — it is part of the request.
            # Anything else is a nested snapshot and goes.
            if isinstance(value, (list, tuple)) and key in _LIST_VALUED_PARAM_KEYS:
                cleaned[key] = list(value)
            elif isinstance(value, dict) and key in _DICT_VALUED_PARAM_KEYS:
                cleaned[key] = dict(value)
            continue
        if value is None:
            continue
        cleaned[key] = value
    return cleaned


def _sanitized_source_params(params):
    """The scalar generation parameters of a task row — nothing else.

    This is the fix for the nesting: the old builder read
    ``params["params"]`` (the *previous* snapshot) and handed the whole
    thing to the composer, which merged it into the composer's own
    parameter map, which the next submission wrote back as the new
    task's ``params``. Every round added one more level, and the depth
    grew until the recursion blew the stack.

    Here the snapshot is rebuilt from the **task's own scalar
    parameters**. The filter is OpenTu's own rule
    (``image-task-prefill.ts:80-102``):

    * a **dict / a list** never travels — that is the nested structure,
      and dropping it is the whole point;
    * a **number / a boolean** travels, stored as a string;
    * a **secret-looking key** never travels
      (``/api.?key|authorization|password|secret|access.?token|base.?url/i``);
    * the **source metadata** never travels either — OpenTu drops
      ``generationOrigin`` the same way
      (``services/generation-node-lifecycle.ts:87``).

    A whitelist would be stricter still, but it would also drop the
    parameters the catalogue gains later — the composer's own vocabulary
    is the only authority on which parameters exist.
    """
    if not isinstance(params, dict):
        return {}

    sanitized = {}
    for key, value in params.items():
        if not isinstance(key, str):
            continue
        if key in _SOURCE_METADATA_PARAM_KEYS or key in _PREVIEW_SOURCE_PARAM_KEYS:
            continue
        if _SENSITIVE_PARAM_KEY_RE.search(key):
            continue
        # A dict / a list is never a generation parameter. Dropping it
        # here is the last line of defence against the nesting.
        if isinstance(value, (dict, list, tuple, set)):
            continue
        if value is None:
            continue
        if isinstance(value, bool):
            sanitized[key] = "true" if value else "false"
            continue
        if isinstance(value, str):
            text = value.strip()
            if text:
                sanitized[key] = text
            continue
        if isinstance(value, (int, float)):
            if value == value and value not in (float("inf"), float("-inf")):
                sanitized[key] = _format_number(value)
    return sanitized


# The camelCase spellings the composer used before the snake_case ones.
# Both are written so the upstream's ``pick()`` finds either
# (``magpie/image_params.py`` accepts both).
_CAMEL_TO_SNAKE_PARAMS = (
    ("inputFidelity", "input_fidelity"),
    ("outputFormat", "output_format"),
    ("outputCompression", "output_compression"),
    ("responseFormat", "response_format"),
)


def _normalize_param_spellings(params):
    """Give every parameter the snake_case spelling as well.

    Ported from OpenTu ``image-task-prefill.ts:290-299`` — the task row
    may carry either spelling, and the upstream adapter only reads one
    of them. Writing both keeps the restored composer and the upstream
    request in agreement.
    """
    result = dict(params or {})
    for camel, snake in _CAMEL_TO_SNAKE_PARAMS:
        if camel in result and snake not in result:
            result[snake] = result[camel]
    return result


# The Seedream 5.5 tiers. The task row lowercases them (the JSON
# serialisation does), but the composer shows them uppercased — OpenTu
# uppercases them on the way back too
# (``packages/drawnix/src/utils/image-task-prefill.ts:266-272``).
_SEEDREAM_55_TIERS = ("1k", "1.5k", "2k")


def _normalize_seedream_tier(params, model=None):
    """Uppercase the Seedream 5.5 resolution tier.

    The tier travels as the ``size`` of that family (``1K`` / ``1.5K`` /
    ``2K``). A task row stores it lowercased, so a restored composer
    would show ``2k`` — a value the Seedream adapter does not accept.
    """
    result = dict(params or {})
    if not _is_seedream_55_model(model):
        return result
    size = result.get("size")
    if isinstance(size, str) and size.strip().lower() in _SEEDREAM_55_TIERS:
        result["size"] = size.strip().upper()
    return result


def _is_seedream_55_model(model):
    """Whether the model is the Seedream 5.5 family.

    Kept local (instead of importing ``seedream_image``) so this module
    stays free of the executor's dependencies — ``task_prefill`` is
    imported by the gallery routes, which must not drag the whole
    request stack in.
    """
    text = str(model or "").strip().lower()
    if not text:
        return False
    return "seedream-5-5" in text or "seedream_5_5" in text \
        or "seedream5.5" in text or "seedream-55" in text



def build_task_prefill_data(task):
    """The composer payload for a task (OpenTu ``buildImageTaskAIInputPrefillData``).

    The result is the exact shape the OpenTu prefill event carries:

    ``{generationType, prompt, images, model, params, count}``

    The parameters are rebuilt from the task's **own scalar generation
    parameters** — never from a nested snapshot. That is what keeps
    "恢复编辑 → 再次生成" from folding the previous snapshot into the
    next one over and over (see ``_sanitized_source_params``).
    """
    task = task or {}
    params = task.get("params") or {}
    generation_type = task.get("type") or "image"
    if generation_type not in GENERATION_TYPES:
        generation_type = "image"

    model = _task_model(task)
    count = _read_positive_int(params.get("batchTotal")) or _read_positive_int(params.get("count"))

    images = get_task_reference_images(task)
    prefill = {
        "generationType": generation_type,
        "prompt": _composer_prompt(task, images),
        "images": images,
    }
    if model:
        prefill["model"] = model

    prefill["params"] = _restored_params(task, params, model)

    if count:
        prefill["count"] = count
    return prefill


def _restored_params(task, params, model):
    """The parameter map the composer should be restored with.

    Ported from OpenTu ``buildImageTaskAIInputPrefillData``
    (``packages/drawnix/src/utils/image-task-prefill.ts:246-334``):

    * the **flat** parameters of the task (``width`` / ``height`` /
      ``quality`` / ``resolution`` / ``background`` / ``seed`` …) come
      back — Magpie used to restore nothing but ``size``;
    * every parameter gets its snake_case spelling as well;
    * the size is normalised to the composer's own spelling
      (``"16:9"`` → ``"16x9"``);
    * the task id travels along as ``sourceTaskId``, so the next
      snapshot knows where it came from.

    The one thing that is **not** restored is the previous snapshot
    itself — that is the nesting, and it is deliberately dropped.
    """
    restored = _normalized_params(params, model)

    task_id = _read_string((task or {}).get("id"))
    if task_id:
        restored["sourceTaskId"] = task_id
    return restored


def _normalized_params(params, model=None):
    """The task's own parameters, in the composer's spelling.

    This is the part both entry points share — the queue's
    "再次生成" and the gallery's "再来一次" have to answer with the very
    same parameters, so the normalisation lives in one place.

    * the **flat** parameters come back;
    * every parameter gets its snake_case spelling as well;
    * the size is normalised to the composer's own spelling
      (``"16:9"`` → ``"16x9"``);
    * the Seedream 5.5 tier is uppercased.
    """
    restored = _sanitized_source_params(params)
    restored = _normalize_param_spellings(restored)

    size = _read_string((params or {}).get("size")) or _read_string(
        (params or {}).get("aspectRatio"))
    if size:
        # OpenTu turns "16:9" into "16x9" for the composer's size field.
        restored["size"] = size.replace(":", "x").lower()
        restored.pop("aspectRatio", None)
        restored.pop("aspect_ratio", None)

    # The Seedream 5.5 tier has to be uppercased **after** the size
    # normalisation above — that one lowercases everything, and the
    # Seedream adapter only accepts ``1K`` / ``1.5K`` / ``2K``.
    restored = _normalize_seedream_tier(restored, model)
    return restored


def build_task_edit_data(task):
    """The "编辑" payload for a task (OpenTu ``buildImageTaskPrefillInitialData``).

    The edit dialog shows the *result* next to the parameters, so the result
    URL comes along as well.
    """
    task = task or {}
    params = task.get("params") or {}
    result = task.get("result") or {}
    model = _task_model(task)

    images = get_task_reference_images(task)
    data = {
        "generationType": task.get("type") or "image",
        "prompt": _composer_prompt(task, images),
        "images": images,
        # The same sanitised parameters the "再次生成" path restores —
        # the two buttons fill the very same composer, so they must
        # agree. The only difference is ``sourceTaskId``: an edit is
        # not a regeneration of that task, it is a new one.
        "params": _restored_params(task, params, model),
    }
    data["params"].pop("sourceTaskId", None)
    if model:
        data["model"] = model
    if params.get("size"):
        data["params"]["size"] = params["size"]
    if params.get("aspectRatio"):
        data["params"]["aspectRatio"] = params["aspectRatio"]
    # OpenTu's edit dialog restores the pixel dimensions as well
    # (``buildImageTaskPrefillInitialData``,
    # ``packages/drawnix/src/utils/image-task-prefill.ts:236-237``) — the
    # dialog pre-fills the width / height fields with them.
    for axis in ("width", "height"):
        value = params.get(axis)
        if value is None or isinstance(value, bool):
            continue
        try:
            number = int(float(value))
        except (TypeError, ValueError):
            continue
        if number > 0:
            data[axis] = number
    if params.get("count"):
        data["count"] = _read_positive_int(params.get("count"))
    result_url = _read_string(result.get("url"))
    if result_url:
        data["resultUrl"] = result_url
    result_urls = result.get("urls")
    if isinstance(result_urls, list) and result_urls:
        data["resultUrls"] = result_urls
    return data


# ── The gallery's 「再来一次」 ─────────────────────────────────────────
#
# The gallery grid can offer the very same "generate again" action the task
# queue offers, but a picture in the library does not have a task row of its
# own to rebuild the payload from — the generation provenance lives on the
# image row (``gen_prompt`` / ``gen_model`` / ``gen_refs_json``).
#
# So the provenance is turned into a *task-shaped* dictionary and handed to
# the very same builder the queue uses. That keeps the two entry points
# byte-for-byte identical: the prompt cleanup, the reference shape, the
# ``providerId::model`` encoding and the size normalisation all happen in
# one place.


def _generation_refs_to_params(refs):
    """The gallery's stored references in the composer's own shape.

    The library stores the references as ``{"kind", "value", "name"}`` with
    ``kind`` in ``id`` / ``file`` / ``url``. The composer knows ``id`` and
    ``url``; a ``file`` reference lives in the library's ``refs`` folder and
    is served from there, so it becomes a ``url`` pointing at that file.
    """
    images = []
    for index, ref in enumerate(refs or []):
        if not isinstance(ref, dict):
            continue
        kind = _read_string(ref.get("kind"))
        value = _read_string(ref.get("value"))
        if not value:
            continue
        name = _read_string(ref.get("name")) or ("参考图 %d" % (index + 1))
        if kind == "file":
            # An uploaded reference that was written next to the library.
            kind = "url"
            value = "/api/generation-ref/" + value
        elif kind not in ("id", "url"):
            continue
        entry = {"kind": kind, "value": value, "name": name}
        try:
            entry["width"] = int(ref.get("width") or 0)
        except (TypeError, ValueError):
            entry["width"] = 0
        try:
            entry["height"] = int(ref.get("height") or 0)
        except (TypeError, ValueError):
            entry["height"] = 0
        images.append(entry)
    return images


def build_image_prefill_data(generation, provider_id=None, provider_name=None):
    """The composer payload for a picture in the gallery.

    ``generation`` is the ``{"prompt", "model", "provider", "refs"}`` block
    the gallery API returns. The result has the same shape as the queue's
    ``/api/tasks/{id}/prefill`` answer, so the browser can hand it to the
    composer with exactly the same call.

    Returns ``None`` when the picture was not produced by a model — there is
    nothing to generate again from.
    """
    generation = generation or {}
    prompt = _read_string(generation.get("prompt"))
    refs = generation.get("refs")
    refs = refs if isinstance(refs, list) else []
    if not prompt and not refs:
        return None

    model = _read_string(generation.get("model"))
    provider = _read_string(provider_id)
    if not provider:
        # The library stores the provider's *name*, but the composer matches
        # the model against the selectable models in their ``providerId::model``
        # form. Without an id the model cannot be matched, so it is dropped
        # and the composer keeps whatever model the user had picked.
        provider = ""

    images = _generation_refs_to_params(refs)

    prefill = {
        "generationType": "image",
        "prompt": _strip_reference_block(prompt or ""),
        "images": images,
        # The library does not store the generation parameters of the
        # picture, so there is nothing to restore — but the map still has
        # to be a **clean** one, and it has to be normalised the very
        # same way the queue's "再次生成" normalises its own.
        #
        # The gallery's button and the queue's button must not drift
        # apart: they fill the same composer, so they answer with the
        # same parameters. The shared normalisation lives in
        # ``_normalized_params``.
        "params": _normalized_params(generation.get("params"), model),
    }
    if model and provider:
        prefill["model"] = api_config_module.encode_channel_model(provider, model)
    elif model:
        prefill["model"] = model
    return prefill
