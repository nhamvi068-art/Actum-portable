#!/usr/bin/env python3
"""
Magpie — Local Image Manager (Eagle-like CLI)

Usage:
  magpie init [path]         Initialize library at path (default: ~/Library/Application Support/Magpie)
  magpie import <path>       Import images from directory
  magpie list [--folder ID] [--tag TAG] [--rating N] [--color HEX] [--limit N]
  magpie search <keyword>    Full-text search
  magpie info <id>           Show image details (metadata, tags, EXIF)
  magpie tag <id> <tags...>  Add tags (comma-separated)
  magpie untag <id> <tags>   Remove tags
  magpie rate <id> <1-5>     Set rating
  magpie note <id> <text>    Add/update note
  magpie color <hex>         Search by dominant color (e.g. #ff0000)
  magpie dupes [--method md5|phash|dhash] [--threshold N]  Find duplicates
  magpie tags                List all tags with counts
  magpie folder create <name> [--parent ID]
  magpie folder list [--parent ID]
  magpie folder set <image_id> <folder_id>
  magpie batch resize <id> <WxH>      Resize image
  magpie batch convert <id> <format>   Convert format
  magpie stats               Library statistics
  magpie delete <id> [--file]  Remove from library (and disk with --file)
"""

import os
import argparse
import json
try:
    from .db import ImageDB
    from .defaults import default_library_dir
    from .gallery_process import gallery_status, start_gallery, stop_gallery
except ImportError:
    from db import ImageDB
    from defaults import default_library_dir
    from gallery_process import gallery_status, start_gallery, stop_gallery

# Default library location
DEFAULT_LIB = default_library_dir()
DB_FILE = "library.db"

# The sort orders ``magpie list --sort`` accepts.
#
# The order ends up in the SQL text, so it has to be a fixed set of
# choices -- an unchecked one would be an SQL injection hole (the
# database holds the provider API keys). ``db.safe_image_order`` is the
# last line of defence; this list is the first one.
SORT_CHOICES = (
    'imported_at DESC',
    'imported_at ASC',
    'rating DESC',
    'rating ASC',
    'filename ASC',
    'filename DESC',
    'file_size DESC',
    'file_size ASC',
)


def get_db_path(lib_path=None):
    if lib_path:
        return os.path.join(lib_path, DB_FILE)
    # Check cwd for library.db
    cwd_db = os.path.join(os.getcwd(), DB_FILE)
    if os.path.isfile(cwd_db):
        return cwd_db
    return os.path.join(DEFAULT_LIB, DB_FILE)


def require_db(func):
    """Decorator that opens DB and passes it as first arg."""
    def wrapper(args):
        lib_path = args.lib if hasattr(args, 'lib') else None
        db_path = get_db_path(lib_path)
        
        # Auto-initialize library if it doesn't exist
        lib_dir = os.path.dirname(db_path)
        if not os.path.exists(lib_dir):
            os.makedirs(lib_dir, exist_ok=True)
            
        db = ImageDB(db_path)
        try:
            return func(db, args)
        finally:
            db.close()
    return wrapper


# ── Commands ────────────────────────────────────────────────────────────────

def cmd_init(args):
    path = os.path.abspath(args.path or DEFAULT_LIB)
    os.makedirs(path, exist_ok=True)
    db_path = os.path.join(path, DB_FILE)
    if os.path.isfile(db_path) and not args.force:
        print(f"⚠️  Library already exists at {db_path}")
        print("   Use --force to reinitialize (WILL DELETE all data)")
        return
    if os.path.isfile(db_path):
        os.remove(db_path)
    db = ImageDB(db_path)
    db.close()
    print(f"✅ Library initialized at {path}")
    print(f"   Database: {db_path}")
    print("\n   Next: magpie import <image-directory>")


@require_db
def cmd_import(db, args):
    path = os.path.abspath(args.path)
    if not os.path.isdir(path):
        print(f"❌ Directory not found: {path}")
        return

    print(f"📥 Scanning {path} ...")
    imported, skipped = db.import_directory(path, recursive=not args.no_recursive)
    print(f"✅ Imported {imported}, skipped {skipped} (already in library or unsupported)")


