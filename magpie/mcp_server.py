#!/usr/bin/env python3
"""
magpie MCP Server — Exposes local image management as MCP tools for agents.

Usage:
  magpie-mcp --lib "$HOME/Library/Application Support/Magpie"

MCP client config:
  command = "magpie-mcp"
  args = ["--lib", "/absolute/path/to/Library/Application Support/Magpie"]
"""

import sys
import os
import json
import argparse
from mcp.server import Server
from mcp.server.stdio import stdio_server
from mcp.types import Tool, TextContent

# Add skill dir to path so we can import db
SKILL_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, SKILL_DIR)

try:
    from .db import ImageDB
    from .defaults import default_library_dir
    from .gallery_process import start_gallery
except ImportError:
    from db import ImageDB
    from defaults import default_library_dir
    from gallery_process import start_gallery

# ── Global state ────────────────────────────────────────────────────────────
_lib_path = None
_db = None

def get_db():
    global _db, _lib_path
    if _db is None:
        if not _lib_path:
            raise RuntimeError("No library path set. Use --lib <path>")
            
        db_path = os.path.join(_lib_path, "library.db")
        # Auto-initialize library if it doesn't exist
        if not os.path.exists(_lib_path):
            os.makedirs(_lib_path, exist_ok=True)
            
        # Create empty db if it doesn't exist
        if not os.path.isfile(db_path):
            # The ImageDB constructor will automatically create the schema
            pass
            
        _db = ImageDB(db_path)
    return _db

# ── Tool definitions ────────────────────────────────────────────────────────

