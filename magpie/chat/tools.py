"""图库工具面。

模型能调用的每个工具都直接落到 ``db.py`` 已有的查询方法上，不重复写
SQL。这里同时提供两套 schema：OpenAI 的 ``function`` 与 Gemini 的
``functionDeclarations``（后者由 ``llm.py`` 转换）。

工具函数返回**纯文本**结果 —— 模型读文本比读 JSON 更省 token，也更
容易直接引用到回答里。
"""

from __future__ import annotations

import hashlib
import json
import os
import time

from . import results
from .results import ToolResult

try:
    from .. import amazon_extract
    from .. import batch_prompts
    from .. import batch_extract
    from .. import batch_canvas
    from .. import prompt_split
except ImportError:      # pragma: no cover - loose-script execution
    import amazon_extract
    import batch_prompts
    import batch_extract
    import batch_canvas
    import prompt_split


# ── 颜色名 → hex ───────────────────────────────────────────────────────

COLOR_NAMES = {
    "red": "#ff0000", "orange": "#ff8800", "yellow": "#ffff00",
    "green": "#00ff00", "teal": "#008080", "cyan": "#00ffff",
    "blue": "#0000ff", "purple": "#800080", "pink": "#ff69b4",
    "magenta": "#ff00ff", "brown": "#8b4513", "white": "#ffffff",
    "black": "#000000", "gray": "#808080", "grey": "#808080",
}


def resolve_color(raw):
    """把颜色名/十六进制值规范化成 ``#rrggbb``。

    与 ``mcp_server.resolve_color`` 同一套映射，但这里不 import MCP
    模块（那会把 ``mcp`` 依赖带进 Web 服务路径）。
    """
    value = (raw or "").strip().lower()
    if not value:
        return None
    if value in COLOR_NAMES:
        return COLOR_NAMES[value]
    if value.startswith("#"):
        return value if len(value) == 7 else None
    # 裸十六进制（不带 #）。
    if len(value) == 6 and all(c in "0123456789abcdef" for c in value):
        return f"#{value}"
    return None


def _describe_color(hex_color):
    """给模型一句人类可读的颜色描述。"""
    if not hex_color:
        return "未知"
    try:
        r, g, b = int(hex_color[1:3], 16), int(hex_color[3:5], 16), int(hex_color[5:7], 16)
    except (ValueError, IndexError):
        return hex_color
    if r >= 200 and g >= 200 and b >= 200:
        return f"{hex_color}（亮色）"
    if r <= 60 and g <= 60 and b <= 60:
        return f"{hex_color}（暗色）"
    return hex_color


def _format_row(row):
    """``db.list_images`` / ``db.search`` 的行 → 一行文本。"""
    fid, fpath, fname, w, h, fmt, rating, color = row
    dims = f"{w}x{h}" if w and h else "尺寸未知"
    stars = "★" * (rating or 0) + "☆" * (5 - (rating or 0))
    color_text = _describe_color(color)
    return f"#{fid} | {fname} | {dims} | {fmt or '?'} | {stars} | 主色 {color_text}"


def _format_image(item):
    """``db.list_images_advanced`` 的一条结果 → 一行文本。

    比旧的 ``_format_row`` 多两样东西：**标签**和**缩略图 URL**。

    标签是关键 —— 以前模型检索出 20 张图，却不知道哪张带什么标签，
    只能对每张再调一次 ``image_info``（一次一图，N+1 轮往返）。
    缩略图 URL 让前端能把这条结果渲染成可点的图卡，用户能「看着选」
    而不是「看着 id 猜」。
    """
    fid = item.get("id")
    fname = item.get("filename") or ""
    w, h = item.get("width"), item.get("height")
    dims = f"{w}x{h}" if w and h else "尺寸未知"
    stars = "★" * (item.get("rating") or 0) + "☆" * (5 - (item.get("rating") or 0))
    color_text = _describe_color(item.get("dominant_color"))
    tags = item.get("tags") or []
    tag_text = (" | 标签 " + ", ".join(tags)) if tags else " | 标签（无）"
    return (f"#{fid} | {fname} | {dims} | {item.get('format') or '?'} | {stars}"
            f" | 主色 {color_text}{tag_text}"
            f" | 缩略图 /api/thumb/{fid}")


# ── 工具实现 ───────────────────────────────────────────────────────────

def tool_image_search(db, keyword=None, tag=None, tags=None, rating_min=None,
                      color=None, folder_id=None, limit=20, scope_folder_id=None):
    """按关键词 / 标签 / 评分 / 颜色检索图库。

    关键词和结构化筛选**可以组合**了 —— 以前给了 keyword 就把 tag、
    rating、color、folder 全丢掉，只能做全文匹配。

    ``scope_folder_id`` 是助手面板上的「当前项目」范围：当模型没自己指定
    ``folder_id`` 时，检索会被限制在这个项目里。它是兜底 —— 模型显式传了
    ``folder_id`` 就以模型说的为准。
    """
    limit = max(1, min(int(limit or 20), 100))

    if folder_id is None and scope_folder_id is not None:
        folder_id = scope_folder_id

    items = db.list_images_advanced(
        keyword=keyword,
        tag=tag,
        tags=tags,
        rating_min=rating_min,
        color=resolve_color(color) if color else None,
        folder_id=folder_id,
        limit=limit,
        include_tags=True,
    )

    if not items:
        hints = []
        if keyword:
            hints.append(f"关键词「{keyword}」")
        if tag:
            hints.append(f"标签「{tag}」")
        if not hints:
            hints.append("当前筛选条件")
        return results.from_text(
            "没有找到匹配的图片（" + "、".join(hints) + "）。"
            "可以试 image_search_tags 看看库里有哪些标签，"
            "或放宽条件（去掉标签 / 评分）再搜。",
            title="检索图库")

    lines = [f"找到 {len(items)} 张图片："]
    assets = []
    for item in items:
        lines.append(_format_image(item))
        asset = results.make_library_asset(
            db, item["id"], role=results.events.ROLE_PREVIEW,
            meta={"tags": item.get("tags") or [],
                  "rating": item.get("rating") or 0})
        if asset:
            assets.append(asset)
    lines.append("提示：图片 id 可配合 image_info 查详情；缩略图 URL 可以在对话里渲染成图卡。")
    return results.ToolResult(
        model_text="\n".join(lines),
        display={
            "title": "检索图库",
            "summary": f"{len(items)} 张图片"
                       + (f" · {items[0].get('filename')}" if items else ""),
        },
        assets=assets,
    )


def tool_image_search_tags(db, query=None, limit=30):
    """按关键词查找标签（标签名前缀 / 子串匹配），按图片数量从多到少。

    不带 ``query`` 时列出全部标签（带图片数）。

    这个工具存在的原因是：以前模型要找一个标签，只能先调
    ``image_list_tags`` 拉回全量标签（上百行纯文本），再从里面
    眼睛扫出一个近似的名字 —— 而且标签名一旦记错就是「没有找到」。
    现在可以直接搜。
    """
    rows = db.search_tags(query, limit=limit)
    if not rows:
        if query:
            return (f"没有匹配「{query}」的标签。"
                    "不带 query 调用本工具可以看到库里全部的标签。")
        return "图库里还没有任何标签。"

    lines = [f"图库标签（共 {len(rows)} 个）："]
    for name, count in rows:
        lines.append(f"- {name}（{count} 张）")
    return "\n".join(lines)


def _row_folder_id(db, image_id):
    """取一张图所在的文件夹 id（图不在任何文件夹里时是 ``None``）。"""
    try:
        row = db.conn.execute(
            "SELECT folder_id FROM images WHERE id=?", (image_id,)
        ).fetchone()
    except Exception:
        return None
    return row[0] if row else None


def tool_image_info(db, image_id):
    """查看单张图片的完整信息：尺寸、格式、标签、备注、主色、文件夹。"""
    try:
        image_id = int(image_id)
    except (TypeError, ValueError):
        return "image_id 必须是整数。"

    image = db.get_image(image_id)
    if not image:
        return f"找不到 #{image_id} 这张图片。"

    tags = db.get_tags(image_id)
    folder_id = image.get("folder_id")
    folder_name = ""
    if folder_id:
        try:
            for fid, name in db.list_folders():
                if fid == folder_id:
                    folder_name = name
                    break
        except Exception:
            folder_name = f"#{folder_id}"

    rating = image.get("rating") or 0
    lines = [
        f"#{image_id} {image.get('filename')}",
        f"尺寸：{image.get('width')}x{image.get('height')}　格式：{image.get('format')}",
        f"评分：{'★' * rating + '☆' * (5 - rating)}",
        f"主色：{_describe_color(image.get('dominant_color'))}",
        f"标签：{', '.join(tags) if tags else '（无）'}",
        f"文件夹：{folder_name or '未分类'}",
        f"路径：{image.get('filepath')}",
    ]
    note = (image.get("note") or "").strip()
    if note:
        lines.append(f"备注：{note}")
    return "\n".join(lines)


def tool_image_stats(db):
    """图库整体统计：图片数、标签数、文件夹数、格式分布、评分分布。"""
    stats = db.stats()
    formats = stats.get("formats") or {}
    ratings = stats.get("ratings") or {}
    lines = [
        f"图库共 {stats.get('total_images', 0)} 张图片，"
        f"{stats.get('total_tags', 0)} 个标签，"
        f"{stats.get('total_folders', 0)} 个文件夹。",
    ]
    if formats:
        lines.append("格式分布：" + "、".join(
            f"{k} {v} 张" for k, v in sorted(formats.items(), key=lambda x: -x[1])))
    if ratings:
        lines.append("评分分布：" + "、".join(
            f"{k} 星 {v} 张" for k, v in sorted(ratings.items())))
    return "\n".join(lines)


def tool_image_list_tags(db):
    """列出所有标签及其图片数量，按数量从多到少。"""
    rows = db.search_tags(limit=200)
    if not rows:
        return "图库里还没有任何标签。"
    lines = ["图库标签（共 %d 个）：" % len(rows)]
    for name, count in rows:
        lines.append(f"- {name}（{count} 张）")
    if len(rows) > 80:
        lines.append(f"（还有 {len(rows) - 80} 个标签未显示，用 image_search_tags 搜索）")
    return "\n".join(lines)


def tool_image_list_folders(db):
    """列出所有文件夹及其中图片数量。"""
    try:
        folders = db.list_folders()
    except Exception:
        folders = []
    if not folders:
        return "图库里还没有任何文件夹。"
    lines = ["图库文件夹（共 %d 个）：" % len(folders)]
    for fid, name in folders:
        try:
            count = db.count_images(folder_id=fid)
        except Exception:
            count = 0
        lines.append(f"- #{fid} {name}（{count} 张）")
    return "\n".join(lines)


def tool_image_find_by_color(db, color, limit=20, scope_folder_id=None):
    """找出主色接近指定颜色的图片。"""
    hex_color = resolve_color(color)
    if not hex_color:
        return f"无法识别颜色 '{color}'，请使用 red/blue/green 这类颜色名或 #rrggbb。"

    rows = db.list_images(color=hex_color, limit=max(1, min(int(limit or 20), 100)))
    if scope_folder_id is not None:
        rows = [row for row in rows if _row_folder_id(db, row[0]) == scope_folder_id]
    if not rows:
        return f"没有找到主色接近 {hex_color} 的图片。"
    lines = [f"找到 {len(rows)} 张主色接近 {hex_color} 的图片："]
    for row in rows:
        lines.append(_format_row(row))
    return "\n".join(lines)


# ── 写工具（图库操控）─────────────────────────────────────────────────
#
# 这些工具直接落到 ``db.py`` 已有���方法上 —— 与 ``mcp_server.py`` 的
# ``call_tool`` 分支用同一套 db API，不重复实现业务逻辑。
#
# 写操作会产生成果文件：入库的图片被包装成 assets，前端据此在对话里
# 直接渲染缩略图。

# 破坏性工具：默认关闭，需要在设置里显式打开。
DANGEROUS_TOOLS = {"image_delete", "folder_delete", "skill_delete"}

# 会修改图库的工具。system prompt 按读 / 写分组列出它们。
_WRITE_TOOL_NAMES = {
    "image_tag", "image_untag", "image_rate", "image_note", "image_rename",
    "image_move", "image_delete", "image_import", "image_blur",
    "folder_create",
    "folder_rename", "folder_merge", "folder_delete",
    "skill_create", "skill_update", "skill_run", "skill_delete",
    "fill_composer", "prompt_create",
    "extract_amazon_images", "plan_batch_prompts", "split_prompts",
}

# 工具的中文显示名。前端时间线用这个名字而不是原始函数名 ——
# 模型选错工具的概率会随工具数量上升，人话能帮用户看懂在干什么。
DISPLAY_NAMES = {
    "image_search": "检索图库",
    "image_info": "查看图片信息",
    "image_stats": "图库统计",
    "image_list_tags": "列出标签",
    "image_search_tags": "搜索标签",
    "image_list_folders": "列出文件夹",
    "image_find_by_color": "按颜色查找",
    "image_tag": "添加标签",
    "image_untag": "移除标签",
    "image_rate": "设置评分",
    "image_note": "设置备注",
    "image_rename": "重命名",
    "image_move": "移动到文件夹",
    "image_delete": "删除图片",
    "image_import": "导入图片",
    "image_blur": "模糊图片",
    "folder_create": "新建文件夹",
    "folder_rename": "重命名文件夹",
    "folder_merge": "合并文件夹",
    "folder_delete": "删除文件夹",
    "skill_list": "列出技能",
    "skill_read": "读取技能",
    "skill_create": "创建技能",
    "skill_update": "更新技能",
    "skill_run": "运行技能",
    "skill_delete": "删除技能",
    "fill_composer": "填入输入栏",
    "prompt_create": "新建提示词卡片",
    "extract_amazon_images": "提取亚马逊商品图",
    "plan_batch_prompts": "裂变生图提示词",
    "split_prompts": "裂变成卡片",
}