@require_db
def cmd_list(db, args):
    rows = db.list_images(
        folder_id=args.folder,
        tag=args.tag,
        rating_min=args.rating,
        color=args.color,
        limit=args.limit or 50,
        offset=args.offset or 0,
        order=args.sort or 'imported_at DESC',
    )
    if not rows:
        print("(no images match)")
        return

    print(f"{'ID':>5}  {'Rating':<6}  {'Format':<6}  {'Size':<10}  {'Color':<8}  Name")
    print("-" * 80)
    for r in rows:
        fid, fpath, fname, w, h, fmt, rating, color = r
        dims = f"{w}x{h}" if w and h else "?"
        print(f"{fid:>5}  {'★' * rating + '☆' * (5 - rating):<6}  {fmt or '?':<6}  {dims:<10}  {color or '?':<8}  {fname}")


@require_db
def cmd_info(db, args):
    img = db.get_image(args.id)
    if not img:
        print(f"❌ Image #{args.id} not found")
        return
    tags = db.get_tags(args.id)

    print(f"═══ Image #{img['id']} ═══")
    print(f"  📁 Path:    {img['filepath']}")
    print(f"  📏 Size:    {img['width']}x{img['height']}  |  {img['file_size']:,} bytes")
    print(f"  🎨 Format:  {img['format']}")
    print(f"  ⭐ Rating:  {'★' * img['rating'] + '☆' * (5 - img['rating'])}")
    print(f"  🏷️  Tags:    {', '.join(tags) if tags else '(none)'}")
    print(f"  🎨 Color:   {img['dominant_color'] or '?'}")
    if img.get('palette'):
        palette = json.loads(img['palette'])
        print(f"  🎨 Palette: {' '.join(palette)}")
    if img.get('note'):
        print(f"  📝 Note:    {img['note']}")
    if img.get('created_at'):
        print(f"  📅 Created: {img['created_at']}")
    print(f"  📥 Imported:{img['imported_at']}")


@require_db
def cmd_tag(db, args):
    tags = [t.strip() for t in args.tags.split(',')]
    for tag in tags:
        if tag:
            db.add_tag(args.id, tag)
    all_tags = db.get_tags(args.id)
    print(f"✅ Tags: {', '.join(all_tags)}")


@require_db
def cmd_untag(db, args):
    tags = [t.strip() for t in args.tags.split(',')]
    for tag in tags:
        if tag:
            db.remove_tag(args.id, tag)
    all_tags = db.get_tags(args.id)
    print(f"✅ Tags: {', '.join(all_tags) if all_tags else '(none)'}")


@require_db
def cmd_rate(db, args):
    rating = max(0, min(5, args.rating))
    db.set_rating(args.id, rating)
    print(f"✅ Rating: {'★' * rating + '☆' * (5 - rating)}")


@require_db
def cmd_note(db, args):
    db.set_note(args.id, args.text)
    print("✅ Note saved")


@require_db
def cmd_color(db, args):
    hex_color = args.hex if args.hex.startswith('#') else f'#{args.hex}'
    rows = db.list_images(color=hex_color, limit=30)
    if not rows:
        print(f"(no images near {hex_color})")
        return
    print(f"🎨 Images near {hex_color}:")
    print(f"{'ID':>5}  {'Color':<8}  Name")
    print("-" * 50)
    for r in rows[:30]:
        fid, fpath, fname, w, h, fmt, rating, color = r
        dist = db._color_distance(color, hex_color) if color else 999
        print(f"{fid:>5}  {color or '?':<8}  {fname}  (Δ{dist:.0f})")


@require_db
def cmd_dupes(db, args):
    method = args.method or 'phash'
    threshold = args.threshold or (0 if method == 'md5' else 10)

    print(f"🔍 Finding duplicates (method={method}, threshold={threshold}) ...")
    groups = db.find_duplicates(method=method, threshold=threshold)

    if not groups:
        print("✅ No duplicates found")
        return

    total_dupes = sum(len(g['ids']) - 1 for g in groups)
    print(f"\n🔴 Found {len(groups)} duplicate groups ({total_dupes} extra copies):\n")

    for i, g in enumerate(groups, 1):
        print(f"── Group {i} ({len(g['ids'])} copies) ──")
        for j, (fid, path) in enumerate(zip(g['ids'], g['paths'])):
            marker = "👑" if j == 0 else "  "
            print(f"  {marker} #{fid}: {path}")
        print()


