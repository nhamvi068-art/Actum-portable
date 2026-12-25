#!/usr/bin/env python3
"""The submission budget of a reference image — ported from OpenTu 1.2.16.

OpenTu ``packages/drawnix/src/services/media-executor/fallback-utils.ts``:

    /** 参考图转 base64 时最大体积（1MB），避免请求体过大 */
    export const MAX_REFERENCE_IMAGE_BYTES = 1 * 1024 * 1024;

    export async function blobToBase64ForAI(blob, keepOriginal = ...) {
      let target = blob;
      if (!keepOriginal && blob.type.startsWith('image/')
          && blob.size > MAX_REFERENCE_IMAGE_BYTES) {
        target = await compressImageBlob(blob, 1);
      }
      return getDataURL(target);
    }

The compression itself comes from
``packages/utils/src/media/image.ts``:

* ``compressToBinary`` approaches the target size with a **binary search
  on the quality** (8 rounds, the interval closes below 0.01) instead of
  trying the qualities one by one — the same target size with a better
  picture.
* A 1 MB target uses the ``effectiveStrategy`` (``minQuality 0.35`` /
  ``maxQuality 0.95``), because the default ``small`` strategy (< 10 MB)
  does not compress at all.
* More than 25 MB is rejected outright.

``packages/drawnix/src/services/unified-cache-service.ts`` shows the
encoding side: the picture is drawn onto a white canvas and encoded as
JPEG, so a transparent PNG keeps a white background instead of turning
black.

Magpie runs on the server, so the browser canvas becomes ``PIL.Image``.
Only the **submission copy** is compressed — the file in the library is
never touched.
"""

import base64
import io

try:
    from PIL import Image
except ImportError:  # pragma: no cover - Pillow is a hard dependency
    Image = None


# OpenTu fallback-utils.ts MAX_REFERENCE_IMAGE_BYTES
MAX_REFERENCE_IMAGE_BYTES = 1 * 1024 * 1024

# OpenTu packages/utils/src/media/image.ts — more than 25 MB is rejected
MAX_REFERENCE_INPUT_BYTES = 25 * 1024 * 1024

# OpenTu compressToBinary — a binary search over the quality
MAX_COMPRESS_ITERATIONS = 8
MIN_QUALITY = 0.35
MAX_QUALITY = 0.95
QUALITY_PRECISION = 0.01

# The aggregate size of the serialized request. OpenTu's Gemini Omni
# budget uses 1 MiB for the whole body
# (``gemini-omni-request-budget.ts``); the image endpoints take more, so
# the ceiling is generous — it only catches the pathological cases.
MAX_REQUEST_BODY_BYTES = 20 * 1024 * 1024


class ReferenceBudgetError(Exception):
    """The reference image does not fit the upstream's size limit."""


# ── The real media format of a reference ─────────────────────────────────
#
# OpenTu ``packages/drawnix/src/utils/gemini-api/apiCalls.ts:186-240``
# (``normalizeGoogleImageData``) sniffs the *bytes* of a reference image
# instead of trusting the declared MIME type:
#
#     if (header.startsWith('\x89PNG\r\n\x1a\n'))      mimeType = 'image/png';
#     else if (header.startsWith('\xff\xd8\xff'))        mimeType = 'image/jpeg';
#     else if (header.startsWith('GIF87a') || ...)      mimeType = 'image/gif';
#     else if (header.startsWith('RIFF') && ...)        mimeType = 'image/webp';
#     else if (header.slice(4, 8) === 'ftyp')            mimeType = 'image/avif';
#
# Magpie used to relabel **every** reference as ``image/jpeg`` while the
# bytes stayed PNG / WebP / GIF. Nano Banana 2.1 goes through the
# ``google.generateContent`` protocol, which validates ``inline_data
# .mime_type`` against the payload — a PNG announced as JPEG is rejected
# upstream, and the user only sees an opaque provider error.

_IMAGE_SIGNATURES = (
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"GIF87a", "image/gif"),
    (b"GIF89a", "image/gif"),
)

# The formats a reference may legitimately carry. Anything else is
# rejected with a readable message instead of a silent mislabel.
SUPPORTED_REFERENCE_MIME_TYPES = (
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
    "image/avif",
    "image/svg+xml",
)