def _require_image(db, image_id):
    """取一张图；取不到时抛 ``ValueError``（由 ``run_tool`` 兜住）。"""
    try:
        image_id = int(image_id)
    except (TypeError, ValueError):
        raise ValueError("image_id 必须是整数")
    image = db.get_image(image_id)
    if not image:
        raise ValueError(f"找不到 #{image_id} 这张图片")
    return image_id, image


def tool_image_tag(db, image_id, tags):
    """给图片打标签。"""
    image_id, _image = _require_image(db, image_id)
    names = [t.strip() for t in str(tags or "").split(",") if t.strip()]
    if not names:
        raise ValueError("没有提供任何标签")
    for name in names:
        db.add_tag(image_id, name)
    final_tags = db.get_tags(image_id)
    return ToolResult(
        model_text=f"✅ 已给 #{image_id} 打上标签：{'、'.join(final_tags)}",
        display={
            "title": "添加标签",
            "summary": f"#{image_id} → {'、'.join(names)}",
        },
        assets=[results.make_library_asset(db, image_id)],
    )


def tool_image_untag(db, image_id, tags):
    """移除图片上的标签。"""
    image_id, _image = _require_image(db, image_id)
    names = [t.strip() for t in str(tags or "").split(",") if t.strip()]
    if not names:
        raise ValueError("没有提供任何标签")
    for name in names:
        db.remove_tag(image_id, name)
    final_tags = db.get_tags(image_id)
    return ToolResult(
        model_text=f"✅ 已从 #{image_id} 移除标签：{'、'.join(names)}。"
                   f"当前标签：{'、'.join(final_tags) if final_tags else '（无）'}",
        display={
            "title": "移除标签",
            "summary": f"#{image_id} → 移除 {'、'.join(names)}",
        },
        assets=[results.make_library_asset(db, image_id)],
    )


def tool_image_rate(db, image_id, rating):
    """给图片打星（0-5）。"""
    image_id, _image = _require_image(db, image_id)
    try:
        rating = int(rating)
    except (TypeError, ValueError):
        raise ValueError("rating 必须是 0-5 的整数")
    rating = max(0, min(5, rating))
    db.set_rating(image_id, rating)
    stars = "★" * rating + "☆" * (5 - rating)
    return ToolResult(
        model_text=f"✅ 已把 #{image_id} 的评分设为 {stars}。",
        display={"title": "设置评分", "summary": f"#{image_id} → {stars}"},
        assets=[results.make_library_asset(db, image_id)],
    )


def tool_image_note(db, image_id, note):
    """给图片写备注。"""
    image_id, _image = _require_image(db, image_id)
    note = str(note or "")
    db.set_note(image_id, note)
    preview = note[:40] + ("…" if len(note) > 40 else "")
    return ToolResult(
        model_text=f"✅ 已给 #{image_id} 写好备注：{preview}",
        display={"title": "设置备注", "summary": f"#{image_id} → {preview}"},
        assets=[results.make_library_asset(db, image_id)],
    )


def tool_image_rename(db, image_id, filename):
    """给图片改文件名（磁盘路径不变，只改显示名）。"""
    image_id, _image = _require_image(db, image_id)
    db.rename_image(image_id, filename)
    return ToolResult(
        model_text=f"✅ 已把 #{image_id} 重命名为 {filename}。",
        display={"title": "重命名", "summary": f"#{image_id} → {filename}"},
        assets=[results.make_library_asset(db, image_id)],
    )


def tool_image_move(db, image_id, folder_id):
    """把图片移动到某个文件夹（folder_id 传 null 表示移出文件夹）。"""
    image_id, _image = _require_image(db, image_id)
    if folder_id is None or folder_id == "":
        db.set_folder(image_id, None)
        return ToolResult(
            model_text=f"✅ 已把 #{image_id} 移出文件夹（未分类）。",
            display={"title": "移动图片", "summary": f"#{image_id} → 未分类"},
            assets=[results.make_library_asset(db, image_id)],
        )
    try:
        folder_id = int(folder_id)
    except (TypeError, ValueError):
        raise ValueError("folder_id 必须是整数，或 null 表示未分类")
    if not db.folder_exists(folder_id):
        raise ValueError(f"找不到 #{folder_id} 这个文件夹")
    db.set_folder(image_id, folder_id)
    folder_name = ""
    for fid, name in db.list_folders():
        if fid == folder_id:
            folder_name = name
            break
    return ToolResult(
        model_text=f"✅ 已把 #{image_id} 移动到文件夹「{folder_name or folder_id}」。",
        display={
            "title": "移动图片",
            "summary": f"#{image_id} → {folder_name or folder_id}",
        },
        assets=[results.make_library_asset(db, image_id)],
    )


def tool_image_delete(db, image_id, delete_file=False):
    """删除一张图片。

    这是破坏性操作 —— 默认只在 ``meta`` 表里打开 ``chat_dangerous_tools``
    开关后才会被调用。
    """
    image_id, image = _require_image(db, image_id)
    name = image.get("filename") or ""
    db.delete_image(image_id, delete_file=bool(delete_file))
    return ToolResult(
        model_text=f"🗑️ 已删除图片 #{image_id}（{name}）。"
                   + ("磁盘文件也一并删除。" if delete_file else "磁盘文件保留。"),
        display={"title": "删除图片", "summary": f"#{image_id} {name}"},
    )


def tool_image_blur(db, image_id, strength=60, region=None, feather=None,
                    folder_id=None, tag=None):
    """把一张图做高斯模糊，结果作为**新图**入库。

    这是图库助手里第一个真正动**像素**的工具 —— 其余工具改的都是
    元数据。原图不动，糊完的结果以「<原名>-blurred」存进图库。

    ``region`` 用来只糊一部分（也就是「模糊主体、背景清晰」）：
    ``{"x":.., "y":.., "width":.., "height":..}`` 或
    ``[x, y, 宽, 高]``。不给就整张图都糊。

    ``strength`` 是 1-100 的模糊强度，半径按长边缩放 —— 跟用户在预览里
    手动涂一笔的糊度是同一档。

    ``feather`` 是区域边缘的羽化半径（像素）。不给就按区域大小自动取，
    这样「主体糊、背景清」的接缝不是一条硬线。
    """
    from .. import image_ops

    image_id, image = _require_image(db, image_id)

    try:
        new_id, box = image_ops.blur_and_import(
            db, image_id, strength=strength, region=region, feather=feather,
            folder_id=folder_id, tag=tag)
    except image_ops.ImageOpError as exc:
        raise ValueError(str(exc))

    new_image = db.get_image(new_id) or {}
    where = ""
    target_folder = folder_id if folder_id is not None else image.get("folder_id")
    if target_folder:
        try:
            names = dict(db.list_folders())
            where = f"，放在文件夹「{names.get(target_folder, f'#{target_folder}')}」"
        except Exception:
            where = f"，放在文件夹 #{target_folder}"
    scope = "局部" if box else "整张图"

    return ToolResult(
        model_text=f"✅ 已模糊 #{image_id}（{scope}，强度 {int(strength)}）"
                   f"，结果存为新图 #{new_id}（{new_image.get('filename')}）{where}。"
                   f"原图 #{image_id} 没有改动。",
        display={
            "title": "模糊图片",
            "summary": f"#{image_id} → #{new_id}",
        },
        assets=[results.make_library_asset(db, new_id)],
        internal={
            "sourceImageId": image_id,
            "resultImageId": new_id,
            "region": list(box) if box else None,
            "strength": strength,
        },
    )


def tool_image_import(db, path, mode="managed", folder_id=None):
    """把一张本地文件导入图库。"""
    path = os.path.expanduser(str(path or ""))
    if not path or not os.path.isfile(path):
        raise ValueError(f"找不到文件：{path}")
    if folder_id is not None:
        try:
            folder_id = int(folder_id)
        except (TypeError, ValueError):
            folder_id = None
    image_id = db.import_image(path, folder_id=folder_id, mode=mode or "managed")
    if not image_id:
        raise ValueError(f"导入失败：{path}")
    image = db.get_image(image_id) or {}
    return ToolResult(
        model_text=f"✅ 已导入图片 #{image_id}（{image.get('filename')}，"
                   f"{image.get('width')}x{image.get('height')}）。",
        display={
            "title": "导入图片",
            "summary": f"#{image_id} {image.get('filename')}",
        },
        assets=[results.make_library_asset(db, image_id)],
    )


def tool_folder_create(db, name, parent_id=None):
    """新建一个文件夹。"""
    name = str(name or "").strip()
    if not name:
        raise ValueError("文件夹名不能为空")
    if parent_id is not None:
        try:
            parent_id = int(parent_id)
        except (TypeError, ValueError):
            parent_id = None
    folder_id = db.create_folder(name, parent_id=parent_id)
    return ToolResult(
        model_text=f"✅ 已创建文件夹「{name}」（#{folder_id}）。",
        display={"title": "新建文件夹", "summary": f"「{name}」→ #{folder_id}"},
    )


def tool_folder_rename(db, folder_id, name):
    """重命名文件夹。"""
    try:
        folder_id = int(folder_id)
    except (TypeError, ValueError):
        raise ValueError("folder_id 必须是整数")
    db.rename_folder(folder_id, name)
    return ToolResult(
        model_text=f"✅ 已把文件夹 #{folder_id} 重命名为 {name}。",
        display={"title": "重命名文件夹", "summary": f"#{folder_id} → {name}"},
    )


def tool_folder_merge(db, source_id, target_id):
    """把一个文件夹合并进另一个（target_id 传 null 表示移出文件夹）。"""
    try:
        source_id = int(source_id)
    except (TypeError, ValueError):
        raise ValueError("source_id 必须是整数")
    if target_id is None or target_id == "":
        target_id = None
    else:
        try:
            target_id = int(target_id)
        except (TypeError, ValueError):
            raise ValueError("target_id 必须是整数，或 null 表示未分类")
    db.merge_folder(source_id, target_id)
    target_name = "未分类" if target_id is None else f"#{target_id}"
    return ToolResult(
        model_text=f"✅ 已把文件夹 #{source_id} 合并进 {target_name}。",
        display={"title": "合并文件夹", "summary": f"#{source_id} → {target_name}"},
    )


def tool_folder_delete(db, folder_id, delete_images=False, delete_files=False):
    """删除一个文件夹。

    破坏性操作 —— 默认只在打开 ``chat_dangerous_tools`` 开关后才会被调用。
    """
    try:
        folder_id = int(folder_id)
    except (TypeError, ValueError):
        raise ValueError("folder_id 必须是整数")
    db.delete_folder(folder_id, delete_images=bool(delete_images),
                     delete_files=bool(delete_files))
    return ToolResult(
        model_text=f"🗑️ 已删除文件夹 #{folder_id}。"
                   + ("里面的图片也一并删除。" if delete_images
                      else "里面的图片移到了未分类。"),
        display={"title": "删除文件夹", "summary": f"#{folder_id}"},
    )


# ── 技能工具 ────────────────────────────────────────────────────────────
#
# 技能是「图库目录下的 SKILL.md + 脚本」包。模型可以列出来、读出来、
# 写新的，也能跑已启用的技能脚本。
#
# 这些工具需要知道图库目录（技能住在 ``<lib>/skills/``），所以它们走
# ``run_tool`` 的 ``lib_path`` 关键字 —— 其余图库工具不需要。


def _skills_module():
    """导入技能包。

    延迟导入是为了不把 ``magpie.skills`` 拉进 MCP 路径 —— MCP 服务
    （``mcp_server.py``）不 import 这个模块。
    """
    from ..skills import manifest as skill_manifest
    from ..skills import runner as skill_runner
    from ..skills import store as skill_store
    return skill_manifest, skill_runner, skill_store


def tool_skill_list(db, lib_path=""):
    """列出所有技能。"""
    _manifest, _runner, skill_store = _skills_module()
    items = skill_store.list_skills(lib_path, db)
    if not items:
        return "还没有任何技能。可以调用 skill_create 创建一个，或请用户在技能窗口里生成。"
    lines = [f"共 {len(items)} 个技能："]
    for item in items:
        # 只有含可执行脚本的技能才谈得上「启用」—— 纯提示词技能没有
        # 代码可跑，那道闸自动放行。
        if not item.get("hasScripts"):
            flag = "纯提示词，无需启用"
        elif item["enabled"]:
            flag = "已启用，可运行脚本"
        else:
            flag = "未启用，脚本不能运行"
        description = item.get("description") or "（无描述）"
        # The Chinese display name is what the user sees, so the model
        # should quote it back to them.
        label = item.get("displayName") or item.get("title") or item["name"]
        lines.append(f"- {label}（{item['name']}）：{description}"
                     f"（{flag}，{item['fileCount']} 个文件）")
    return "\n".join(lines)


def tool_skill_read(db, name, lib_path=""):
    """读一个技能的 SKILL.md 全文。"""
    _manifest, _runner, skill_store = _skills_module()
    markdown = skill_store.read_skill_md(lib_path, name)
    if not markdown:
        return f"找不到技能 {name}，或它没有 SKILL.md。"
    return markdown


