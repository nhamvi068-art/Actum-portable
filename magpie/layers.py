#!/usr/bin/env python3
"""Layer groups — normalising a multi-layer upstream answer.

When an upstream returns several pictures for one request (Seedream 5.5
native layer decomposition, or Nano Banana 3 asked to 分层 returning the
background plus cut-outs in ``data[]``) the queue keeps the group on the
task row. That is not enough for the preview: the lightbox opens a
*picture*, so the group has to live on the picture row too
(``images.gen_layers_json``), and every layer needs a region -- otherwise
the preview can only show a list of thumbnails.

New decompositions import only the composite/background as an ``images``
row; foreground cut-outs are attached files of that picture (see
``ImageDB.import_layer_file``) and are addressed by ``layerFile`` instead
of an ``imageId`` of their own, so the gallery grid never fills up with
one tile per cut-out. Older groups (every layer imported as its own row)
keep their ``imageId`` shape and are read back unchanged.

This module is the one place that turns the task-row shape
(``[{groupId, url, zIndex, imageId|layerFile, boundingBox?,
textRecognition?}]``) into the stored shape::

    {"imageId": 12, "zIndex": 1, "name": "图层 1",
     "bbox": [x, y, w, h] | null, "url": "/api/file/12"}

or, for an attached file::

    {"imageId": null, "layerFile": "1-ab12cd34.png", "zIndex": 1,
     "name": "图层 1", "bbox": [x, y, w, h] | null,
     "url": "/api/layer-file/12/1"}

``bbox`` is in 0..1 fractions of the whole picture so the frontend can
render it as percentages at any display size.

Region sources, in order:

* the upstream ``boundingBox`` -- Seedream coordinates are in a 0..1000
  space (``{"x1": 0, "y1": 0, "x2": 1000, "y2": 1000}``); values already
  in 0..1 are accepted too, and ``{x, y, width, height}`` spellings.
* the alpha channel of the cut-out itself -- Pillow is a hard dependency,
  and a cut-out's non-transparent pixels are its region.
"""

import os


def _clamp01(value):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number:  # NaN
        return None
    return min(1.0, max(0.0, number))


def _fraction(value, scale):
    """One coordinate, normalised onto 0..1.

    ``scale`` is the extent the upstream measures against (1000 for
    Seedream). A value that already fits in a unit square is taken as-is
    unless it clearly belongs to the larger space.
    """
    number = _clamp01(value)
    if number is None:
        return None
    if scale and number > 1.0:
        return _clamp01(number / float(scale))
    return number


def _box_from_xywh(left, top, width, height, divisor_x, divisor_y=None):
    if divisor_y is None:
        divisor_y = divisor_x
    if None in (left, top, width, height):
        return None
    if not divisor_x or not divisor_y:
        return None
    x = _clamp01(left / divisor_x)
    y = _clamp01(top / divisor_y)
    w = _clamp01(width / divisor_x)
    h = _clamp01(height / divisor_y)
    if None in (x, y, w, h) or w <= 0 or h <= 0:
        return None
    w = min(w, 1.0 - x)
    h = min(h, 1.0 - y)
    if w <= 0 or h <= 0:
        return None
    return [round(x, 6), round(y, 6), round(w, 6), round(h, 6)]


def _normalize_box_array(values, scale=1000, canvas_size=None, ignore_canvas=False):
    """``[x1, y1, x2, y2]`` in 0..1, 0..1000 or absolute pixels -> 0..1."""
    if not isinstance(values, (list, tuple)) or len(values) != 4:
        return None
    try:
        x1, y1, x2, y2 = (float(v) for v in values)
    except (TypeError, ValueError):
        return None
    left, top = min(x1, x2), min(y1, y2)
    width, height = abs(x2 - x1), abs(y2 - y1)
    extent = max(left + width, top + height)
    if extent <= 1.0:
        return _box_from_xywh(left, top, width, height, 1.0)
    if canvas_size and not ignore_canvas:
        try:
            cw, ch = float(canvas_size[0]), float(canvas_size[1])
        except (TypeError, ValueError, IndexError):
            cw = ch = 0
        if cw > 0 and ch > 0:
            return _box_from_xywh(left, top, width, height, cw, ch)
    return _box_from_xywh(left, top, width, height, float(scale or 1000))