@require_db
def cmd_search(db, args):
    rows = db.search(args.keyword)
    if not rows:
        print(f"(no results for '{args.keyword}')")
        return
    print(f"🔍 Results for '{args.keyword}':")
    for r in rows:
        fid, fpath, fname, w, h, fmt, rating, color = r
        dims = f"{w}x{h}" if w and h else "?"
        print(f"  #{fid}  {'★' * rating:<5}  {dims:<10}  {color or '?':<8}  {fname}")


@require_db
def cmd_tags(db, args):
    rows = db.list_all_tags()
    if not rows:
        print("(no tags)")
        return
    print(f"{'Tag':<20}  Count")
    print("-" * 30)
    for name, count in rows:
        print(f"{name:<20}  {count}")


@require_db
def cmd_folder(db, args):
    if args.sub == 'create':
        fid = db.create_folder(args.name, args.parent)
        print(f"✅ Folder created: #{fid} '{args.name}'")
    elif args.sub == 'list':
        folders = db.list_folders(args.parent)
        if not folders:
            print("(no folders)")
        for fid, name in folders:
            print(f"  #{fid}: {name}")
    elif args.sub == 'set':
        # For 'set': name=image_id, image_id=folder_id (argparse quirk)
        img_id = int(args.name) if args.name else args.image_id
        fld_id = args.image_id if args.name else args.folder_id
        # Both ids are checked — a folder that does not exist would make
        # the image point at nothing, and the image itself has to be
        # there.
        try:
            img_id = int(img_id)
        except (TypeError, ValueError):
            print(f"❌ Invalid image id: {img_id}")
            return
        if img_id <= 0:
            print(f"❌ Invalid image id: {img_id}")
            return
        if fld_id is not None:
            try:
                fld_id = int(fld_id)
            except (TypeError, ValueError):
                print(f"❌ Invalid folder id: {fld_id}")
                return
            if fld_id <= 0:
                print(f"❌ Invalid folder id: {fld_id}")
                return
            if not db.folder_exists(fld_id):
                print(f"❌ Folder #{fld_id} not found")
                return
        if not db.get_image(img_id):
            print(f"❌ Image #{img_id} not found")
            return
        db.set_folder(img_id, fld_id)
        print(f"✅ Image #{img_id} moved to folder #{fld_id}")
    else:
        print("Usage: magpie folder {create|list|set} ...")


@require_db
def cmd_stats(db, args):
    s = db.stats()
    print("═══ Library Stats ═══")
    print(f"  📸 Images:  {s['total_images']}")
    print(f"  🏷️  Tags:    {s['total_tags']}")
    print(f"  📁 Folders: {s['total_folders']}")
    print("\n  Format breakdown:")
    for fmt, count in sorted(s['formats'].items(), key=lambda x: -x[1]):
        print(f"    {fmt or '?'}: {count}")
    print("\n  Rating distribution:")
    for rating in range(6):
        count = s['ratings'].get(rating, 0)
        bar = '█' * min(count, 30)
        print(f"    {'★' * rating + '☆' * (5 - rating)}: {count:>4}  {bar}")


@require_db
def cmd_delete(db, args):
    img = db.get_image(args.id)
    if not img:
        print(f"❌ Image #{args.id} not found")
        return
    fname = img['filename']
    if db.delete_image(args.id, delete_file=args.file):
        action = "deleted from disk and library" if args.file else "removed from library"
        print(f"✅ {fname} {action}")