TOOLS = [
    Tool(
        name="image_import",
        description="Import images into the library. Default mode is 'managed' (copies files to library). Use 'reference' to track files in place.",
        inputSchema={
            "type": "object",
            "properties": {
                "directory": {
                    "type": "string",
                    "description": "Directory path to scan for images (recursive)."
                },
                "recursive": {
                    "type": "boolean",
                    "description": "Scan subdirectories (default: true)",
                    "default": True
                },
                "mode": {
                    "type": "string",
                    "enum": ["managed", "reference"],
                    "description": "managed = copy to library (default), reference = track in place",
                    "default": "managed"
                }
            },
            "required": ["directory"]
        }
    ),
    Tool(
        name="image_import_file",
        description="Import one local image file into the library and return its Magpie reference. Use this after an image generation tool returns a local file path.",
        inputSchema={
            "type": "object",
            "properties": {
                "path": {
                    "type": "string",
                    "description": "Absolute or ~/ local path to the generated image file."
                },
                "mode": {
                    "type": "string",
                    "enum": ["managed", "reference"],
                    "description": "managed = copy to library (default), reference = track in place",
                    "default": "managed"
                },
                "folder_id": {
                    "type": ["integer", "null"],
                    "description": "Optional destination folder ID."
                }
            },
            "required": ["path"]
        }
    ),
    Tool(
        name="image_list",
        description="List images in the library with optional filters.",
        inputSchema={
            "type": "object",
            "properties": {
                "tag": {"type": "string", "description": "Filter by tag name"},
                "rating_min": {"type": "integer", "description": "Minimum rating (1-5)"},
                "color": {"type": "string", "description": "Search by dominant color (e.g. '#ff0000' or 'red')"},
                "folder_id": {"type": "integer", "description": "Filter by folder ID"},
                "keyword": {"type": "string", "description": "Full-text search in filename, notes, and tags"},
                "limit": {"type": "integer", "description": "Max results (default: 50)", "default": 50},
                "offset": {"type": "integer", "description": "Pagination offset", "default": 0}
            }
        }
    ),
    Tool(
        name="image_info",
        description="Get detailed information about an image: dimensions, format, tags, rating, colors, notes, EXIF date.",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID from image_list"}
            },
            "required": ["image_id"]
        }
    ),
    Tool(
        name="image_tag",
        description="Add tags to an image (comma-separated).",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID"},
                "tags": {"type": "string", "description": "Comma-separated tag names (e.g. 'landscape,sunset,nature')"}
            },
            "required": ["image_id", "tags"]
        }
    ),
    Tool(
        name="image_untag",
        description="Remove tags from an image.",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID"},
                "tags": {"type": "string", "description": "Comma-separated tag names to remove"}
            },
            "required": ["image_id", "tags"]
        }
    ),
    Tool(
        name="image_rate",
        description="Set a star rating for an image (1-5).",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID"},
                "rating": {"type": "integer", "description": "Rating 1-5 (0 to clear)", "minimum": 0, "maximum": 5}
            },
            "required": ["image_id", "rating"]
        }
    ),
    Tool(
        name="image_note",
        description="Add or update a text note on an image.",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID"},
                "note": {"type": "string", "description": "Note text"}
            },
            "required": ["image_id", "note"]
        }
    ),
    Tool(
        name="image_rename",
        description="Rename an image's display filename in the Magpie library. This preserves the managed hash storage path.",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID"},
                "filename": {"type": "string", "description": "New filename. If no extension is provided, the current extension is kept."}
            },
            "required": ["image_id", "filename"]
        }
    ),
    Tool(
        name="image_blur",
        description="Apply a Gaussian blur to a library image and save the result as a NEW image. The original is never modified. To blur only the subject and keep the background sharp, pass 'region' with the subject's bounding box (x / y / width / height in pixels, or percentages like '30%'). Omit 'region' to blur the whole picture.",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID to blur"},
                "strength": {
                    "type": "integer",
                    "description": "Blur strength 1-100. The radius scales with the image's long edge, so the same value looks the same on a thumbnail and a 4K photo. Default 60.",
                    "default": 60
                },
                "region": {
                    "type": "object",
                    "description": "Optional region to blur — everything outside stays sharp. Give the subject's bounding box.",
                    "properties": {
                        "x": {"type": "number", "description": "Left edge in pixels, or a percentage string like '20%'"},
                        "y": {"type": "number", "description": "Top edge in pixels, or a percentage string like '20%'"},
                        "width": {"type": "number", "description": "Region width in pixels, or a percentage string"},
                        "height": {"type": "number", "description": "Region height in pixels, or a percentage string"}
                    }
                },
                "feather": {
                    "type": "integer",
                    "description": "Edge feather of the blurred region in pixels. Omit for an automatic value — a hard edge looks like a pasted overlay."
                },
                "folder_id": {
                    "type": ["integer", "null"],
                    "description": "Folder for the result. Defaults to the original image's folder."
                },
                "tag": {
                    "type": "string",
                    "description": "Optional tag for the result, e.g. 'blurred'"
                }
            },
            "required": ["image_id"]
        }
    ),
    Tool(
        name="image_search_by_color",
        description="Find images by dominant color (e.g. '#ff6b6b' for red, '#4ecdc4' for teal).",
        inputSchema={
            "type": "object",
            "properties": {
                "color": {"type": "string", "description": "Hex color like '#ff0000' or named like 'red'"},
                "limit": {"type": "integer", "description": "Max results", "default": 30}
            },
            "required": ["color"]
        }
    ),
    Tool(
        name="image_find_duplicates",
        description="Find duplicate or visually similar images using perceptual hashing.",
        inputSchema={
            "type": "object",
            "properties": {
                "method": {
                    "type": "string",
                    "enum": ["md5", "phash", "dhash"],
                    "description": "md5 = exact byte match, phash/dhash = perceptual (visually similar)",
                    "default": "phash"
                },
                "threshold": {
                    "type": "integer",
                    "description": "Max hash distance (0=exact, lower=stricter). Default: 0 for md5, 10 for phash/dhash"
                }
            }
        }
    ),
    Tool(
        name="image_stats",
        description="Get library statistics: total images, format breakdown, rating distribution, tag counts.",
        inputSchema={
            "type": "object",
            "properties": {}
        }
    ),
    Tool(
        name="image_delete",
        description="Remove an image from the library (optionally delete the file from disk).",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID to remove"},
                "delete_file": {"type": "boolean", "description": "Also delete from disk (default: false)", "default": False}
            },
            "required": ["image_id"]
        }
    ),
    Tool(
        name="image_all_tags",
        description="List all tags in the library with usage counts.",
        inputSchema={
            "type": "object",
            "properties": {}
        }
    ),
    Tool(
        name="image_folder_create",
        description="Create a new folder/collection in the library.",
        inputSchema={
            "type": "object",
            "properties": {
                "name": {"type": "string", "description": "Folder name"},
                "parent_id": {"type": "integer", "description": "Parent folder ID (optional)"}
            },
            "required": ["name"]
        }
    ),
    Tool(
        name="image_folder_set",
        description="Move an image to a folder.",
        inputSchema={
            "type": "object",
            "properties": {
                "image_id": {"type": "integer", "description": "Image ID"},
                "folder_id": {"type": "integer", "description": "Folder ID"}
            },
            "required": ["image_id", "folder_id"]
        }
    ),
    Tool(
        name="image_folder_rename",
        description="Rename a folder/collection.",
        inputSchema={
            "type": "object",
            "properties": {
                "folder_id": {"type": "integer", "description": "Folder ID"},
                "name": {"type": "string", "description": "New folder name"}
            },
            "required": ["folder_id", "name"]
        }
    ),
    Tool(
        name="image_folder_merge",
        description="Merge a source folder into another folder, or into Unfiled with target_id null. The source folder is removed.",
        inputSchema={
            "type": "object",
            "properties": {
                "source_id": {"type": "integer", "description": "Source folder ID to remove"},
                "target_id": {"type": ["integer", "null"], "description": "Target folder ID, or null for Unfiled"}
            },
            "required": ["source_id", "target_id"]
        }
    ),
    Tool(
        name="image_folder_delete",
        description="Delete a folder. Optionally delete contained image records and optionally delete files from disk.",
        inputSchema={
            "type": "object",
            "properties": {
                "folder_id": {"type": "integer", "description": "Folder ID"},
                "delete_images": {"type": "boolean", "description": "Delete contained image records instead of making them Unfiled", "default": False},
                "delete_files": {"type": "boolean", "description": "Also delete image files from disk when delete_images is true", "default": False}
            },
            "required": ["folder_id"]
        }
    ),
    Tool(
        name="image_gallery",
        description="Launch the local Magpie web gallery. Optionally set a watch_folder to auto-import new images. Open the returned URL in a browser.",
        inputSchema={
            "type": "object",
            "properties": {
                "port": {"type": "integer", "description": "Port (default: 8899)", "default": 8899},
                "watch_folder": {"type": "string", "description": "Watch folder for auto-import (e.g. ~/Downloads)"}
            }
        }
    ),
]