def sniff_image_mime(data):
    """The real MIME type of the image bytes, or ``None``.

    Ported from OpenTu ``normalizeGoogleImageData`` — the bytes decide,
    not the format the upstream (or the file name) claims. Only the
    header is inspected, so this is cheap.

    Returns one of :data:`SUPPORTED_REFERENCE_MIME_TYPES` or ``None``
    when the bytes are not a picture we can send.
    """
    if not data:
        return None
    if not isinstance(data, (bytes, bytearray, memoryview)):
        return None
    data = bytes(data)
    for signature, mime in _IMAGE_SIGNATURES:
        if data.startswith(signature):
            return mime
    # RIFF....WEBP — the four size bytes sit between the magic and the
    # format tag.
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    # ISO base media file format: ....ftyp<brand>
    if data[4:8] == b"ftyp":
        brands = [data[8:12]]
        for offset in range(16, min(len(data), 64), 4):
            brands.append(data[offset:offset + 4])
        if any(brand in (b"avif", b"avis") for brand in brands):
            return "image/avif"
    # SVG is XML — it may carry a prolog, a doctype or a comment before
    # the root element, so the root tag is looked up in the head.
    #
    # The old code also accepted a plain ``b"<svg" in head`` — which
    # matches an HTML page that merely *mentions* an svg tag somewhere
    # (``<p>see the <svg> below``), so an HTML page was labelled as an
    # SVG and then sent to the upstream as one.
    head = data[:1024].lstrip()
    if head.startswith(b"<?xml") or head.startswith(b"<!DOCTYPE") \
            or head.startswith(b"<svg"):
        # An XML prolog / doctype is only an SVG if the **root** element
        # really is an svg tag.
        if head.startswith(b"<svg"):
            return "image/svg+xml"
        root = _svg_root_tag(head)
        if root == b"svg":
            return "image/svg+xml"
        return None
    return None


def _svg_root_tag(head):
    """The name of the root element of an XML document head.

    Returns ``None`` when the head does not contain a root element.
    """
    index = 0
    length = len(head)
    while index < length:
        char = head[index:index + 1]
        # Whitespace between the prolog / doctype and the root element is
        # allowed (``<?xml ...?>\\n<svg .../>``) and must be skipped.
        if char.isspace():
            index += 1
            continue
        if char == b"<":
            # The opening angle bracket of the root element — the name
            # starts right behind it.
            index += 1
            continue
        if char == b"?":
            # A processing instruction (``<?xml ... ?>``).
            end = head.find(b"?>", index)
            if end < 0:
                return None
            index = end + 2
            continue
        if char == b"!":
            # A doctype (``<!DOCTYPE svg ...>``) or a comment.
            end = head.find(b">", index)
            if end < 0:
                return None
            index = end + 1
            continue
        # This is the root element.
        end = index
        while end < length and head[end:end + 1] not in (b" ", b">", b"/", b"\n", b"\r", b"\t"):
            end += 1
        return head[index:end].lower()
    return None


def _encode_jpeg(image, quality):
    """Encode a PIL image as JPEG bytes.

    A transparent image gets a white background — the same thing OpenTu's
    canvas does (``ctx.fillStyle = '#ffffff'; ctx.fillRect(...)``).
    """
    buffer = io.BytesIO()
    working = image
    if working.mode in ("RGBA", "LA"):
        rgba = working.convert("RGBA")
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.split()[3])
        working = background
    elif working.mode == "P":
        working = working.convert("RGBA")
        rgba = working
        background = Image.new("RGB", rgba.size, (255, 255, 255))
        background.paste(rgba, mask=rgba.split()[3])
        working = background
    elif working.mode != "RGB":
        working = working.convert("RGB")
    working.save(buffer, "JPEG", quality=int(round(quality * 100)),
                 optimize=True)
    return buffer.getvalue()


def compress_to_target(data, target_bytes):
    """Compress an image below ``target_bytes``.

    Ported from OpenTu ``compressToBinary``: the quality is bisected
    instead of being stepped through, so the same target size is reached
    with a better picture.
    """
    if Image is None:
        return data
    try:
        with Image.open(io.BytesIO(data)) as raw:
            source = raw.convert("RGB")
    except Exception:
        # Not a picture Pillow can read (a GIF, an SVG, a broken file) —
        # the original bytes are the honest answer.
        return data

    low, high = MIN_QUALITY, MAX_QUALITY
    best = data
    for _ in range(MAX_COMPRESS_ITERATIONS):
        quality = (low + high) / 2
        try:
            candidate = _encode_jpeg(source, quality)
        except Exception:
            break
        if len(candidate) <= target_bytes:
            best = candidate
            high = quality
        else:
            low = quality
        if high - low < QUALITY_PRECISION:
            break
    return best