def tool_skill_create(db, name, description="", files=None, enable=False,
                      lib_path="", meta=None, display_name=""):
    """创建一个新技能。

    ``meta`` 是展示元数据（场景 / 用法 / 输出 / 类型 / 封面）——
    它们只写数据库，不进技能目录，但技能面板会展示。

    ``display_name`` 是中文显示名。目录名（``name``）必须是英文的
    路径标识，中文名走这个字段 —— 界面上显示的就是它。
    """
    _manifest, _runner, skill_store = _skills_module()
    if isinstance(files, str):
        files = _parse_files_argument(files)
    normalized = _normalize_skill_meta(meta)
    if display_name:
        normalized = dict(normalized or {})
        normalized["display_name"] = str(display_name)
    result = skill_store.write_skill(
        lib_path, name, files or [], description=description or "",
        enabled=bool(enable), db=db, overwrite=False,
        source="ai", meta=normalized)
    from ..skills import prompt as skill_prompt
    skill_prompt.invalidate_cache()
    return ToolResult(
        model_text=f"✅ 已创建技能 {result['name']}（{result['fileCount']} 个文件）。"
                   + (f"显示名：{display_name}。" if display_name else "")
                   + ("已启用，脚本可以运行。" if enable
                      else "未启用 —— 用户在技能窗口启用后脚本才能运行。"),
        display={"title": "创建技能", "summary": result["name"]},
    )


def _normalize_skill_meta(raw):
    """把模型给的 ``meta`` 收拾成能存库的形状。

    只保留已知的键，且只把「键存在」当成「要改」—— 缺键不能把
    已有值抹掉。与 ``skills/routes.py:_read_meta`` 同语义。
    """
    if not isinstance(raw, dict):
        return None
    meta = {}
    for key in ("scenario", "usage", "output", "kind", "cover"):
        if key in raw and raw[key] is not None:
            meta[key] = str(raw[key])
    for key in ("display_name", "displayName"):
        if key in raw and raw[key] is not None:
            meta["display_name"] = str(raw[key])
            break
    return meta or None


def tool_skill_update(db, name, files=None, description=None,
                      lib_path="", display_name=None):
    """更新一个已存在的技能（只覆盖列出的文件）。

    ``display_name`` 传了就改中文显示名，传 ``None`` 表示不动它。
    """
    _manifest, _runner, skill_store = _skills_module()
    if isinstance(files, str):
        files = _parse_files_argument(files)
    result = skill_store.write_skill(
        lib_path, name, files or [], description=description,
        enabled=None, db=db, overwrite=True)
    if display_name is not None:
        skill_store.set_display_name(db, name, display_name)
    from ..skills import prompt as skill_prompt
    skill_prompt.invalidate_cache()
    return ToolResult(
        model_text=f"✅ 已更新技能 {result['name']}（{result['fileCount']} 个文件）。"
                   + (f"显示名：{display_name}。" if display_name is not None else ""),
        display={"title": "更新技能", "summary": result["name"]},
    )


def tool_skill_run(db, name, script, args="", lib_path=""):
    """运行一个已启用技能的脚本。"""
    _manifest, skill_runner, _store = _skills_module()
    result = skill_runner.run_skill(
        lib_path, name, script, args=args or "", db=db)
    output = result.get("stdout") or ""
    error = result.get("stderr") or ""
    if result.get("ok"):
        text = f"✅ 技能 {name} 的 {script} 执行成功。\n{output}"
    else:
        text = (f"⚠️ 技能 {name} 的 {script} 执行失败"
                f"（退出码 {result.get('exitCode')}）。\n{error}\n{output}")
    return ToolResult(
        model_text=text,
        display={
            "title": "运行技能",
            "summary": f"{name} → {script}",
        },
    )


def tool_skill_delete(db, name, lib_path=""):
    """删除一个技能。"""
    _manifest, _runner, skill_store = _skills_module()
    removed = skill_store.delete_skill(lib_path, name, db)
    from ..skills import prompt as skill_prompt
    skill_prompt.invalidate_cache()
    if not removed:
        return ToolResult(
            model_text=f"找不到技能 {name}。",
            display={"title": "删除技能", "summary": name},
        )
    return ToolResult(
        model_text=f"🗑️ 已删除技能 {name}。",
        display={"title": "删除技能", "summary": name},
    )


# ── 输入栏工具（操控 AI 输入栏）──────────────────────────────────────
#
# 这是**唯一**一个能触达浏览器的工具。
#
# 图库助手（右侧面板）和 AI 输入栏（底部）在同一个页面里，但它们之间
# 原本没有通道 —— 助手只能操作 SQLite，够不到输入栏的 DOM。所以模型
# 写完提示词也只能把文字留在对话气泡里。
#
# 这个工具补上那条通道：助手把提示词和参考图装成一条
# ``composer.prefill`` 指令，由前端（``ai-input-bar.js`` 的
# ``prefill()``）填进输入栏。
#
# 指令**不自动执行** —— 前端在助手消息里放一个「填入输入栏」按钮，
# 用户点了才填。这样助手不会把用户已经写好的提示词覆盖掉。


def tool_fill_composer(db, prompt, image_ids=None, append=False):
    """把提示词（可选参考图）填进 AI 输入栏。

    这是助手通往图库生成流程的入口：输入栏是通往生图队列的唯一
    通道，助手填好了，用户按下发送才会真正生成。

    ``image_ids`` 是图库里的图片 id 列表，会作为参考图附上。
    """
    prompt = str(prompt or "").strip()
    if not prompt:
        raise ValueError("提示词不能为空")

    # 参考图：把图库 id 解析成输入栏要的形状
    # （``kind: "id"`` + 缩略图 URL，缩略图只是芯片上的预览，
    #  真正发给模型的是原文件）。
    images = []
    missing = []
    raw_ids = image_ids or []
    if isinstance(raw_ids, (str, int)):
        raw_ids = [raw_ids]
    for item in raw_ids:
        try:
            image_id = int(item)
        except (TypeError, ValueError):
            continue
        image = db.get_image(image_id)
        if not image:
            missing.append(str(item))
            continue
        images.append({
            "kind": "id",
            "value": str(image_id),
            "url": f"/api/thumb/{image_id}?w=160",
            "name": image.get("filename") or "",
            "width": int(image.get("width") or 0),
            "height": int(image.get("height") or 0),
        })

    payload = {
        # The generation type is deliberately left out. The composer keeps
        # whatever mode the user picked -- the assistant is filling in a
        # prompt, not switching the user from 「Agent」 to 「图片」.
        "prompt": prompt,
        "images": images,
        # ``append`` 时不覆盖用户已写的内容，而是追加到光标处。
        "append": bool(append),
    }

    model_text = (
        "✅ 提示词已准备好"
        + (f"（附带 {len(images)} 张参考图）" if images else "")
        + "。对话里会出现「填入输入栏」按钮，用户点一下才会把内容填进"
          "输入栏，然后按下发送才会真正生成。"
    )
    if missing:
        model_text += f"（忽略了不存在的图片 id：{', '.join(missing)}）"

    return ToolResult(
        model_text=model_text,
        display={
            "title": "填入输入栏",
            "summary": (prompt[:40] + ("…" if len(prompt) > 40 else "")),
        },
        ui_action={
            "type": "composer.prefill",
            "payload": payload,
        },
    )


def _parse_files_argument(raw):
    """把模型给的 JSON 字符串解析成文件列表。

    模型有时会把 ``files`` 传成一个 JSON 字符串而不是数组 —— 这里
    兜住它，不至于整个调用失败。
    """
    import json
    try:
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        raise ValueError("files 必须是文件对象数组")
    if isinstance(parsed, dict):
        parsed = parsed.get("files")
    if not isinstance(parsed, list):
        raise ValueError("files 必须是文件对象数组")
    return parsed


# ── 提示词工具（工作区「提示词」面板）──────────────────────────────────
#
# 卡片上有三张图：两张参考图（ref1、ref2）和一张生成图（gen）。
#
# 槽位按**用户给了几张图**来分，而不是死板地「第几张就第几个槽位」：
#
#   1 张 → ref1                （只有参考图）
#   2 张 → ref1 + gen          （一张参考图 + 一张生成图）
#   3 张 → ref1 + ref2 + gen   （两张参考图 + 一张生成图）
#
# 为什么要按张数分：用户最常见的用法是「给我底图和结果图，存成卡片」——
# 两张图，第二张是结果（生成图）。死板按位置分的话，第二张会掉进
# ref2（参考图2），生成图的位置就空着 —— 卡片看起来像两张参考图，
# 跟用户的意思完全相反。
#
# 三张图时按顺序来（ref1、ref2、gen），因为那时候「参考图1、参考图2、
# 生成图」这个顺序是用户明说的，没有歧义。
_PROMPT_SLOTS = ("ref1", "ref2", "gen")


def _prompt_slots_for(count):
    """按图片张数决定每张图落到哪个槽位。

    返回一个列表，长度和 ``count`` 一样，每项是槽位名。

    * 1 张 → ``["ref1"]``
    * 2 张 → ``["ref1", "gen"]``
    * 3 张 → ``["ref1", "ref2", "gen"]``
    """
    if count <= 0:
        return []
    if count == 1:
        return ["ref1"]
    if count == 2:
        return ["ref1", "gen"]
    return list(_PROMPT_SLOTS[:count])


def _resolve_prompt_image(db, item, lib_path="", folder_id=None):
    """把模型给的一项图片解析成图库里的图片 id。

    返回 ``(image_id, owned)`` —— ``owned`` 表示这张图是**为这张卡
    导入的**（删卡片时可以一起删掉），而不是用户图库里本来就有的。

    每一项可以是：

    * 整数 / ``{"id": n}`` —— 图库里已有的图，直接用它的 id
      （``owned=False`` —— 那是用户的图）；
    * ``{"token": "..."}`` —— 本轮对话上传的附件。附件**不在图库里**，
      而卡片的三张图都指向 ``images`` 表里的行，所以这里把附件导入
      进图库（放进当前项目），再拿它的新 id（``owned=True``）；
    * ``{"path": "..."}`` —— 本地文件，同样导进图库。

    拿不到就返回 ``(None, False)``（调用方会把它算成「缺这张」）。
    """
    from . import uploads

    if item is None:
        return None, False

    if isinstance(item, bool):
        return None, False

    if isinstance(item, (int, float)):
        ident = int(item)
    elif isinstance(item, str):
        text = item.strip()
        if text.startswith("#"):
            text = text[1:]
        if not text:
            return None, False
        if text.isdigit():
            ident = int(text)
        else:
            # 不是数字 —— 当作上传附件的 token。
            return _import_prompt_file(
                db, uploads.resolve_upload(lib_path, text), folder_id)
    elif isinstance(item, dict):
        kind = item.get("kind")
        if item.get("id") is not None and kind != "upload":
            try:
                ident = int(item.get("id"))
            except (TypeError, ValueError):
                ident = None
            if ident is None:
                return None, False
            return (ident, False) if db.get_image(ident) else (None, False)
        path = item.get("path")
        if not path and item.get("token"):
            path = uploads.resolve_upload(lib_path, item.get("token"))
        return _import_prompt_file(db, path, folder_id)
    else:
        return None, False

    return (ident, False) if db.get_image(ident) else (None, False)


def _import_prompt_file(db, path, folder_id=None):
    """把一个本地文件导进图库，返回它的图片 id。

    返回 ``(image_id, owned=True)`` —— 这张图是为这张卡导入的。
    """
    if not path:
        return None, False
    try:
        return db.import_image(path, folder_id=folder_id, mode="managed"), True
    except Exception:
        return None, False


def _normalize_image_list(raw):
    """把模型给的图片列表收拾成「一个列表」。

    模型有时会把 ``image_ids`` 传成一个 JSON 字符串，或者传单个整数
    —— 两种都接住，不至于整次调用失败。
    """
    if raw is None:
        return []
    if isinstance(raw, (str, int, float)) and not isinstance(raw, bool):
        text = str(raw).strip()
        if text.startswith("["):
            import json
            try:
                parsed = json.loads(text)
            except (ValueError, TypeError):
                return [raw]
            return parsed if isinstance(parsed, list) else [parsed]
        return [raw]
    if isinstance(raw, list):
        return raw
    return [raw]


def _as_bool(value):
    """把模型给的「真」收拾成布尔值。"""
    if isinstance(value, str):
        return value.strip().lower() in ("1", "true", "yes", "on")
    return bool(value)


#: 建技能的写工具 —— 它们最容易被误用来存提示词卡片。
_SKILL_WRITE_TOOLS = {"skill_create", "skill_update"}


def _tool_is_available(name, available_tools):
    """某个工具本轮**真的**能用吗？

    ``available_tools`` 是本轮授权给模型的工具名集合。传 ``None``
    表示「不知道」 —— 那就按「能用」处理：守卫只在**确实**够不着
    ``prompt_create`` 时才改口，避免误伤正常对话。

    集合里可能装的是工具定义（带 ``function.name``），也可能是光秃秃
    的名字 —— 两种都认。
    """
    if available_tools is None:
        return True
    for item in available_tools:
        if isinstance(item, dict):
            function = item.get("function")
            if isinstance(function, dict) and function.get("name") == name:
                return True
            if item.get("name") == name:
                return True
        elif item == name:
            return True
    return False