# ── Color name mapping ──────────────────────────────────────────────────────

COLOR_NAMES = {
    "red": "#ff0000", "orange": "#ff8800", "yellow": "#ffff00",
    "green": "#00ff00", "teal": "#008080", "cyan": "#00ffff",
    "blue": "#0000ff", "purple": "#800080", "pink": "#ff69b4",
    "magenta": "#ff00ff", "brown": "#8b4513", "white": "#ffffff",
    "black": "#000000", "gray": "#808080", "grey": "#808080",
}

def resolve_color(raw):
    raw = raw.strip().lower()
    if raw in COLOR_NAMES:
        return COLOR_NAMES[raw]
    if raw.startswith('#'):
        return raw
    return f'#{raw}'


def _validate_folder_id(db, folder_id):
    """The folder id as an integer, or ``None`` when it does not exist.

    A folder id that does not exist would make the import fail with an
    opaque SQLite error; the tool reports it as a bad argument instead.
    """
    try:
        value = int(folder_id)
    except (TypeError, ValueError):
        return None
    try:
        if not db.folder_exists(value):
            return None
    except Exception:
        return None
    return value


def _blur_image(db, arguments):
    """``image_blur`` 的实现。

    与对话里的同名工具共用 ``magpie/image_ops.py``，两边的糊度一致。
    """
    from . import image_ops

    image_id = arguments.get("image_id")
    try:
        new_id, box = image_ops.blur_and_import(
            db, image_id,
            strength=arguments.get("strength", 60),
            region=arguments.get("region"),
            feather=arguments.get("feather"),
            folder_id=arguments.get("folder_id"),
            tag=arguments.get("tag"),
        )
    except image_ops.ImageOpError as exc:
        return [TextContent(type="text", text=f"❌ {exc}")]

    new_image = db.get_image(new_id) or {}
    scope = f"region {box}" if box else "whole image"
    return [TextContent(
        type="text",
        text=f"✅ Blurred [#{image_id}] ({scope}) → new image [#{new_id}] "
             f"{new_image.get('filename', '')}. The original is unchanged.")]

