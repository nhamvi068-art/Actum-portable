"""发给模型前的图片预处理。

为什么需要这一层
----------------
用户从图库里引用一张图，图片会作为多模态内容随消息发给模型。原来的
做法是**原样**读文件、base64 编码塞进 ``image_url``：

* 一张 2.4MB 的 JPEG → base64 后 3.3MB；
* 上游要读完整个请求体才能开始推理 —— 请求体越大越容易触发
  ``Read timed out``。

真实故障记录（``chat_turns.status='failed'``）::

    error = 'The read operation timed out'
    images_json = [{"kind": "library", "id": 69, ...}]   # 2.4MB JPEG

也就是说：图**已经**附在消息里了，模型根本没收到请求，用户看到的却像
「助手没看图」。

所以这里把图统一缩到「模型看得清、又传得动」的尺寸再发出去：

* 长边超过 ``MAX_EDGE`` → 等比缩到长边 ``MAX_EDGE``；
* 缩放后统一转 JPEG（``QUALITY``），除非原图是 PNG 且带透明通道
  —— 那才保留 PNG。

这样既省掉了「先去找图」的借口（大图传不动，模型自然会去检索），
也让「直接读图」真正可行。
"""

from __future__ import annotations

import io
import os


# 长边上限。1568 是 OpenAI 视觉模型推荐的「高细节」档位，超过它
# 多出来的像素对识别没有明显帮助，却会让请求体成倍变大。
MAX_EDGE = 1568

# JPEG 质量。85 是画质与体积的常用折中。
QUALITY = 85

# 小于这个字节数就不折腾了 —— 缩放+重编码反而可能变大。
SKIP_BYTES = 160 * 1024


class PreparedImage:
    """一张准备发给模型的图片。

    ``data_url`` 是可以直接放进 ``image_url`` part 的字符串；
    ``changed`` 说明这张图被缩放过（用于日志/调试）。
    """

    __slots__ = ("data_url", "mime", "width", "height", "changed")

    def __init__(self, data_url, mime, width=0, height=0, changed=False):
        self.data_url = data_url
        self.mime = mime
        self.width = width
        self.height = height
        self.changed = changed


def _to_data_url(payload, mime):
    import base64
    encoded = base64.b64encode(payload).decode("ascii")
    return "data:%s;base64,%s" % (mime, encoded)


def _encode_jpeg(image, quality=QUALITY):
    """把 PIL Image 编成 JPEG 字节。

    带透明通道的图要先铺一层白底 —— JPEG 没有 alpha，直接存会变成
    纯黑。
    """
    if image.mode in ("RGBA", "LA") or (image.mode == "P"
                                        and "transparency" in image.info):
        from PIL import Image
        image = image.convert("RGBA")
        background = Image.new("RGB", image.size, (255, 255, 255))
        background.paste(image, mask=image.split()[-1])
        image = background
    elif image.mode != "RGB":
        image = image.convert("RGB")

    buffer = io.BytesIO()
    image.save(buffer, "JPEG", quality=quality, optimize=True)
    return buffer.getvalue()


def prepare_file(path, mime=None):
    """读一张本地图片，缩放后返回 :class:`PreparedImage`。

    读不到、PIL 处理不了（SVG 之类）时**回退成原样 base64** ——
    宁可让模型拿到一张大图，也不要让这张图凭空消失。

    两个判断是分开的：

    * **要不要缩放** —— 看**尺寸**（长边是否超过 ``MAX_EDGE``）。
      一张 3000×2000 的纯色 PNG 只有 10KB，但它仍然是 3000×2000 的
      像素；按字节数判断会漏掉它。
    * **要不要重编码成 JPEG** —— 看**字节数**。小图原样发，不做有损
      重编码（画质无损，体积本来也不大）。
    """
    try:
        with open(path, "rb") as fh:
            raw = fh.read()
    except OSError:
        return None
    if not raw:
        return None

    source_mime = mime or _guess_mime(path)

    try:
        from PIL import Image
        with Image.open(path) as image:
            image.load()
            original_format = (image.format or "").upper()
            has_alpha = (image.mode in ("RGBA", "LA")
                         or (image.mode == "P"
                             and "transparency" in image.info))
            width, height = image.size

            longest = max(width, height)
            needs_resize = longest > MAX_EDGE
            needs_reencode = needs_resize or len(raw) > SKIP_BYTES

            # 小图且不需要缩放 —— 原样发。
            if not needs_reencode:
                return PreparedImage(_to_data_url(raw, source_mime),
                                     source_mime,
                                     width=width, height=height,
                                     changed=False)

            new_size = (width, height)
            if needs_resize:
                scale = MAX_EDGE / float(longest)
                new_size = (max(1, int(round(width * scale))),
                            max(1, int(round(height * scale))))
                image = image.resize(new_size, Image.Resampling.LANCZOS)

            # PNG 带透明 → 保留 PNG（否则透明会变黑）。
            # 其它一律 JPEG —— 同画质下比 PNG 小一个数量级。
            if original_format == "PNG" and has_alpha:
                buffer = io.BytesIO()
                image.save(buffer, "PNG", optimize=True)
                payload = buffer.getvalue()
                out_mime = "image/png"
            else:
                payload = _encode_jpeg(image)
                out_mime = "image/jpeg"
    except Exception:
        # 处理不了（SVG、损坏文件……）—— 原样发。
        return PreparedImage(_to_data_url(raw, source_mime), source_mime,
                             changed=False)

    return PreparedImage(_to_data_url(payload, out_mime), out_mime,
                         width=new_size[0], height=new_size[1], changed=True)


def _guess_mime(path):
    import mimetypes
    guessed = mimetypes.guess_type(path)[0] or "image/png"
    if not guessed.startswith("image/"):
        guessed = "image/png"
    return guessed


def file_size(path):
    """文件字节数（读不出来时返回 0）。"""
    try:
        return os.path.getsize(path)
    except OSError:
        return 0