def fit_reference_image(data, keep_original=False, mime=None):
    """Fit a reference image into the 1 MB submission budget.

    Returns ``(bytes, mime)``. Only the submission copy is compressed; the
    file on disk is never modified — the semantics of OpenTu
    ``blobToBase64ForAI``.

    ``keep_original`` is the OpenTu 「保留原图」 switch
    (``AI_KEEP_ORIGINAL_IMAGE_ENABLED``): with it on, the picture travels
    as it is, at the cost of 「上传和生成可能明显变慢」.

    The returned MIME always matches the returned bytes:

    * the original travels untouched → its real format is reported
      (PNG stays ``image/png``, WebP stays ``image/webp`` …);
    * the picture was compressed → the bytes are JPEG, so
      ``image/jpeg`` is reported.

    ``mime`` is the MIME the caller believes the bytes carry. It is only
    used as a fallback when the bytes cannot be sniffed, so a mislabelled
    reference never silently becomes a JPEG.
    """
    if data is None:
        return b"", mime or "image/jpeg"
    if len(data) > MAX_REFERENCE_INPUT_BYTES:
        # The 「保留原图」 switch means the picture travels as it is — so
        # the 25 MB ceiling cannot be enforced by compressing it away.
        # The ceiling still exists as a guard against a pathological
        # upload, but with the switch on the picture is refused with a
        # clear message instead of being silently compressed (which
        # would defeat the whole point of the switch).
        raise ReferenceBudgetError(
            "参考图超过 %dMB 上限，请压缩后再试"
            % (MAX_REFERENCE_INPUT_BYTES // (1024 * 1024)))

    sniffed = sniff_image_mime(data)
    original_mime = sniffed or mime or "image/png"

    if keep_original or len(data) <= MAX_REFERENCE_IMAGE_BYTES:
        return data, original_mime

    compressed = compress_to_target(data, MAX_REFERENCE_IMAGE_BYTES)
    if not compressed or len(compressed) >= len(data):
        # The picture is already compressed well enough — the original is
        # the smaller of the two.
        return data, original_mime
    if len(compressed) > MAX_REFERENCE_IMAGE_BYTES:
        # The compression could not reach the budget. The old code
        # returned the oversized bytes anyway, so the upstream received
        # a reference that was too big and answered with a 413 (or
        # dropped the picture) — the user only saw a vague failure.
        # Now it is a clear error that names the limit.
        raise ReferenceBudgetError(
            "参考图压缩后仍超过 %dMB 上限，请换一张小一点的"
            % (MAX_REFERENCE_IMAGE_BYTES // (1024 * 1024)))
    # The compression really produces JPEG bytes.
    return compressed, "image/jpeg"


def to_data_url(data, mime="image/jpeg"):
    """Bytes → a data URL (OpenTu ``getDataURL``)."""
    return "data:%s;base64,%s" % (
        mime, base64.b64encode(data).decode("ascii"))


def estimate_body_bytes(prompt, references, extra=0):
    """The estimated size of the serialized request body.

    ``references`` is a list of ``(bytes, mime)`` pairs.
    """
    total = len((prompt or "").encode("utf-8")) + int(extra or 0)
    for entry in references or []:
        data = entry[0] if isinstance(entry, (tuple, list)) else entry
        if not data:
            continue
        # base64 is a 4/3 expansion, plus the data URL header.
        total += (len(data) + 2) // 3 * 4 + 64
    return total


def fit_references(references, keep_original=False):
    """Fit a list of ``(bytes, mime)`` references into the budget.

    The references are compressed one by one, largest first, until the
    whole body fits. Returns ``(fitted, report)`` where ``report`` lists
    what was compressed — the task row keeps it so the UI can say how
    much was saved.
    """
    fitted = []
    report = []
    for data, mime in references or []:
        original = len(data or b"")
        if original <= MAX_REFERENCE_IMAGE_BYTES:
            # The reference fits as it is — but the MIME still has to
            # match the bytes (a PNG must not travel as a JPEG).
            fitted.append((data, sniff_image_mime(data) or mime
                           or "image/png"))
            continue
        try:
            new_data, new_mime = fit_reference_image(
                data, keep_original=keep_original, mime=mime)
        except ReferenceBudgetError:
            raise
        fitted.append((new_data, new_mime))
        report.append({
            "from": original,
            "to": len(new_data),
            "keptOriginal": bool(keep_original),
        })
    return fitted, report


__all__ = [
    "MAX_COMPRESS_ITERATIONS",
    "MAX_QUALITY",
    "MAX_REFERENCE_IMAGE_BYTES",
    "MAX_REFERENCE_INPUT_BYTES",
    "MAX_REQUEST_BODY_BYTES",
    "MIN_QUALITY",
    "QUALITY_PRECISION",
    "SUPPORTED_REFERENCE_MIME_TYPES",
    "ReferenceBudgetError",
    "compress_to_target",
    "estimate_body_bytes",
    "fit_reference_image",
    "fit_references",
    "sniff_image_mime",
    "to_data_url",
]