def normalize_bounding_box(box, scale=1000, canvas_size=None):
    """An upstream bounding box -> ``[x, y, w, h]`` in 0..1, or ``None``.

    Accepts the spellings the upstreams use: Seedream's
    ``{x1, y1, x2, y2}`` (0..1000), a unit-square variant of the same,
    ``{x, y, width, height}``, the ``[x1, y1, x2, y2]`` array form, and
    the native Seedream 5.5 ``{"absolute": [...], "normalized": [...]}``
    pair (``normalized`` wins; ``absolute`` needs ``canvas_size``).
    """
    if isinstance(box, (list, tuple)):
        return _normalize_box_array(box, scale=scale, canvas_size=canvas_size)
    if not isinstance(box, dict):
        return None
    if "normalized" in box:
        result = _normalize_box_array(
            box.get("normalized"), scale=scale, canvas_size=canvas_size,
            ignore_canvas=True)
        if result is not None:
            return result
    if "absolute" in box:
        result = _normalize_box_array(
            box.get("absolute"), scale=scale, canvas_size=canvas_size)
        if result is not None:
            return result
    # Work on the raw numbers first: deciding the space needs values that
    # may exceed both 1 and `scale`.
    def raw(key, *names):
        for name in (key,) + names:
            if name in box:
                try:
                    return float(box[name])
                except (TypeError, ValueError):
                    return None
        return None

    if "x1" in box and "x2" in box:
        x1, y1 = raw("x1"), raw("y1")
        x2, y2 = raw("x2"), raw("y2")
        if None in (x1, y1, x2, y2):
            return None
        left, top = min(x1, x2), min(y1, y2)
        width, height = abs(x2 - x1), abs(y2 - y1)
    elif "x" in box and "y" in box:
        left, top = raw("x"), raw("y")
        width, height = raw("width", "w"), raw("height", "h")
        if None in (left, top, width, height):
            return None
    else:
        return None

    # Decide the space from the largest coordinate present: beyond the
    # declared scale nobody wins, inside a unit square everything is
    # already a fraction. Absolute-pixel coordinates need the canvas.
    extent = max(left + width, top + height)
    if extent <= 1.0:
        return _box_from_xywh(left, top, width, height, 1.0)
    if canvas_size:
        try:
            cw, ch = float(canvas_size[0]), float(canvas_size[1])
        except (TypeError, ValueError, IndexError):
            cw = ch = 0
        if cw > 0 and ch > 0 and extent <= max(cw, ch) * 1.5:
            return _box_from_xywh(left, top, width, height, cw, ch)
    return _box_from_xywh(left, top, width, height, float(scale or 1000))


def alpha_bbox(path):
    """``[x, y, w, h]`` (0..1) of the non-transparent pixels of ``path``.

    ``None`` when the picture has no alpha channel, is fully transparent,
    or cannot be read -- a region is a nicety, never a reason to fail the
    import.
    """
    if not path or not os.path.isfile(path):
        return None
    try:
        from PIL import Image
    except ImportError:  # pragma: no cover - Pillow is a hard dependency
        return None
    try:
        with Image.open(path) as img:
            if "A" not in img.getbands():
                return None
            alpha = img.getchannel("A")
            bbox = alpha.getbbox()
            if not bbox:
                return None
            width, height = img.size
            if not width or not height:
                return None
            x0, y0, x1, y1 = bbox
            return [
                round(x0 / width, 6),
                round(y0 / height, 6),
                round((x1 - x0) / width, 6),
                round((y1 - y0) / height, 6),
            ]
    except Exception:  # noqa: BLE001 - a bad layer file must not break the group
        return None


def layer_name(entry, index, total=0):
    """A display name for one layer.

    Recognised text wins (Seedream's ``text_recognition``), then the
    background keeps its own name, the rest are numbered by position.
    """
    if isinstance(entry, dict):
        text = entry.get("textRecognition") or entry.get("text_recognition")
        if isinstance(text, dict):
            text = text.get("text") or text.get("content") or ""
        text = str(text or "").strip()
        if text:
            return text[:24]
        name = str(entry.get("name") or "").strip()
        if name:
            return name[:24]
    return "背景" if index == 0 else "图层 %d" % index