def _has_frontmatter_with_body(content):
    """这段内容是不是「带正文的 frontmatter」？

    形如::

        ---
        name: image-replicate
        description: ...
        ---

        # 做什么
        ...

    判据是 frontmatter **后面还有正文**。
    """
    text = str(content or "").lstrip()
    if not text.startswith("---"):
        return False
    # 找到 frontmatter 的结束标记。
    parts = text.split("---", 2)
    if len(parts) < 3:
        return False
    # parts[1] 是 frontmatter 内容，parts[2] 是正文。
    return bool(parts[2].strip())


def _has_frontmatter(content):
    """这段内容有没有 frontmatter（不管后面有没有正文）。"""
    text = str(content or "").lstrip()
    if not text.startswith("---"):
        return False
    parts = text.split("---", 2)
    return len(parts) >= 3 and bool(parts[1].strip())


def _wants_a_prompt_card(arguments):
    """模型建技能时，它说的其实是「存一张提示词卡片」吗？

    判据是**它写的内容**：

    * 提示词卡片的正文是一段**给模型的提示词** —— 裸的一段话，
      没有 frontmatter，也没有文档结构；
    * 技能是一份带 frontmatter 的 SKILL.md（``---`` 包起来的元数据 +
      使用说明），还有小节标题、步骤列表。

    只有在**很确定**的时候才拦 —— 宁可漏判（模型自己选对），也不要
    误判（把用户真的要建的技能拦下来）。

    判据的**顺序**很重要
    --------------------
    先看**结构**，再看**用词**。

    早先的版本把「名字/描述里出现了『提示词』」放在最前面当快捷判据，
    结果踩了一个大坑：一份正经技能，只要在 ``description`` 里写了
    「产出是生图提示词」这种话，就被判成提示词卡片 —— 用户想建技能的
    心愿被静悄悄地改成了另一件事，而技能**一个字节都没落盘**。

    所以现在：**先看结构，再看用词。**

    * 有 frontmatter **且有正文** → 正经技能，一律不拦；
    * 有 frontmatter 但**只有头没正文** → 形状定了（它写的是
      SKILL.md），但内容是空的；这时候才轮到用词说话：名字/描述里
      明说「提示词卡片」才是卡片，否则按技能算；
    * 没有 frontmatter、但有文档结构（小节标题 / 步骤列表）→ 正经
      技能，不拦；
    * 没有 frontmatter、没有文档结构 → 那确实只是一段裸文字，是卡片。
    """
    if not isinstance(arguments, dict):
        return False

    files = arguments.get("files")
    if not isinstance(files, list):
        return False

    text = ""
    has_skill_frontmatter = False
    for item in files:
        if not isinstance(item, dict):
            continue
        content = str(item.get("content") or "")
        text += content + "\n"
        is_skill_md = str(item.get("path") or "").endswith("SKILL.md")
        if not is_skill_md:
            continue
        # frontmatter **带正文**的才是正经技能 —— 哪怕正文里写了
        # 「提示词」。技能本来就常是「教模型怎么写提示词」的，这是它的
        # 正当用途。
        if _has_frontmatter_with_body(content):
            return False
        # 只有 frontmatter、没有正文的 —— 是个空壳，说明不了什么，
        # 记下来，等下用名字和描述来判。
        if _has_frontmatter(content):
            has_skill_frontmatter = True

    if not text.strip():
        return False
    # 太长的不像提示词 —— 那是一份文档。
    if len(text) > 4000:
        return False

    # 整体就是 frontmatter —— 同上，带正文是技能，空壳看用词。
    stripped = text.lstrip()
    if stripped.startswith("---"):
        if _has_frontmatter_with_body(stripped):
            return False
        if _has_frontmatter(stripped):
            has_skill_frontmatter = True

    # 有文档结构（小节标题、列表）的像**技能说明**，不像一段提示词。
    if _looks_like_a_document(text):
        return False

    # 到这儿：既没有文档结构，也没有 frontmatter+正文。剩下的确实只是
    # 一段裸文字 —— 名字/描述里的用词这时才有发言权。
    blob = " ".join(str(arguments.get(key) or "") for key in
                    ("name", "description", "display_name", "title"))
    says_prompt = any(word in blob for word in
                       ("提示词", "预设", "卡片", "prompt card"))

    if has_skill_frontmatter:
        # 有 frontmatter 的空壳 SKILL.md —— 形状是技能。名字/描述里
        # 明说「提示词卡片」才算卡片，否则按技能放行。
        return says_prompt

    # 一段没有 frontmatter、没有文档结构的裸文字 —— 那是提示词。
    return True


def _looks_like_a_document(text):
    """这段文字像不像一份**文档**（技能说明）而不像一段提示词。

    技能说明有标题、有步骤、有要点 —— 提示词没有。
    """
    lines = [line.strip() for line in text.splitlines()]
    for line in lines:
        if not line:
            continue
        # Markdown 小节标题 —— 「# 使用说明」
        if line.startswith("#"):
            return True
        # 无序列表 —— 「- 第一步」
        if line.startswith(("- ", "* ", "• ")):
            return True
        # 有序列表 —— 「1. 第一步」
        if len(line) > 2 and line[0].isdigit() and line[1] in ".、)" and line[2] == " ":
            return True
    return False


def tool_prompt_create(db, content, title="", image_ids=None, category="image",
                       use_attached=False, attached_images=None, lib_path="",
                       folder_id=None):
    """在工作区的「提示词」面板里新建一张卡片。

    ``image_ids`` 是**有顺序**的，槽位按**张数**分：

    * 1 张 → 参考图1（ref1）
    * 2 张 → 参考图1（ref1）+ 生成图（gen）
    * 3 张 → 参考图1（ref1）+ 参考图2（ref2）+ 生成图（gen）

    两张图时第二张是生成图 —— 用户最常见的用法就是「给我底图和结果图」，
    结果图该占大图的位置。死板按「第 2 张 = ref2」分的话，生成图的位置
    会空着，卡片看起来像两张参考图，跟用户的意思正相反。

    三张图时按顺序来 —— 那时候「参考图1、参考图2、生成图」是用户明说的，
    没有歧义。

    每一项可以是图库 id、``{"id": n}``、``{"token": ...}``（本轮上传的
    附件）或 ``{"path": ...}``（本地文件）。上传的附件会**导入进图库**
    再挂到卡片上 —— 卡片配图必须住在图库里。

    ``use_attached=True`` 时不读 ``image_ids``，直接用本轮消息附上的
    图，按顺序摆进去（用户附三张图说「按参考图1、2、生成图存成卡片」
    时最省事）。

    卡片默认加入收藏 —— 工作区「提示词」面板显示的就是收藏。
    """
    text = str(content or "").strip()
    if not text:
        raise ValueError("提示词内容不能为空")

    items = _normalize_image_list(image_ids)
    if _as_bool(use_attached) and attached_images:
        items = list(attached_images)
    if len(items) > len(_PROMPT_SLOTS):
        raise ValueError("卡片最多放三张图（参考图1、参考图2、生成图）")

    image_ids = []
    owned_images = []
    missing = []
    for item in items:
        image_id, owned = _resolve_prompt_image(db, item, lib_path=lib_path,
                                                folder_id=folder_id)
        if image_id:
            image_ids.append(image_id)
            if owned:
                owned_images.append(image_id)
        else:
            missing.append(str(item))

    # 槽位按**实际拿到的图数**分 —— 中间有图读不到时，剩下的图要往前挪，
    # 不能在中间留个空槽。
    slot_names = _prompt_slots_for(len(image_ids))
    slot_image_ids = {}
    for slot_name, image_id in zip(slot_names, image_ids):
        slot_image_ids[slot_name] = image_id

    # 落库走提示词库自己的那一层 —— 与前端编辑器写的是同一条路径，
    # 所以卡片在面板里的排版、封面逻辑完全一致。
    from ..prompts import store as prompt_store

    # 卡片总该有个名字。没有名字的话，它和「历史提示词」长得一模一样，
    # 而历史提示词的身份是**文案本身** —— 再建一次同样的文案就会
    # 覆盖掉它。所以这里拿文案的第一行当默认名字。
    name = str(title or "").strip()
    if not name:
        name = text.splitlines()[0].strip()[:30]

    record = prompt_store.add_prompt(
        db,
        text,
        category or prompt_store.DEFAULT_CATEGORY,
        True,   # favorite —— 工作区面板显示的就是收藏
        False,  # pinned
        name,
        None,   # cover —— 卡片用的是那三张原图
        slot_image_ids.get("ref1"),
        slot_image_ids.get("ref2"),
        slot_image_ids.get("gen"),
        # 只有**为这张卡导入**的图才算这张卡的。用户项目里本来就
        # 有的图只是被引用 —— 删卡片时不该把它从用户的图库里带走。
        owned_images,
    )
    if not record:
        raise ValueError("提示词内容不能为空")

    # 回给模型的是**实际落位**的结果 —— 模型得知道哪张图去了哪。
    slots = []
    for slot in _PROMPT_SLOTS:
        image_id = slot_image_ids.get(slot)
        if image_id:
            slots.append(f"{slot}=#{image_id}")

    model_text = "✅ 已新建提示词卡片"
    if record.get("title"):
        model_text += f"「{record['title']}」"
    if slots:
        model_text += "，配图 " + "、".join(slots)
    model_text += "。卡片已出现在工作区「提示词」面板里。"
    if missing:
        model_text += f"（忽略了读不到的图片：{'、'.join(missing)}）"

    return ToolResult(
        model_text=model_text,
        display={
            "title": "新建提示词卡片",
            "summary": (record.get("title") or text[:40]),
        },
        # 前端拿这条指令把卡片并进自己的提示词缓存 —— 否则面板看不到
        # 服务端刚建的那张。
        ui_action={
            "type": "prompts.upsert",
            "payload": {"prompt": record},
        },
    )


# ── 批量生图画布 ───────────────────────────────────────────────────────


def tool_extract_amazon_images(db, url, folder_id=None, mode="main",
                            lib_path="", scope_folder_id=None):
    """从亚马逊链接提取主图或 A+ 图，导进图库。

    ``mode`` 是提取方式：``main``（主图）或 ``aplus``（A+ 版式图）。
    **没有「全部提取」** —— 全部抓回来会把用不上的缩略图也塞进图池，
    裂变时每张都变成一个候选版式，反而更乱。

    抓不到时**不报错** —— 返回一条带说明的失败结果，模型据此告诉
    用户「改用手动上传」，而不是让整轮失败。

    ``scope_folder_id`` 是助手面板上的「当前项目」—— 模型没指定
    ``folder_id`` 时，图落进那个项目而不是散在「所有图片」里。
    """
    try:
        asin = amazon_extract.extract_asin(url)
        html = amazon_extract.fetch_product_page(
            url,
            scrape_api_url=db.get_setting("amazon_scrape_api_url", "") or "",
            scrape_api_key=db.get_setting("amazon_scrape_api_key", "") or "")
        all_images = amazon_extract.parse_product_html(html, asin)
        if not all_images:
            raise amazon_extract.ExtractError(
                "这个页面里没有找到商品图（可能不是商品详情页）",
                reason="not_found")
        images = batch_extract.select_images(all_images, mode or "main")
        images = batch_extract._number_codes(images, all_images)
        images = batch_extract._group_aplus(images)
        # 目标项目 —— 用户指定了用用户的，没指定就用助手面板上的
        # 「当前项目」（由 ``run_tool`` 通过 ``scope_folder_id`` 兜底）。
        #
        # **不再自动建「Amazon · ASIN」文件夹** —— 用户要的是图进他
        # 选中的那个项目，不是每次提取都多一个文件夹。
        target_folder = folder_id
        if target_folder is None:
            target_folder = scope_folder_id
        result = amazon_extract.import_into_library(
            db, asin, images, target_folder, create_folder=False)
    except amazon_extract.ExtractError as exc:
        hint = ""
        if exc.reason == "blocked":
            hint = ("亚马逊拦截了这次访问。可以让用户手动把参考图拖进"
                    "批量画布，或在设置里配置第三方抓取服务。")
        return results.error_result(
            "%s%s" % (exc, hint),
            display={"title": "提取亚马逊商品图", "summary": str(exc)})
    except batch_extract.ExtractJobError as exc:
        return results.error_result(
            str(exc),
            display={"title": "提取亚马逊商品图", "summary": str(exc)})

    assets = []
    for item in result["images"]:
        asset = results.make_library_asset(
            db, item["id"], role=results.events.ROLE_FINAL,
            meta={"code": item["code"], "category": item["category"],
                  "label": item["label"]})
        if asset:
            assets.append(asset)

    mode_label = "A+ 版式图" if (mode or "main") == "aplus" else "主图"

    # 图落在哪儿 —— 说清楚，模型才知道该怎么告诉用户。
    if result.get("folderId"):
        folder_name = ""
        try:
            names = dict(db.list_folders())
            folder_name = names.get(result["folderId"], "")
        except Exception:
            folder_name = ""
        where = ("项目「%s」" % folder_name) if folder_name else "选中的项目"
    else:
        where = "未分类（所有图片）"

    return ToolResult(
        model_text=(
            "已从亚马逊链接提取出 %d 张%s，"
            "并导入到图库的%s。"
            % (len(result["images"]), mode_label, where)),
        display={
            "title": "提取亚马逊商品图",
            "summary": "%d 张%s" % (len(result["images"]), mode_label),
        },
        assets=assets,
        ui_action={
            "type": "batch.refs.receive",
            "payload": {"asin": asin,
                        "folderId": result["folderId"],
                        "images": result["images"]},
        })