# ── Server setup ────────────────────────────────────────────────────────────

async def run_tool(name, arguments):
    """Execute one tool and return its content blocks.

    The implementation lives here, apart from the protocol plumbing, so
    that the v1 and the v2 handlers of the MCP SDK share exactly one
    copy of it — the two SDK generations have incompatible handler
    signatures, but the tools behind them are the same.
    """
    db = get_db()
    try:
        if name == "image_import":
            directory = os.path.expanduser(arguments["directory"])
            recursive = arguments.get("recursive", True)
            mode = arguments.get("mode", "managed")
            # The mode decides whether the file is copied into the library
            # or tracked in place — an unknown value would make the import
            # behave in a way nobody asked for.
            if mode not in ("managed", "reference"):
                return [TextContent(type="text",
                    text="❌ Invalid mode: %s (expected 'managed' or 'reference')" % mode)]
            imported, skipped = db.import_directory(directory, recursive=recursive, mode=mode)
            mode_label = "📦 (copied)" if mode == "managed" else "🔗 (referenced)"
            return [TextContent(type="text", text=f"✅ Imported {imported} images {mode_label}, skipped {skipped} from {directory}")]

        elif name == "image_import_file":
            path = os.path.expanduser(arguments["path"])
            mode = arguments.get("mode", "managed")
            folder_id = arguments.get("folder_id")
            if mode not in ("managed", "reference"):
                return [TextContent(type="text",
                    text="❌ Invalid mode: %s (expected 'managed' or 'reference')" % mode)]
            if folder_id is not None:
                folder_id = _validate_folder_id(db, folder_id)
                if folder_id is None:
                    return [TextContent(type="text",
                        text="❌ Folder %s not found" % arguments.get("folder_id"))]
            if not os.path.isfile(path):
                return [TextContent(type="text", text=f"❌ File not found: {path}")]
            img_id = db.import_image(path, folder_id=folder_id, mode=mode)
            if not img_id:
                return [TextContent(type="text", text=f"❌ Could not import image: {path}")]
            img = db.get_image(img_id)
            tags = db.get_tags(img_id)
            dims = f"{img['width']}x{img['height']}" if img else "?"
            tag_text = f" | tags: {', '.join(tags)}" if tags else ""
            mode_label = "copied to library" if mode == "managed" else "referenced in place"
            return [TextContent(type="text", text=f"✅ Imported [#{img_id}] {img['filename']} ({dims}, {mode_label}){tag_text}")]

        elif name == "image_list":
            keyword = arguments.get("keyword")
            if keyword:
                rows = db.search(keyword)
            else:
                rows = db.list_images(
                    tag=arguments.get("tag"),
                    rating_min=arguments.get("rating_min"),
                    color=resolve_color(arguments["color"]) if arguments.get("color") else None,
                    folder_id=arguments.get("folder_id"),
                    limit=arguments.get("limit", 50),
                    offset=arguments.get("offset", 0),
                )
            if not rows:
                return [TextContent(type="text", text="(no images match)")]
            lines = [f"{'ID':>5} | {'Rating':<7} | {'Size':<10} | {'Color':<8} | Name"]
            lines.append("-" * 70)
            for r in rows:
                fid, fpath, fname, w, h, fmt, rating, color = r
                dims = f"{w}x{h}" if w and h else "?"
                # The rating is clamped to 0..5 — a row that predates the
                # clamp (or that came from another tool) would make the
                # star string raise a TypeError.
                stars = "★" * max(0, min(5, int(rating or 0)))
                lines.append(f"{fid:>5} | {stars+'☆'*(5-len(stars)):<7} | {dims:<10} | {color or '?':<8} | {fname}")
            return [TextContent(type="text", text="\n".join(lines))]

        elif name == "image_info":
            img = db.get_image(arguments["image_id"])
            if not img:
                return [TextContent(type="text", text=f"❌ Image #{arguments['image_id']} not found")]
            tags = db.get_tags(arguments["image_id"])
            info = [
                f"═══ Image #{img['id']} ═══",
                f"  📁 Path:    {img['filepath']}",
                f"  📏 Size:    {img['width']}x{img['height']} | {img['file_size']:,} bytes",
                f"  🎨 Format:  {img['format']}",
                f"  ⭐ Rating:  {'★'*img['rating'] + '☆'*(5-img['rating'])}",
                f"  🏷️  Tags:    {', '.join(tags) if tags else '(none)'}",
                f"  🎨 Color:   {img['dominant_color'] or '?'}",
            ]
            if img.get('palette'):
                palette = json.loads(img['palette'])
                info.append(f"  🎨 Palette: {' '.join(palette)}")
            if img.get('note'):
                info.append(f"  📝 Note:    {img['note']}")
            if img.get('created_at'):
                info.append(f"  📅 Created: {img['created_at']}")
            info.append(f"  📥 Imported: {img['imported_at']}")
            return [TextContent(type="text", text="\n".join(info))]

        elif name == "image_tag":
            tags = [t.strip() for t in arguments["tags"].split(",") if t.strip()]
            for tag in tags:
                db.add_tag(arguments["image_id"], tag)
            result = db.get_tags(arguments["image_id"])
            return [TextContent(type="text", text=f"✅ Tags: {', '.join(result)}")]

        elif name == "image_untag":
            tags = [t.strip() for t in arguments["tags"].split(",") if t.strip()]
            for tag in tags:
                db.remove_tag(arguments["image_id"], tag)
            result = db.get_tags(arguments["image_id"])
            return [TextContent(type="text", text=f"✅ Tags: {', '.join(result) if result else '(none)'}")]

        elif name == "image_rate":
            rating = max(0, min(5, arguments["rating"]))
            db.set_rating(arguments["image_id"], rating)
            return [TextContent(type="text", text=f"✅ Rating: {'★'*rating + '☆'*(5-rating)}")]

        elif name == "image_note":
            db.set_note(arguments["image_id"], arguments["note"])
            return [TextContent(type="text", text="✅ Note saved")]

        elif name == "image_rename":
            new_name = db.rename_image(arguments["image_id"], arguments["filename"])
            return [TextContent(type="text", text=f"✅ Image #{arguments['image_id']} renamed to {new_name}")]

        elif name == "image_blur":
            return _blur_image(db, arguments)

        elif name == "image_search_by_color":
            color = resolve_color(arguments["color"])
            rows = db.list_images(color=color, limit=arguments.get("limit", 30))
            if not rows:
                return [TextContent(type="text", text=f"(no images near {color})")]
            lines = [f"🎨 Images near {color}:", f"{'ID':>5} | {'Color':<8} | {'Δ':>4} | Name", "-" * 50]
            for r in rows[:30]:
                fid, fpath, fname, w, h, fmt, rating, c = r
                dist = db._color_distance(c, color) if c else 999
                lines.append(f"{fid:>5} | {c or '?':<8} | {dist:>4.0f} | {fname}")
            return [TextContent(type="text", text="\n".join(lines))]

        elif name == "image_find_duplicates":
            method = arguments.get("method", "phash")
            threshold = arguments.get("threshold")
            if threshold is None:
                threshold = 0 if method == "md5" else 10
            groups = db.find_duplicates(method=method, threshold=threshold)
            if not groups:
                return [TextContent(type="text", text="✅ No duplicates found")]
            total_dupes = sum(len(g['ids']) - 1 for g in groups)
            lines = [f"🔴 {len(groups)} groups ({total_dupes} extra copies):", ""]
            for i, g in enumerate(groups, 1):
                lines.append(f"── Group {i} ({len(g['ids'])} copies, method={method}) ──")
                for j, (fid, path) in enumerate(zip(g['ids'], g['paths'])):
                    marker = "👑" if j == 0 else "  "
                    lines.append(f"  {marker} #{fid}: {os.path.basename(path)}")
            return [TextContent(type="text", text="\n".join(lines))]

        elif name == "image_stats":
            s = db.stats()
            lines = [
                "═══ Library Stats ═══",
                f"  📸 Images:  {s['total_images']}",
                f"  🏷️  Tags:    {s['total_tags']}",
                f"  📁 Folders: {s['total_folders']}",
                "", "  Format breakdown:",
            ]
            for fmt, count in sorted(s['formats'].items(), key=lambda x: -x[1]):
                lines.append(f"    {fmt or '?'}: {count}")
            lines.append("")
            lines.append("  Rating distribution:")
            for rating in range(6):
                count = s['ratings'].get(rating, 0)
                bar = '█' * min(count, 30)
                lines.append(f"    {'★'*rating + '☆'*(5-rating)}: {count:>4}  {bar}")
            return [TextContent(type="text", text="\n".join(lines))]

        elif name == "image_delete":
            img = db.get_image(arguments["image_id"])
            if not img:
                return [TextContent(type="text", text=f"❌ Image #{arguments['image_id']} not found")]
            delete_file = arguments.get("delete_file", False)
            db.delete_image(arguments["image_id"], delete_file=delete_file)
            action = "deleted from disk and library" if delete_file else "removed from library"
            return [TextContent(type="text", text=f"✅ {img['filename']} {action}")]

        elif name == "image_all_tags":
            rows = db.list_all_tags()
            if not rows:
                return [TextContent(type="text", text="(no tags)")]
            lines = [f"{'Tag':<20} | Count", "-" * 30]
            for name, count in rows:
                lines.append(f"{name:<20} | {count}")
            return [TextContent(type="text", text="\n".join(lines))]

        elif name == "image_folder_create":
            fid = db.create_folder(arguments["name"], arguments.get("parent_id"))
            return [TextContent(type="text", text=f"✅ Folder #{fid} '{arguments['name']}' created")]

        elif name == "image_folder_set":
            db.set_folder(arguments["image_id"], arguments["folder_id"])
            return [TextContent(type="text", text=f"✅ Image #{arguments['image_id']} → folder #{arguments['folder_id']}")]

        elif name == "image_folder_rename":
            new_name = db.rename_folder(arguments["folder_id"], arguments["name"])
            return [TextContent(type="text", text=f"✅ Folder #{arguments['folder_id']} renamed to {new_name}")]

        elif name == "image_folder_merge":
            moved = db.merge_folder(arguments["source_id"], arguments.get("target_id"))
            target = arguments.get("target_id")
            return [TextContent(type="text", text=f"✅ Merged folder #{arguments['source_id']} into {'Unfiled' if target is None else 'folder #'+str(target)} ({moved} images moved)")]

        elif name == "image_folder_delete":
            affected = db.delete_folder(
                arguments["folder_id"],
                delete_images=arguments.get("delete_images", False),
                delete_files=arguments.get("delete_files", False),
            )
            action = "deleted images and files" if arguments.get("delete_files", False) else "deleted image records" if arguments.get("delete_images", False) else "made images Unfiled"
            return [TextContent(type="text", text=f"✅ Deleted folder #{arguments['folder_id']} ({affected} images affected; {action})")]

        elif name == "image_gallery":
            port = arguments.get("port", 8899)
            watch = arguments.get("watch_folder")
            # The port is a TCP port — anything outside of the registered
            # range is a bad argument, not a server failure.
            try:
                port = int(port)
            except (TypeError, ValueError):
                return [TextContent(type="text",
                    text="❌ Invalid port: %s (expected an integer)" % arguments.get("port"))]
            if port < 1024 or port > 65535:
                return [TextContent(type="text",
                    text=f"❌ Invalid port: {port} (expected 1024-65535)")]
            result = start_gallery(_lib_path, port=port, watch=watch, timeout=10)
            watch_info = f"\nWatching: {watch}" if watch else ""
            if result.get("ready"):
                state = "already running" if not result.get("started") else "started"
                return [TextContent(type="text", text=f"Gallery {state} at {result['url']}{watch_info}\nLog: {result['log_file']}\n\nOpen this URL in a browser.")]
            return [TextContent(type="text", text=f"❌ Gallery did not become ready within 10 seconds at {result['url']}{watch_info}.\nLog: {result['log_file']}")]

        else:
            return [TextContent(type="text", text=f"Unknown tool: {name}")]

    except Exception as e:
        # A **parameter** mistake and an **internal** failure are told
        # apart: the caller can fix the first one and must report the
        # second one. Both used to say the same thing, so a broken
        # argument was reported as a crash of the server.
        if isinstance(e, (ValueError, TypeError, KeyError)):
            return [TextContent(type="text",
                text=f"❌ Invalid arguments: {e}")]
        return [TextContent(type="text", text=f"❌ Error: {e}")]