def _alpha_fill(path):
    """Non-transparent share of a cut-out, or 1 when unreadable."""
    if not path or not os.path.isfile(path):
        return 1.0
    try:
        from PIL import Image
        with Image.open(path) as img:
            if "A" not in img.getbands():
                return 1.0
            alpha = img.getchannel("A")
            alpha.thumbnail((64, 64))
            data = list(alpha.tobytes())
            if not data:
                return 1.0
            return sum(1 for v in data if v > 8) / float(len(data))
    except Exception:  # noqa: BLE001 - a bad file is not a reason to fail
        return 1.0


def layer_key(entry):
    """A stable identity for one layer, independent of its position.

    The workbench saves edits per layer; keying them by array index broke
    as soon as the user restacked the group or a cut-out failed to
    download. The key is derived from what the layer *is* (its library id
    or its attached file name), so it survives reordering, and it is
    reused when already stored so repeated normalisation is stable.

    A cut-out that failed to download has neither an id nor a file: it is
    keyed by the slot it was meant for, so it keeps a stable identity (and
    a placeholder) instead of vanishing from the keyed state.
    """
    if not isinstance(entry, dict):
        return ""
    key = str(entry.get("key") or "").strip()
    if key:
        return key
    image_id = entry.get("imageId")
    if image_id:
        return "id:%s" % image_id
    layer_file = str(entry.get("layerFile") or "").strip()
    if layer_file:
        return "file:%s" % layer_file
    if entry.get("missing"):
        z = entry.get("zIndex")
        try:
            z = int(z)
        except (TypeError, ValueError):
            z = None
        return "missing:%s" % (z if z is not None else "")
    return ""


_STATE_LIMITS = {
    "scale": (0.1, 4.0),
    "opacity": (0.0, 1.0),
    "rotation": (-360.0, 360.0),
}


def _number(value, low, high):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if number != number:  # NaN
        return None
    return round(min(high, max(low, number)), 6)


def stored_state(entry):
    """The workbench edits stored on one layer, validated.

    Only fields the workbench can change are kept, and every number is
    clamped to the range the UI allows, so a hostile or stale client can
    not push a layer off-canvas. Unknown keys are ignored.
    """
    if not isinstance(entry, dict):
        return {}
    state = {}
    off = entry.get("offset")
    if isinstance(off, (list, tuple)) and len(off) == 2:
        ox = _number(off[0], -1.0, 1.0)
        oy = _number(off[1], -1.0, 1.0)
        if ox is not None and oy is not None and (ox or oy):
            state["offset"] = [ox, oy]
    scale = entry.get("scale")
    if isinstance(scale, (list, tuple)) and len(scale) == 2:
        sx = _number(scale[0], *_STATE_LIMITS["scale"])
        sy = _number(scale[1], *_STATE_LIMITS["scale"])
        if sx is not None and sy is not None and (sx != 1.0 or sy != 1.0):
            state["scale"] = [sx, sy]
    rotation = _number(entry.get("rotation"), *_STATE_LIMITS["rotation"])
    if rotation:
        state["rotation"] = rotation
    opacity = _number(entry.get("opacity"), *_STATE_LIMITS["opacity"])
    if opacity is not None and opacity != 1.0:
        state["opacity"] = opacity
    if entry.get("hidden"):
        state["hidden"] = True
    if entry.get("locked"):
        state["locked"] = True
    return state