def tool_plan_batch_prompts(db, main_image_id, requirement="", count=4,
                            ref_image_ids=None, lib_path=""):
    """给批量生图画布裂变多组提示词。

    ``main_image_id`` 是图库里的图 id；``ref_image_ids`` 是参考图 id 列表。
    """
    try:
        main_id = int(main_image_id)
    except (TypeError, ValueError):
        raise ValueError("main_image_id 必须是整数")
    main_image = db.get_image(main_id)
    if not main_image:
        raise ValueError(f"找不到 #{main_id} 这张主图")

    refs = []
    raw_ids = ref_image_ids or []
    if isinstance(raw_ids, (str, int)):
        raw_ids = [raw_ids]
    for raw in raw_ids:
        try:
            image_id = int(raw)
        except (TypeError, ValueError):
            continue
        row = db.get_image(image_id)
        if not row:
            continue
        refs.append({
            "id": image_id,
            "code": "#%d" % image_id,
            "category": "参考图",
            "label": row.get("filename") or "",
            "filename": row.get("filename") or "",
            "width": int(row.get("width") or 0),
            "height": int(row.get("height") or 0),
        })

    plans = batch_prompts.plan_prompts(
        db, main_image=main_image, ref_images=refs,
        requirement=requirement, count=count)

    if not plans:
        return results.error_result(
            "没能裂变出提示词（模型可能没有返回可解析的 JSON）。"
            "请让用户直接在批量画布里手动填写提示词。",
            display={"title": "裂变生图提示词", "summary": "裂变失败"})

    cards = []
    # 参考图**轮着分**给卡片 —— 池子里的图常常比卡片少（一张主图 +
    # 一张参考图，却要裂变出六张卡）。按序号取的话，后面的卡
    # ``refImageId`` 全是 ``None``，界面上「图2」那一格是空的，
    # 用户看着像没绑上参考图。轮着分，每张卡都绑上了。
    assigned_refs = batch_canvas.assign_ref_image_ids(
        [ref["id"] for ref in refs], len(plans))
    for index, plan in enumerate(plans):
        cards.append({
            "refImageId": assigned_refs[index],
            "title": (plan.get("layout") or plan.get("refCode")
                      or ("卡片 %d" % (index + 1))),
            "prompt": plan["prompt"],
        })

    return ToolResult(
        model_text=(
            "已裂变出 %d 组不同场景的生图提示词，每组对应一张参考图。"
            "用户可以在批量画布里逐条微调后批量生成。" % len(cards)),
        display={
            "title": "裂变生图提示词",
            "summary": "%d 组提示词" % len(cards),
        },
        ui_action={
            "type": "batch.cards.fill",
            "payload": {
                "mainImageId": main_id,
                "cards": cards,
            },
        })


def tool_split_prompts(db, prompts, count=4, main_image_id=None,
                        ref_image_ids=None, title_prefix=""):
    """把助手写的提示词**裂变成 N 组卡片**，填进批量画布。

    这是「助手 → 画布」那半条链路的后半段：

        画布「一键引用」→ 图库助手（主图 + 参考图钉在输入框上）
        → 用户描述需求 / 选技能 → 助手产出提示词
        → **这个工具** → 提示词变成卡片 → 落进批量画布

    跟 ``plan_batch_prompts`` 的区别：那个工具**自己**调模型去裂变，
    这个工具把**助手刚写出来的**提示词拆开 —— 助手已经看过图了、
    已经想清楚了，只是需要把结果切成卡片。

    ``prompts`` 可以是：
      * 一个字符串 —— 按空行 / 编号切分成多段；
      * 一个数组 —— 每个元素一段。

    每段变成一张卡片。返回 ``batch.cards.fill`` 指令，前端点一下才
    真的填进画布（不自动填 —— 用户得先看看）。
    """
    # 先把输入统一成「一段一段的提示词」。
    segments = _split_prompt_segments(prompts)
    if not segments:
        return results.error_result(
            "没有可裂变的提示词 —— 请先写好提示词再调用这个工具。",
            display={"title": "裂变成卡片", "summary": "没有提示词"})

    target = max(1, min(int(count or len(segments)), 12))

    # 主图与参考图 —— 有就带上（画布要靠它们把「[图N]」对上号）。
    main_id = None
    if main_image_id is not None:
        try:
            main_id = int(main_image_id)
        except (TypeError, ValueError):
            main_id = None
        if main_id is not None and not db.get_image(main_id):
            main_id = None

    ref_ids = []
    raw_ids = ref_image_ids or []
    if isinstance(raw_ids, (str, int)):
        raw_ids = [raw_ids]
    for raw in raw_ids:
        try:
            image_id = int(raw)
        except (TypeError, ValueError):
            continue
        if not db.get_image(image_id):
            continue
        ref_ids.append(image_id)

    cards = []
    # 参考图**轮着分**给卡片 —— 池子里的图常常比卡片少（一张主图 +
    # 一张参考图，却要裂变出六张卡）。按序号取的话，后面的卡
    # ``refImageId`` 全是 ``None``，界面上「图2」那一格是空的，
    # 用户看着像没绑上参考图。轮着分，每张卡都绑上了。
    segments = segments[:target]
    assigned_refs = batch_canvas.assign_ref_image_ids(ref_ids, len(segments))
    for index, prompt in enumerate(segments):
        cards.append({
            "refImageId": assigned_refs[index],
            "title": _card_title(title_prefix, index, prompt),
            "prompt": prompt,
        })

    return ToolResult(
        model_text=(
            "已把提示词裂变成 %d 组卡片。用户在批量画布里逐条微调后"
            "可以批量生成。" % len(cards)),
        display={
            "title": "裂变成卡片",
            "summary": "%d 组提示词" % len(cards),
        },
        ui_action={
            "type": "batch.cards.fill",
            "payload": {
                "mainImageId": main_id,
                "cards": cards,
                # 按钮上写什么。助手自己写的提示词被切成卡片 —— 这个
                # 动作在用户眼里就叫「裂变成卡片」，比「一键分发」贴切。
                "buttonLabel": "裂变成卡片并填入批量画布",
            },
        })


def _split_prompt_segments(prompts):
    """把输入拆成一段一段的提示词。

    规则在 ``magpie/prompt_split.py`` 里 —— **只有那一处**。

    为什么放在外面：同一件事有两个入口 —— 助手用「裂变成卡片」
    把提示词切了（``split_prompts``），用户也能在批量画布的提示词
    框里粘一段自己切（``/cards/fissure``）。各写一份规则，迟早
    漂移 —— 助手能切开的那几种形状，画布上切不开，用户会觉得
    「同样的东西两边表现不一样」。

    所以两边都调同一个拆分器。
    """
    return prompt_split.split_segments(prompts)


def _card_title(prefix, index, prompt):
    """给一张卡片起个名字。

    优先用用户给的前缀；没有就用提示词的第一行（截短）—— 标题是给
    用户在画布上认卡片用的，第一行最能说明这组提示词在干嘛。
    """
    base = (prefix or "").strip()
    if not base:
        first = prompt.strip().splitlines()[0] if prompt.strip() else ""
        base = first[:24]
    if not base:
        base = "卡片 %d" % (index + 1)
    if prefix:
        # 有前缀的话，每张卡片带序号，用户一眼能分清。
        return "%s %d" % (base, index + 1)
    return base


# ── Schema 定义 ────────────────────────────────────────────────────────

# 支持「检索范围」的工具：助手面板切到「当前项目」时，检索会被限制在
# 这个项目里。全局范围下这个集合不参与，传进去也没意义。
#
# ``extract_amazon_images`` 也在里面，但用法不同 —— 它不「检索」，
# 它决定**提取出来的图落进哪个项目**：模型没指定 ``folder_id``
# 时，图落进助手面板上的「当前项目」，而不是散在「所有图片」里。
SCOPE_AWARE_TOOLS = {
    "image_search", "image_find_by_color", "extract_amazon_images",
}

# 「当前项目」是**硬边界**，不只是检索默认值：这些工具会按图片 id
# 读写 / 删除图库内容，必须先确认目标确实落在 scope_folder_id 里，
# 防止模型把别的项目的图改掉或删掉。
SCOPE_ENFORCED_TOOLS = {
    "image_info", "image_tag", "image_untag", "image_rate", "image_note",
    "image_rename", "image_move", "image_delete", "image_blur",
}

# 技能工具：它们需要知道图库目录（技能住在 ``<lib>/skills/``），所以
# ``run_tool`` 会把 ``lib_path`` 塞给它们。
SKILL_TOOLS = {
    "skill_list", "skill_read", "skill_create",
    "skill_update", "skill_run", "skill_delete",
}

# 提示词工具：它要拿到图库目录（上传的附件要从 ``<lib>/chat-uploads/``
# 里读出来）和本轮附上的图（「按顺序存成卡片」时用）。
PROMPT_TOOLS = {"prompt_create"}

# ── 重复检索拦截 ───────────────────────────────────────────────────────
#
# 用户从图库引用一张图，这张图**已经**作为多模态内容随消息发给了模型。
# 模型再拿它的 id / 文件名去 image_search 里搜一遍，是纯粹的浪费 ——
# 而且很可能搜到另一张同名图，然后对着错误的图作答。
#
# 提示词里已经写死了「别搜」，但提示词是**建议**，模型偶尔不听。
# 所以这里加一道服务端拦截：只拦「搜的就是本轮附上那张图」，
# 其它检索（找相似图、找其它标签）照常放行。
#
# 拦下来时**不报错** —— 而是回一句「这张图就在消息里，直接看」，
# 让模型立刻改口干活，而不是以为工具坏了。

def _normalize_probe(value):
    """把 id / 文件名 / 关键词归一化成可比较的探针。

    ``#69`` / ``69`` / ``magpie-task-jmr6g37h.jpg`` 都要能匹配上。
    """
    text = str(value or "").strip().lower()
    if not text:
        return ""
    # 去掉开头的 #（用户/模型常写 ``#69``）。
    if text.startswith("#"):
        text = text[1:]
    return text


def _attached_probes(images):
    """本轮附上的图对应的检索探针集合。

    返回 ``(id 集合, 文件名集合)``。文件名去掉扩展名 —— 模型搜的
    关键词往往就是不带后缀的名字。
    """
    ids = set()
    names = set()
    for image in images or []:
        if not isinstance(image, dict):
            continue
        if image.get("kind") != "library":
            continue
        ident = image.get("id")
        if ident is not None:
            ids.add(_normalize_probe(ident))
        name = (image.get("name") or "").strip().lower()
        if name:
            names.add(name)
            stem = name.rsplit(".", 1)[0]
            if stem and stem != name:
                names.add(stem)
    return ids, names


def _search_targets_attached_image(arguments, images):
    """这次 ``image_search`` 是不是在找本轮附上的那张图。

    判据（任意一条命中就算）：
    * keyword 里的 token 与附图的 id 或文件名对上；
    * ``folder_id`` + 无其它条件 —— 那是一次「把库列出来」式的
      兜底检索，通常正是模型想「看看有没有这张图」的写法。

    刻意**不**拦的情况：keyword 与附图完全无关（用户真的要找别的图），
    或者带上了 tag / color / rating_min 之类的结构化筛选（那是明确的
    条件检索，不是「找这张图」）。
    """
    if not images:
        return False
    arguments = arguments or {}
    keyword = (arguments.get("keyword") or "").strip().lower()
    if not keyword:
        return False

    ids, names = _attached_probes(images)
    if not ids and not names:
        return False

    # 把关键词拆成 token（空格、逗号、斜杠分隔）。
    tokens = [token for token in keyword.replace(",", " ")
              .replace("/", " ").split() if token]
    if not tokens:
        return False

    for token in tokens:
        probe = _normalize_probe(token)
        if not probe:
            continue
        if probe in ids:
            return True
        if probe in names:
            return True
        # 文件名的一部分也算（模型常只记得文件名的前几个字）。
        for name in names:
            if len(probe) >= 3 and (probe in name or name in probe):
                return True
    return False


def _duplicate_search_result(images):
    """给模型的一句回话：这张图已经在消息里。"""
    labels = []
    for image in images or []:
        if not isinstance(image, dict) or image.get("kind") != "library":
            continue
        ident = image.get("id")
        name = image.get("name")
        label = f"#{ident}" if ident is not None else ""
        if name:
            label = f"{label}（{name}）" if label else str(name)
        if label:
            labels.append(label)
    listed = "、".join(labels) if labels else "本轮附上的那张图"
    return (
        "这张图不需要检索 —— 它已经作为图片附在用户消息里了，"
        f"你直接看图就能作答（{listed}）。\n"
        "不要再搜索同一张图。请直接基于你看到的图片内容回答；"
        "如果用户问的是这张图的元数据（尺寸、标签、评分、所在文件夹），"
        "用 image_info 查它的记录即可。"
    )


def _tool(function_name, description, properties, required=None):
    """构造一个 OpenAI 形状的工具定义。"""
    return {
        "type": "function",
        "function": {
            "name": function_name,
            "description": description,
            "parameters": {
                "type": "object",
                "properties": properties,
                "required": required or [],
            },
        },
    }


