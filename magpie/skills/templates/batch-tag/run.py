#!/usr/bin/env python3
"""按已有标签列出图片。

用法：python run.py --tag landscape --limit 100
"""

import argparse
import os
import sqlite3
import sys


def main():
    parser = argparse.ArgumentParser(description="按标签列出图片")
    parser.add_argument("--tag", required=True)
    parser.add_argument("--limit", type=int, default=100)
    args = parser.parse_args()

    lib = os.environ.get("MAGPIE_LIB_DIR", "")
    if not lib or not os.path.isfile(os.path.join(lib, "library.db")):
        print("找不到图库（MAGPIE_LIB_DIR 未设置或没有 library.db）", file=sys.stderr)
        return 1

    conn = sqlite3.connect(os.path.join(lib, "library.db"))
    try:
        rows = conn.execute(
            "SELECT i.id, i.filename FROM images i "
            "JOIN image_tags t ON t.image_id = i.id "
            "JOIN tags g ON g.id = t.tag_id "
            "WHERE g.name = ? ORDER BY i.id DESC LIMIT ?",
            (args.tag, max(1, min(args.limit, 500))),
        ).fetchall()
    finally:
        conn.close()

    if not rows:
        print(f"没有图片带标签「{args.tag}」")
        return 0
    for image_id, filename in rows:
        print(f"{image_id}\t{filename}")
    print(f"共 {len(rows)} 张", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
