"""像素级图片处理（Pillow）。

图库的「修改类」工具改的都是**元数据**（标签、评分、备注、位置），
像素是不动的。这个模块负责真正改像素的部分 —— 目前是高斯模糊。

放在独立模块里而不是塞进 ``tools.py``，是因为像素处理有自己的
一串边角：坐标换算、色彩模式、EXIF 方向、格式保真。以后加裁剪 /
调色 / 加水印也住在这里。

模糊半径的换算跟前端画笔（``magpie/static/blur-tool.js`` 的
``RADIUS_RATIO``）保持一致 —— 助手处理出来的糊度跟用户自己手动涂
一笔应该是同一档，不然「助手处理」和「手动涂抹」两个入口给出的
结果看起来不一样。
"""

from __future__ import annotations

import os

from PIL import Image, ImageFilter, ImageOps

try:  # pragma: no cover - the logger is optional
    import logging

    logger = logging.getLogger(__name__)
except Exception:  # pragma: no cover - logging is always there in practice
    logger = None


# 模糊半径相对图片长边的比例：强度 100% 时半径 = 长边 × 0.04。
RADIUS_RATIO = 0.04

# 允许输入的格式。SVG 是矢量图，没有像素可言，走不了这条路。
RASTER_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}


class ImageOpError(ValueError):
    """像素处理失败 —— 会被 ``run_tool`` 兜成给模型的一句话。"""


def blur_radius(width, height, strength):
    """强度（1-100）换算成高斯半径（像素）。

    半径按长边缩放，所以 4096 的大图和 800 的小图糊的程度一样。
    """
    try:
        strength = float(strength)
    except (TypeError, ValueError):
        raise ImageOpError("模糊强度必须是数字")
    strength = max(1.0, min(100.0, strength))
    longest = max(int(width or 0), int(height or 0))
    if longest <= 0:
        raise ImageOpError("图片尺寸异常")
    return (strength / 100.0) * RADIUS_RATIO * longest


def _parse_ratio(value, total):
    """把 ``"30%"`` / ``30`` / ``0.3`` 统一成像素数。

    * 带 ``%`` 的是相对整张图的比例；
    * 纯数字是绝对像素；
    * ``0~1`` 之间的小数也当比例 —— 模型很容易写成 ``0.3``。

    ``0~1`` 的歧义是有意这样解决的：**小于 1** 的数字才当比例，
    ``1`` 本身当 1 个绝对像素（一张 1 像素宽的区域没有任何意义，
    而「整张图的比例是 1」很少有人这么写）。

    ``total`` 是这条边对应的整图尺寸。
    """
    if value is None:
        return None
    if isinstance(value, str):
        text = value.strip()
        if not text:
            return None
        if text.endswith("%"):
            try:
                return int(round(float(text[:-1]) / 100.0 * total))
            except ValueError:
                raise ImageOpError(f"无法解析的区域数值：{value}")
        try:
            value = float(text)
        except ValueError:
            raise ImageOpError(f"无法解析的区域数值：{value}")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise ImageOpError(f"无法解析的区域数值：{value}")
    if 0 < number < 1:
        return int(round(number * total))
    return int(round(number))


def normalize_region(region, width, height):
    """把各种写法的区域归一成 ``(x, y, w, h)``（像素，整数）。

    接受的写法：

    * ``{"x": 100, "y": 50, "width": 400, "height": 300}``
    * ``{"left": .., "top": .., "right": .., "bottom": ..}``
    * ``[100, 50, 400, 300]``
    * 百分比或 0~1 的小数 —— 按整图尺寸换算

    返回 ``None`` 表示「整张图」。
    """
    if region is None:
        return None
    if isinstance(region, (list, tuple)):
        if len(region) != 4:
            raise ImageOpError("区域数组必须是 [x, y, 宽, 高] 四个数")
        left, top, right, bottom = region
        x = _parse_ratio(left, width)
        y = _parse_ratio(top, height)
        w = _parse_ratio(right, width)
        h = _parse_ratio(bottom, height)
        if None in (x, y, w, h):
            raise ImageOpError("区域数组必须是 [x, y, 宽, 高] 四个数")
        _reject_outside_region(x, y, w, h, width, height)
        return _clip_region(x, y, w, h, width, height)

    if not isinstance(region, dict):
        raise ImageOpError("region 必须是对象或 [x, y, 宽, 高] 数组")

    # 「左上下右」写法：先转成 x/y/w/h。
    if "left" in region or "right" in region or "top" in region or "bottom" in region:
        left = _parse_ratio(region.get("left", region.get("x", 0)), width)
        top = _parse_ratio(region.get("top", region.get("y", 0)), height)
        right = _parse_ratio(region.get("right"), width)
        bottom = _parse_ratio(region.get("bottom"), height)
        if right is None or bottom is None:
            raise ImageOpError("region 用 left/top/right/bottom 时必须给全")
        _reject_outside_region(left, top, right - left, bottom - top, width, height)
        return _clip_region(left, top, right - left, bottom - top, width, height)

    x = _parse_ratio(region.get("x", region.get("left", 0)), width)
    y = _parse_ratio(region.get("y", region.get("top", 0)), height)
    w = _parse_ratio(region.get("width", region.get("w")), width)
    h = _parse_ratio(region.get("height", region.get("h")), height)

    # 只给了中心点和尺寸也行 —— 「主体在中间」这种描述很常见。
    if w is None and h is None and "center_x" in region and "center_y" in region:
        cx = _parse_ratio(region.get("center_x"), width)
        cy = _parse_ratio(region.get("center_y"), height)
        w = _parse_ratio(region.get("width", region.get("w")), width)
        h = _parse_ratio(region.get("height", region.get("h")), height)
        if w is None or h is None:
            raise ImageOpError("用 center_x/center_y 时必须同时给 width 和 height")
        x = cx - w // 2
        y = cy - h // 2

    if w is None or h is None:
        raise ImageOpError("region 必须给 width 和 height")
    _reject_outside_region(x, y, w, h, width, height)
    return _clip_region(x, y, w, h, width, height)