TOOL_DEFINITIONS = [
    _tool(
        "image_search",
        "Search the Magpie image library. keyword does a full-text search "
        "(filename, note, generation prompt, tag); tag / tags / rating_min / "
        "color / folder_id are structured filters. keyword and the filters "
        "can be combined. Returns a list of images with their id, filename, "
        "size, rating, dominant color, TAGS and a thumbnail URL — the tags "
        "are included so you do not need a separate image_info call per row.",
        {
            "keyword": {
                "type": "string",
                "description": "Full-text keyword matched against filename, note, generation prompt and tags.",
            },
            "tag": {
                "type": "string",
                "description": "Exact tag name to filter by.",
            },
            "tags": {
                "type": "array",
                "description": "Several tag names — the image must carry ALL of them.",
                "items": {"type": "string"},
            },
            "rating_min": {
                "type": "integer",
                "description": "Minimum star rating (0-5).",
            },
            "color": {
                "type": "string",
                "description": "Dominant color filter. Either a color name "
                               "(red, blue, green, cyan, purple, orange, yellow, "
                               "pink, brown, white, black, gray) or a #rrggbb value.",
            },
            "folder_id": {
                "type": "integer",
                "description": "Restrict the search to one folder.",
            },
            "limit": {
                "type": "integer",
                "description": "Maximum number of results (1-100, default 20).",
                "default": 20,
            },
        },
    ),
    _tool(
        "image_info",
        "Get full details of one library image: dimensions, format, rating, "
        "tags, note, dominant color, folder and file path.",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
        },
        ["image_id"],
    ),
    _tool(
        "image_stats",
        "Get overall statistics of the library: total images, tags, folders, "
        "format distribution and rating distribution.",
        {},
    ),
    _tool(
        "image_list_tags",
        "List every tag in the library together with the number of images "
        "carrying it, ordered from most to least used.",
        {},
    ),
    _tool(
        "image_search_tags",
        "Find tags by name — a prefix / substring match, ordered by how many "
        "images carry the tag. Use this when you half-remember a tag name: "
        "it beats pulling the whole tag list and scanning it. Call it with "
        "no argument to list every tag.",
        {
            "query": {
                "type": "string",
                "description": "Part of a tag name to look for. Omit to list all tags.",
            },
            "limit": {
                "type": "integer",
                "description": "Maximum number of tags (1-200, default 30).",
                "default": 30,
            },
        },
    ),
    _tool(
        "image_list_folders",
        "List every folder in the library together with its image count.",
        {},
    ),
    _tool(
        "image_find_by_color",
        "Find images whose dominant color is close to the given color.",
        {
            "color": {
                "type": "string",
                "description": "Color name or #rrggbb value to match against.",
            },
            "limit": {
                "type": "integer",
                "description": "Maximum number of results (1-100, default 20).",
                "default": 20,
            },
        },
        ["color"],
    ),
    # ── 写工具（图库操控）─────────────────────────────────────────
    _tool(
        "image_tag",
        "Add one or more tags to a library image. Tags are comma separated.",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
            "tags": {
                "type": "string",
                "description": "Comma separated tag names, e.g. 'blue,logo'.",
            },
        },
        ["image_id", "tags"],
    ),
    _tool(
        "image_untag",
        "Remove one or more tags from a library image.",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
            "tags": {
                "type": "string",
                "description": "Comma separated tag names to remove.",
            },
        },
        ["image_id", "tags"],
    ),
    _tool(
        "image_rate",
        "Set the star rating (0-5) of a library image.",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
            "rating": {
                "type": "integer",
                "description": "Star rating from 0 to 5.",
            },
        },
        ["image_id", "rating"],
    ),
    _tool(
        "image_note",
        "Set the free-text note of a library image.",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
            "note": {
                "type": "string",
                "description": "The note text to store on the image.",
            },
        },
        ["image_id", "note"],
    ),
    _tool(
        "image_rename",
        "Rename a library image. The file on disk is not touched.",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
            "filename": {
                "type": "string",
                "description": "The new display filename.",
            },
        },
        ["image_id", "filename"],
    ),
    _tool(
        "image_move",
        "Move a library image into a folder. Use null to move it out "
        "(unfiled).",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
            "folder_id": {
                "type": "integer",
                "description": "Target folder id, or null for unfiled.",
            },
        },
        ["image_id", "folder_id"],
    ),
    _tool(
        "image_delete",
        "Delete a library image. Destructive — only use after the user "
        "explicitly confirms.",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
            "delete_file": {
                "type": "boolean",
                "description": "Also delete the file on disk (default false).",
                "default": False,
            },
        },
        ["image_id"],
    ),
    _tool(
        "image_import",
        "Import a local file into the image library.",
        {
            "path": {
                "type": "string",
                "description": "Absolute path of the local file to import.",
            },
            "mode": {
                "type": "string",
                "description": "'managed' copies the file into the library, "
                               "'reference' tracks it in place.",
                "enum": ["managed", "reference"],
                "default": "managed",
            },
            "folder_id": {
                "type": "integer",
                "description": "Optional target folder id.",
            },
        },
        ["path"],
    ),
    _tool(
        "image_blur",
        "Apply a Gaussian blur to a library image and save the result as a "
        "NEW image. The original is never modified. Use this when the user "
        "asks to blur / obscure / hide the subject of a picture. "
        "To blur ONLY the subject and keep the background sharp, pass "
        "'region' with the subject's bounding box (x / y / width / height "
        "in pixels, or percentages like \"30%\"). Omit 'region' to blur the "
        "whole picture.",
        {
            "image_id": {
                "type": "integer",
                "description": "The image id returned by image_search.",
            },
            "strength": {
                "type": "integer",
                "description": "Blur strength from 1 to 100. The radius "
                               "scales with the image's long edge, so 60 "
                               "looks the same on a thumbnail and a 4K "
                               "photo. Default 60.",
                "default": 60,
            },
            "region": {
                "type": "object",
                "description": "Optional region to blur. Everything "
                               "outside it stays sharp. Give the subject's "
                               "bounding box.",
                "properties": {
                    "x": {"type": "number", "description": "Left edge in pixels, or a percentage string like \"20%\"."},
                    "y": {"type": "number", "description": "Top edge in pixels, or a percentage string like \"20%\"."},
                    "width": {"type": "number", "description": "Region width in pixels, or a percentage string."},
                    "height": {"type": "number", "description": "Region height in pixels, or a percentage string."},
                },
            },
            "feather": {
                "type": "integer",
                "description": "Edge feather of the blurred region in "
                               "pixels. Omit for an automatic value — a "
                               "hard edge looks like a pasted overlay.",
            },
            "folder_id": {
                "type": "integer",
                "description": "Folder for the result. Defaults to the "
                               "original image's folder.",
            },
            "tag": {
                "type": "string",
                "description": "Optional tag for the result, e.g. 'blurred'.",
            },
        },
        ["image_id"],
    ),
    _tool(
        "folder_create",
        "Create a new folder in the library.",
        {
            "name": {
                "type": "string",
                "description": "The folder name.",
            },
            "parent_id": {
                "type": "integer",
                "description": "Optional parent folder id for nesting.",
            },
        },
        ["name"],
    ),
    _tool(
        "folder_rename",
        "Rename an existing folder.",
        {
            "folder_id": {
                "type": "integer",
                "description": "The folder id.",
            },
            "name": {
                "type": "string",
                "description": "The new folder name.",
            },
        },
        ["folder_id", "name"],
    ),
    _tool(
        "folder_merge",
        "Merge one folder into another. Use null as target to move its "
        "images out to unfiled.",
        {
            "source_id": {
                "type": "integer",
                "description": "The folder to merge away.",
            },
            "target_id": {
                "type": "integer",
                "description": "The folder to merge into, or null for unfiled.",
            },
        },
        ["source_id", "target_id"],
    ),
    _tool(
        "folder_delete",
        "Delete a folder. Destructive — only use after the user explicitly "
        "confirms.",
        {
            "folder_id": {
                "type": "integer",
                "description": "The folder id.",
            },
            "delete_images": {
                "type": "boolean",
                "description": "Also delete the images inside (default false).",
                "default": False,
            },
            "delete_files": {
                "type": "boolean",
                "description": "Also delete the files on disk (default false).",
                "default": False,
            },
        },
        ["folder_id"],
    ),
    # ── 技能工具 ──────────────────────────────────────────────
    _tool(
        "skill_list",
        "List the Magpie skills. A skill is a folder with a SKILL.md and "
        "optional scripts. Returns each skill's name, description and "
        "whether it is enabled. Only skills that ship executable scripts "
        "need to be enabled — a prompt-only skill runs its instructions "
        "either way.",
        {},
    ),
    _tool(
        "skill_read",
        "Read the full SKILL.md of one skill — the usage instructions the "
        "model needs before it can use the skill.",
        {
            "name": {
                "type": "string",
                "description": "The skill name (the folder name).",
            },
        },
        ["name"],
    ),
    _tool(
        "skill_create",
        "Create a new skill. A skill is a folder named after the skill, "
        "containing a SKILL.md (usage instructions with a frontmatter "
        "description) plus optional script files. The files must include "
        "SKILL.md. If the skill ships executable scripts, they are NOT "
        "runnable until the user enables the skill, so creating it is safe. "
        "A skill is a REUSABLE WORKFLOW, not a saved prompt. If the user "
        "wants to keep a prompt (and some pictures) in the 「提示词预设库」 "
        "panel, use prompt_create instead — that is a different thing "
        "entirely.",
        {
            "name": {
                "type": "string",
                "description": "Skill name: letters, digits, underscore and "
                               "hyphen, max 64 characters.",
            },
            "description": {
                "type": "string",
                "description": "One-line summary of what the skill does. "
                               "The model uses it to decide when to use "
                               "the skill.",
            },
            "files": {
                "type": "array",
                "description": "The skill's files. Must include SKILL.md.",
                "items": {
                    "type": "object",
                    "properties": {
                        "path": {
                            "type": "string",
                            "description": "Relative path inside the skill "
                                           "folder, e.g. 'SKILL.md' or "
                                           "'scripts/run.py'.",
                        },
                        "content": {
                            "type": "string",
                            "description": "The file's text content.",
                        },
                    },
                    "required": ["path", "content"],
                },
            },
            "enable": {
                "type": "boolean",
                "description": "Enable the skill immediately (default false). "
                               "Only skills that ship executable scripts "
                               "need this — a prompt-only skill works "
                               "either way.",
                "default": False,
            },
            "display_name": {
                "type": "string",
                "description": "Chinese display name shown in the UI. The "
                               "folder name stays English (it is a path), "
                               "so put the Chinese name here. Optional but "
                               "recommended — the user reads this name.",
            },
            "meta": {
                "type": "object",
                "description": "Display metadata stored in the database "
                               "(not in SKILL.md). Optional.",
                "properties": {
                    "scenario": {"type": "string",
                                 "description": "When the skill is used."},
                    "usage": {"type": "string",
                              "description": "What the user has to supply."},
                    "output": {"type": "string",
                               "description": "What the skill produces."},
                    "kind": {"type": "string",
                             "description": "The kind of content: 通用 / 图片 / "
                                            "视频 / 音频 / 文本."},
                },
            },
        },
        ["name", "files"],
    ),
    _tool(
        "skill_update",
        "Update an existing skill. Only the files listed in 'files' are "
        "replaced; other files in the skill folder are left alone.",
        {
            "name": {
                "type": "string",
                "description": "The skill to update.",
            },
            "description": {
                "type": "string",
                "description": "Optional new one-line summary.",
            },
            "display_name": {
                "type": "string",
                "description": "Optional new Chinese display name shown in "
                               "the UI. Omit to keep the current one.",
            },
            "files": {
                "type": "array",
                "description": "Files to write. Must include SKILL.md.",
                "items": {
                    "type": "object",
                    "properties": {
                        "path": {"type": "string"},
                        "content": {"type": "string"},
                    },
                    "required": ["path", "content"],
                },
            },
        },
        ["name", "files"],
    ),
    _tool(
        "skill_run",
        "Run a script inside an enabled skill. The script path is relative "
        "to the skill folder. Only .py, .js, .mjs and .sh files can run. "
        "Fails when the skill ships executable scripts but the user has "
        "not enabled it yet.",
        {
            "name": {
                "type": "string",
                "description": "The skill that owns the script.",
            },
            "script": {
                "type": "string",
                "description": "Relative path of the script inside the "
                               "skill folder, e.g. 'run.py'.",
            },
            "args": {
                "type": "string",
                "description": "Space separated command line arguments.",
            },
        },
        ["name", "script"],
    ),
    _tool(
        "skill_delete",
        "Delete a skill and its folder. Destructive — only use after the "
        "user explicitly confirms.",
        {
            "name": {
                "type": "string",
                "description": "The skill to delete.",
            },
        },
        ["name"],
    ),
    # ── 输入栏 ──────────────────────────────────────────────────
    _tool(
        "fill_composer",
        "Put a prompt into the AI input bar at the bottom of the gallery, "
        "optionally with library images attached as reference images. "
        "Use this when the user asks you to write a generation prompt, "
        "describe an image, or prepare something for the image model. "
        "The prompt is NOT sent — the user still has to press the send "
        "button. Prefer this over pasting the prompt into your reply.",
        {
            "prompt": {
                "type": "string",
                "description": "The prompt text to put into the input bar.",
            },
            "image_ids": {
                "type": "array",
                "description": "Library image ids to attach as reference "
                               "images. Use image_search / image_info to find "
                               "them.",
                "items": {"type": "integer"},
            },
            "append": {
                "type": "boolean",
                "description": "Append to the current input instead of "
                               "replacing it (default false).",
                "default": False,
            },
        },
        ["prompt"],
    ),
    # ── 提示词卡片 ────────────────────────────────────────────
    _tool(
        "prompt_create",
        "Create a new prompt card in the workspace 「提示词预设库」 panel. "
        "A card holds the prompt wording, an optional title, and up to "
        "three pictures. The pictures are placed BY HOW MANY there are: "
        "ONE picture -> 参考图1; TWO pictures -> 参考图1 and 生成图 (the "
        "second one is the result, it takes the big cell); THREE pictures "
        "-> 参考图1, 参考图2, 生成图 in that order. Each picture is a "
        "library image id, {\"id\": n}, {\"token\": \"...\"} for a picture "
        "uploaded in this message, or {\"path\": \"...\"} for a local file. "
        "Uploaded pictures are imported into the library so the card can "
        "hold them. "
        "Use this when the user asks to save a prompt, keep a prompt as "
        "a card, put a prompt into the 提示词预设库 / 提示词栏, or build a "
        "card from pictures plus a prompt. "
        "NOTE: this is NOT a skill. A skill is a reusable workflow with a "
        "SKILL.md file — do not use skill_create for a prompt card.",
        {
            "content": {
                "type": "string",
                "description": "The prompt wording of the card.",
            },
            "title": {
                "type": "string",
                "description": "Optional name of the card. Without one, "
                               "the first line of the wording is used.",
            },
            "image_ids": {
                "type": "array",
                "description": "The card's pictures, in the order the "
                               "user gave them. Up to three. HOW MANY you "
                               "pass decides where they land: one -> 参考图1; "
                               "two -> 参考图1 + 生成图; three -> 参考图1 + "
                               "参考图2 + 生成图. Each item is either a "
                               "library image id (a plain number) "
                               "or an object: {\"id\": 12} for a library "
                               "picture, {\"token\": \"...\"} for a picture "
                               "uploaded in this message, {\"path\": "
                               "\"C:/...\"} for a local file.",
                "items": {
                    "type": "object",
                    "properties": {
                        "id": {"type": "integer",
                               "description": "Library image id."},
                        "token": {"type": "string",
                                  "description": "Upload token of a picture "
                                                 "attached to this message."},
                        "path": {"type": "string",
                                 "description": "Absolute path of a local "
                                                "image file."},
                    },
                },
            },
            "use_attached": {
                "type": "boolean",
                "description": "Use the pictures attached to this message "
                               "instead of image_ids, in the order the "
                               "user attached them (default false).",
                "default": False,
            },
        },
        ["content"],
    ),
    _tool(
        "extract_amazon_images",
        "Extract the product pictures (main image + A+ / comparison images) "
        "from an Amazon product link and import them into the Magpie "
        "library. Use this when the user pastes an Amazon product URL and "
        "wants its reference pictures — for example to build a batch of "
        "listing images from a competitor's page. The pictures land in a "
        "folder named 'Amazon · <ASIN>'. Amazon blocks direct scraping "
        "sometimes; when that happens the tool reports the failure so you "
        "can ask the user to upload the pictures manually instead.",
        {
            "url": {
                "type": "string",
                "description": "The Amazon product link "
                               "(https://www.amazon.com/dp/XXXXXXXXXX).",
            },
            "mode": {
                "type": "string",
                "enum": ["main", "aplus"],
                "description": "Which pictures to extract. "
                               "'main' = the product's main images "
                               "(the white-background shots). "
                               "'aplus' = the A+ comparison / banner "
                               "layouts, which are long horizontal "
                               "banners. There is no 'all' mode — pick "
                               "the one the user asked for.",
            },
            "folder_id": {
                "type": "integer",
                "description": "Optional library folder to import into. "
                               "Omit to use the auto-created "
                               "'Amazon · <ASIN>' folder.",
            },
        },
        ["url"],
    ),
    _tool(
        "plan_batch_prompts",
        "Fission one main product picture plus a set of reference pictures "
        "into several ready-to-run image-generation prompts — one prompt "
        "per reference picture, each describing a different scene or layout. "
        "Use this for batch image generation: the user wants many listing "
        "images from one product, and each reference picture shows a "
        "layout to reproduce. The prompts keep the product identical to the "
        "main picture and reference it as [图1]. The user can tweak every "
        "prompt on the batch canvas before generating.",
        {
            "main_image_id": {
                "type": "integer",
                "description": "Library image id of the main product "
                               "picture — the one whose look must not change.",
            },
            "requirement": {
                "type": "string",
                "description": "Extra requirements for the prompts — "
                               "target audience, tone, platform, "
                               "highlighted features.",
            },
            "count": {
                "type": "integer",
                "description": "How many prompt variations to produce "
                               "(1-8, default 4).",
                "default": 4,
            },
            "ref_image_ids": {
                "type": "array",
                "description": "Library image ids of the reference "
                               "pictures whose layouts should be "
                               "reproduced. One prompt per reference "
                               "picture, in order.",
                "items": {"type": "integer"},
            },
        },
        ["main_image_id"],
    ),
    _tool(
        "split_prompts",
        "Split the prompts you just wrote into N separate batch-generation "
        "cards and drop them into the batch canvas. Use this AFTER the user "
        "has given you a batch canvas reference set (main picture + "
        "references) and you have written the prompts for it — you have "
        "already seen the pictures, so you write the prompts yourself and "
        "then split them into cards. Each card becomes one ready-to-run "
        "image-generation task the user can tweak on the canvas. Keep "
        "[图N] references in the prompt text so they line up with the "
        "canvas picture numbering.",
        {
            "prompts": {
                "type": "string",
                "description": "The prompts to split. Either a JSON array "
                               "of prompt strings, or a numbered list "
                               "(1. ... 2. ...), or several paragraphs "
                               "separated by blank lines.",
            },
            "count": {
                "type": "integer",
                "description": "How many cards to produce (1-12). "
                               "Defaults to however many segments the "
                               "text contains.",
            },
            "main_image_id": {
                "type": "integer",
                "description": "Library image id of the main product "
                               "picture — the one whose look must not "
                               "change. It becomes 图1 on the canvas.",
            },
            "ref_image_ids": {
                "type": "array",
                "description": "Library image ids of the reference "
                               "pictures, in order. One card per "
                               "reference picture.",
                "items": {"type": "integer"},
            },
            "title_prefix": {
                "type": "string",
                "description": "Optional prefix for the card titles, "
                               "e.g. '主图' → '主图 1', '主图 2'.",
            },
        },
        ["prompts"],
    ),
]