def compose_layers(parts, canvas_size, background=None):
    """Render a layer group into one RGBA picture.

    ``parts`` is an iterable of dicts with ``path`` (an image file) and
    the stored workbench fields: ``placement`` ([x, y, w, h] 0..1),
    ``offset``, ``scale`` ([sx, sy]), ``rotation`` (degrees), ``opacity``
    and ``hidden``. They are drawn in the given order (bottom first) at
    full canvas resolution, so the thumbnail and the export can share
    this one implementation and can never disagree.

    ``background`` is an optional RGBA picture already sized to
    ``canvas_size`` (the original photo under a blank decomposition
    background). Returns ``None`` when nothing could be drawn.
    """
    from PIL import Image

    try:
        cw, ch = int(canvas_size[0]), int(canvas_size[1])
    except (TypeError, ValueError, IndexError):
        return None
    if cw <= 0 or ch <= 0:
        return None
    if background is not None:
        canvas = background.convert("RGBA").resize((cw, ch))
    else:
        canvas = Image.new("RGBA", (cw, ch), (0, 0, 0, 0))
    drawn = False
    for part in parts or []:
        if not isinstance(part, dict) or part.get("hidden"):
            continue
        path = part.get("path")
        if not path or not os.path.isfile(path):
            continue
        try:
            with Image.open(path) as src:
                layer = src.convert("RGBA")
        except Exception:  # noqa: BLE001 - one bad part, keep the rest
            continue
        opacity = part.get("opacity")
        try:
            opacity = 1.0 if opacity is None else max(0.0, min(1.0, float(opacity)))
        except (TypeError, ValueError):
            opacity = 1.0
        if opacity <= 0:
            continue
        if opacity < 1.0:
            alpha = layer.getchannel("A")
            layer.putalpha(alpha.point(lambda a, o=opacity: int(a * o + 0.5)))
        placement = part.get("placement") or [0, 0, 1, 1]
        try:
            px, py, pw, ph = (float(v) for v in placement)
        except (TypeError, ValueError):
            px, py, pw, ph = 0.0, 0.0, 1.0, 1.0
        offset = part.get("offset") or [0, 0]
        try:
            px += float(offset[0])
            py += float(offset[1])
        except (TypeError, ValueError, IndexError):
            pass
        scale = part.get("scale") or [1, 1]
        try:
            sx, sy = float(scale[0]), float(scale[1])
        except (TypeError, ValueError, IndexError):
            sx = sy = 1.0
        tw = max(1, int(round(pw * cw * sx)))
        th = max(1, int(round(ph * ch * sy)))
        if (tw, th) != layer.size:
            layer = layer.resize((tw, th), Image.Resampling.LANCZOS)
        try:
            rotation = float(part.get("rotation") or 0)
        except (TypeError, ValueError):
            rotation = 0.0
        if rotation:
            layer = layer.rotate(-rotation, expand=True, resample=Image.Resampling.BICUBIC)
        cx = int(round((px + pw / 2.0) * cw))
        cy = int(round((py + ph / 2.0) * ch))
        left = cx - layer.size[0] // 2
        top = cy - layer.size[1] // 2
        # A layer may hang over any canvas edge: clip it on every side.
        _composite_clipped(canvas, layer, left, top)
        drawn = True
    return canvas if drawn or background is not None else None


def _composite_clipped(canvas, layer, left, top):
    """``alpha_composite`` that tolerates negative offsets."""
    src_left = max(0, -left)
    src_top = max(0, -top)
    dst_left = max(0, left)
    dst_top = max(0, top)
    width = min(layer.size[0] - src_left, canvas.size[0] - dst_left)
    height = min(layer.size[1] - src_top, canvas.size[1] - dst_top)
    if width <= 0 or height <= 0:
        return canvas
    cut = layer.crop((src_left, src_top, src_left + width, src_top + height))
    canvas.alpha_composite(cut, (dst_left, dst_top))
    return canvas


def _z_index(entry, fallback):
    value = entry.get("zIndex") if isinstance(entry, dict) else None
    try:
        return int(value)
    except (TypeError, ValueError):
        return fallback


def _image_size(path):
    if not path or not os.path.isfile(path):
        return None
    try:
        from PIL import Image
        with Image.open(path) as img:
            return img.size
    except Exception:  # noqa: BLE001
        return None