def _clip_region(x, y, w, h, width, height):
    """把区域裁进图片范围，并拒绝完全跑到图外的区域。

    一个完全在图外的区域**报错**，而不是被悄悄裁成 1×1 的像素 ——
    那样调用方会以为它模糊了「那一小块」，而实际上它模糊的是
    图里某个角落的 1 个像素。
    """
    x = max(0, min(int(x), width))
    y = max(0, min(int(y), height))
    w = max(1, min(int(w), width - x))
    h = max(1, min(int(h), height - y))
    return x, y, w, h


def _reject_outside_region(x, y, w, h, width, height):
    """完全跑到图外的区域 —— 报错。

    一个完全在图外的区域**报错**，而不是被悄悄裁成 1×1 的像素 ——
    那样调用方会以为它模糊了「那一小块」，而实际上它模糊的是
    图里某个角落的 1 个像素。
    """
    if int(w) <= 0 or int(h) <= 0:
        raise ImageOpError("区域的宽和高必须大于 0")
    if int(x) >= width or int(y) >= height \
            or int(x) + int(w) <= 0 or int(y) + int(h) <= 0:
        raise ImageOpError("区域完全在图片之外")


def _region_mask(size, box, feather):
    """区域蒙版：矩形，边缘羽化。

    羽化让「模糊主体、背景清晰」的接缝不是一条硬线 —— 硬边的矩形
    模糊看起来像贴了一张半透明的照片。
    """
    width, height = size
    mask = Image.new("L", (width, height), 0)
    if feather and feather > 0:
        # 羽化在满分辨率的蒙版上做，边缘才够细腻。
        from PIL import ImageDraw
        draw = ImageDraw.Draw(mask)
        draw.rectangle([box[0], box[1], box[0] + box[2], box[1] + box[3]], fill=255)
        mask = mask.filter(ImageFilter.GaussianBlur(feather))
        return mask

    from PIL import ImageDraw
    draw = ImageDraw.Draw(mask)
    draw.rectangle([box[0], box[1], box[0] + box[2], box[1] + box[3]], fill=255)
    return mask


def _default_feather(box):
    """默认羽化半径：区域短边的 12%，最少 2px，最多 80px。"""
    shortest = max(2, min(box[2], box[3]))
    return max(2, min(80, int(shortest * 0.12)))


def load_raster(path):
    """打开一张位图并转成 RGBA。

    统一转 RGBA 是因为后面要 paste —— ``P`` 调色板图和 ``CMYK`` 图
    直接 paste 会出怪颜色。EXIF 方向也在这一步纠正过来，这样模型
    看到的坐标跟图库里显示的方向一致。
    """
    if not path or not os.path.isfile(path):
        raise ImageOpError(f"找不到图片文件：{path}")
    ext = os.path.splitext(path)[1].lower()
    if ext == ".svg":
        raise ImageOpError("SVG 是矢量图，不能做像素级模糊")
    try:
        with Image.open(path) as raw:
            raw.load()
            image = ImageOps.exif_transpose(raw) or raw
            return image.convert("RGBA")
    except ImageOpError:
        raise
    except Exception as exc:
        raise ImageOpError(f"打不开这张图片：{exc}")