def select_tools(names):
    """按名字挑出一部分工具定义。

    保留 ``TOOL_DEFINITIONS`` 的原始顺序 —— 模型看到的工具清单顺序
    变了没好处，但重排会让测试对不上。

    用来给「只需要一小撮工具」的 Agent 瘦身：技能向导不该拿到
    ``image_delete`` 之类。
    """
    wanted = set(names or [])
    return [tool for tool in TOOL_DEFINITIONS
            if tool["function"]["name"] in wanted]


def build_tool_map(db):
    """返回 ``{工具名: 实现函数}``。实现函数的签名是 ``(db, **kwargs)``。"""
    return {
        # 读
        "image_search": tool_image_search,
        "image_info": tool_image_info,
        "image_stats": tool_image_stats,
        "image_list_tags": tool_image_list_tags,
        "image_search_tags": tool_image_search_tags,
        "image_list_folders": tool_image_list_folders,
        "image_find_by_color": tool_image_find_by_color,
        # 写
        "image_tag": tool_image_tag,
        "image_untag": tool_image_untag,
        "image_rate": tool_image_rate,
        "image_note": tool_image_note,
        "image_rename": tool_image_rename,
        "image_move": tool_image_move,
        "image_delete": tool_image_delete,
        "image_import": tool_image_import,
        "image_blur": tool_image_blur,
        "folder_create": tool_folder_create,
        "folder_rename": tool_folder_rename,
        "folder_merge": tool_folder_merge,
        "folder_delete": tool_folder_delete,
        # 技能
        "skill_list": tool_skill_list,
        "skill_read": tool_skill_read,
        "skill_create": tool_skill_create,
        "skill_update": tool_skill_update,
        "skill_run": tool_skill_run,
        "skill_delete": tool_skill_delete,
        # 输入栏（唯一能触达浏览器的工具）
        "fill_composer": tool_fill_composer,
        # 提示词卡片（工作区「提示词」面板）
        "prompt_create": tool_prompt_create,
        # 批量生图（工作区「批量画布」）
        "extract_amazon_images": tool_extract_amazon_images,
        "plan_batch_prompts": tool_plan_batch_prompts,
        "split_prompts": tool_split_prompts,
    }


def dangerous_tools_enabled(db):
    """破坏性工具是否启用。

    默认关闭 —— 打开需要在 ``meta`` 表里把 ``chat_dangerous_tools`` 设为
    ``1``。这样即使模型误判，删除类操作也不会真的执行。
    """
    try:
        return str(db.get_setting("chat_dangerous_tools", "0")) == "1"
    except Exception:
        return False


def _audit_tool(db, name, arguments, ok):
    """把助手发起的写操作记进数据库，便于事后追溯。

    只记写操作（``_WRITE_TOOL_NAMES``），不记检索；参数里的磁盘路径
    与提示词原文截断保存，避免把大段内容塞进 meta 表。
    """
    if name not in _WRITE_TOOL_NAMES:
        return
    try:
        summary = {}
        for key in ("image_id", "image_ids", "folder_id", "delete_file",
                    "delete_images", "delete_files", "path", "name", "script",
                    "title"):
            if key in arguments and arguments[key] not in (None, ""):
                value = arguments[key]
                text = str(value)
                summary[key] = text[:200]
        entry = {
            "ts": int(time.time()),
            "tool": name,
            "ok": bool(ok),
            "args": summary,
        }
        row = db.conn.execute(
            "SELECT value FROM meta WHERE key='chat_tool_audit'"
        ).fetchone()
        history = []
        if row and row[0]:
            try:
                parsed = json.loads(row[0])
                if isinstance(parsed, list):
                    history = parsed
            except (TypeError, ValueError):
                history = []
        history.append(entry)
        history = history[-200:]
        db.conn.execute(
            "INSERT INTO meta (key, value) VALUES ('chat_tool_audit', ?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (json.dumps(history, ensure_ascii=False),),
        )
        db.conn.commit()
    except Exception:
        # 审计失败不能让工具本身失败。
        pass


def _confirmation_token(session_id, name, arguments):
    """一次删除确认只对应这一轮、这一工具、这一组参数。

    用户在前端点「确认删除」时，后端按同样的参数算出 token 并放进
    ``chat_tool_confirmations``，``run_tool`` 用它核对本次调用是不是
    真的得到了用户批准。改一个 id、换一个删除选项都会让 token 失效。
    """
    payload = json.dumps(
        [str(session_id or ""), name, arguments],
        sort_keys=True, ensure_ascii=False, separators=(",", ":"),
    )
    return hashlib.sha1(payload.encode("utf-8")).hexdigest()


def _pending_confirmations_key(session_id, name, arguments):
    """同一轮里等用户确认的调用集合（只用于阻塞等待，不是授权凭据）。"""
    return _confirmation_token(session_id, name,
                               {"__pending__": arguments})


def _dangerous_tool_approved(db, name, arguments, session_id):
    """核对破坏性操作是否拿到了针对这一次调用的明确确认。"""
    if not dangerous_tools_enabled(db):
        return False
    token = _confirmation_token(session_id, name, arguments)
    try:
        raw = db.get_setting("chat_tool_confirmations", "")
        approvals = json.loads(raw or "[]")
        if not isinstance(approvals, list):
            return False
        now = int(time.time())
        valid = []
        approved = False
        for item in approvals:
            if not isinstance(item, dict):
                continue
            if now - int(item.get("ts") or 0) > 300:
                continue  # 5 分钟内有效，过期的确认不复用
            valid.append(item)
            if item.get("token") == token and not item.get("rejected"):
                approved = True
        if approved:
            db.set_setting("chat_tool_confirmations",
                           json.dumps(valid, ensure_ascii=False))
        return approved
    except (TypeError, ValueError):
        return False


def register_confirmation_request(db, session_id, name, arguments, should_stop=None):
    """登记一次「正在等待确认」的调用，并阻塞直到用户批准 / 拒绝 / 停止。

    模型发出删除请求时，服务端会先发 ``tool.start`` 让前端弹确认框；
    如果执行器直接继续往下跑，``tool.end`` 会在用户点按钮之前就到达，
    模型会先收到一句「需要确认」并继续生成，确认框随即失效。
    所以执行器在这里停住，直到 :func:`consume_confirmation` 见到对应
    的批准 token，或 ``should_stop()`` 返回 True（用户点了停止）。
    """
    key = _pending_confirmations_key(session_id, name, arguments)
    try:
        raw = db.get_setting("chat_tool_pending", "{}")
        pending = json.loads(raw or "{}")
        if not isinstance(pending, dict):
            pending = {}
    except (TypeError, ValueError):
        pending = {}
    pending[key] = int(time.time())
    db.set_setting("chat_tool_pending", json.dumps(pending, ensure_ascii=False))
    try:
        deadline = time.monotonic() + 120
        while time.monotonic() < deadline:
            if should_stop and should_stop():
                return False
            # 确认 / 拒绝都会清掉 chat_tool_pending 里对应的 key ——
            # 这比轮询 chat_tool_confirmations 更直接：一旦 key 不在，
            # 就说明前端已经做过决定了，再核对一次批准 token。
            raw = db.get_setting("chat_tool_pending", "{}")
            try:
                pending = json.loads(raw or "{}")
            except (TypeError, ValueError):
                pending = {}
            if not isinstance(pending, dict) or key not in pending:
                return _dangerous_tool_approved(db, name, arguments, session_id)
            time.sleep(0.2)
        return False
    finally:
        try:
            raw = db.get_setting("chat_tool_pending", "{}")
            pending = json.loads(raw or "{}")
            if isinstance(pending, dict) and key in pending:
                pending.pop(key, None)
                db.set_setting("chat_tool_pending",
                               json.dumps(pending, ensure_ascii=False))
        except (TypeError, ValueError):
            pass