def normalize_layers(entries, filepath_of=None, owner_image_id=None,
                       canvas_size=None, layer_filepath_of=None,
                       source_image_id=None):
    """Task-row layer entries -> the stored group shape.

    ``filepath_of(image_id)`` resolves a library id to its file path; it is
    only needed to measure the alpha channel of a cut-out that arrived
    without a bounding box. ``layer_filepath_of(owner_id, layer_file)``
    does the same for attached layer files. ``canvas_size`` (derived from
    the owner picture when not given) lets absolute-pixel boxes convert.
    ``owner_image_id`` is the composite picture the group belongs to,
    needed to address attached layer files
    (``/api/layer-file/<owner>/<index>``). Entries without an ``imageId``, a
    ``layerFile`` or a ``url`` are dropped -- the preview cannot point at
    nothing.
    """
    if not isinstance(entries, list) or len(entries) < 2:
        return []
    if canvas_size is None and owner_image_id and filepath_of is not None:
        try:
            canvas_size = _image_size(filepath_of(owner_image_id))
        except Exception:  # noqa: BLE001
            canvas_size = None

    ordered = sorted(
        (e for e in entries if isinstance(e, dict)),
        key=lambda e: _z_index(e, 0),
    )

    def _fill_of(path):
        return _alpha_fill(path)

    layers = []
    for index, entry in enumerate(ordered):
        image_id = entry.get("imageId")
        layer_file = str(entry.get("layerFile") or "").strip()
        url = str(entry.get("url") or "").strip()
        if not image_id and not layer_file and not url and not entry.get("missing"):
            continue
        raw_box = entry.get("boundingBox")
        if raw_box is None:
            raw_box = entry.get("bounding_box")
        if raw_box is None and not entry.get("placement"):
            # Legacy stored layers carry only their old content region in
            # ``bbox``; a re-normalisation must not mistake it for a fresh
            # upstream box once a placement exists.
            raw_box = entry.get("bbox")
        bbox = normalize_bounding_box(raw_box, canvas_size=canvas_size)
        layer_path = None
        if image_id and filepath_of is not None:
            try:
                layer_path = filepath_of(image_id)
            except Exception:  # noqa: BLE001
                layer_path = None
        if layer_path is None and layer_file and owner_image_id \
                and layer_filepath_of is not None:
            try:
                layer_path = layer_filepath_of(owner_image_id, layer_file)
            except Exception:  # noqa: BLE001
                layer_path = None
        crop = alpha_bbox(layer_path) if layer_path else None
        layer_size = _image_size(layer_path) if layer_path else None
        upstream_bbox = bbox
        # A bbox carried on an already-stored layer (re-normalisation on
        # read) is its old content region, not a fresh upstream box.
        stored_placement = entry.get("placement") if isinstance(entry, dict) else None
        if upstream_bbox is None and crop is not None:
            # No upstream region: the cut-out's own alpha bounds. When the
            # cut-out shares the canvas' proportions it already sits in
            # place inside a full-canvas image (bbox == crop placement);
            # otherwise the crop is relative to the layer file itself.
            bbox = crop
        # Placement: where the *whole* layer image sits on the canvas, in
        # 0..1 fractions.
        #
        # Two upstream shapes exist (see banana-canvas' decompose, which
        # normalises every layer to the canvas size and stacks at 0,0):
        # * full-canvas cut-outs (Gemini-family answers through Tuzi /
        #   Apilio): the layer image already covers the whole canvas, so
        #   it stacks at [0,0,1,1] and ``bbox``/``crop`` only describe
        #   where its visible content is. Inverting crop->bbox here
        #   produced negative offsets that pushed layers off-canvas.
        # * element-sized layers (Seedream native): the picture itself
        #   belongs in the upstream bbox rect.
        placement = [0.0, 0.0, 1.0, 1.0]
        _is_full_canvas = bool(
            canvas_size and layer_size
            and layer_size[0] >= 0.9 * float(canvas_size[0])
            and layer_size[1] >= 0.9 * float(canvas_size[1]))
        if _is_full_canvas:
            placement = [0.0, 0.0, 1.0, 1.0]
        elif upstream_bbox is not None and index > 0:
            placement = list(upstream_bbox)
        elif not _is_full_canvas and isinstance(stored_placement, (list, tuple)) \
                and len(stored_placement) == 4:
            # Keep a sane previously computed placement for element layers
            # that arrived without any box; drop out-of-range ones.
            try:
                _sp = [float(v) for v in stored_placement]
            except (TypeError, ValueError):
                _sp = None
            if _sp and _sp[0] >= 0 and _sp[1] >= 0 and _sp[2] > 0 and _sp[3] > 0 \
                    and _sp[0] + _sp[2] <= 1.001 and _sp[1] + _sp[3] <= 1.001:
                placement = [round(v, 6) for v in _sp]
        # Never let a placement escape the canvas.
        placement = [
            round(min(max(placement[0], 0.0), 1.0), 6),
            round(min(max(placement[1], 0.0), 1.0), 6),
            round(min(max(placement[2], 0.0), 1.0 - placement[0]), 6) if placement[2] > 0 else 1.0 - placement[0],
            round(min(max(placement[3], 0.0), 1.0 - placement[1]), 6) if placement[3] > 0 else 1.0 - placement[1],
        ]
        if layer_file and owner_image_id:
            # Address attached files by their file name, never by a
            # position: a restack or a failed cut-out would otherwise make
            # the same link return a different layer.
            url = "/api/layer-file/%s/%s" % (owner_image_id, layer_file)
        _src = source_image_id
        if _src is None and isinstance(entry, dict):
            _src = entry.get("sourceImageId")
        layer = {
            "imageId": int(image_id) if image_id else None,
            "zIndex": _z_index(entry, index),
            "name": layer_name(entry, index, len(ordered)),
            "bbox": bbox,
            "placement": placement,
            "url": url or ("/api/file/%s" % image_id if image_id else ""),
        }
        _key = layer_key(entry)
        if _key:
            layer["key"] = _key
        if isinstance(entry, dict) and entry.get("missing"):
            # A cut-out that failed to download keeps its slot (and its
            # key) so later layers do not shift into its place. It has no
            # file to derive a key from, so its zIndex names it.
            layer["missing"] = True
            if not layer.get("key"):
                layer["key"] = "missing:%s" % layer["zIndex"]
        if _src:
            try:
                layer["sourceImageId"] = int(_src)
            except (TypeError, ValueError):
                pass
        # User edits saved from the workbench survive re-normalisation.
        layer.update(stored_state(entry))
        if crop is not None and (crop[2] < 0.98 or crop[3] < 0.98):
            layer["crop"] = crop
        if layer_size:
            layer["width"] = int(layer_size[0])
            layer["height"] = int(layer_size[1])
        # How much of the canvas this layer effectively covers. The
        # background of a decomposition is the layer that covers the
        # canvas and is mostly opaque -- not simply the lowest zIndex,
        # which upstreams do not always order the way we assume.
        _cover = layer["placement"][2] * layer["placement"][3]
        _fill = _fill_of(layer_path)
        _opacity = layer.get("opacity")
        _opacity = 1.0 if _opacity is None else float(_opacity)
        _effective = _cover * _fill * _opacity
        if _cover:
            layer["cover"] = round(_cover, 6)
        if layer_size:
            layer["fill"] = round(_fill, 6)
        layer["effective"] = round(_effective, 6)
        if layer_file:
            layer["layerFile"] = layer_file
        layers.append(layer)
    if len(layers) < 2:
        return []
    # Re-number names by final position so a dropped entry never leaves a
    # gap like [背景, 图层 2].
    for index, layer in enumerate(layers):
        if layer["zIndex"] == 0 and index == 0:
            continue
        if not layer["name"] or layer["name"].startswith("图层"):
            layer["name"] = layer_name(layer, index)
    # Keys must be unique within the group: two entries pointing at the
    # same file would otherwise edit each other on save.
    seen = {}
    for layer in layers:
        key = layer.get("key")
        if not key:
            continue
        if key in seen:
            seen[key] += 1
            layer["key"] = "%s#%d" % (key, seen[key])
        else:
            seen[key] = 0
    assign_roles(layers)
    return layers