# ── The MCP server ────────────────────────────────────────────────────────
#
# The MCP SDK changed its low-level server between v1 and v2:
#
#   * v1 registers the handlers with **decorators** — ``@app.list_tools()``
#     and ``@app.call_tool()`` — and the handler takes the tool's own
#     arguments (``name``, ``arguments``).
#   * v2 dropped those decorators. The handlers are passed to the
#     constructor (``on_list_tools`` / ``on_call_tool``) and they take the
#     request context plus the *request parameters*; the answers are
#     ``ListToolsResult`` / ``CallToolResult`` objects rather than bare
#     lists of content blocks.
#
# The v1 decorators are gone in v2, so the old code raised
# ``AttributeError: 'Server' object has no attribute 'list_tools'`` at
# import time — which took the whole MCP entry point down with it.
#
# Both generations are supported here: the tool *implementations* live in
# ``run_tool`` and are shared, and only the thin protocol layer differs.

def _build_app():
    """The MCP server, wired to whichever SDK generation is installed."""
    if hasattr(Server, "list_tools"):
        # ── MCP v1: the decorator API ────────────────────────────────
        server = Server("magpie")

        @server.list_tools()
        async def _list_tools():
            return TOOLS

        @server.call_tool()
        async def _call_tool(name: str, arguments: dict):
            return await run_tool(name, arguments or {})

        return server

    # ── MCP v2: the constructor API ─────────────────────────────────
    from mcp.types import CallToolResult, ListToolsResult

    async def _on_list_tools(ctx, params):
        return ListToolsResult(tools=TOOLS)

    async def _on_call_tool(ctx, params):
        content = await run_tool(params.name, params.arguments or {})
        return CallToolResult(content=content)

    return Server(
        "magpie",
        on_list_tools=_on_list_tools,
        on_call_tool=_on_call_tool,
    )


app = _build_app()


# ── Entry point ─────────────────────────────────────────────────────────────

async def main():
    global _lib_path
    parser = argparse.ArgumentParser(description="magpie MCP Server")
    parser.add_argument(
        "--lib",
        default=default_library_dir(),
        help=f"Path to image library (default: {default_library_dir()})",
    )
    args, _ = parser.parse_known_args()
    _lib_path = os.path.abspath(args.lib)

    # Auto-initialize library if not exists
    if not os.path.isdir(_lib_path):
        os.makedirs(_lib_path, exist_ok=True)
    db_path = os.path.join(_lib_path, "library.db")
    if not os.path.exists(db_path):
        ImageDB(db_path)  # creates schema
        os.makedirs(os.path.join(_lib_path, "images"), exist_ok=True)

    async with stdio_server() as (read_stream, write_stream):
        await app.run(read_stream, write_stream, app.create_initialization_options())


def cli():
    import asyncio

    asyncio.run(main())


if __name__ == "__main__":
    cli()