def consume_confirmation(db, session_id, name, arguments):
    """确认接口签发 token 后，清掉对应的「等待中」标记，唤醒执行器。"""
    key = _pending_confirmations_key(session_id, name, arguments)
    try:
        raw = db.get_setting("chat_tool_pending", "{}")
        pending = json.loads(raw or "{}")
        if isinstance(pending, dict) and key in pending:
            pending.pop(key, None)
            db.set_setting("chat_tool_pending",
                           json.dumps(pending, ensure_ascii=False))
    except (TypeError, ValueError):
        pass


def run_tool(db, name, arguments, scope_folder_id=None, lib_path="",
             attached_images=None, available_tools=None, session_id=None,
             should_stop=None):
    """执行一个工具并返回 ``ToolResult``。

    未知工具与异常都被兜住 —— 工具失败时给模型一句人话比抛异常更好，
    它可以据此换一种问法。

    ``scope_folder_id`` 是助手面板选中的检索范围（当前项目）。它只会作为
    兜底传给支持它的工具 —— 模型自己指定了 ``folder_id`` 的以模型为准。

    ``lib_path`` 是图库目录。技能住在 ``<lib>/skills/``，所以只有技能
    工具需要它；其余工具拿不到也不影响。

    ``attached_images`` 是本轮随消息附上的图（上传的 / 图库引用的）。
    有了它就能识别「模型在重复检索本轮已经附上的那张图」并拦下来 ——
    见 :func:`_search_targets_attached_image`。

    ``available_tools`` 是本轮**真的授权**给模型的工具名集合（通常是
    ``Agent.tools`` 里的工具定义名）。它是服务端鉴权边界：只有在这个
    集合里的工具才会被派发执行，防止 Agent 被提示词诱导调用它没有声明
    的工具（例如技能向导调用 ``image_delete``）。
    """
    tool_map = build_tool_map(db)
    # 服务端工具白名单 —— 绝对不能只看 tool_map。Agent 声明的工具集
    # 才是授权来源；传入 None 时退回全量（兼容直接调用 run_tool 的入口）。
    authorized = None
    if available_tools is not None:
        if isinstance(available_tools, dict):
            authorized = {
                str(t.get("function", {}).get("name") or t.get("name") or "")
                for t in available_tools if isinstance(t, dict)
            }
        else:
            authorized = {str(t) for t in available_tools}
        authorized.discard("")
    if authorized is not None and name not in authorized:
        return results.error_result(
            f"本轮未授权该工具：{name}。请只用本轮可用的工具。")
    handler = tool_map.get(name)
    if handler is None:
        return results.error_result(f"本轮未授权该工具：{name}。")
    arguments = arguments or {}
    if not isinstance(arguments, dict):
        arguments = {}

    # ── 「提示词卡片」不是「技能」────────────────────────────────
    #
    # 用户说「把这个提示词存成卡片」「保存到提示词预设库」，要的是工作区
    # 「提示词预设库」面板里的一张**提示词卡片**，不是技能库里的一份工作流。
    #
    # 这两个东西太像了 —— 都是「存下来以后反复用」，模型分不清的
    # 时候就会去建技能。而技能是磁盘上的文件夹，模型建完还会在对话里
    # 告诉你「已保存」，用户回头在工作区里找卡片却找不到 —— 东西存错
    # 地方了，还是静悄悄地存错。
    #
    # 所以在这里拦一道：模型想建技能、但说的是提示词卡片，就把它引回
    # prompt_create。提示词里已经写死了这条规则，但提示词是**建议**，
    # 模型偶尔不听 —— 这里给它一个确定的答案。
    #
    # 但「引回 prompt_create」这句话只在 prompt_create **真的在场**时
    # 才成立。技能向导（``skill-creator``）那个 Agent 的工具集里只有
    # skill_* 几个 —— 它压根调不到 prompt_create。这时候回一句「请改用
    # prompt_create」就是把模型推进一条**死路**：它只能一遍遍重试同样
    # 的 skill_create，用户看到的就是「两次都失败了，报错完全一样」。
    if name in _SKILL_WRITE_TOOLS and _wants_a_prompt_card(arguments):
        # 没有 prompt_create 可用 —— 别指一条够不着的路。
        if not _tool_is_available("prompt_create", available_tools):
            return results.error_result(
                "这段内容看起来是**提示词卡片**（工作区「提示词预设库」面板里"
                "的那张卡），不是技能。但本轮没有 prompt_create 工具可用，"
                "无法代你建卡。请告诉用户：要么用「提示词预设库」面板手动新建"
                "一张卡片（卡片正文就是这段文字，title 用卡片名字，image_ids 按"
                "顺序给参考图1、参考图2、生成图），要么换用普通图库助手对话，"
                "那里可以调 prompt_create。",
                display={"title": DISPLAY_NAMES.get(name, name)})
        return results.error_result(
            "用户要的是**提示词卡片**（工作区「提示词预设库」面板里的那张卡），"
            "不是技能。请改用 prompt_create —— 它接收 content（提示词文案）、"
            "title（卡片名字）和 image_ids（按顺序的三张图：参考图1、参考图2、"
            "生成图）。",
            display={"title": DISPLAY_NAMES.get(name, name)})

    # 重复检索拦截 —— 只拦「搜的就是本轮附上那张图」。
    #
    # 提示词里已经写死「别搜」，但提示词是建议，模型偶尔不听。
    # 这里给它一个确定的答案：「图就在消息里，直接看」，它就会改口。
    if (name == "image_search" and attached_images
            and _search_targets_attached_image(arguments, attached_images)):
        return results.from_text(
            _duplicate_search_result(attached_images),
            title="已在消息中")

    if scope_folder_id is not None and name in SCOPE_AWARE_TOOLS:
        arguments = dict(arguments)
        arguments.setdefault("scope_folder_id", scope_folder_id)
    if name in SKILL_TOOLS:
        arguments = dict(arguments)
        arguments.setdefault("lib_path", lib_path or "")
    if name in PROMPT_TOOLS:
        # 提示词工具要知道两件事：图库目录（上传的附件在
        # ``<lib>/chat-uploads/`` 里）和本轮附上的图（用户说「按顺序
        # 存成卡片」时，图就在消息里）。
        arguments = dict(arguments)
        arguments.setdefault("lib_path", lib_path or "")
        # 附图是**本轮的事实**，不是模型能填的参数 —— 直接盖掉模型
        # 可能顺手塞进来的值。
        arguments["attached_images"] = attached_images or []
        if scope_folder_id is not None:
            arguments.setdefault("folder_id", scope_folder_id)

    # 如果用户在本轮明确拒绝了某次破坏性操作，记住这一次的参数；
    # 模型换句话再请求同一件事时直接拒掉，不再反复弹框骚扰用户。
    if name in DANGEROUS_TOOLS and any(
        rejected == (name, arguments)
        for rejected in (getattr(db, "_magpie_rejected_tools", None) or [])
    ):
        return results.error_result("用户已明确拒绝本次删除，请勿再次请求。")

    # 「当前项目」硬边界：按 id 读写 / 删除图片的工具，目标必须落在
    # 面板选中的项目里；模型不能靠自己塞一个 folder_id / image_id
    # 绕过范围限制。
    if scope_folder_id is not None and name in SCOPE_ENFORCED_TOOLS:
        try:
            image_id = int(arguments.get("image_id"))
        except (TypeError, ValueError):
            return results.error_result("image_id 必须是整数")
        row = db.conn.execute(
            "SELECT folder_id FROM images WHERE id=?", (image_id,)
        ).fetchone()
        if not row:
            return results.error_result(f"找不到 #{image_id} 这张图片")
        if row[0] != scope_folder_id:
            return results.error_result(
                f"#{image_id} 不在当前项目（#{scope_folder_id}）里，"
                "已拒绝操作。如需跨项目操作，请把助手范围切到「整个主图库」。")
        if name == "image_move" and arguments.get("folder_id") not in (None, ""):
            try:
                target_folder = int(arguments["folder_id"])
            except (TypeError, ValueError):
                return results.error_result("folder_id 必须是整数")
            if target_folder != scope_folder_id:
                return results.error_result(
                    "不能把图片移出当前项目。如需跨项目移动，"
                    "请把助手范围切到「整个主图库」。")

    # 导入路径限制：只允许从图库目录或其子目录导入，或者从系统临时目录
    # （上传附件的落点）导入，避免助手读走任意本地文件。
    if name == "image_import":
        raw_path = str(arguments.get("path") or "")
        candidate = os.path.realpath(os.path.expanduser(raw_path))
        roots = []
        if lib_path:
            roots.append(os.path.realpath(lib_path))
        import tempfile
        roots.append(os.path.realpath(tempfile.gettempdir()))
        if not candidate or not any(
            candidate == root or candidate.startswith(root + os.sep)
            for root in roots
        ):
            return results.error_result(
                "拒绝导入图库目录之外的文件；请先把文件放进图库目录，"
                "或在图库界面里上传。")

    # 破坏性操作：除了全局开关，还必须拿到针对本次调用的明确确认。
    if name in DANGEROUS_TOOLS:
        if not dangerous_tools_enabled(db):
            return results.error_result(
                f"工具 '{name}' 是破坏性操作，当前已禁用。"
                "请先向用户说明要删除什么，得到明确确认后再重试。")
        if not _dangerous_tool_approved(db, name, arguments, session_id):
            rejected = getattr(db, "_magpie_rejected_tools", None)
            if rejected is None:
                rejected = []
                db._magpie_rejected_tools = rejected
            rejected.append((name, arguments))
            return results.error_result(
                f"工具 '{name}' 需要用户明确确认后才能执行。"
                "请向用户说明要删除的对象并等待确认。")

    # 等待用户点「确认执行」—— 后台线程停在这里，前端弹框才有意义。
    if name in DANGEROUS_TOOLS and not register_confirmation_request(
        db, session_id, name, arguments, should_stop
    ):
        return results.error_result("用户未在时限内确认，或已停止本轮对话，操作已取消。")

    # 丢掉模型多传出来的参数。
    #
    # 有些模型会「顺手」多给几个参数（把 ``image_ids`` 写成
    # ``reference_images``，或者加一个 ``notes``）。这些参数在 Schema
    # 里没有，透传给处理函数就会抛 ``TypeError`` —— 用户看到的是一句
    # 「参数不正确」，而真正有用的那个参数其实已经在参数里了。
    #
    # 所以这里按处理函数的签名过滤一遍：只保留它真正认识的参数。
    # 多出来的参数被丢弃，而不是让整次调用失败。
    try:
        import inspect
        accepted = set(inspect.signature(handler).parameters)
        if accepted:
            arguments = {k: v for k, v in arguments.items() if k in accepted}
    except (TypeError, ValueError):
        pass

    try:
        result = handler(db, **arguments)
        _audit_tool(db, name, arguments, True)
    except TypeError as exc:
        _audit_tool(db, name, arguments, False)
        return results.error_result(
            f"工具 '{name}' 的参数不正确：{exc}",
            display={"title": DISPLAY_NAMES.get(name, name)})
    except ValueError as exc:
        _audit_tool(db, name, arguments, False)
        return results.error_result(
            str(exc), display={"title": DISPLAY_NAMES.get(name, name)})
    except Exception as exc:
        _audit_tool(db, name, arguments, False)
        return results.error_result(
            f"工具 '{name}' 执行失败：{exc}",
            display={"title": DISPLAY_NAMES.get(name, name)})

    # 只读工具返回纯字符串 —— 在这里包成 ToolResult。
    if isinstance(result, str):
        return results.from_text(result, title=DISPLAY_NAMES.get(name, name))
    return result


# ── 终止信号 ───────────────────────────────────────────────────────────
#
# 移植自 99AI ``conversation-tool.provider.ts:258`` 的
# ``control: { terminate: true }`` —— 某个工具告诉内核「本轮到此为止，
# 不要再调模型了」。
#
# Magpie 的图库工具目前都不需要它，但执行器已经支持透传
# （``ToolResult.control``），所以这里只留一个构造入口。

def make_control_result(model_text, display=None, terminate=False,
                        handoff=False):
    """构造一个带控制信号的工具结果。"""
    control = {}
    if terminate:
        control["terminate"] = True
    if handoff:
        control["handoff"] = True
    return ToolResult(
        model_text=model_text,
        display=display or {},
        control=control,
    )


def describe_tools():
    """给 system prompt 用的一行工具清单。"""
    return ", ".join(
        tool["function"]["name"] for tool in TOOL_DEFINITIONS
    )


def describe_tools_grouped():
    """按「读 / 写」分组给 system prompt 用。

    工具数量多起来之后，把所有名字糊在一行里模型容易选错。分组列出
    比扁平列表更清楚。
    """
    read = [t["function"]["name"] for t in TOOL_DEFINITIONS
            if t["function"]["name"] not in _WRITE_TOOL_NAMES]
    write = [t["function"]["name"] for t in TOOL_DEFINITIONS
             if t["function"]["name"] in _WRITE_TOOL_NAMES]
    lines = ["读取类：" + "、".join(read)]
    if write:
        lines.append("修改类：" + "、".join(write))
    return "\n".join(lines)