def cmd_batch(args):
    db_path = get_db_path()
    if not os.path.isfile(db_path):
        print("❌ No library found")
        return
    db = ImageDB(db_path)
    try:
        img = db.get_image(args.id)
        if not img:
            print(f"❌ Image #{args.id} not found")
            return

        if args.sub == 'resize':
            try:
                w, h = map(int, args.size.split('x'))
            except Exception:
                print("❌ Size must be WxH (e.g. 800x600)")
                return
            if w <= 0 or h <= 0:
                print("❌ Size must be positive (e.g. 800x600)")
                return
            from PIL import Image
            with Image.open(img['filepath']) as source:
                resized = source.resize((w, h), Image.LANCZOS)
                # The original is **not** overwritten — the managed file
                # of a library image is the library's own copy, and
                # overwriting it in place would break the md5 invariant
                # (the file would no longer match the row that names it)
                # and would destroy the picture the user still has.
                # The resized picture is written as a new file and
                # imported as a new picture.
                out_dir = os.path.join(
                    os.path.dirname(os.path.abspath(db_path)), "images")
                os.makedirs(out_dir, exist_ok=True)
                stem = os.path.splitext(os.path.basename(img['filepath']))[0]
                out_path = os.path.join(out_dir, f"{stem}-{w}x{h}.png")
                resized.save(out_path, format="PNG")
            # Import new file
            new_id = db.import_image(out_path, folder_id=img.get('folder_id'))
            if not new_id:
                print(f"❌ Resized picture could not be imported: {out_path}")
                return
            print(f"✅ Resized to {w}x{h} → new picture #{new_id} ({out_path})")

        elif args.sub == 'convert':
            fmt = args.format.upper()
            from PIL import Image
            im = Image.open(img['filepath'])
            base = os.path.splitext(img['filepath'])[0]
            out_path = f"{base}.{fmt.lower()}"
            if im.mode == 'RGBA' and fmt == 'JPEG':
                im = im.convert('RGB')
            im.save(out_path, format=fmt)
            # Import new file
            new_id = db.import_image(out_path)
            print(f"✅ Converted → {out_path} (ID: #{new_id})")
        else:
            print("Usage: magpie batch {resize|convert} <id> <args>")
    finally:
        db.close()


def cmd_gallery(args):
    lib = os.path.abspath(os.path.expanduser(args.lib or DEFAULT_LIB))
    port = args.port
    if args.sub == "start":
        result = start_gallery(lib, port=port, host=args.host, watch=args.watch, timeout=args.timeout)
        state = "already running" if result.get("ready") and not result.get("started") else "started" if result.get("ready") else "starting"
        print(f"✅ Gallery {state}: {result['url']}")
        print(f"   Log: {result['log_file']}")
        if not result.get("ready"):
            print("   Not ready yet; check status or log.")
    elif args.sub == "status":
        result = gallery_status(lib, port=port)
        if result["ready"]:
            print(f"✅ Gallery ready: {result['url']}")
        elif result["running"]:
            print(f"⚠️  Gallery process running but not ready: pid {result['pid']}")
        else:
            print("Gallery is not running")
        print(f"   PID file: {result['pid_file']}")
        print(f"   Log: {result['log_file']}")
    elif args.sub == "stop":
        result = stop_gallery(lib, port=port)
        print("✅ Gallery stopped" if result.get("stopped") else "Gallery was not running")


# ── Main ────────────────────────────────────────────────────────────────────

def cmd_doctor(args):
    """``magpie doctor`` — the environment self-check."""
    from .doctor import main as doctor_main

    argv = []
    lib_path = getattr(args, 'doctor_lib', None) or getattr(args, 'lib', None)
    if lib_path:
        argv.extend(['--lib', lib_path])
    argv.extend(['--port', str(getattr(args, 'port', 8899))])
    return doctor_main(argv)


