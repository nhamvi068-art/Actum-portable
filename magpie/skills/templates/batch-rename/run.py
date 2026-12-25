#!/usr/bin/env python3
"""按规则算出新文件名（不直接改盘）。

用法：python run.py --prefix shot- --index --start 1
图库目录从环境变量 MAGPIE_LIB_DIR 拿。
"""

import argparse
import os
import sqlite3
import sys


def main():
    parser = argparse.ArgumentParser(description="批量重命名预览")
    parser.add_argument("--prefix", default="")
    parser.add_argument("--index", action="store_true", help="加三位序号")
    parser.add_argument("--start", type=int, default=1)
    parser.add_argument("--limit", type=int, default=50)
    args = parser.parse_args()

    lib = os.environ.get("MAGPIE_LIB_DIR", "")
    if not lib or not os.path.isfile(os.path.join(lib, "library.db")):
        print("找不到图库（MAGPIE_LIB_DIR 未设置或没有 library.db）", file=sys.stderr)
        return 1

    conn = sqlite3.connect(os.path.join(lib, "library.db"))
    try:
        rows = conn.execute(
            "SELECT id, filename FROM images ORDER BY id DESC LIMIT ?",
            (max(1, min(args.limit, 500)),),
        ).fetchall()
    finally:
        conn.close()

    for offset, (image_id, filename) in enumerate(rows):
        ext = os.path.splitext(filename or "")[1] or ".png"
        stem = os.path.splitext(filename or "")[0]
        suffix = f"{args.start + offset:03d}" if args.index else ""
        print(f"{image_id}\t{stem} -> {args.prefix}{suffix}{ext}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