def ensure_keys_and_roles(layers, filepath_of=None, owner_image_id=None,
                          layer_filepath_of=None):
    """Fill missing ``key`` / ``role`` / coverage fields on stored layers.

    Old groups were stored before keys and roles existed. Re-running full
    normalisation would recompute placement from the stored bbox and
    could undo a user's alignment, so this only adds what is missing:
    a stable key, the coverage numbers and the background role. Returns
    ``(layers, changed)``.
    """
    if not isinstance(layers, list) or len(layers) < 2:
        return layers, False
    changed = False
    seen = {}
    for index, layer in enumerate(layers):
        if not isinstance(layer, dict):
            continue
        if not layer.get("key"):
            key = layer_key(layer) or "pos:%d" % index
            layer["key"] = key
            changed = True
        key = layer["key"]
        if key in seen:
            seen[key] += 1
            layer["key"] = "%s#%d" % (key, seen[key])
            changed = True
        else:
            seen[key] = 0
        # An old numeric link (/api/layer-file/7/1) points at a position,
        # so a restack silently swaps the pictures between layers.
        # Rewrite it to the file-based address once the file is known.
        if layer.get("layerFile") and owner_image_id:
            url = str(layer.get("url") or "")
            if not url.endswith("/%s" % layer["layerFile"]):
                layer["url"] = "/api/layer-file/%s/%s" % (
                    owner_image_id, layer["layerFile"])
                changed = True
        if "effective" not in layer:
            placement = layer.get("placement") or [0, 0, 1, 1]
            try:
                cover = float(placement[2]) * float(placement[3])
            except (TypeError, ValueError, IndexError):
                cover = 0.0
            path = None
            if layer.get("layerFile") and owner_image_id and layer_filepath_of:
                try:
                    path = layer_filepath_of(owner_image_id, layer["layerFile"])
                except Exception:  # noqa: BLE001
                    path = None
            elif layer.get("imageId") and filepath_of:
                try:
                    path = filepath_of(layer["imageId"])
                except Exception:  # noqa: BLE001
                    path = None
            fill = _alpha_fill(path)
            opacity = layer.get("opacity")
            opacity = 1.0 if opacity is None else float(opacity)
            layer["cover"] = round(cover, 6)
            layer["fill"] = round(fill, 6)
            layer["effective"] = round(cover * fill * opacity, 6)
            changed = True
    if any(not layer.get("role") for layer in layers if isinstance(layer, dict)):
        assign_roles(layers)
        changed = True
    return layers, changed