def blur_image(path, strength=60, region=None, feather=None):
    """把一张图做高斯模糊，返回 ``(RGBA 图, 实际处理区域)``。

    ``region`` 为 ``None`` 时整张图都糊。给了区域就只糊那块，其余部分
    保持原样 —— 「模糊主体、背景清晰」就是这个参数。

    ``feather`` 为 ``None`` 时按区域大小自动取一个值；传 ``0`` 表示硬边。
    """
    image = load_raster(path)
    width, height = image.size
    radius = blur_radius(width, height, strength)

    blurred = image.filter(ImageFilter.GaussianBlur(radius))

    box = normalize_region(region, width, height)
    if box is None:
        return blurred, None

    if feather is None:
        feather = _default_feather(box)
    else:
        try:
            feather = max(0, int(feather))
        except (TypeError, ValueError):
            raise ImageOpError("feather 必须是整数")

    mask = _region_mask((width, height), box, feather)
    # 区域外保持原样，区域内是糊的。蒙版带羽化，所以接缝是渐变的。
    result = image.copy()
    result.paste(blurred, (0, 0), mask)
    return result, box


def save_image(image, out_path, source_path=None, quality=95):
    """把处理结果写到磁盘，尽量保持原格式。

    格式沿用源文件；源文件是 JPEG 就存 JPEG（带质量），其余一律 PNG。
    """
    ext = os.path.splitext(source_path or out_path)[1].lower()
    if ext in (".jpg", ".jpeg"):
        rgb = image.convert("RGB")
        rgb.save(out_path, "JPEG", quality=quality, subsampling=0)
        return out_path
    image.save(out_path, "PNG")
    return out_path


def make_temp_path(prefix="magpie-blur-", suffix=".png"):
    """一个临时文件路径（不创建文件）。"""
    import tempfile
    handle, path = tempfile.mkstemp(prefix=prefix, suffix=suffix)
    os.close(handle)
    return path


def blur_and_import(db, image_id, strength=60, region=None, feather=None,
                    folder_id=None, tag=None):
    """把图库里的一张图模糊掉，结果作为**新图**入库。

    原图不动 —— 这跟前端预览里的画笔是同一个原则：处理结果永远是
    一张新图，用户想不要随时能扔。

    返回 ``(新图 id, 处理区域)``。区域是 ``None`` 表示整张图都糊了。
    """
    image = db.get_image(image_id)
    if not image:
        raise ImageOpError(f"找不到 #{image_id} 这张图片")

    source_path = image.get("filepath")
    if not source_path or not os.path.isfile(source_path):
        raise ImageOpError(f"#{image_id} 的文件不在磁盘上，无法处理")

    result, box = blur_image(source_path, strength=strength, region=region,
                              feather=feather)

    # 结果默认跟原图在同一个文件夹里，除非显式指定了别的。
    target_folder = folder_id
    if target_folder is None:
        target_folder = image.get("folder_id")

    original_name = image.get("filename") or ""
    stem = os.path.splitext(os.path.basename(original_name))[0] or f"image-{image_id}"
    ext = os.path.splitext(original_name)[1] or ".png"

    tmp_path = make_temp_path(suffix=".png")
    try:
        save_image(result, tmp_path, source_path=source_path)
        new_id = db.import_image(tmp_path, folder_id=target_folder,
                                 mode="managed")
    finally:
        # 导入时是「复制进图库」，临时文件用完就删。
        try:
            os.remove(tmp_path)
        except OSError:
            pass

    if not new_id:
        raise ImageOpError("模糊结果入库失败")

    # 继承原图的标签 —— 糊完的那张跟原图是一路的。
    #
    # 继承标签失败**不算**整个操作的失败 —— 图片本身已经入库了 ——
    # 但失败要被记下来，不能被 ``except: pass`` 吞掉（那样调用方
    # 永远不知道为什么新图没有标签）。
    try:
        for name in db.get_tags(image_id):
            db.add_tag(new_id, name)
    except Exception as exc:
        if logger is not None:
            logger.warning("继承原图标签失败（image %s → %s）：%s",
                           image_id, new_id, exc)

    if tag:
        try:
            db.add_tag(new_id, str(tag).strip().lower())
        except Exception as exc:
            if logger is not None:
                logger.warning("添加标签失败（image %s）：%s", new_id, exc)

    # import_image 用的是临时文件名，这里改成「<原名>-blurred」。
    try:
        db.rename_image(new_id, f"{stem}-blurred{ext}")
    except Exception as exc:
        if logger is not None:
            logger.warning("重命名失败（image %s）：%s", new_id, exc)

    return new_id, box