def main():
    parser = argparse.ArgumentParser(
        prog='magpie',
        description='Local Image Manager — Eagle-like CLI',
        formatter_class=argparse.RawDescriptionHelpFormatter,
    )
    parser.add_argument(
        '--lib',
        help=f'Library path (default: {default_library_dir()})',
    )

    sub = parser.add_subparsers(dest='command')

    # init
    p = sub.add_parser('init', help='Initialize library')
    p.add_argument('path', nargs='?', help='Library directory')
    p.add_argument('--force', action='store_true', help='Reinitialize (deletes data)')

    # import
    p = sub.add_parser('import', help='Import images from directory')
    p.add_argument('path', help='Directory to scan')
    p.add_argument('--no-recursive', action='store_true', help='Don\'t scan subdirectories')

    # list
    p = sub.add_parser('list', help='List images')
    p.add_argument('--folder', type=int)
    p.add_argument('--tag')
    p.add_argument('--rating', type=int)
    p.add_argument('--color')
    p.add_argument('--limit', type=int, default=50)
    p.add_argument('--offset', type=int)
    p.add_argument('--sort', default='imported_at DESC',
                   help='Sort order: %s' % ', '.join(SORT_CHOICES))

    # info
    p = sub.add_parser('info', help='Show image details')
    p.add_argument('id', type=int)

    # tag
    p = sub.add_parser('tag', help='Add tags')
    p.add_argument('id', type=int)
    p.add_argument('tags', help='Comma-separated tags')

    # untag
    p = sub.add_parser('untag', help='Remove tags')
    p.add_argument('id', type=int)
    p.add_argument('tags', help='Comma-separated tags')

    # rate
    p = sub.add_parser('rate', help='Set rating (1-5)')
    p.add_argument('id', type=int)
    p.add_argument('rating', type=int)

    # note
    p = sub.add_parser('note', help='Add/update note')
    p.add_argument('id', type=int)
    p.add_argument('text')

    # color
    p = sub.add_parser('color', help='Search by dominant color')
    p.add_argument('hex')

    # dupes
    p = sub.add_parser('dupes', help='Find duplicates')
    p.add_argument('--method', choices=['md5', 'phash', 'dhash'], default='phash')
    p.add_argument('--threshold', type=int, default=10)

    # search
    p = sub.add_parser('search', help='Full-text search')
    p.add_argument('keyword')

    # tags
    sub.add_parser('tags', help='List all tags')

    # folder
    p = sub.add_parser('folder', help='Folder management')
    p.add_argument('sub', choices=['create', 'list', 'set'])
    p.add_argument('name', nargs='?', help='Folder name (for create)')
    p.add_argument('--parent', type=int)
    p.add_argument('image_id', nargs='?', type=int, help='Image ID (for set)')
    p.add_argument('folder_id', nargs='?', type=int, help='Folder ID (for set)')

    # stats
    sub.add_parser('stats', help='Library statistics')

    # delete
    p = sub.add_parser('delete', help='Remove from library')
    p.add_argument('id', type=int)
    p.add_argument('--file', action='store_true', help='Also delete file from disk')

    # batch
    p = sub.add_parser('batch', help='Batch operations')
    p.add_argument('sub', choices=['resize', 'convert'])
    p.add_argument('id', type=int)
    p.add_argument('size', nargs='?', help='For resize: WxH')
    p.add_argument('format', nargs='?', help='For convert: png, jpg, webp, etc.')

    # gallery
    p = sub.add_parser('gallery', help='Manage the web gallery')
    p.add_argument('sub', choices=['start', 'status', 'stop'])
    p.add_argument('--port', type=int, default=8899)
    p.add_argument('--host', default='127.0.0.1')
    p.add_argument('--watch', help='Watch folder for auto-import')
    p.add_argument('--timeout', type=int, default=10, help='Seconds to wait for startup readiness')

    # doctor
    p = sub.add_parser(
        'doctor',
        help='Check the environment and print what is missing / how to fix it')
    p.add_argument('--lib', dest='doctor_lib', help='Library directory to check')
    p.add_argument('--port', type=int, default=8899, help='Gallery port to probe')

    args = parser.parse_args()

    if not args.command:
        parser.print_help()
        return

    commands = {
        'init': cmd_init,
        'import': cmd_import,
        'list': cmd_list,
        'info': cmd_info,
        'tag': cmd_tag,
        'untag': cmd_untag,
        'rate': cmd_rate,
        'note': cmd_note,
        'color': cmd_color,
        'dupes': cmd_dupes,
        'search': cmd_search,
        'tags': cmd_tags,
        'folder': cmd_folder,
        'stats': cmd_stats,
        'delete': cmd_delete,
        'batch': cmd_batch,
        'gallery': cmd_gallery,
        'doctor': cmd_doctor,
    }

    result = commands[args.command](args)
    if isinstance(result, int):
        return result
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