def assign_roles(layers):
    """Mark each layer ``background`` or ``foreground``, in place.

    The background is the layer that actually fills the canvas: the
    largest ``effective`` (placement area x opaque share x opacity) among
    those covering at least 90% with a mostly opaque picture. zIndex only
    breaks a near-tie and is the fallback when nothing qualifies, so a
    group whose background is not first still renders correctly.
    Returns the group.
    """
    if not layers:
        return layers
    best = None
    for layer in layers:
        effective = float(layer.get("effective") or 0)
        fill = float(layer.get("fill", 1) or 0)
        if effective < 0.9 or fill < 0.5:
            continue
        if best is None or effective > float(best.get("effective") or 0) + 0.02:
            best = layer
        elif abs(effective - float(best.get("effective") or 0)) <= 0.02 \
                and _z_index(layer, 0) < _z_index(best, 0):
            best = layer
    if best is None:
        best = min(layers, key=lambda item: _z_index(item, 0))
    for layer in layers:
        layer["role"] = "background" if layer is best else "foreground"
    return layers


def store_layer_group(db, entries, filepath_of=None, owner_image_id=None,
                      canvas_size=None, layer_filepath_of=None,
                      source_image_id=None):
    """Normalise ``entries`` and write the group onto every member image.

    Returns the normalised list (``[]`` when the answer is not a group).
    A write failure on one member must not lose the rest. New attached-file
    groups have exactly one member row (the composite), so the group is
    written only there; legacy groups are written to every member.
    """
    if owner_image_id is None:
        for entry in entries or []:
            if isinstance(entry, dict) and entry.get("imageId"):
                owner_image_id = entry.get("imageId")
                break
    layers = normalize_layers(
        entries, filepath_of=filepath_of, owner_image_id=owner_image_id,
        canvas_size=canvas_size, layer_filepath_of=layer_filepath_of,
        source_image_id=source_image_id)
    if not layers or db is None:
        return layers
    targets = {layer["imageId"] for layer in layers if layer.get("imageId")}
    if owner_image_id:
        targets.add(int(owner_image_id))
    for target_id in targets:
        try:
            db.set_image_layers(target_id, layers)
        except Exception:  # noqa: BLE001 - one bad row, keep the group
            continue
    return layers


__all__ = [
    "alpha_bbox",
    "assign_roles",
    "compose_layers",
    "ensure_keys_and_roles",
    "layer_key",
    "layer_name",
    "normalize_bounding_box",
    "normalize_layers",
    "store_layer_group",
    "stored_state",
]
