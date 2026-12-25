#!/usr/bin/env python3
"""把图库图片拼成一张缩略图墙。

用法：python run.py --ids 12,15,19 --cell 220
需要 Pillow（Magpie 自带）。输出写到 <lib>/outputs/contact-sheet.png
"""

import argparse
import os
import sqlite3
import sys


def resolve_path(lib, stored):
    """把数据库里的路径变成能打开的绝对路径。

    图库里存的可能是绝对路径（reference 模式，文件在原处），也可能是
    相对 ``<lib>/images/`` 的路径（managed 模式）—— 两种都试一遍。
    """
    if not stored:
        return ""
    if os.path.isabs(stored):
        return stored
    candidate = os.path.join(lib, stored)
    if os.path.isfile(candidate):
        return candidate
    return stored


def main():
    parser = argparse.ArgumentParser(description="生成缩略图墙")
    parser.add_argument("--ids", required=True, help="逗号分隔的图片 id")
    parser.add_argument("--cell", type=int, default=220)
    parser.add_argument("--cols", type=int, default=0, help="0 = 自动")
    args = parser.parse_args()

    try:
        from PIL import Image, ImageDraw
    except ImportError:
        print("缺少 Pillow —— 装一下：pip install Pillow", file=sys.stderr)
        return 1

    lib = os.environ.get("MAGPIE_LIB_DIR", "")
    if not lib or not os.path.isfile(os.path.join(lib, "library.db")):
        print("找不到图库（MAGPIE_LIB_DIR 未设置或没有 library.db）", file=sys.stderr)
        return 1

    ids = []
    for part in (args.ids or "").split(","):
        part = part.strip()
        if part.isdigit():
            ids.append(int(part))
    if not ids:
        print("没有有效的图片 id", file=sys.stderr)
        return 1

    conn = sqlite3.connect(os.path.join(lib, "library.db"))
    try:
        placeholders = ",".join("?" for _ in ids)
        rows = conn.execute(
            f"SELECT id, filepath FROM images WHERE id IN ({placeholders})",
            ids,
        ).fetchall()
    finally:
        conn.close()

    found = {row[0]: resolve_path(lib, row[1]) for row in rows}
    cell = max(64, min(args.cell, 512))
    cols = args.cols if args.cols > 0 else max(1, min(len(ids), 5))
    rows_count = (len(ids) + cols - 1) // cols
    label_h = 22
    sheet = Image.new("RGB", (cols * cell, rows_count * (cell + label_h)), "white")
    draw = ImageDraw.Draw(sheet)

    for index, image_id in enumerate(ids):
        path = found.get(image_id)
        x = (index % cols) * cell
        y = (index // cols) * (cell + label_h)
        if path and os.path.isfile(path):
            try:
                with Image.open(path) as img:
                    thumb = img.convert("RGB")
                    thumb.thumbnail((cell, cell))
                    sheet.paste(thumb, (x + (cell - thumb.width) // 2,
                                        y + (cell - thumb.height) // 2))
            except Exception:
                pass
        draw.text((x + 6, y + cell + 4), f"#{image_id}", fill="black")

    out_dir = os.path.join(lib, "outputs")
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "contact-sheet.png")
    sheet.save(out_path)
    print(out_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
