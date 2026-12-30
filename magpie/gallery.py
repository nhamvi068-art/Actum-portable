#!/usr/bin/env python3
"""
Magpie Gallery — Local web UI with Eagle-like waterfall layout.
FastAPI + vanilla HTML/JS. No JS framework dependencies.

Usage:
    magpie-gallery --lib "$HOME/Library/Application Support/Magpie" --port 8899
"""

import sys
import os
import io
import json
import base64
import binascii
import argparse
import mimetypes
import hashlib
import asyncio
import platform
import re
import socket
import subprocess
import shutil
import tempfile
import threading
import time
import uuid
import zipfile
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlparse

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
try:
    from .db import ImageDB
    from .defaults import default_library_dir
    from . import __version__
    from .db import (
        DEFAULT_PROVIDER_ID,
        TUZI_MANAGED_PROVIDER_PREFIX,
        BUILT_IN_PROVIDER_IDS,
    )
except ImportError:
    from db import ImageDB
    from defaults import default_library_dir
    import __init__
    from db import (
        DEFAULT_PROVIDER_ID,
        TUZI_MANAGED_PROVIDER_PREFIX,
        BUILT_IN_PROVIDER_IDS,
    )
    __version__ = __init__.__version__

try:
    from . import api_config
except ImportError:
    import api_config

try:
    from . import task_queue
except ImportError:
    import task_queue

try:
    from . import pricing
except ImportError:
    import pricing

try:
    from . import tuzi
except ImportError:
    import tuzi

try:
    from . import task_events
except ImportError:
    import task_events

try:
    from . import task_prefill
except ImportError:
    import task_prefill

try:
    from . import chat
except ImportError:
    import chat

try:
    from . import skills
except ImportError:
    import skills

try:
    from . import prompts
except ImportError:
    import prompts

try:
    from . import styles as styles_lib
except ImportError:
    import styles as styles_lib

try:
    from . import amazon_extract
except ImportError:
    import amazon_extract

try:
    from . import batch_canvas
except ImportError:
    import batch_canvas

try:
    from . import batch_prompts
except ImportError:
    import batch_prompts

try:
    from . import batch_extract
except ImportError:
    import batch_extract

try:
    from . import setup_wizard
except ImportError:
    import setup_wizard

try:
    from . import image_segments
except ImportError:
    import image_segments

try:
    from . import image_http
except ImportError:
    import image_http

try:
    from . import image_errors
except ImportError:
    import image_errors

try:
    from . import prompt_split
except ImportError:
    import prompt_split

try:
    from . import layers as layers_module
except ImportError:
    import layers as layers_module

# ``batch_extract`` 的作业跑在后台线程里，要拿到图库。它不直接 import
# 这里（会循环导入），而是调一个 getter —— 而且 getter 必须是**调用时**
# 才读 ``_db``：测试里会换掉 ``gallery._db``，启动流程里也会重新赋值。
batch_extract.set_db_getter(lambda: _db)


try:
    from . import reference_hints
except ImportError:
    import reference_hints

try:
    from . import pixso_bridge
except ImportError:
    import pixso_bridge

from fastapi import FastAPI, Query, HTTPException, Request
from fastapi.responses import (HTMLResponse, FileResponse, JSONResponse,
                               Response, StreamingResponse)
from fastapi.staticfiles import StaticFiles
import uvicorn

app = FastAPI(title="Magpie Gallery")
_db = None
_lib_path = None
_db_lock = threading.Lock()
_import_jobs = {}
_import_jobs_lock = threading.Lock()
_import_executor = ThreadPoolExecutor(max_workers=2)
_task_queue = None
IMPORT_JOB_RETENTION_SECONDS = 3600
MAGPIE_SIGNATURE_HEADER = "HarrisonCUI-2026"
IMAGE_EXTENSIONS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".tiff", ".tif",
    ".svg", ".ico", ".heic", ".heif", ".avif"
}


@app.middleware("http")
async def add_cache_headers(request: Request, call_next):
    response = await call_next(request)
    if request.url.path.startswith("/static/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


# ── The same-origin guard ───────────────────────────────────────────────
#
# The gallery is a local server without an authentication layer: anyone
# who can reach the port can use it. That is fine for a server bound to
# 127.0.0.1 — but a web page the user happens to have open in the same
# browser can also reach it, because the browser happily sends a
# ``no-cors`` POST to ``http://127.0.0.1:8899/...``. So a random site
# could spend the user's API credits (``POST /api/chat/...``), abort a
# running generation (``POST /api/chat/.../stop``) or delete pictures
# (``DELETE /api/images/...``).
#
# The browser always sends an ``Origin`` header on a cross-origin
# request (and on every CORS request), so refusing the ones whose origin
# is not the server's own closes the hole without asking the user for a
# token. A request **without** an ``Origin`` header is a direct one
# (curl, the desktop shell, the MCP server) and is allowed through.
#
# The guard is skipped for the ``OPTIONS`` preflight — the browser
# sends that itself, and the answer is a 405 anyway.
_ALLOWED_ORIGIN_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]"}


def _origin_is_local(origin):
    """Whether the ``Origin`` header points at this machine."""
    if not origin:
        return True
    try:
        host = urlparse(origin).hostname
    except ValueError:
        return False
    if not host:
        return False
    host = host.lower()
    if host in _ALLOWED_ORIGIN_HOSTS:
        return True
    # A LAN address is the user's own machine too — the server may have
    # been started with ``--host 0.0.0.0`` on purpose.
    return _is_private_host(host)


# ── Local Pixso plugin dev-server launcher ──────────────────────────────
#
# The settings page offers a real "启动插件服务" button: Magpie's own
# backend spawns ``npm run dev`` in ``pixso-plugin`` (a detached local
# process) when the 5201 dev-server is not already listening. Browsers
# cannot spawn processes themselves, so the server is the only place this
# can happen safely. Only loopback callers may trigger it.

PIXSO_DEV_PORT = 5201
PIXSO_PLUGIN_DIR_NAME = "pixso-plugin"
_pixso_dev_lock = threading.Lock()
_pixso_dev_proc = None


def _pixso_plugin_dir():
    """Locate the ``pixso-plugin`` directory next to the Magpie source."""
    here = Path(__file__).resolve().parent
    for candidate in (here.parent / PIXSO_PLUGIN_DIR_NAME,
                      here / PIXSO_PLUGIN_DIR_NAME,
                      Path.cwd() / PIXSO_PLUGIN_DIR_NAME):
        if (candidate / "package.json").is_file():
            return candidate
    return None


def _port_listening(port):
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        sock.settimeout(0.4)
        return sock.connect_ex(("127.0.0.1", port)) == 0


def _pixso_dev_status():
    """Whether the plugin dev-server is reachable on 5201."""
    global _pixso_dev_proc
    if _pixso_dev_proc is not None and _pixso_dev_proc.poll() is not None:
        _pixso_dev_proc = None
    return {
        "running": _port_listening(PIXSO_DEV_PORT),
        "port": PIXSO_DEV_PORT,
        "url": f"http://localhost:{PIXSO_DEV_PORT}",
        "pid": _pixso_dev_proc.pid if _pixso_dev_proc else None,
        "plugin_dir": str(_pixso_plugin_dir() or ""),
    }


def _start_pixso_dev():
    """Open a visible terminal window running ``npm run dev`` in ``pixso-plugin``.

    The settings launcher pops up a real command window instead of hiding the
    dev-server in the background, so the user sees the hot-reload log and can
    stop the service simply by closing that window. Only loopback callers may
    reach the endpoint that invokes this.
    """
    global _pixso_dev_proc
    plugin_dir = _pixso_plugin_dir()
    if plugin_dir is None:
        return {"ok": False, "error": "找不到 pixso-plugin 目录"}
    if not (plugin_dir / "node_modules").is_dir():
        return {"ok": False, "error": "插件依赖未安装，请先运行 npm install"}
    if _port_listening(PIXSO_DEV_PORT):
        return {"ok": True, "opened": False, "status": _pixso_dev_status()}

    # Quoted for cmd.exe; a path with spaces stays intact inside the command.
    quoted_dir = '"' + str(plugin_dir).replace('"', '') + '"'
    if os.name == "nt":
        wt = shutil.which("wt.exe") or shutil.which("wt")
        cmd = f"cd /d {quoted_dir} && npm run dev"
        if wt:
            args = [wt, "-w", "0", "cmd.exe", "/k", cmd]
        else:
            args = ["cmd.exe", "/c", "start", "Magpie Pixso 插件服务",
                    "cmd.exe", "/k", cmd]
    elif sys.platform == "darwin":
        script = f"cd {quoted_dir} && npm run dev"
        args = ["osascript", "-e",
                f'tell application "Terminal" to do script "{script}"']
    else:
        cmd = f"cd {quoted_dir} && npm run dev; exec bash"
        args = []
        for term in ("x-terminal-emulator", "gnome-terminal", "xfce4-terminal",
                     "konsole", "xterm"):
            exe = shutil.which(term)
            if exe:
                args = [exe, "-e", "bash", "-lc", cmd]
                break
    if not args:
        return {"ok": False, "error": "找不到可用的终端程序，请手动打开终端运行 npm run dev"}

    creationflags = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    if os.name == "nt":
        creationflags |= getattr(subprocess, "CREATE_NEW_CONSOLE", 0)
    try:
        proc = subprocess.Popen(
            args,
            cwd=str(plugin_dir),
            creationflags=creationflags,
            close_fds=True,
        )
    except OSError as exc:
        return {"ok": False, "error": f"启动失败：{exc}"}
    with _pixso_dev_lock:
        _pixso_dev_proc = proc
    return {"ok": True, "opened": True, "status": _pixso_dev_status(),
            "message": "已打开命令窗口并启动 npm run dev；窗口里能看到热更新日志，关闭该窗口即停止插件服务。"}


def _is_private_host(host):
    """Whether the host is a private / loopback address."""
    import ipaddress
    try:
        ip = ipaddress.ip_address(host)
    except ValueError:
        return False
    return bool(ip.is_private or ip.is_loopback or ip.is_link_local)


@app.middleware("http")
async def block_cross_origin_requests(request: Request, call_next):
    """Refuse a request that came from another origin.

    A cross-origin ``POST`` from a web page is the CSRF hole; the read
    endpoints are not a problem (the browser will not hand their answer
    to the other page), so only the *mutating* methods are checked.

    The local Pixso plugin gets a narrow exception: only its loopback /
    ``null`` origin and only the bridged paths, and every write must
    carry the library's bridge token. Everything else keeps the strict
    default behavior.
    """
    origin = request.headers.get("origin")
    path = request.url.path
    # The gallery itself (served on the same host/port as this API) is
    # same-origin and must never be challenged for the Pixso bridge token,
    # even on endpoints shared with the plugin such as POST /api/tasks.
    same_origin = False
    if origin:
        try:
            parsed = urlparse(origin)
            same_origin = (
                parsed.scheme in ("http", "https")
                and parsed.hostname in _ALLOWED_ORIGIN_HOSTS
                and parsed.port == request.url.port
            )
        except ValueError:
            same_origin = False
    bridged = (
        not same_origin
        and pixso_bridge.is_bridged_path(path)
        and pixso_bridge.is_bridge_origin(origin)
    )

    if request.method == "OPTIONS" and bridged:
        return Response(status_code=204, headers=pixso_bridge.cors_headers(origin))

    if request.method in ("GET", "HEAD", "OPTIONS"):
        response = await call_next(request)
        if bridged:
            for key, value in pixso_bridge.cors_headers(origin).items():
                response.headers[key] = value
        return response

    if bridged:
        if pixso_bridge.is_bridged_write(path):
            if not pixso_bridge.check_bridge_token(request, _lib_path):
                return JSONResponse(
                    {"ok": False, "error": "Pixso 桥接令牌无效"},
                    status_code=403,
                    headers=pixso_bridge.cors_headers(origin),
                )
        response = await call_next(request)
        for key, value in pixso_bridge.cors_headers(origin).items():
            response.headers[key] = value
        return response

    if origin and not _origin_is_local(origin):
        return JSONResponse(
            {"ok": False, "error": "跨站请求被拒绝"},
            status_code=403,
        )
    return await call_next(request)


@app.get("/api/pixso-bridge/status")
def pixso_bridge_status(request: Request):
    """Report whether the local Pixso plugin dev-server is reachable."""
    if request.client and not _origin_is_local(request.client.host) and not (
        _is_private_host(request.client.host) or request.client.host in ("testserver", "testclient")
    ):
        raise HTTPException(status_code=403)
    return _pixso_dev_status()


@app.post("/api/pixso-bridge/start")
def pixso_bridge_start(request: Request):
    """Start the local Pixso plugin dev-server on 5201 (loopback only)."""
    if request.client and not _origin_is_local(request.client.host) and not (
        _is_private_host(request.client.host) or request.client.host in ("testserver", "testclient")
    ):
        raise HTTPException(status_code=403)
    result = _start_pixso_dev()
    return JSONResponse(result, status_code=200 if result.get("ok") else 500)


@app.get("/api/pixso-bridge/token")
def pixso_bridge_token(request: Request):
    """Expose the local bridge token so the Pixso panel can pair once.

    Only loopback requests may read it — a remote page must never be able
    to obtain the token. The plugin UI copies this value into its own
    settings (its ``null``-origin iframe cannot use localStorage).
    """
    if request.client and not _origin_is_local(request.client.host) and not (
        _is_private_host(request.client.host) or request.client.host in ("testserver", "testclient")
    ):
        raise HTTPException(status_code=403)
    return {"token": pixso_bridge.bridge_token(_lib_path)}


# 主图库当前打开的项目文件夹，供 Pixso 插件跟随回存。
# 由主图库在 publishGalleryContext 时上报，插件侧只读取。
_PIXSO_FOLDER_CONTEXT = {"folderId": None, "folderName": ""}


@app.get("/api/pixso-bridge/folder-context")
def pixso_bridge_folder_context(request: Request):
    """Return the folder currently open in the main gallery (loopback only)."""
    if request.client and not _origin_is_local(request.client.host) and not (
        _is_private_host(request.client.host) or request.client.host in ("testserver", "testclient")
    ):
        raise HTTPException(status_code=403)
    return dict(_PIXSO_FOLDER_CONTEXT)


@app.post("/api/pixso-bridge/folder-context")
async def pixso_bridge_set_folder_context(request: Request):
    """Update the folder currently open in the main gallery.

    Same-origin gallery calls are allowed directly; bridged origins need the
    bridge token (enforced by ``block_cross_origin_requests``).
    """
    if request.client and not _origin_is_local(request.client.host) and not (
        _is_private_host(request.client.host) or request.client.host in ("testserver", "testclient")
    ):
        raise HTTPException(status_code=403)
    try:
        body = await request.json()
    except Exception:
        return JSONResponse({"error": "Invalid JSON"}, status_code=400)
    if not isinstance(body, dict):
        return JSONResponse({"error": "Invalid body"}, status_code=400)
    raw_id = body.get("folderId")
    folder_id = None
    if raw_id is not None and raw_id != "":
        try:
            folder_id = int(raw_id)
        except (TypeError, ValueError):
            return JSONResponse({"error": "Invalid folderId"}, status_code=400)
    name = str(body.get("folderName") or "")[:200]
    _PIXSO_FOLDER_CONTEXT["folderId"] = folder_id
    _PIXSO_FOLDER_CONTEXT["folderName"] = name
    return dict(_PIXSO_FOLDER_CONTEXT)


@app.get("/api/pixso-bridge/models")
def pixso_bridge_models(request: Request):
    """Return ready-to-use image generation models and their parameter schema.

    API keys never leave the server — only the encoded ``providerId::model``
    option values that ``/api/tasks`` expects, vendor metadata for the
    three-column model menu, and the same parameter catalogue the main
    gallery's input bar uses.
    """
    if request.client and not _origin_is_local(request.client.host) and not (
        _is_private_host(request.client.host) or request.client.host in ("testserver", "testclient")
    ):
        raise HTTPException(status_code=403)
    _ensure_seed_providers()
    active = ""
    try:
        stored = _db.get_setting(AI_CONFIG_SETTING_KEY) or {}
        cfg = api_config.build_ai_config(stored, _db.list_providers(), _active_preset())
        active = str(cfg.get("imageModel") or cfg.get("preferences", {}).get("imageModel") or "")
    except Exception:
        active = ""
    options = []
    for provider in _db.list_providers():
        if provider.get("enabled") is False or not api_config.provider_ready(provider):
            continue
        provider_id = provider.get("id", "")
        provider_name = provider.get("name") or provider_id
        for model in (provider.get("models") or []):
            name = model.get("name") if isinstance(model, dict) else str(model)
            if not name:
                continue
            cap = model.get("capability") if isinstance(model, dict) else ""
            if cap and cap != "image":
                continue
            value = api_config.encode_channel_model(provider_id, name)
            options.append({
                "value": value,
                "label": f"{name}（{provider_name}）",
                "model": name,
                "providerId": provider_id,
                "providerName": provider_name,
                "displayLabel": (model.get("label") if isinstance(model, dict) else "") or "",
                "shortLabel": (model.get("shortLabel") if isinstance(model, dict) else "") or "",
                "shortCode": (model.get("shortCode") if isinstance(model, dict) else "") or "",
                "vendor": api_config.model_vendor(name) if hasattr(api_config, "model_vendor") else "other",
            })
    options.sort(key=lambda item: (0 if item["value"] == active else 1, item["label"]))
    return {"models": options, "defaultModel": active, "params": _pixso_model_params(options)}


def _pixso_model_params(options):
    """Load the gallery's ``model-config.js`` catalogue in Node for parameter schemas.

    Returns a map keyed by model name (e.g. ``gemini-nano-banana-3``) so the
    plugin can render the exact same 参数 menu as the main input bar without
    duplicating the parameter table.
    """
    import json
    import subprocess
    from pathlib import Path

    static_dir = Path(__file__).resolve().parent / "static"
    script = static_dir / "model-config.js"
    catalog = static_dir / "model-catalog.js"
    if not script.is_file() or not catalog.is_file():
        return {}
    names = sorted({item["model"] for item in options if item.get("model")})
    if not names:
        return {}
    runner = r"""
const fs = require('fs');
const path = require('path');
const dir = process.argv[1];
global.window = global;
eval(fs.readFileSync(path.join(dir, 'model-catalog.js'), 'utf8'));
eval(fs.readFileSync(path.join(dir, 'model-config.js'), 'utf8'));
const VENDORS = [
  ['openai', 'OpenAI', 'O', ['gpt-', 'gpt4', 'gpt-4', 'dall-e', 'dalle', 'o1', 'o3', 'sora', 'gpt-image', 'chatgpt']],
  ['anthropic', 'Anthropic', 'A', ['claude', 'sonnet', 'opus', 'haiku']],
  ['google', 'Google', 'G', ['gemini', 'imagen', 'veo', 'nano-banana', 'gemma']],
  ['deepseek', 'DeepSeek', 'D', ['deepseek']],
  ['xai', 'xAI', 'X', ['grok']],
  ['midjourney', 'Midjourney', 'M', ['midjourney']],
  ['stability', 'Stability AI', 'S', ['stable-diffusion', 'sdxl', 'stability']],
  ['black-forest-labs', 'Black Forest Labs', 'B', ['flux']],
  ['ideogram', 'Ideogram', 'I', ['ideogram']],
  ['recraft', 'Recraft', 'R', ['recraft']],
  ['runway', 'Runway', 'R', ['runway']],
  ['kling', 'Kling', 'K', ['kling']],
  ['minimax', 'MiniMax', 'M', ['minimax', 'hailuo']],
  ['wan', '通义万相', '个', ['wan2', 'wan-2', 'wanx']],
  ['luma', 'Luma', 'L', ['luma', 'dream-machine']],
  ['pika', 'Pika', 'P', ['pika']],
  ['moonshot', 'Moonshot', 'M', ['kimi', 'moonshot']],
  ['zhipu', '智谱', '景', ['glm', 'zhipu', 'cogview']],
  ['qwen', '通义千问', '卡', ['qwen', 'tongyi', 'wanx-v2']],
  ['mistral', 'Mistral', 'M', ['mistral']],
  ['meta', 'Meta', 'M', ['llama']],
  ['cohere', 'Cohere', 'C', ['command-r', 'cohere']],
  ['bytedance', '字节跳动', '字', ['seedream', 'doubao']],
  ['baidu', '百度', '白', ['ernie', 'wenxin']],
];
function vendorOf(name) {
  const lower = String(name || '').toLowerCase();
  for (const [key, label, mark, tokens] of VENDORS) {
    if (tokens.some((t) => lower.includes(t))) return { key, label, mark };
  }
  return { key: 'other', label: '其他', mark: '?' };
}
const options = JSON.parse(process.argv[2]);
const vendors = {};
const params = {};
for (const opt of options) {
  vendors[opt.value] = vendorOf(opt.model);
  try {
    params[opt.model] = (window.MagpieModelConfig && typeof window.MagpieModelConfig.getCompatibleParams === 'function')
      ? window.MagpieModelConfig.getCompatibleParams(opt.model) || [] : [];
  } catch (e) { params[opt.model] = []; }
}
process.stdout.write(JSON.stringify({ vendors, params }));
"""
    try:
        proc = subprocess.run(
            ["node", "-e", runner, str(static_dir), json.dumps(options)],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=8,
            check=True,
        )
        data = json.loads(proc.stdout or "{}")
    except Exception:
        return {}
    vendor_map = data.get("vendors") or {}
    for item in options:
        vendor = vendor_map.get(item["value"]) or {"key": "other", "label": "其他", "mark": "?"}
        item["vendor"] = vendor.get("key") or "other"
        item["vendorLabel"] = vendor.get("label") or "其他"
        item["vendorMark"] = vendor.get("mark") or "?"
    return data.get("params") or {}


# ═══════════════════════════════════════════════════════════════# API
# ═══════════════════════════════════════════════════════════════

#: ``/api/stats`` 的结果缓存多久（秒）。
#:
#: 这个接口每次要对 images 全表扫三遍（每行还带图层可见性的 json_each
#: 判断）。页面刷新、轮询、切项目都会调到它，同一秒里重复算好几遍纯属
#: 浪费；几秒钟的缓存对界面来说完全看不出差别 —— 画廊本来就是每 5 秒
#: 轮询一次变化，新鲜度的粒度是一样的。
_STATS_TTL_SECONDS = 5.0
_STATS_CACHE = {"at": 0.0, "value": None}


def _invalidate_stats():
    """Drop the cached stats — called after an import or a delete.

    Without this the counters (and the sidebar's total) would keep
    showing the pre-upload numbers for up to ``_STATS_TTL_SECONDS``,
    which is exactly the moment the user is looking at them.
    """
    _STATS_CACHE["value"] = None
    _STATS_CACHE["at"] = 0.0


@app.get("/api/stats")
async def stats():
    now = time.monotonic()
    cached = _STATS_CACHE["value"]
    if cached is not None and (now - _STATS_CACHE["at"]) < _STATS_TTL_SECONDS:
        return cached
    try:
        _visible = " WHERE " + _db._layer_visible_clause()
        total = _db.conn.execute(f"SELECT COUNT(*) FROM images{_visible}").fetchone()[0]
        formats = _db.conn.execute(
            f"SELECT format, COUNT(*) FROM images{_visible} GROUP BY format ORDER BY COUNT(*) DESC"
        ).fetchall()
        ratings = _db.conn.execute(
            "SELECT rating, COUNT(*) FROM images WHERE rating > 0 AND "
            + _db._layer_visible_clause() + " GROUP BY rating ORDER BY rating DESC"
        ).fetchall()
        tags_count = _db.conn.execute("SELECT COUNT(*) FROM tags").fetchone()[0]
        value = {
            "total": total,
            "formats": [{"format": r[0], "count": r[1]} for r in formats],
            "ratings": [{"rating": r[0], "count": r[1]} for r in ratings],
            "tags": tags_count,
        }
        _STATS_CACHE["value"] = value
        _STATS_CACHE["at"] = now
        return value
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


@app.get("/api/tags")
def tags():
    rows = _db.conn.execute(
        """SELECT t.name, COUNT(it.image_id)
           FROM tags t LEFT JOIN image_tags it ON t.id = it.tag_id
           GROUP BY t.id ORDER BY COUNT(it.image_id) DESC"""
    ).fetchall()
    return [{"name": r[0], "count": r[1]} for r in rows]


@app.post("/api/tags/rename")
async def rename_tag(body: dict):
    old_name = body.get("old_name", "")
    new_name = body.get("new_name", "")
    try:
        return {"ok": True, **_db.rename_tag(old_name, new_name)}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.delete("/api/tags/{tag_name}")
async def delete_tag(tag_name: str):
    try:
        affected = _db.delete_tag(tag_name)
        return {"ok": True, "affected": affected}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.post("/api/tags/delete")
async def delete_tag_by_body(body: dict):
    try:
        affected = _db.delete_tag(body.get("name", ""))
        return {"ok": True, "affected": affected}
    except ValueError as e:
        raise HTTPException(status_code=404, detail=str(e))


@app.get("/api/folders")
def folders():
    _visible = _db._layer_visible_clause()
    rows = _db.conn.execute(
        f"SELECT id, name, parent_id, (SELECT COUNT(*) FROM images WHERE folder_id=f.id AND ({_visible})) AS cnt FROM folders f ORDER BY name"
    ).fetchall()
    return [{"id": r[0], "name": r[1], "parent_id": r[2], "count": r[3]} for r in rows]


@app.post("/api/folders")
async def create_folder(body: dict):
    name = body.get("name", "").strip()
    if not name:
        raise HTTPException(status_code=400, detail="Name required")
    parent_id = body.get("parent_id")
    fid = _db.create_folder(name, parent_id)
    return {"id": fid, "name": name}


@app.post("/api/folders/{folder_id}/rename")
async def rename_folder(folder_id: int, body: dict):
    try:
        name = _db.rename_folder(folder_id, body.get("name", ""))
        return {"ok": True, "name": name}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/folders/{folder_id}/merge")
async def merge_folder(folder_id: int, body: dict):
    target_id = body.get("target_id")
    if target_id == "null":
        target_id = None
    try:
        moved = _db.merge_folder(folder_id, target_id)
        return {"ok": True, "moved": moved}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.post("/api/folders/{folder_id}/archive")
async def archive_folder(folder_id: int, body: dict):
    """归档 / 取消归档单个项目。

    Body: { archived: true | false }
    归档只是把项目从「进行中」列表里收起来，图片仍然留在库里。
    """
    archived = bool(body.get("archived", True))
    archived_at = _folder_archived_stamp() if archived else None
    _db.set_folder_archived(folder_id, archived, archived_at)
    return {"ok": True, "archived": archived, "archived_at": archived_at}


def _folder_archived_stamp():
    """归档时间戳（本地时间，精确到秒）。"""
    from datetime import datetime
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


@app.delete("/api/folders/{folder_id}")
async def delete_folder(folder_id: int, delete_images: bool = False, delete_files: bool = False):
    try:
        affected = _db.delete_folder(folder_id, delete_images=delete_images, delete_files=delete_files)
        return {"ok": True, "affected": affected}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.get("/api/folders-preview")
def folders_preview():
    """Return folders with cover image and smart description.

    旧写法对**每一个**文件夹跑了 7 条查询 —— 5 个文件夹就是 35 条，
    而且其中两条还是在重复同一件事（封面查了 LIMIT 1 又查 LIMIT 3）。
    图库有 50 个文件夹时，这个接口要发 350 条查询，其中还有 50 次
    对整张 images 表的扫描。

    现在改成**集合化查询**：每样东西一条查询，一次把全部文件夹的
    结果取回来，然后在 Python 里按文件夹分组。

    返回的结构和旧的一模一样 —— 字段、取值、口径都没变。
    """
    rows = _db.conn.execute(
        "SELECT id, name, parent_id, archived, archived_at"
        " FROM folders f ORDER BY name"
    ).fetchall()

    # 每个文件夹的图片数、导入时间范围 —— 一条查询搞定。
    stats = {}
    _visible = _db._layer_visible_clause()
    for fid, count, min_imported, max_imported in _db.conn.execute(
        "SELECT folder_id, COUNT(*), MIN(imported_at), MAX(imported_at)"
        f" FROM images WHERE ({_visible}) GROUP BY folder_id"
    ).fetchall():
        stats[fid] = (count, min_imported, max_imported)

    # 封面和额外封面 id（bento 工作区缩略图用 1 大 2 小）。
    #
    # 「最新的 3 张」用窗口函数一次取出来，而不是每个文件夹查一次。
    # 排序键和旧写法一样：``imported_at DESC, id DESC``。
    covers = {}
    for fid, image_id, dominant_color in _db.conn.execute(
        """SELECT folder_id, id, dominant_color FROM (
               SELECT folder_id, id, dominant_color,
                      ROW_NUMBER() OVER (PARTITION BY folder_id
                                         ORDER BY imported_at DESC, id DESC) AS rn
               FROM images
           ) WHERE rn <= 3 ORDER BY folder_id, rn"""
    ).fetchall():
        covers.setdefault(fid, []).append((image_id, dominant_color))

    # 每个文件夹的前 3 个标签 —— 一次查完，按数量排序。
    top_tags = {}
    for fid, name in _db.conn.execute(
        """SELECT folder_id, name FROM (
               SELECT i.folder_id AS folder_id, t.name AS name,
                      ROW_NUMBER() OVER (PARTITION BY i.folder_id
                                         ORDER BY COUNT(*) DESC, t.name) AS rn
               FROM tags t
               JOIN image_tags it ON t.id = it.tag_id
               JOIN images i ON it.image_id = i.id
               GROUP BY i.folder_id, t.id
           ) WHERE rn <= 3 ORDER BY folder_id, rn"""
    ).fetchall():
        top_tags.setdefault(fid, []).append(name)

    # 每个文件夹的主色 —— 一次查完。
    #
    # 旧写法把这个文件夹的**所有**颜色拉进内存，然后用
    # ``max(set(c[0] for c in colors), key=lambda x: sum(1 for c in colors if c[0]==x))``
    # 算众数 —— 那个 ``sum`` 是 O(n²)。一个 2000 张图的文件夹就是
    # 400 万次比较，实测 52ms。
    #
    # 现在把「数每个颜色出现几次」交给 ``Counter``（O(n)），众数本身
    # 一次就定出来了。
    #
    # 并列时挑哪个必须和旧写法**一模一样**：``max`` 返回迭代顺序里
    # 第一个达到最大值的元素，而迭代顺序是 set 的顺序。所以这里照样
    # 建一个 set，再按它的顺序找出第一个众数 —— 不是按颜色名排序
    # （那是另一套规则，会挑出另一个颜色）。
    colors_by_folder = {}
    for fid, color in _db.conn.execute(
        "SELECT folder_id, dominant_color FROM images"
        " WHERE dominant_color IS NOT NULL AND folder_id IS NOT NULL"
    ).fetchall():
        colors_by_folder.setdefault(fid, []).append(color)

    top_colors = {}
    for fid, colors in colors_by_folder.items():
        counts = Counter(colors)
        best = max(counts.values())
        # 复刻 ``max(set(...), key=count)`` 的挑法：按 set 的迭代顺序
        # 找第一个计数最大的。
        unique = set(colors)
        top_colors[fid] = next(c for c in unique if counts[c] == best)

    result = []
    for r in rows:
        fid, fname, parent_id, archived, archived_at = r
        count, _min_imported, max_imported = stats.get(fid, (0, None, None))
        if count == 0:
            # Show empty folders with placeholder
            result.append({
                "id": fid,
                "name": fname,
                "parent_id": parent_id,
                "count": 0,
                "archived": bool(archived),
                "archived_at": archived_at,
                "cover_id": None,
                "cover_color": "#2a2a2e",
                "top_tags": [],
                "top_color": None,
                "description": "Empty folder",
            })
            continue

        # Cover: most recently imported images in this folder.
        #
        # ``imported_at`` only has second precision, so pictures that were
        # imported within the same second all share a timestamp. The id is
        # the tie-break: it grows with every insert, so the picture that
        # was imported last is the one that is picked. Without it the
        # cover could be an earlier picture of the same batch, and the
        # sidebar would show a different picture than the one that was
        # just uploaded.
        folder_covers = covers.get(fid, [])
        cover_id = folder_covers[0][0] if folder_covers else None
        cover_color = folder_covers[0][1] if folder_covers else "#333"
        cover_ids = [c[0] for c in folder_covers]

        # Latest import timestamp for the "更新" label
        updated_at = max_imported

        # Smart description
        # Top 3 tags
        folder_tags = top_tags.get(fid, [])

        # Dominant color trend
        top_color = top_colors.get(fid)

        # Build description
        parts = [f"{count} images"]
        if folder_tags:
            parts.append(f"#{', #'.join(folder_tags)}")
        if top_color:
            parts.append(f"🎨 {top_color}")
        desc = " · ".join(parts)

        result.append({
            "id": fid,
            "name": fname,
            "parent_id": parent_id,
            "count": count,
            "archived": bool(archived),
            "archived_at": archived_at,
            "cover_id": cover_id,
            "cover_ids": cover_ids,
            "cover_color": cover_color,
            "top_tags": folder_tags,
            "top_color": top_color,
            "updated_at": updated_at,
            "description": desc,
        })
    return result


def _normalize_hex_color(value):
    if not value:
        return None
    raw = str(value).strip().lower()
    if raw.startswith("#"):
        raw = raw[1:]
    if len(raw) == 3 and all(c in "0123456789abcdef" for c in raw):
        raw = "".join(c * 2 for c in raw)
    if len(raw) == 6 and all(c in "0123456789abcdef" for c in raw):
        return f"#{raw}"
    return None


# ── hex -> RGB 的快速路径 ────────────────────────────────────────────
#
# 颜色筛选要解析**每一张图**的每一个候选色（1 万张图 = 4 万个颜色），
# 而 ``_normalize_hex_color`` + ``int(x, 16)`` 那套写法每次要 ~1.2 微秒
# —— 4 万次就是 50 毫秒，占掉整个筛选的三分之二。
#
# 绝大多数颜色是标准写法 ``#rrggbb``（小写、带 #）。对这一种形式，
# 用一张 256 项的查表把 ``"5a"`` 直接变成 ``0x5a``，比 ``int(s, 16)``
# 快 5 倍。
#
# 快速路径**只处理标准写法**，其它写法（``#rgb``、大写、带空格、
# 不带 #）一律走回退路径 —— 回退路径就是原来的
# ``_normalize_hex_color`` + ``int(x, 16)``，行为逐字不变。
#
# 查表是纯数据，不影响任何语义。
_HEX_LUT = tuple(int("%02x" % i, 16) for i in range(256))


def _hex_to_rgb(value):
    """``(r, g, b)`` for a hex color string, or ``None`` if invalid.

    和 ``_normalize_hex_color`` + ``int(x, 16)`` 的结果逐字一致 ——
    快速路径只对标准写法生效，其它写法回退到同一条逻辑。
    """
    if type(value) is str and len(value) == 7 and value[0] == "#":
        try:
            return (_HEX_LUT[int(value[1:3], 16)],
                    _HEX_LUT[int(value[3:5], 16)],
                    _HEX_LUT[int(value[5:7], 16)])
        except ValueError:
            return None
    color = _normalize_hex_color(value)
    if not color:
        return None
    return tuple(int(color[i:i + 2], 16) for i in (1, 3, 5))


# ── 颜色解析的备忘缓存 ───────────────────────────────────────────────
#
# 颜色筛选是全库里最热的纯计算路径：一次筛选要把**每一张图**的主色
# 和调色板（最多 5 个颜色）都解析一遍，然后算欧氏距离。1 万张图的
# 库 = 4 万次「规范化 + 十六进制解析」，而那些颜色字符串其实来自
# 一个很小的集合（每张图最多 5 个、主色还和调色板重复）。
#
# 所以这里把「(主色, 调色板) -> 已解析好的 RGB 列表」记下来。同一张图
# 再出现时直接查表，规范化、切片、int(x, 16)、json.loads 全部跳过。
#
# 缓存是**纯函数**的缓存 —— 解析过程是确定性的、没有副作用的，所以
# 缓存结果和每次现算完全一样。
#
# 上限是为了防止有人往库里塞几百万种颜色把内存吃光。超过上限之后
# 只是不再**新增**缓存（已有的照常用），功能不受影响。
_COLOR_CACHE = {}
_COLOR_CACHE_LIMIT = 16384
_COLOR_MISS = object()


def _parse_color_list(dominant, palette_json):
    """``[(r, g, b), ...]`` — 一张图的全部候选色（主色在前）。

    结果和旧写法完全一致：非法颜色被跳过（和旧代码里
    ``if _normalize_hex_color(c)`` 的过滤一致），主色在前、调色板在后。
    """
    colors = []
    if dominant:
        colors.append(dominant)
    if palette_json:
        try:
            colors.extend(json.loads(palette_json))
        except Exception:
            pass
    parsed = []
    for color in colors:
        rgb = _hex_to_rgb(color)
        if rgb is not None:
            parsed.append(rgb)
    return parsed


def _color_rgb_list(dominant, palette_json):
    """``[(r, g, b), ...]`` for an image's color data, memoized.

    缓存的 key 是 ``(主色, 调色板 JSON)`` —— 主色和调色板一起决定
    候选集合，任何一个变了缓存就该失效，所以它们必须都在 key 里。
    """
    key = (dominant, palette_json)
    hit = _COLOR_CACHE.get(key, _COLOR_MISS)
    if hit is not _COLOR_MISS:
        return hit
    parsed = _parse_color_list(dominant, palette_json)
    if len(_COLOR_CACHE) < _COLOR_CACHE_LIMIT:
        _COLOR_CACHE[key] = parsed
    return parsed


def _target_rgb(target):
    """``(r, g, b)`` of the target color.

    非法色按 ``(0, 0, 0)`` 处理 —— 和旧写法（``_hex_to_rgb(x) or (0,0,0)``）
    一致。
    """
    rgb = _hex_to_rgb(target)
    if rgb is None:
        return (0, 0, 0)
    return rgb


def _color_distance(a, b):
    ra, ga, ba = _hex_to_rgb(a) or (0, 0, 0)
    rb, gb, bb = _hex_to_rgb(b) or (0, 0, 0)
    return ((ra - rb) ** 2 + (ga - gb) ** 2 + (ba - bb) ** 2) ** 0.5


def _color_palette_distance(dominant, palette_json, target):
    """Smallest color distance between a target color and an image's color data.

    结果和旧写法逐字一致 —— 同样的候选集合、同样的取最小值、同样在
    集合为空时返回 999。
    """
    tr, tg, tb = _target_rgb(target)
    best = None
    for cr, cg, cb in _color_rgb_list(dominant, palette_json):
        distance = ((cr - tr) ** 2 + (cg - tg) ** 2 + (cb - tb) ** 2) ** 0.5
        if best is None or distance < best:
            best = distance
    return best if best is not None else 999


def _color_palette_distance_sq(dominant, palette_json, tr, tg, tb):
    """平方距离（不开方）—— 用来做筛选。

    平方距离和距离的**大小顺序完全一致**，所以用它筛选
    ``距离 <= 阈值`` 得到的结果集合和旧写法一模一样，只是省掉了
    每次比较时的开方运算（``** 0.5`` 在热路径上不便宜）。

    返回 ``None`` 表示「没有候选色」—— 旧写法这时返回 999。
    """
    best = None
    for cr, cg, cb in _color_rgb_list(dominant, palette_json):
        distance = (cr - tr) ** 2 + (cg - tg) ** 2 + (cb - tb) ** 2
        if best is None or distance < best:
            best = distance
    return best


def _color_sq_distances(rows, tr, tg, tb):
    """每张图的最小平方色距 —— 批量版本。

    这个函数是颜色筛选的核心热循环：1 万张图 = 1 万次调用。把它写成
    一个批量的函数（而不是每行调一次小函数）能省掉 1 万次 Python
    函数调用的开销 —— 在 cProfile 下这部分占了总时间的 1/3。

    返回 ``[(平方距离, image_id), ...]``，**只含**有候选色的图
    （和旧写法「没有候选色 -> 距离 999 -> 不入选」一致）。

    结果和逐行调用 ``_color_palette_distance_sq`` 完全相同。
    """
    cache = _COLOR_CACHE
    miss = _COLOR_MISS
    limit = _COLOR_CACHE_LIMIT
    scored = []
    append = scored.append

    for row in rows:
        dominant = row[1]
        palette_json = row[2]
        key = (dominant, palette_json)
        parsed = cache.get(key, miss)
        if parsed is miss:
            parsed = _parse_color_list(dominant, palette_json)
            if len(cache) < limit:
                cache[key] = parsed
        if not parsed:
            # 没有候选色的图，旧写法的距离是 999 —— 不入选。
            continue
        best = None
        for cr, cg, cb in parsed:
            distance = (cr - tr) ** 2 + (cg - tg) ** 2 + (cb - tb) ** 2
            if best is None or distance < best:
                best = distance
        append((best, row[0]))
    return scored


def _color_cache_clear():
    """Drop the memo cache (used by tests and after a bulk re-index)."""
    _COLOR_CACHE.clear()


def _row_color_distance(row, target):
    return _color_palette_distance(row[5], row[6], target)


def _gen_task_counts(image_ids):
    """How many generation tasks each of these pictures has.

    旧写法把这个数字放在主查询里当一个相关子查询：
    ``(SELECT COUNT(*) FROM tasks tk WHERE tk.image_id = i.id)``。
    那个子查询在 GROUP BY **之前**对每一行求值，而 JOIN 的扇出让
    「每行」变成了「每张图的每个标签」，所以一页 60 张图实际求值了
    几百次。

    现在改成对当前页的 id 一次批量统计 —— 一条查询，结果一样。

    返回 ``{image_id: count}``。没有任务的图不在字典里，调用方用
    ``.get(id, 0)`` 取默认值 0，和旧查询算出来的 ``COUNT(*)`` 一致。
    """
    ids = [int(image_id) for image_id in image_ids if image_id is not None]
    if not ids:
        return {}
    counts = {}
    # SQLite 的变量上限是 999（老版本）/ 32766（新版本）。分批查询，
    # 这样页大小调到最大也不会撞上限。
    for start in range(0, len(ids), 500):
        chunk = ids[start:start + 500]
        placeholders = ",".join("?" * len(chunk))
        rows = _db.conn.execute(
            f"SELECT image_id, COUNT(*) FROM tasks WHERE image_id IN ({placeholders}) "
            "GROUP BY image_id",
            chunk,
        ).fetchall()
        for image_id, count in rows:
            counts[image_id] = count
    return counts


def _preview_metadata_sql():
    """SQLite 片段：新任务按 generationContext 路由，旧任务才看旧字段。

    ``generationContext.surface='gallery'`` 是明确的图库来源；即使任务
    残留了 ``previewEdit`` / ``sourceImageId``，也不能挂到某张图的预览
    右栏或隐藏到图库之外。没有上下文的历史记录继续走旧字段兼容。
    """
    return """(
        CASE WHEN json_extract(params_json, '$.generationContext') IS NOT NULL
             THEN json_extract(params_json, '$.generationContext.surface') = 'preview'
             ELSE (json_extract(params_json, '$.previewEdit') = 1
                   OR json_extract(params_json, '$.local_edit') IS NOT NULL)
        END
    )"""


def _preview_source_sql():
    """新任务从上下文取预览根图，旧任务从 sourceImageId 取。"""
    return """CASE WHEN json_extract(params_json, '$.generationContext') IS NOT NULL
                   THEN CAST(json_extract(params_json, '$.generationContext.previewSourceImageId') AS INTEGER)
                   ELSE CAST(json_extract(params_json, '$.sourceImageId') AS INTEGER)
              END"""


def _preview_edit_counts(image_ids):
    """已完成的预览编辑次数：{原图 id: 次数}。

    预览里发起的局部编辑 / 输入栏编辑，任务参数里带有
    ``previewEdit``（或旧的 ``local_edit``）和被编辑原图的
    ``sourceImageId``，结果不进图库列表，只挂在原图名下。
    """
    ids = [int(image_id) for image_id in image_ids if image_id is not None]
    if not ids:
        return {}
    counts = {}
    for start in range(0, len(ids), 500):
        chunk = ids[start:start + 500]
        placeholders = ",".join("?" * len(chunk))
        try:
            source_sql = _preview_source_sql()
            preview_sql = _preview_metadata_sql()
            rows = _db.conn.execute(
                f"""SELECT {source_sql} AS sid,
                           COUNT(*) FROM tasks
                    WHERE {source_sql} IN ({placeholders})
                      AND {preview_sql}
                    GROUP BY sid""",
                chunk,
            ).fetchall()
        except Exception:
            return counts
        for sid, count in rows:
            if sid is not None:
                counts[int(sid)] = count
    return counts


def _preview_edit_covers(image_ids):
    """每张原图的图库封面：{原图 id: (结果图 id, 宽, 高)}。

    优先级：用户在预览右侧选中并点「完成」时记下的显式封面
    （``images.preview_cover_image_id``）> 最新一层已完成结果。
    点开仍是原图、右侧看完整生成链。
    """
    ids = [int(image_id) for image_id in image_ids if image_id is not None]
    covers = {}
    if not ids:
        return covers
    for start in range(0, len(ids), 500):
        chunk = ids[start:start + 500]
        placeholders = ",".join("?" * len(chunk))
        # 1) 显式封面优先（用户选中哪张、点完成就记哪张）
        try:
            rows = _db.conn.execute(
                f"""SELECT i.id, c.id, c.width, c.height
                    FROM images i
                    JOIN images c ON c.id = i.preview_cover_image_id
                    WHERE i.id IN ({placeholders})
                      AND i.preview_cover_image_id > 0""",
                chunk,
            ).fetchall()
            for sid, cover_id, width, height in rows:
                covers[int(sid)] = (int(cover_id), width, height)
        except Exception:
            pass
        try:
            source_sql = _preview_source_sql().replace("params_json", "t.params_json")
            preview_sql = _preview_metadata_sql().replace("params_json", "t.params_json")
            rows = _db.conn.execute(
                f"""SELECT {source_sql} AS sid,
                           t.image_id, im.width, im.height
                    FROM tasks t
                    LEFT JOIN images im ON im.id = t.image_id
                    WHERE {source_sql} IN ({placeholders})
                      AND t.image_id IS NOT NULL
                      AND im.id IS NOT NULL
                      AND t.status = 'completed'
                      AND {preview_sql}
                    ORDER BY t.created_at DESC, t.rowid DESC""",
                chunk,
            ).fetchall()
        except Exception:
            return covers
        for sid, result_id, width, height in rows:
            if sid is None or result_id is None:
                continue
            key = int(sid)
            if key not in covers:
                covers[key] = (int(result_id), width, height)
    return covers


def _preview_edit_records(image_id):
    """某张原图在预览里发起过的编辑任务记录（按时间正序）。"""
    try:
        source_sql = _preview_source_sql().replace("params_json", "t.params_json")
        preview_sql = _preview_metadata_sql().replace("params_json", "t.params_json")
        rows = _db.conn.execute(
            f"""SELECT t.id, t.status, t.prompt, t.model, t.provider_name, t.params_json,
                      t.result_json, t.image_id, t.created_at, t.started_at, t.completed_at, t.error,
                      im.width, im.height, im.filename, t.phase, t.progress,
                      im.hidden_in_gallery
               FROM tasks t
               LEFT JOIN images im ON im.id = t.image_id
               WHERE {source_sql} = ?
                 AND {preview_sql}
               ORDER BY t.created_at ASC, t.rowid ASC""",
            (image_id,),
        ).fetchall()
    except Exception:
        return []
    records = []
    for row in rows or []:
        try:
            params = json.loads(row[5]) if row[5] else {}
        except (ValueError, TypeError):
            params = {}
        if not isinstance(params, dict):
            params = {}
        refs = []
        for ref in params.get("refs") or []:
            if isinstance(ref, dict) and str(ref.get("value") or "").strip():
                refs.append({
                    "kind": ref.get("kind") or "id",
                    "value": str(ref.get("value")),
                    "name": ref.get("name") or "",
                    "width": int(ref.get("width") or 0),
                    "height": int(ref.get("height") or 0),
                })
        try:
            result = json.loads(row[6]) if row[6] else None
        except (ValueError, TypeError):
            result = None
        image_id_done = row[7]
        result_deleted = False
        if image_id_done is not None and row[12] is None:
            # 任务结果已经删除：不把死 id 传给前端，避免破图和 404 按钮。
            image_id_done = None
            result_deleted = True
        if image_id_done is None and isinstance(result, dict):
            image_id_done = result.get("imageId")
            if image_id_done and not _db.get_image(image_id_done):
                image_id_done = None
                result_deleted = True
        context = params.get("generationContext")
        if isinstance(context, dict):
            normalized = dict(context)
            normalized.setdefault("surface", "preview")
            normalized.setdefault("previewSourceImageId", image_id)
            normalized.setdefault("previewStageImageId", image_id)
            normalized.setdefault("originImageId", image_id)
            context = normalized
        else:
            context = {
                "surface": "preview",
                "previewSourceImageId": image_id,
                "previewStageImageId": image_id,
                "originImageId": image_id,
            }
        records.append({
            "id": row[0],
            "status": row[1] or "",
            "prompt": row[2] or "",
            "model": row[3] or "",
            "provider": row[4] or "",
            "providerName": row[4] or "",
            "refs": refs,
            # 尺寸字段必须带回来：生成中/失败的记录靠 params.aspectRatio /
            # size / width / height 算进度卡比例，丢了就会画成默认 1:1，
            # 和最终生成图对不上。
            "params": {
                "previewEdit": True,
                "sourceImageId": image_id,
                "refs": refs,
                "aspectRatio": params.get("aspectRatio") or "",
                "size": params.get("size") or "",
                "width": int(params.get("width") or 0),
                "height": int(params.get("height") or 0),
                "resolution": params.get("resolution") or "",
                "quality": params.get("quality") or "",
                "count": int(params.get("count") or 1),
                "generationContext": context,
            },
            "resultDeleted": result_deleted,
            "phase": row[15] or "",
            "progress": int(row[16] or 0),
            "imageId": image_id_done,
            "createdAt": row[8] or "",
            "startedAt": row[9] or "",
            "completedAt": row[10] or "",
            "error": row[11] or "",
            # 最终图片的实际尺寸：右侧预览编辑卡按这张图的比例原样显示，
            # 不再被缩略图高度压扁。
            "width": int(row[12] or 0),
            "height": int(row[13] or 0),
            "filename": row[14] or "",
            "hiddenInGallery": int(row[17] or 0) if len(row) > 17 else 0,
        })
    return records


def _fetch_image_rows(image_ids):
    """The full rows of these pictures, keyed by image id.

    颜色筛选走的是「先挑出这一页的 id、再回表取完整行」的两步查询，
    所以这里需要一个按 id 取整行的查询 —— 顺序**不保证**，调用方要
    按自己的顺序重排。

    取的列和主查询完全一样（含标签聚合），所以组装出来的字典是同一份。
    """
    ids = [int(image_id) for image_id in image_ids if image_id is not None]
    if not ids:
        return {}
    rows = {}
    for start in range(0, len(ids), 500):
        chunk = ids[start:start + 500]
        placeholders = ",".join("?" * len(chunk))
        fetched = _db.conn.execute(
            f"""SELECT i.id, i.filename, i.width, i.height, i.format,
                       i.dominant_color, i.palette, i.rating, i.note,
                       i.file_size, i.imported_at, i.folder_id, i.storage_mode,
                       f.name as folder_name,
                       GROUP_CONCAT(t.name, char(31)) AS tags,
                       i.gen_prompt,
                       CASE WHEN i.gen_layers_json IS NULL THEN 0
                            ELSE json_array_length(i.gen_layers_json) END,
                       i.pinned_at
                FROM images i
                LEFT JOIN image_tags it ON i.id = it.image_id
                LEFT JOIN tags t ON it.tag_id = t.id
                LEFT JOIN folders f ON i.folder_id = f.id
                WHERE i.id IN ({placeholders})
                GROUP BY i.id""",
            chunk,
        ).fetchall()
        for row in fetched:
            rows[row[0]] = row
    return rows


def _image_row_to_dict(row, gen_task_count=0, preview_edit_count=0, preview_cover=None):
    """One row of the image list, as the JSON the browser expects."""
    return {
        "id": row[0],
        "filename": row[1],
        "width": row[2],
        "height": row[3],
        "format": row[4],
        "dominant_color": row[5],
        "palette": json.loads(row[6]) if row[6] else [],
        "rating": row[7],
        "note": row[8] or "",
        "file_size": row[9],
        "imported_at": row[10],
        "folder_id": row[11],
        "storage_mode": row[12] or "reference",
        "folder_name": row[13],
        "tags": _split_tag_column(row[14]),
        # Whether the picture was produced by a model. The task link is
        # the reliable signal — a picture generated before the
        # provenance columns existed still has its task row.
        "ai_generated": bool(gen_task_count) or bool((row[15] or "").strip()),
        # A decomposition: the composite carries its whole group, so the
        # card can show a 分层 pill. Row 16 is the group length column
        # added by _fetch_image_rows.
        "has_layers": len(row) > 16 and (row[16] or 0) > 1,
        # 图库置顶：pinned_at 追加在末尾，避免挪动既有下标。
    "pinned": bool(row[17]) if len(row) > 17 else False,
    "pinned_at": row[17] if len(row) > 17 else None,
        # 预览里对这张图做过几次编辑（已完成）。图库卡片右上角据此
        # 显示「多层任务」标记，编辑结果本身不出现在图库列表里。
        "preview_edit_count": int(preview_edit_count or 0),
        "has_preview_edits": int(preview_edit_count or 0) > 0,
        # 图库卡片封面：有预览编辑链时用最后一层生成图，没有则与 id 相同。
        "cover_image_id": int(preview_cover[0]) if preview_cover else row[0],
        "cover_width": (preview_cover[1] if preview_cover else row[2]),
        "cover_height": (preview_cover[2] if preview_cover else row[3]),
    }


def _image_filter_clauses(tag, rating, format, color, search, folder_id,
                          image_alias="i", folder_alias="f"):
    """Build the shared WHERE clause used by the image list and id endpoints.

    The aliases are parameters because the list endpoint runs the same
    filters against **two** different queries now: the inner one that
    picks the page's ids (which uses ``i2``/``f2``) and the outer one
    that fetches the rows. Both must express the *same* filter, or the
    page would show rows the filter excluded.
    """
    where = ["1=1"]
    # Layer cut-outs live inside their composite's preview/workbench, not as
    # separate tiles. ``list_images_advanced`` already hides them; the grid
    # path via this helper must agree or *every* foreground row shows again.
    try:
        where.append(_db._layer_visible_clause(image_alias + "."))
    except Exception:  # noqa: BLE001 - a list never fails over the filter
        pass
    params = []
    search_color = _normalize_hex_color(search)
    color_target = _normalize_hex_color(color) or search_color

    if tag:
        where.append(f"{image_alias}.id IN (SELECT it.image_id FROM image_tags it JOIN tags t ON it.tag_id=t.id WHERE t.name=?)")
        params.append(tag)

    if rating:
        where.append(f"{image_alias}.rating = ?")
        params.append(rating)

    if format:
        where.append(f"UPPER({image_alias}.format) = UPPER(?)")
        params.append(format)

    if color_target:
        where.append(f"({image_alias}.dominant_color IS NOT NULL OR {image_alias}.palette IS NOT NULL)")

    if search and not search_color:
        where.append(f"""({image_alias}.filename LIKE ? OR {image_alias}.note LIKE ? OR {folder_alias}.name LIKE ? OR
                      {image_alias}.id IN (SELECT it.image_id FROM image_tags it JOIN tags st ON it.tag_id=st.id WHERE st.name LIKE ?))""")
        params.extend([f"%{search}%", f"%{search}%", f"%{search}%", f"%{search}%"])

    if folder_id:
        where.append(f"{image_alias}.folder_id = ?")
        params.append(folder_id)

    return where, params, color_target


@app.get("/api/image-ids")
def image_ids(
    tag: str = Query(None),
    rating: int = Query(None, ge=1, le=5),
    format: str = Query(None),
    color: str = Query(None),
    search: str = Query(None),
    folder_id: int = Query(None),
):
    """Every image id matching the current filters. Backs the Select All button."""
    where, params, color_target = _image_filter_clauses(tag, rating, format, color, search, folder_id)
    # 那两个标签 JOIN 只在**搜索**子句里才用得上 —— 搜索是
    # ``i.id IN (SELECT ... FROM image_tags ...)``，它自己带了子查询，
    # 不需要外层也 JOIN 一遍。
    #
    # 旧写法无条件 JOIN，于是每张图都按它的标签数扇出（一张 3 个标签的
    # 图变成 3 行），然后再用 ``GROUP BY i.id`` 收拢回去 —— 收拢要用
    # 一张临时 B-tree。没有搜索的时候，这两次开销是白付的。
    #
    # ``GROUP BY`` 必须留着：它不只是去重，还是**顺序**的来源。
    # 去掉它之后 SQLite 会走 ``idx_images_folder`` 这个覆盖索引，
    # 返回的 id 变成了「按文件夹分组」的顺序（1, 6, 11, ...）而不是
    # 原来那种按 id 递增的顺序 —— 「全选」的顺序变了。
    joins = "FROM images i LEFT JOIN folders f ON i.folder_id = f.id"
    if search:
        joins = ("FROM images i "
                 "LEFT JOIN image_tags it ON i.id = it.image_id "
                 "LEFT JOIN tags t ON it.tag_id = t.id "
                 "LEFT JOIN folders f ON i.folder_id = f.id")
    group_by = " GROUP BY i.id"
    # 与 /api/images 同一排序口径 —— 「全选」拿到的顺序和网格完全一致。
    order = " ORDER BY i.pinned_at IS NULL, i.pinned_at DESC, i.imported_at DESC, i.id DESC"

    if color_target:
        rows = _db.conn.execute(
            f"SELECT i.id, i.dominant_color, i.palette {joins} WHERE {' AND '.join(where)}{group_by}{order}",
            params,
        ).fetchall()
        # 平方距离和距离的大小顺序一致，所以「距离 <= 100」等价于
        # 「平方距离 <= 10000」—— 省掉每行一次开方。
        tr, tg, tb = _target_rgb(color_target)
        limit_sq = 100 * 100
        ids = [image_id
               for squared, image_id in _color_sq_distances(rows, tr, tg, tb)
               if squared <= limit_sq]
    else:
        rows = _db.conn.execute(
            f"SELECT i.id {joins} WHERE {' AND '.join(where)}{group_by}{order}",
            params,
        ).fetchall()
        ids = [r[0] for r in rows]

    return {"ids": ids, "total": len(ids)}


@app.get("/api/images")
def images(
    page: int = Query(1, ge=1),
    # The lower bound used to be 10, which rejected the workspace sidebar's
    # "load 3 cover thumbnails" request with a 422. A page size of 1..9 is a
    # perfectly valid ask, so the floor is 1 and the client decides.
    per_page: int = Query(60, ge=1, le=200),
    tag: str = Query(None),
    rating: int = Query(None, ge=1, le=5),
    format: str = Query(None),
    color: str = Query(None),
    search: str = Query(None),
    folder_id: int = Query(None),
    sort: str = Query("newest"),
):
    where, params, color_target = _image_filter_clauses(tag, rating, format, color, search, folder_id)
    # 内层查询用别名 i2/f2 —— 它是同一条过滤条件的另一个写法，
    # 用来在索引上取这一页的 id。两边的 where 必须一模一样，
    # 不然这一页会出现被过滤掉的图。
    where2, params2, _color2 = _image_filter_clauses(
        tag, rating, format, color, search, folder_id,
        image_alias="i2", folder_alias="f2",
    )

    sort_map = {
        # ``imported_at`` only has second precision — pictures imported
        # within the same second share a timestamp, so the id breaks the
        # tie. Without it the "newest" order is not stable and the master
        # library cover could show an earlier picture of the same batch.
        #
        # Every order ends with the id, because the grid reads the rows
        # in exactly this order and a tie would leave the order of two
        # equally-ranked pictures up to the database. The grid is a
        # masonry now: the cards are placed in the order they arrive, so
        # an unstable order is visible as a shuffled grid.
        "newest": "i.imported_at DESC, i.id DESC",
        "oldest": "i.imported_at ASC, i.id ASC",
        # The id DESC keeps the newest picture of a tie on top — the same
        # tie-break the "newest" order uses.
        "rating": "i.rating DESC, i.imported_at DESC, i.id DESC",
        "name": "i.filename ASC, i.id ASC",
        "size": "i.file_size DESC, i.imported_at DESC, i.id DESC",
    }
    order = sort_map.get(sort, "i.imported_at DESC, i.id DESC")
    # 置顶的图片永远排在当前文件夹 / 筛选结果的第一批，按置顶时间倒序。
    # 内层取页 id 的查询用 i2 别名，下面的 replace("i.", "i2.") 会同步带上
    # 这三个键；颜色筛选的阶段一查询也复用同一个 order。
    order = "i.pinned_at IS NULL, i.pinned_at DESC, " + order

    offset = (page - 1) * per_page
    # 主查询的列。``gen_tasks`` **不在**这里 —— 它是一个相关子查询，
    # 旧写法让它在 GROUP BY 之前对**每一行**求一次值，整页 60 张图就是
    # 60 次子查询，而且因为 JOIN 的扇出，实际求值的次数是
    # 「图片数 × 每张图的标签数」。现在改成对当前页的 id 做一次批量
    # 统计（见 ``_gen_task_counts``），结果完全一样。
    #
    # 列的顺序和原来保持一致 —— 除了少了 gen_tasks 那一列，后面的下标
    # 相应前移了一位，取值处都改成了具名下标。
    #
    # 「先按索引取这一页的 id，再回表取整行」的两步查询。
    #
    # 旧写法是一句话：JOIN + GROUP BY + ORDER BY + LIMIT。但 GROUP BY
    # 逼着 SQLite 先把整个 JOIN 的结果收拢成一张临时 B-tree，
    # ORDER BY 又逼着它再排一次 —— 于是 EXPLAIN QUERY PLAN 里是
    # ``SCAN i`` 加 ``USE TEMP B-TREE FOR ORDER BY``，**LIMIT 60 完全
    # 限制不住工作量**：整张 images 表都被扫了、被排了，最后只取 60 行。
    #
    # 拆成两步之后，第一步只有 id 和排序键，能直接走
    # ``idx_images_imported``（或 ``idx_images_filename``），扫到第 60 行
    # 就停；第二步拿这 60 个 id 回表，JOIN 和 GROUP BY 只作用在 60 行上。
    # 实测 1 万张图的库上这一步从 15.5ms 降到 0.23ms。
    #
    # ``order`` 里的 ``i.`` 前缀要换成 ``i2.`` —— 内层子查询用了别名。
    inner_order = order.replace("i.", "i2.")
    page_ids_sql = f"""SELECT i2.id
                          FROM images i2
                          LEFT JOIN folders f2 ON i2.folder_id = f2.id
                          WHERE {' AND '.join(where2)}
                          ORDER BY {inner_order}
                          LIMIT ? OFFSET ?"""
    # 取出整行的那一步走 ``_fetch_image_rows`` —— 它按 id 列表回表，
    # JOIN 和 GROUP BY 只作用在这一页的行上。

    if color_target:
        # 颜色筛选是一个**距离**判断，SQL 表达不了，所以最后一步只能
        # 在 Python 里做。旧写法把整个结果集（连同标签聚合和 gen_tasks
        # 子查询）拉进内存，然后逐行算两遍距离（过滤一遍、排序一遍），
        # 最后只取 60 条。1 万张图的库 = 2 万次 JSON 解析 + 一次全量排序，
        # 而且**翻页时整件事重做一遍**。
        #
        # 现在分两步：
        #
        #   阶段一 —— 只取「id + 颜色」两列，不带标签聚合、不带子查询。
        #             这一步扫的是同一张表，但没有 JOIN 扇出，也没有
        #             per-row 的子查询，所以快得多。
        #   阶段二 —— 拿阶段一挑出的这一页的 id 回表取完整行。
        #
        # 阶段一必须带上 ORDER BY，因为旧写法在过滤**之前**已经按
        # ``order`` 排过序了，而 Python 的排序是**稳定**的 —— 距离相同
        # 的图片之间要保持那个顺序，所以两阶段的顺序必须一致。
        stage1_sql = f"""SELECT i.id, i.dominant_color, i.palette
                          FROM images i
                          LEFT JOIN folders f ON i.folder_id = f.id
                          WHERE {' AND '.join(where)}
                          ORDER BY {order}"""
        stage1 = _db.conn.execute(stage1_sql, params).fetchall()

        # 每行的距离**只算一次**。旧写法算两遍：过滤一遍、排序又一遍，
        # 而每算一遍就要 json.loads 一次调色板。
        #
        # 存的是**平方**距离。开方是单调的，所以平方距离的大小顺序和
        # 距离完全一样 —— 筛选（<= 100）和排序的结果都和旧写法逐字
        # 相同，但每行省掉一次 ``** 0.5``。
        tr, tg, tb = _target_rgb(color_target)
        limit_sq = 100 * 100
        scored = [pair for pair in _color_sq_distances(stage1, tr, tg, tb)
                  if pair[0] <= limit_sq]
        # ``sorted`` 是稳定的 —— 距离相同的图片保持阶段一的顺序，
        # 这正是旧写法（先按 order 排、再按距离做稳定排序）的结果。
        scored.sort(key=lambda pair: pair[0])

        total = len(scored)
        page_ids = [image_id for _distance, image_id in scored[offset:offset + per_page]]

        rows = _fetch_image_rows(page_ids)
        gen_counts = _gen_task_counts(page_ids)
        preview_counts = _preview_edit_counts(page_ids)
        preview_covers = _preview_edit_covers(page_ids)
        result = []
        for image_id in page_ids:
            row = rows.get(image_id)
            if row is None:
                continue
            result.append(_image_row_to_dict(row, gen_counts.get(image_id, 0), preview_counts.get(image_id, 0), preview_covers.get(image_id)))
    else:
        count_sql = f"SELECT COUNT(*) FROM images i LEFT JOIN folders f ON i.folder_id = f.id WHERE {' AND '.join(where)}"
        total = _db.conn.execute(count_sql, params).fetchone()[0]
        page_ids = [
            row[0] for row in _db.conn.execute(
                page_ids_sql, params2 + [per_page, offset]).fetchall()
        ]
        rows = _fetch_image_rows(page_ids)
        gen_counts = _gen_task_counts(page_ids)
        preview_counts = _preview_edit_counts(page_ids)
        preview_covers = _preview_edit_covers(page_ids)
        result = []
        for image_id in page_ids:
            row = rows.get(image_id)
            if row is None:
                continue
            result.append(_image_row_to_dict(row, gen_counts.get(image_id, 0), preview_counts.get(image_id, 0), preview_covers.get(image_id)))

    return {"total": total, "page": page, "per_page": per_page, "images": result}


# ── 对话框的「挑图面板」────────────────────────────────────────────────
#
# 以前想引用一张图，只能先在图库网格里把它翻出来 —— 对话框本身没有
# 任何挑图的入口。这两个接口是给面板用的：
#
# * ``/api/picker/images`` —— 按关键词 + 标签 + 评分筛图，带缩略图和标签
# * ``/api/picker/tags``   —— 标签联想（输入前缀就有建议）
#
# 标签是「平面列表」的时候最难受：上百个标签铺开只能硬翻。联想接口
# 让面板在用户敲第一个字时就给出候选。

@app.get("/api/picker/tags")
def picker_tags(
    q: str = Query(None),
    limit: int = Query(30, ge=1, le=200),
):
    """标签联想。

    带 ``q`` 时按子串匹配（不只是前缀 —— 用户记不清开头时，
    "chair" 也能命中 "old-chair"），不带时返回全部标签。
    """
    rows = _db.search_tags(q, limit=limit)
    return [{"name": r[0], "count": r[1]} for r in rows]


@app.get("/api/picker/images")
def picker_images(
    q: str = Query(None),
    # 逗号分隔的多个标签 —— 图必须**同时**带这些标签。
    tags: str = Query(None),
    rating_min: int = Query(None, ge=0, le=5),
    folder_id: int = Query(None),
    limit: int = Query(60, ge=1, le=200),
    offset: int = Query(0, ge=0),
    sort: str = Query("newest"),
):
    """对话框「挑图面板」的图片列表。

    与 ``/api/images`` 的区别：这里的 ``tags`` 是 AND 关系（可以多选
    标签），而且每张图都带上自己的标签 —— 面板要显示「#logo (12)」
    这样的标签行，不能每张再查一次。
    """
    wanted = []
    for name in (tags or "").split(","):
        name = name.strip()
        if name and name not in wanted:
            wanted.append(name)

    order_map = {
        # The id is the tie-break everywhere — a picture that shares its
        # timestamp (or its rating) with another one still has a defined
        # place in the list.
        "newest": "imported_at DESC",
        "oldest": "imported_at ASC",
        "rating": "rating DESC, imported_at DESC",
        "name": "filename ASC",
    }
    # ``list_images_advanced`` 自己拼 ``ORDER BY i.<order>, i.id DESC``，
    # 所以这里传的必须是**裸列名**（不能带 ``i.`` 前缀，否则会变成
    # ``i.i.xxx``）。
    order = order_map.get(sort, "imported_at DESC")

    items = _db.list_images_advanced(
        keyword=q,
        tags=wanted or None,
        rating_min=rating_min,
        folder_id=folder_id,
        limit=limit,
        offset=offset,
        order=order,
        include_tags=True,
    )

    total = _db.count_images_advanced(
        keyword=q,
        tags=wanted or None,
        rating_min=rating_min,
        folder_id=folder_id,
    )

    result = []
    for item in items:
        result.append({
            "id": item["id"],
            "filename": item["filename"],
            "width": item["width"],
            "height": item["height"],
            "format": item["format"],
            "rating": item["rating"] or 0,
            "dominant_color": item["dominant_color"],
            "tags": item["tags"] or [],
            # 挑图面板里的格子只有 ~74px 宽，请求 300px 的缩略图纯属浪费
            # 带宽（60 张就是 60 张 300px 的 webp）。200px 足够 2x 屏显示。
            "url": f"/api/thumb/{item['id']}?w=200",
        })

    return {"total": total, "offset": offset, "limit": limit, "images": result}


@app.get("/api/images/{image_id}")
async def image_detail(image_id: int):
    try:
        r = _db.conn.execute(
            """SELECT i.id, i.filepath, i.filename, i.file_size, i.width,
                      i.height, i.format, i.dominant_color, i.palette, i.rating,
                      i.note, i.folder_id, i.storage_mode, i.imported_at,
                      i.gen_prompt, i.gen_model, i.gen_provider, i.gen_refs_json,
                      i.hidden_in_gallery,
                      (SELECT COUNT(*) FROM tasks tk WHERE tk.image_id = i.id) AS gen_tasks,
                      GROUP_CONCAT(t.name, char(31)) AS tags,
                      i.gen_layers_json
               FROM images i
               LEFT JOIN image_tags it ON i.id = it.image_id
               LEFT JOIN tags t ON it.tag_id = t.id
               WHERE i.id = ?
               GROUP BY i.id""",
            (image_id,),
        ).fetchone()
        if not r:
            raise HTTPException(status_code=404, detail="Image not found")
        try:
            gen_refs = json.loads(r[17]) if r[17] else []
        except (ValueError, TypeError):
            gen_refs = []
        if not isinstance(gen_refs, list):
            gen_refs = []
        try:
            gen_layers = json.loads(r[21]) if len(r) > 21 and r[21] else []
        except (ValueError, TypeError):
            gen_layers = []
        if not isinstance(gen_layers, list):
            gen_layers = []
        if not gen_layers:
            # Pictures generated before the group was stored on the image
            # row still carry it on their task row — recover (and persist)
            # it on first open so the layer list shows up.
            try:
                gen_layers = _db.get_image_layers(image_id)
            except Exception:
                gen_layers = []
        generation = {
            "prompt": r[14] or "",
            "model": r[15] or "",
            "provider": r[16] or "",
            "refs": gen_refs,
        }
        # 图库里看见的封面（显式选中封面 > 最新一层生成图）：进预览时
        # 默认选中这张，详情必须把它带回来，否则前端只能猜。
        _covers = _preview_edit_covers([image_id])
        _cover = _covers.get(image_id)
        if not generation["prompt"] and not generation["refs"]:
            # An image that was generated before the provenance columns
            # existed still knows its prompt — the task row keeps it.
            recovered = _recover_generation_info(image_id)
            if recovered:
                generation = recovered
        return {
            "id": r[0],
            "filepath": r[1],
            "filename": r[2],
            "file_size": r[3],
            "width": r[4],
            "height": r[5],
            "format": r[6],
            "dominant_color": r[7],
            "palette": json.loads(r[8]) if r[8] else [],
            "rating": r[9],
            "note": r[10] or "",
            "folder_id": r[11],
            "storage_mode": r[12] or "reference",
            "imported_at": r[13],
            # Whether the picture was produced by a model — the task link
            # is the reliable signal, the provenance columns are the
            # newer one.
            "ai_generated": bool(r[19]) or bool((r[14] or "").strip()),
            "tags": _split_tag_column(r[20]),
            "generation": generation,
            "layers": gen_layers,
            "hiddenInGallery": int(r[18] or 0) if len(r) > 18 else 0,
            "cover_image_id": int(_cover[0]) if _cover else r[0],
            "cover_width": (_cover[1] if _cover else r[4]),
            "cover_height": (_cover[2] if _cover else r[5]),
            "previewEdits": (preview_edits := _preview_edit_records(image_id)),
            "preview_edit_count": len(preview_edits),
        }
    except HTTPException:
        raise
    except Exception as e:
        return JSONResponse({"error": str(e)}, status_code=500)


@app.get("/api/images/{image_id}/layers")
def image_layers(image_id: int):
    """The layer group of one picture (``[]`` for a single-layer picture)."""
    if _db.get_image(image_id) is None:
        raise HTTPException(status_code=404, detail="Image not found")
    return {"imageId": image_id, "layers": _db.get_image_layers(image_id)}


@app.post("/api/images/{image_id}/layers/offsets")
async def save_layer_offsets(image_id: int, body: dict = None):
    """Persist manual alignment nudges for a layer group.

    Body: ``{"offsets": {"<layerKey>": [dx, dy], ...}}``. Keys are stable
    layer keys; a numeric key is still accepted as a position for old
    clients. Values are fractions of the canvas. Written back into
    ``gen_layers_json`` so nudges survive a refresh; zero offsets are
    removed instead of stored.
    """
    if _db.get_image(image_id) is None:
        raise HTTPException(status_code=404, detail="Image not found")
    body = body or {}
    offsets = body.get("offsets") if isinstance(body, dict) else None
    if not isinstance(offsets, dict):
        raise HTTPException(status_code=400, detail="offsets object required")
    layers = _db.get_image_layers(image_id)
    if not layers:
        raise HTTPException(status_code=404, detail="Layer group not found")
    for key, value in offsets.items():
        try:
            dx, dy = float(value[0]), float(value[1])
        except (TypeError, ValueError, IndexError):
            raise HTTPException(status_code=400, detail="Invalid offset %r" % (key,))
        layer = _find_layer(layers, key)
        if layer is None:
            raise HTTPException(status_code=400, detail="Layer %r not found" % (key,))
        dx = max(-1.0, min(1.0, dx))
        dy = max(-1.0, min(1.0, dy))
        if dx or dy:
            layer["offset"] = [round(dx, 6), round(dy, 6)]
        else:
            layer.pop("offset", None)
    _db.set_image_layers(image_id, layers)
    for layer in layers:
        member = layer.get("imageId") if isinstance(layer, dict) else None
        if member and int(member) != image_id:
            try:
                _db.set_image_layers(int(member), layers)
            except Exception:  # noqa: BLE001 - owner copy already saved
                pass
    return {"ok": True, "imageId": image_id, "layers": layers}


@app.post("/api/images/{image_id}/layers/state")
async def save_layer_state(image_id: int, body: dict = None):
    """Persist the full workbench state of a layer group.

    Body: ``{"layers": [{"key": "<layerKey>", "zIndex": 2,
    "offset": [dx, dy], "scale": [sx, sy], "rotation": 12.5,
    "opacity": 0.6, "hidden": false, "locked": true, "name": "招牌"}]}``.
    Each entry is matched by its stable key (never by position), so a
    restacked group saves onto the right layers. The list order is the
    new stacking order and rewrites ``zIndex``; edits missing from an
    entry are cleared, so a reset in the workbench really resets.
    """
    if _db.get_image(image_id) is None:
        raise HTTPException(status_code=404, detail="Image not found")
    body = body or {}
    entries = body.get("layers") if isinstance(body, dict) else None
    if not isinstance(entries, list):
        raise HTTPException(status_code=400, detail="layers array required")
    layers = _db.get_image_layers(image_id)
    if not layers:
        raise HTTPException(status_code=404, detail="Layer group not found")
    by_key = {}
    for layer in layers:
        if isinstance(layer, dict) and layer.get("key"):
            by_key[layer["key"]] = layer
    seen = []
    for position, entry in enumerate(entries):
        if not isinstance(entry, dict):
            continue
        layer = _find_layer(layers, entry.get("key")) if entry.get("key") \
            else (_find_layer(layers, entry.get("index")) if entry.get("index") is not None else None)
        if layer is None:
            raise HTTPException(
                status_code=400, detail="Layer %r not found" % (entry.get("key"),))
        if id(layer) in seen:
            raise HTTPException(
                status_code=400, detail="Layer %r repeated" % (entry.get("key"),))
        seen.append(id(layer))
        for field in ("offset", "scale", "rotation", "opacity", "hidden", "locked"):
            # Only fields the client actually sent are rewritten: the
            # workbench always sends the whole state, so a reset still
            # clears, while a partial client cannot wipe edits it never
            # knew about.
            if field in entry:
                layer.pop(field, None)
        layer.update(layers_module.stored_state(entry))
        name = str(entry.get("name") or "").strip()
        if name:
            layer["name"] = name[:24]
        z = entry.get("zIndex")
        try:
            layer["zIndex"] = int(z) if z is not None else position
        except (TypeError, ValueError):
            layer["zIndex"] = position
    # The list order is authoritative: renumber zIndex densely so the
    # background stays the lowest layer.
    ordered = sorted(
        (layer for layer in layers if isinstance(layer, dict)),
        key=lambda layer: layer.get("zIndex", 0))
    for position, layer in enumerate(ordered):
        layer["zIndex"] = position
    layers = ordered
    _db.set_image_layers(image_id, layers)
    for layer in layers:
        member = layer.get("imageId") if isinstance(layer, dict) else None
        if member and int(member) != image_id:
            try:
                _db.set_image_layers(int(member), layers)
            except Exception:  # noqa: BLE001 - owner copy already saved
                pass
    return {"ok": True, "imageId": image_id, "layers": layers}


@app.post("/api/images/{image_id}/layers/compose")
async def compose_layer_group(image_id: int, body: dict = None,
                              save: int = Query(0)):
    """Render a layer group into one picture.

    Uses the saved workbench state (placement, offset, scale, rotation,
    opacity, hidden, stacking order) at the original picture's full
    resolution -- never a downscaled preview -- through the same
    ``compose_layers`` the gallery thumbnail uses, so the export and the
    tile can not disagree.

    ``?save=1`` (or ``{"save": true}``) imports the result into the
    library as a new picture and records the source picture as its
    provenance; otherwise the PNG is streamed back as a download.
    """
    source = _db.get_image(image_id) if _db else None
    if source is None:
        raise HTTPException(status_code=404, detail="Image not found")
    layers = _db.get_image_layers(image_id)
    if len(layers) < 2:
        raise HTTPException(status_code=404, detail="Layer group not found")
    body = body or {}
    want_save = bool(save) or (isinstance(body, dict) and bool(body.get("save")))
    canvas_size = (source.get("width"), source.get("height"))
    if not all(canvas_size):
        try:
            from PIL import Image
            with Image.open(source.get("filepath")) as src:
                canvas_size = src.size
        except Exception:  # noqa: BLE001
            raise HTTPException(status_code=400, detail="Unknown canvas size")
    parts = []
    for layer in sorted((item for item in layers if isinstance(item, dict)),
                        key=lambda item: item.get("zIndex", 0)):
        path = None
        if layer.get("layerFile"):
            path = _db.layer_file_path(image_id, layer.get("layerFile"))
        elif layer.get("imageId"):
            member = _db.get_image(int(layer["imageId"]))
            path = member.get("filepath") if member else None
        parts.append({
            "path": path,
            "placement": layer.get("placement"),
            "offset": layer.get("offset"),
            "scale": layer.get("scale"),
            "rotation": layer.get("rotation"),
            "opacity": layer.get("opacity"),
            "hidden": layer.get("hidden"),
        })
    composed = layers_module.compose_layers(parts, canvas_size)
    if composed is None:
        raise HTTPException(status_code=400, detail="Nothing to compose")
    buffer = io.BytesIO()
    composed.save(buffer, "PNG")
    composed_bytes = buffer.getvalue()
    if want_save:
        out_dir = os.path.join(_lib_path, ".composed")
        os.makedirs(out_dir, exist_ok=True)
        out_path = os.path.join(out_dir, "%s-%s.png" % (image_id, uuid.uuid4().hex[:8]))
        with open(out_path, "wb") as handle:
            handle.write(composed_bytes)
        new_id = _db.import_image(out_path, folder_id=source.get("folder_id"),
                                  mode="managed")
        if not new_id:
            raise HTTPException(status_code=500, detail="Could not import")
        try:
            provenance = _db.get_generation_info(image_id) \
                or _recover_generation_info(image_id) or {}
            _db.set_generation_info(
                new_id,
                prompt=provenance.get("prompt") or "",
                model=provenance.get("model") or "",
                provider=provenance.get("provider") or "",
                refs=[{"kind": "id", "value": image_id,
                       "name": source.get("filename") or ""}])
        except Exception:  # noqa: BLE001 - provenance is best-effort
            pass
        try:
            os.remove(out_path)
        except OSError:
            pass
        return JSONResponse({"ok": True, "imageId": new_id,
                             "url": "/api/file/%s" % new_id})
    return Response(
        content=composed_bytes, media_type="image/png",
        headers={"Content-Disposition": 'attachment; filename="layers-%s.png"' % image_id,
                 "Cache-Control": "no-store"})


def _find_layer(layers, ref):
    """The layer addressed by ``ref``: a stable key, else a position.

    Keys win because they survive restacking; a position is kept for old
    links, resolved by the layer's attached file name (``<n>-hash.png``)
    when known so a restack does not swap the pictures. A layer stored
    before keys existed is matched by deriving its key from ``imageId`` /
    ``layerFile``, so an old library accepts saves from the workbench
    without a migration step. ``None`` when nothing matches.
    """
    if not isinstance(layers, list):
        return None
    if isinstance(ref, str) and ref.startswith("pos:"):
        # The workbench's last-resort key for a layer that has neither an
        # image id nor a file name: only a position can name it.
        try:
            return _find_layer(layers, int(ref[4:]))
        except (TypeError, ValueError):
            return None
    if isinstance(ref, str) and not ref.isdigit():
        for layer in layers:
            if not isinstance(layer, dict):
                continue
            if layer.get("key") == ref or layers_module.layer_key(layer) == ref:
                return layer
            # A raw attached-file name or library id is accepted too, so a
            # link written before keys existed keeps resolving to the
            # same layer after a restack.
            if ref and (ref == layer.get("layerFile")
                        or ref == ("id:%s" % layer.get("imageId"))):
                return layer
        return None
    try:
        index = int(ref)
    except (TypeError, ValueError):
        return None
    # A legacy numeric link names the file's import-time position, which
    # is also the prefix of its attached file name (``1-ab12cd34.png``).
    # Resolve it by that stable identity first, so a restack does not make
    # the same link return a different picture.
    if index >= 0:
        by_prefix = [
            layer for layer in layers
            if isinstance(layer, dict)
            and str(layer.get("layerFile") or "").startswith("%d-" % index)]
        if len(by_prefix) == 1:
            return by_prefix[0]
    if index < 0 or index >= len(layers):
        return None
    layer = layers[index]
    return layer if isinstance(layer, dict) else None


@app.get("/api/layer-file/{image_id}/{index}")
def serve_layer_file(image_id: int, index: str):
    """Serve one attached layer file of a composite picture.

    ``index`` may be a position (legacy links generated at import time)
    or a stable layer key. Positions are resolved by the layer's stored
    ``layerFile`` so a restacked group or a failed cut-out never swaps the
    pictures between layers. New decompositions keep only the composite
    as an ``images`` row; the cut-outs are files under
    ``layers/<image_id>/``. Legacy groups (every layer imported as its
    own row) fall back to that row's file.
    """
    layers = _db.get_image_layers(image_id) if _db else []
    layer = _find_layer(layers, index)
    if layer is None:
        raise HTTPException(status_code=404, detail="Layer not found")
    layer_file = layer.get("layerFile")
    if layer_file:
        path = _db.layer_file_path(image_id, layer_file)
        if not path or not os.path.isfile(path):
            raise HTTPException(status_code=404, detail="Layer file not found")
        return FileResponse(
            path, headers={"Cache-Control": "public, max-age=86400"})
    legacy_id = layer.get("imageId")
    if legacy_id:
        return serve_file(int(legacy_id))
    raise HTTPException(status_code=404, detail="Layer file not found")


@app.post("/api/images/{image_id}/layers/decompose")
async def decompose_image_layers(image_id: int, body: dict = None):
    """Enqueue a layer-decomposition task for one existing picture.

    The lightbox 「拆分图层」 button posts here with the composer's current
    model (``providerId::model``). The picture itself is the single
    reference image and ``layer_decomposition`` asks the executor for the
    native Seedream decomposition (or a multi-layer answer), whose result
    lands as a *new* composite row with attached layer files — the
    original picture is never modified.
    """
    source = _db.get_image(image_id) if _db else None
    if source is None:
        raise HTTPException(status_code=404, detail="Image not found")
    body = body or {}
    model = str(body.get("model") or "").strip() or _default_image_model()
    _folder_id = body.get("folderId", body.get("folder_id"))
    if _folder_id is None:
        _folder_id = source.get("folder_id")
    payload = {
        "prompt": (
            "将这张图片拆分为图层：保留完整的背景层，并把每个前景元素"
            "分别拆成独立的透明图层；所有图层与原图全画布对齐。"),
        "model": model,
        "type": "image",
        "surface": "gallery",
        "generationContext": {
            "surface": "gallery",
            "previewSourceImageId": 0,
            "previewStageImageId": 0,
            "originImageId": image_id,
        },
        "params": {
            "refs": [{"kind": "id", "value": image_id}],
            "sourceImageId": image_id,
            "generationContext": {
                "surface": "gallery",
                "previewSourceImageId": 0,
                "previewStageImageId": 0,
                "originImageId": image_id,
            },
            "layer_decomposition": True,
            # Seedream 5.5 native decomposition requires an explicit
            # foreground-layer cap (1-99); the composer defaults to 16
            # (model-config.js) but this endpoint builds the task itself.
            "layer_max_layers": 16,
            "layer_text_recognition": False,
        },
    }
    if body.get("providerId"):
        payload["providerId"] = body["providerId"]
    if _folder_id is not None:
        try:
            payload["folderId"] = int(_folder_id)
        except (TypeError, ValueError):
            pass
    queue = _get_task_queue()
    try:
        tasks = queue.create_tasks(payload)
    except task_queue.DuplicateTaskError as exc:
        task_events.emit_rejected(queue.events, reason=str(exc))
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=409)
    except task_queue.TaskError as exc:
        task_events.emit_rejected(queue.events, reason=str(exc))
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    first = tasks[0] if tasks else None
    return JSONResponse({
        "ok": True,
        "task": first,
        "tasks": tasks,
        "count": len(tasks),
        "batchId": first.get("batchId") if first else "",
        "sourceImageId": image_id,
    }, status_code=202)


# ══════════════════════════════════════════════════════════════════════
# Google Flow 风格的画面局部编辑
#
# 灯箱里框 / 选出一个物体，调色、挪位置、抠主体或智能消除，然后点页签里
# 的「完成」—— 前端把选区画成一张黑白蒙版（选区白、其余黑），把改法写成
# 一句提示词，一起 POST 到这里。
#
# 这里只做三件事：
#   1. 蒙版落盘（``<library>/refs/mask-xxxx.png``），因为参考图的
#      ``maskImage`` 接受的是「图库 id / URL / 本地路径」三者之一，
#      只有路径最省事，也不用把 data URL 再塞进任务行；
#   2. 把「改法」翻译成一句给模型看的提示词（``_local_edit_prompt``）；
#   3. 入队一条普通图片任务 —— 参考图和蒙版都挂在 ``params.refs`` 上，
#      执行器（``task_queue._resolve_mask_reference``）会把它拆出来，
#      走 /images/edits 带 mask 的那条路。
# ══════════════════════════════════════════════════════════════════════

_LOCAL_TINT_LABELS = {
    "gold": "暖金色调，带金色光晕与温暖的高光",
    "aurora": "极光蓝紫色调，冷色光晕与梦幻辉光",
    "rose": "星粉与紫色调，柔和的粉色光晕",
    "emerald": "翡翠绿调，清透的绿色光晕",
}

_LOCAL_SUBJECT_PROMPTS = {
    # 移除背景 = 和 Flow 一样由 Nano Banana 3 在预览里生成：只保留框选物体，
    # 物体保持原图中的位置、大小和画幅不变（不裁剪、不居中放大），其余全部背景变透明。
    "remove-bg": (
        "Keep ONLY the object inside the selected region. Remove everything else — the entire background, "
        "props, people, hands, floor, walls, scenery and all shadows/reflections outside the selected object — "
        "and turn it into a fully transparent background (true PNG alpha). "
        "The kept object must stay at exactly the same position, size, scale and orientation as in the original; "
        "do NOT crop, re-center, resize, move or zoom the canvas. Preserve its exact shape, color, material, texture, "
        "printed text/logo and fine details; do not redesign or invent parts. "
        "Edges must be clean and natural with correct semi-transparent fringing for hair/glass/translucent parts — "
        "no white/black halo, no rectangular selection border, no leftover background pixels. "
        "Output must be a transparent-background PNG of the same full frame, NOT a photo on a white/black background."
    ),
    # 提取物体 = 和移除背景同一条已验证路线：同帧只删背景、产品像素不重画。
    # 绝不能要求模型“紧裁剪居中放大”——那会逼它重新摆拍改角度、并画假棋盘格背景。
    # 紧裁剪由入库后处理按透明像素自动完成，提示词只负责删背景出真透明。
    "extract": (
        "Keep ONLY the object inside the selected region, exactly as it appears in this image. "
        "Remove everything else — the entire background, props, people, hands, floor, walls, scenery and all "
        "shadows/reflections outside the selected object — and turn it into a fully transparent background "
        "(true PNG alpha, pixel alpha value 0). "
        "The kept object must stay pixel-for-pixel the same: same position, same size, same camera angle, same "
        "perspective, same orientation, same full frame as the original. Do NOT re-shoot, re-render, rotate, "
        "re-center, resize, crop, zoom or redraw the object in any way; do not change its shape, color, material, "
        "texture, printed text/logo or any detail. "
        "The transparent background must be real transparent pixels — NEVER draw a checkerboard pattern, grid, "
        "white/black background or any other backdrop to represent transparency. "
        "Edges must be clean and natural with correct semi-transparent fringing for hair/glass/translucent parts — "
        "no white/black halo, no rectangular selection border, no leftover background pixels. "
        "Output must be a transparent-background PNG of the same full frame, NOT a photo on a white/black background."
    ),
}


def _move_scale_percent(body):
    raw = body.get("scalePercent")
    try:
        pct = float(raw)
        if pct > 0:
            return int(round(pct))
    except (TypeError, ValueError):
        pass
    box, orig = body.get("box") or {}, body.get("origBox") or {}
    try:
        ratios = []
        if float(orig.get("w") or 0) > 0 and float(box.get("w") or 0) > 0:
            ratios.append(float(box["w"]) / float(orig["w"]))
        if float(orig.get("h") or 0) > 0 and float(box.get("h") or 0) > 0:
            ratios.append(float(box["h"]) / float(orig["h"]))
        if ratios:
            return int(round(sum(ratios) / len(ratios) * 100))
    except (TypeError, ValueError):
        pass
    return 100


def _move_action(body, pct):
    action = str(body.get("action") or "").strip()
    if action in ("enlarge", "shrink", "move", "resize-move"):
        return action
    box, orig = body.get("box") or {}, body.get("origBox") or {}
    moved = False
    try:
        moved = (abs(float(box.get("x") or 0) - float(orig.get("x") or 0)) > 0.004
                 or abs(float(box.get("y") or 0) - float(orig.get("y") or 0)) > 0.004)
    except (TypeError, ValueError):
        moved = False
    resized = abs(pct - 100) > 2
    if resized and moved:
        return "resize-move"
    if resized:
        return "enlarge" if pct > 100 else "shrink"
    return "move"


def _move_geometry_text(body):
    """把原框/新框归一化坐标写成提示词可读的百分比，供模型精确落位。

    引导图生成失败（降级）或叠加在引导图提示词之后时兜底：只给倍率模型不知道
    新中心在哪，必须给出原中心、新中心、新框宽高和缩放类别。
    """
    box, orig = body.get("box") or {}, body.get("origBox") or {}
    try:
        def _f(d, k, default=0.0):
            return float(d.get(k) if d.get(k) is not None else default)
        ox, oy, ow, oh = _f(orig, "x"), _f(orig, "y"), _f(orig, "w"), _f(orig, "h")
        nx, ny, nw, nh = _f(box, "x", ox), _f(box, "y", oy), _f(box, "w", ow), _f(box, "h", oh)
        if ow <= 0 or oh <= 0 or nw <= 0 or nh <= 0:
            return ""
        return (
            f"Coordinates are percentages of image width/height (x,y = top-left corner): "
            f"original box x={ox*100:.1f}%, y={oy*100:.1f}%, w={ow*100:.1f}%, h={oh*100:.1f}% "
            f"(center {((ox+ow/2)*100):.1f}%, {((oy+oh/2)*100):.1f}%); "
            f"target box x={nx*100:.1f}%, y={ny*100:.1f}%, w={nw*100:.1f}%, h={nh*100:.1f}% "
            f"(center {((nx+nw/2)*100):.1f}%, {((ny+nh/2)*100):.1f}%). "
            "The object's center must end at the target center and its size must match the target box; "
            "do not keep it at the original position."
        )
    except (TypeError, ValueError):
        return ""


def _local_edit_prompt(body):
    """把编辑浮层里的选择翻译成一句提示词。

    ``tab`` 是四页签之一（prompt / subject / palette / erase / move），
    ``prompt`` 是用户自己写的那句话，其余是页签里的具体选项。
    """
    base = str(body.get("prompt") or "").strip()
    tab = str(body.get("tab") or "prompt").strip()
    rotation = float(body.get("rotation") or 0)
    extra_ref_count = len(body.get("refs") or []) if isinstance(body.get("refs"), list) else 0
    ref_note = (f" 另附 {extra_ref_count} 张参考图，仅作为风格/材质/内容参考，"
                "不得改变源图构图，也不得在蒙版以外的区域作任何改动。") if extra_ref_count else ""
    names = []
    for obj in body.get("objects") or []:
        if isinstance(obj, dict):
            name = str(obj.get("name") or "").strip()
            if name and name not in names:
                names.append(name)
    subject = "、".join(names) or "所选区域"

    if tab == "palette":
        palette = body.get("palette") if isinstance(body.get("palette"), dict) else {}
        primary = str(palette.get("primary") or "").strip().upper()
        secondary = str(palette.get("secondary") or "").strip().upper()
        valid_primary = bool(re.fullmatch(r"#[0-9A-F]{6}", primary))
        valid_secondary = bool(re.fullmatch(r"#[0-9A-F]{6}", secondary))
        tint_label = _LOCAL_TINT_LABELS.get(str(body.get("tint") or ""), "")

        # 描述来源合并：优先专用字段，其次前端已拼进 prompt 的描述，
        # 两者都有则去重合并，绝不再丢弃前端 prompt 中的用户描述。
        desc_field = str(palette.get("description") or body.get("paletteDesc") or "").strip()
        desc_from_prompt = ""
        if base:
            if "：" in base:
                desc_from_prompt = base.rsplit("：", 1)[-1].strip()
            elif ":" in base:
                desc_from_prompt = base.rsplit(":", 1)[-1].strip()
            # 若提取结果为空或仍是模板前缀本身，则不采纳
            if desc_from_prompt and ("应用" in desc_from_prompt and "色彩与光影" in desc_from_prompt):
                desc_from_prompt = ""
        descs = []
        for d in (desc_field, desc_from_prompt):
            if d and d not in descs:
                descs.append(d)
        desc = "；".join(descs).strip()

        # 主色/辅色尽量带中文色名，增强模型对具体颜色的响应
        def _color_phrase(hexval, role):
            if not re.fullmatch(r"#[0-9A-F]{6}", hexval):
                return ""
            try:
                r = int(hexval[1:3], 16); g = int(hexval[3:5], 16); b = int(hexval[5:7], 16)
            except ValueError:
                return f"{role} {hexval}"
            mx, mn = max(r, g, b), min(r, g, b)
            if mx - mn < 18:
                if mx > 235:
                    name = "近白色"
                elif mx < 40:
                    name = "近黑色"
                else:
                    name = "灰色"
            elif b > r and b > g:
                name = "蓝色"
            elif g > r and g > b:
                name = "绿色"
            elif r > g and r > b:
                name = "暖橙色" if g > 90 else "红色"
            elif r == g and r > b:
                name = "黄色"
            elif b > r and g > r:
                name = "青蓝色"
            else:
                name = "彩色"
            return f"{role} {hexval}（{name}）"

        if valid_primary:
            tone = _color_phrase(primary, "主色")
            if valid_secondary:
                tone += f" 与辅色 {secondary} 的渐变"
            tone += "重塑局部色彩、光影与氛围"
        else:
            tone = tint_label or "与原图协调的色调"
        user_part = f"用户要求：{desc[:200]}。" if desc else ""
        return (
            f"只修改「{subject}」区域的色彩与光影：{tone}；"
            f"{user_part}"
            f"编辑范围以蒙版为准：白色区域为唯一可修改范围，黑色区域必须保持完全不变；"
            f"保持所选区域原有材质、纹理、构图与主体形状不变，仅调整颜色与光影；"
            f"画面其他部分保持完全不变，边缘自然过渡。" + ref_note
        )
    if tab == "subject":
        op = str(body.get("subjectOp") or "remove-bg")
        instruction = _LOCAL_SUBJECT_PROMPTS.get(op, _LOCAL_SUBJECT_PROMPTS["remove-bg"])
        if op in ("extract", "remove-bg"):
            # 提取/移除背景：不要再加“构图保持不变”，那会和透明抠图冲突（模型会把原场景留下来）。
            # remove-bg 的提示词本身已要求保持物体原位置/原画幅不变。
            return instruction + ref_note
        return f"针对「{subject}」：{instruction}；构图与其余画面保持不变。" + ref_note
    if tab == "erase":
        return (
            f"Completely remove \"{subject}\" from the image. The masked white region is the ONLY area to change; "
            "every pixel outside the mask must remain 100% identical to the original.\n"
            "[EXECUTION RULES]\n"
            "1. FULL REMOVAL: Erase the object entirely, including its shadow, reflection, contact marks, "
            "occluded edges and any outline residue — no ghost, silhouette, blur patch or half-transparent leftover may remain.\n"
            "2. BACKGROUND RECONSTRUCTION: Rebuild the hidden background from the surrounding pixels only, continuing the "
            "exact texture, grain, pattern scale, perspective lines, depth of field, lighting direction and color temperature "
            "at the mask boundary. Straight edges, horizon lines, floor/wall seams and repeating patterns must reconnect "
            "seamlessly across the masked area.\n"
            "3. NO INVENTION: Do not invent new objects, people, text or decorations inside the masked area; extend only "
            "what the surrounding background logically implies.\n"
            "4. SEAMLESS EDGES: Blend the mask boundary naturally with no visible rectangle, halo, smearing or color shift; "
            "keep the overall sharpness and noise level consistent with the rest of the photo.\n"
            "5. PRESERVE EVERYTHING ELSE: Keep all other objects, framing, colors and details outside the mask unchanged." + ref_note
        )
    if tab == "move":
        pct = _move_scale_percent(body)
        action = _move_action(body, pct)
        action_label = {"enlarge": "Enlarge", "shrink": "Shrink",
                        "resize-move": "Resize and move", "move": "Move"}.get(action, "Move")
        rot_text = f"{rotation:.0f}" if abs(rotation) >= 1 else "0"
        geo_text = _move_geometry_text(body)
        # 前端 move 的基础描述是固定模板 + 「；补充说明」；提取补充说明并入提示词，
        # 避免用户在描述框里填的话（如顺便换材质）被模板丢弃。无「；」时整体即补充。
        extra = ""
        if base:
            if base.startswith("调整"):
                extra = base.rsplit("；", 1)[-1].strip() if "；" in base else ""
                if extra.startswith("调整") or (extra and "融合光影并补全" in extra):
                    extra = ""
            else:
                extra = base
        extra_text = f" The user also asked for this change on the moved object: {extra}" if extra else ""
        has_guide = bool(str(body.get("guideImage") or "").strip())
        if has_guide:
            # 方案 A 模板 1：原图 + 粗拼贴引导图（Image 2）+ 精确坐标数字三重约束。
            return (
                "[ROLE & TASK]\n"
                "You are a precision photorealistic image compositor (like a drag-and-drop object move tool).\n"
                f"- Image 1 is the clean original source photograph.\n"
                f"- Image 2 is a rough layout guide: the target object (\"{subject}\") is pasted at its NEW position and size "
                "(outlined in bright green, with an orange arrow from its old center to its new center), and its vacated "
                "original area is marked in solid magenta (#FF00FF). Treat Image 2 only as a position/size map — if the "
                "paste looks like a rough rectangular crop with feathered edges, ignore those edges and reconstruct the "
                "object naturally from Image 1.\n\n"
                "[EXECUTION RULES]\n"
                f"1. GEOMETRIC FIDELITY: {action_label} \"{subject}\" to approximately {pct}% of its original size, "
                f"rotated {rot_text} degrees, strictly following the exact scale, position, and orientation shown in Image 2 "
                f"and these coordinates: {geo_text} "
                "Do NOT revert it back to its original size or location from Image 1.\n"
                "2. OBJECT RECONSTRUCTION: Re-render the target object at its new scale using the exact textures, "
                "labels, materials, and micro-details from Image 1. Eliminate any pixelation, blur, or hard cutout edges "
                "caused by rough resizing; blend its edges naturally into the new location's background.\n"
                "3. BACKGROUND INPAINTING: Completely remove the magenta marker and any leftover parts or old shadows "
                "of the target object from its original area. Seamlessly reconstruct the hidden background surface matching "
                "the surrounding grain, lighting, and perspective of Image 1.\n"
                "4. LIGHTING & SHADOW RE-INTEGRATION: Recalculate physically accurate contact shadows, ambient occlusion, "
                "cast shadows, and surface reflections for the target object at its new size and location, matching the "
                "original scene's light direction and color temperature.\n"
                "5. STRICT PRESERVATION: Keep every other object, background element, camera framing, and overall color "
                "grading outside the affected source and target zones 100% identical to Image 1. No magenta markings, "
                "green outline, orange arrow, or other guide artifacts may appear in the final output."
                + extra_text
            )
        # 降级模板：只有原图 + 并集外扩 Mask 时按方向分流，并强制带上坐标数字。
        if pct > 102:
            return (f'Enlarge "{subject}" to approximately {pct}% of its original size. {geo_text} '
                    "Preserve the exact design, materials, and details while allowing it to naturally "
                    "cover the surrounding surface inside the target box. Recalculate realistic contact "
                    "shadows and lighting for the larger scale, and seamlessly reconstruct the exposed "
                    "background at the vacated original area. Keep everything outside the affected regions "
                    "completely identical." + extra_text)
        if pct < 98:
            return (f'Shrink "{subject}" down to approximately {pct}% of its original size. {geo_text} '
                    "Completely erase the previously occupied outer area and remove any old oversized shadows or reflections, seamlessly "
                    "reconstructing the exposed background surface beneath it. Generate new, proportionally "
                    "smaller contact shadows matching the scene lighting. Keep everything outside the affected regions "
                    "completely identical." + extra_text)
        return (f'Move "{subject}" to the target box, rotated {rot_text} degrees. {geo_text} '
                "Completely erase it from its original area (including old shadows), seamlessly reconstruct the "
                "exposed background, and recalculate contact shadows at the new location. Keep everything outside "
                "the affected regions completely identical." + extra_text)
    if base:
        return f"局部编辑「{subject}」：{base}；画面其他区域保持不变。" + ref_note
    return f"自然地优化「{subject}」区域，保持整体风格一致。" + ref_note


def _save_local_edit_image(data_url, prefix="mask"):
    """把前端导出的 data URL 图片写成 PNG，返回路径（失败返回 ``None``）。

    参考图的 ``maskImage`` 接受「图库 id / URL / 本地路径」，这里写进
    图库目录下的 ``refs/``，执行器用路径那一支解析。
    """
    if not isinstance(data_url, str):
        return None
    header, _, payload = data_url.partition(",")
    if not payload or "base64" not in header:
        return None
    try:
        raw = base64.b64decode(payload, validate=False)
    except (binascii.Error, ValueError):
        return None
    if not raw or len(raw) > 40 * 1024 * 1024:
        return None
    try:
        db_path = getattr(_db, "db_path", None) if _db is not None else None
        base_dir = os.path.dirname(str(db_path)) if db_path else _lib_path
        if not base_dir:
            return None
        refs_dir = os.path.join(str(base_dir), "refs")
        os.makedirs(refs_dir, exist_ok=True)
        name = f"{prefix}-{uuid.uuid4().hex[:12]}.png"
        path = os.path.join(refs_dir, name)
        with open(path, "wb") as fh:
            fh.write(raw)
        return path
    except OSError:
        return None


def _save_local_edit_mask(data_url):
    return _save_local_edit_image(data_url, prefix="mask")


_SEGMENT_CACHE = {}
_SEGMENT_CACHE_LOCK = threading.Lock()


def _segment_mime(filepath, data):
    ext = os.path.splitext(str(filepath or ""))[1].lower()
    if ext == ".jpg" or ext == ".jpeg":
        return "image/jpeg"
    if ext == ".webp":
        return "image/webp"
    if ext == ".png":
        return "image/png"
    if data[:3] == b"\xff\xd8\xff":
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    return "image/png"


def _segment_cache_key(image_id, content_hash, model):
    return f"{image_id}:{content_hash}:{model}"


def _segment_cached_entry(cache_key):
    with _SEGMENT_CACHE_LOCK:
        cached = _SEGMENT_CACHE.get(cache_key)
    if cached is None:
        return None
    if isinstance(cached, dict):
        return cached.get("objects") or [], cached.get("reasoning") or ""
    return cached, ""


def _sse_frame(event, data):
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


@app.post("/api/images/{image_id}/segments/stream")
async def image_segments_stream_endpoint(image_id: int):
    """流式识别：SSE 逐项推送思考增量、进度、最终物体与错误。

    事件：started{model} / reasoning{delta} / content{delta} /
    progress{message} / result{ok,objects,reasoning,...} / error{error}。
    思考增量是上游模型真正在生成的 reasoning_content 原文，这里只转发。
    """
    source = _db.get_image(image_id) if _db else None
    if source is None:
        raise HTTPException(status_code=404, detail="Image not found")
    filepath = source.get("filepath") if isinstance(source, dict) else getattr(source, "filepath", None)

    async def _gen():
        if not filepath or not os.path.exists(filepath):
            yield _sse_frame("error", {"ok": False, "error": "图片文件不存在", "imageId": image_id, "objects": []})
            return
        try:
            with open(filepath, "rb") as fh:
                data = fh.read()
        except OSError as exc:
            yield _sse_frame("error", {"ok": False, "error": f"读取图片失败：{exc}", "imageId": image_id, "objects": []})
            return
        if not data:
            yield _sse_frame("error", {"ok": False, "error": "图片为空", "imageId": image_id, "objects": []})
            return
        content_hash = hashlib.sha256(data).hexdigest()
        try:
            provider, model = image_segments.resolve_segment_target(_db)
        except image_segments.SegmentError as exc:
            yield _sse_frame("error", {"ok": False, "error": str(exc), "imageId": image_id, "objects": []})
            return
        cache_key = _segment_cache_key(image_id, content_hash, model)
        cached_entry = _segment_cached_entry(cache_key)
        if cached_entry is not None:
            objs, reasoning = cached_entry
            yield _sse_frame("started", {"model": model, "cached": True})
            yield _sse_frame("result", {"ok": True, "imageId": image_id, "cached": True,
                                        "model": model, "objects": objs, "reasoning": reasoning})
            return
        mime = _segment_mime(filepath, data)
        try:
            small_data, mime = await asyncio.to_thread(
                image_segments.downscale_for_segment, data, mime)
        except Exception:  # noqa: BLE001 - 压缩失败用原图
            small_data = data
        queue: asyncio.Queue = asyncio.Queue()

        def _produce():
            try:
                for kind, delta in image_segments.stream_segment_model(
                        provider, model, small_data, mime):
                    asyncio.run_coroutine_threadsafe(queue.put((kind, delta)), loop).result()
            except Exception as exc:  # noqa: BLE001
                asyncio.run_coroutine_threadsafe(queue.put(("error", str(exc))), loop).result()
            finally:
                asyncio.run_coroutine_threadsafe(queue.put(("done", "")), loop).result()

        loop = asyncio.get_running_loop()
        task = asyncio.create_task(asyncio.to_thread(_produce))
        yield _sse_frame("started", {"model": model, "cached": False})
        yield _sse_frame("progress", {"message": "已连接识别模型，正在分析画面…"})
        text_parts = []
        reasoning_parts = []
        streamed_error = ""
        try:
            while True:
                kind, delta = await queue.get()
                if kind == "done":
                    break
                if kind == "error":
                    streamed_error = delta
                    break
                if kind == "reasoning":
                    reasoning_parts.append(delta)
                    yield _sse_frame("reasoning", {"delta": delta})
                elif kind == "content":
                    text_parts.append(delta)
                    yield _sse_frame("content", {"delta": delta})
        finally:
            await task
        reasoning = "".join(reasoning_parts)
        if streamed_error:
            yield _sse_frame("error", {"ok": False, "error": streamed_error, "imageId": image_id, "objects": []})
            return
        try:
            objects = image_segments.parse_segment_response("".join(text_parts))
            if not objects:
                raise image_segments.SegmentError("识别模型没有返回可用物体")
        except image_segments.SegmentError as exc:
            yield _sse_frame("error", {"ok": False, "error": str(exc), "imageId": image_id, "objects": [], "reasoning": reasoning})
            return
        except Exception as exc:  # noqa: BLE001
            yield _sse_frame("error", {"ok": False, "error": f"识别失败：{exc}", "imageId": image_id, "objects": [], "reasoning": reasoning})
            return
        with _SEGMENT_CACHE_LOCK:
            _SEGMENT_CACHE[cache_key] = {"objects": objects, "reasoning": reasoning}
        yield _sse_frame("result", {"ok": True, "imageId": image_id, "cached": False,
                                    "model": model, "objects": objects, "reasoning": reasoning})

    return StreamingResponse(
        _gen(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/images/{image_id}/segments/status")
def image_segments_status_endpoint(image_id: int):
    """识别前状态：返回当前实际模型和缓存命中情况，绝不调用模型。"""
    source = _db.get_image(image_id) if _db else None
    if source is None:
        raise HTTPException(status_code=404, detail="Image not found")
    filepath = source.get("filepath") if isinstance(source, dict) else getattr(source, "filepath", None)
    if not filepath or not os.path.exists(filepath):
        return JSONResponse({"ok": False, "imageId": image_id, "cached": False,
                             "error": "图片文件不存在"})
    try:
        with open(filepath, "rb") as fh:
            data = fh.read()
    except OSError as exc:
        return JSONResponse({"ok": False, "imageId": image_id, "cached": False,
                             "error": f"读取图片失败：{exc}"})
    if not data:
        return JSONResponse({"ok": False, "imageId": image_id, "cached": False,
                             "error": "图片为空"})
    try:
        _provider, model = image_segments.resolve_segment_target(_db)
    except image_segments.SegmentError as exc:
        return JSONResponse({"ok": False, "imageId": image_id, "cached": False,
                             "error": str(exc)})
    cache_key = _segment_cache_key(image_id, hashlib.sha256(data).hexdigest(), model)
    return JSONResponse({"ok": True, "imageId": image_id, "model": model,
                         "cached": _segment_cached_entry(cache_key) is not None})


@app.post("/api/images/{image_id}/segments")
async def image_segments_endpoint(image_id: int):
    """识别图片中的主要可编辑物体，返回 label/box_2d/polygon。

    只在灯箱进入编辑时调用。结果按 image_id+内容哈希+模型缓存；
    识别失败返回 ok:false（HTTP 200），前端回落到图层框/自由框选。
    """
    source = _db.get_image(image_id) if _db else None
    if source is None:
        raise HTTPException(status_code=404, detail="Image not found")
    filepath = source.get("filepath") if isinstance(source, dict) else getattr(source, "filepath", None)
    if not filepath or not os.path.exists(filepath):
        return JSONResponse({"ok": False, "error": "图片文件不存在", "imageId": image_id, "objects": []})
    try:
        with open(filepath, "rb") as fh:
            data = fh.read()
    except OSError as exc:
        return JSONResponse({"ok": False, "error": f"读取图片失败：{exc}", "imageId": image_id, "objects": []})
    if not data:
        return JSONResponse({"ok": False, "error": "图片为空", "imageId": image_id, "objects": []})
    content_hash = hashlib.sha256(data).hexdigest()
    # 先解析目标拿到模型名，再进缓存 key（换模型后不吃旧缓存）
    try:
        provider, model = image_segments.resolve_segment_target(_db)
    except image_segments.SegmentError as exc:
        return JSONResponse({"ok": False, "error": str(exc), "imageId": image_id, "objects": []})
    cache_key = _segment_cache_key(image_id, content_hash, model)
    cached_entry = _segment_cached_entry(cache_key)
    if cached_entry is not None:
        objs, reasoning = cached_entry
        return JSONResponse({"ok": True, "imageId": image_id, "cached": True, "model": model,
                             "objects": objs, "reasoning": reasoning})
    mime = _segment_mime(filepath, data)
    # 发给上游前先缩小：原图数 MB 整张 base64 是单次耗时上百秒的主因之一。
    try:
        small_data, mime = await asyncio.to_thread(
            image_segments.downscale_for_segment, data, mime)
    except Exception:  # noqa: BLE001 - 压缩失败用原图
        small_data = data
    def _recognize_sync():
        text, reasoning = image_segments.call_segment_model(provider, model, small_data, mime)
        return image_segments.parse_segment_response(text), reasoning
    reasoning = ""
    try:
        # 关键：同步 httpx 调用必须丢到线程池，绝不能在 async 路由里直调——
        # 否则等待模型返回的几十秒里事件循环被堵死，整个服务（页面轮询、
        # 静态资源、其他接口）全部卡住，前端看起来就是“识别基本都失败”。
        objects, reasoning = await asyncio.to_thread(_recognize_sync)
        if not objects:
            raise image_segments.SegmentError("识别模型没有返回可用物体")
    except image_segments.SegmentError as exc:
        return JSONResponse({"ok": False, "error": str(exc), "imageId": image_id, "objects": []})
    except Exception as exc:  # noqa: BLE001 - 兜底成友好错误给前端回落
        return JSONResponse({"ok": False, "error": f"识别失败：{exc}", "imageId": image_id, "objects": []})
    with _SEGMENT_CACHE_LOCK:
        _SEGMENT_CACHE[cache_key] = {"objects": objects, "reasoning": reasoning or ""}
    return JSONResponse({"ok": True, "imageId": image_id, "cached": False, "model": model, "objects": objects, "reasoning": reasoning or ""})


@app.post("/api/images/{image_id}/local-edit")
async def local_edit_image(image_id: int, body: dict = None):
    """Apply a Flow-style local edit (mask + instruction) to a picture.

    The mask is written next to the library and attached to the reference
    entry as ``maskImage``; the executor's edit path picks it up and sends
    it as the ``mask`` part of the request. The result is a *new* picture —
    the source is never modified.
    """
    source = _db.get_image(image_id) if _db else None
    if source is None:
        raise HTTPException(status_code=404, detail="Image not found")
    body = body or {}

    mask_path = _save_local_edit_mask(body.get("mask"))
    if not mask_path:
        return JSONResponse(
            {"ok": False, "error": "选区蒙版无效，请重新框选后再试"},
            status_code=400,
        )

    guide_path = None
    if str(body.get("tab") or "").strip() == "move":
        # 方案 A 第二图：前端粗拼贴引导图。落盘失败不阻断，自动降级模板3。
        guide_path = _save_local_edit_image(body.get("guideImage"), prefix="guide")
        if guide_path:
            body = dict(body)
            body["guideImage"] = body.get("guideImage") or "guide"
        else:
            body = dict(body)
            body["guideImage"] = ""

    prompt = _local_edit_prompt(body)
    model = str(body.get("model") or "").strip() or _default_image_model()
    # 提取物体 / 移除背景都和 Flow 一样强制走 Nano Banana 3（前端已指定，
    # 这里再兜底一次，避免输入栏当前模型不是 NB3 时走错模型）。
    if str(body.get("tab") or "").strip() == "subject" and str(body.get("subjectOp") or "").strip() in ("extract", "remove-bg"):
        model = "gemini-nano-banana-3"
    folder_id = body.get("folderId", body.get("folder_id"))
    if folder_id is None:
        folder_id = source.get("folder_id")

    refs = [{
        "kind": "id",
        "value": image_id,
        "maskImage": mask_path,
    }]
    if guide_path:
        refs.append({"kind": "path", "value": guide_path, "name": "移动位置引导图（原位洋红标记 + 新位置拼贴图）"})
    raw_extra_refs = body.get("refs")
    if isinstance(raw_extra_refs, list):
        for ref in raw_extra_refs:
            if not isinstance(ref, dict):
                continue
            kind = str(ref.get("kind") or "").strip()
            value = str(ref.get("value") or "").strip()
            if kind not in ("id", "url", "path") or not value:
                continue
            extra = {"kind": kind, "value": value}
            name = str(ref.get("name") or "").strip()
            if name:
                extra["name"] = name
            refs.append(extra)

    # 修复「局部编辑提交失败」：把输入栏当前档位与按源图吸附后的比例
    # 一并写进任务参数；没有这一步，后端只能兜底 1K 或触发比例不支持。
    generation_params, source_ratio = _local_edit_generation_params(body, source, model)

    pct = _move_scale_percent(body) if str(body.get("tab") or "").strip() == "move" else None
    try:
        root_source_id = int(body.get("rootSourceImageId") or 0)
    except (TypeError, ValueError):
        root_source_id = 0
    if not root_source_id:
        root_source_id = image_id
    try:
        preview_source_id = int(body.get("previewSourceImageId") or 0)
    except (TypeError, ValueError):
        preview_source_id = 0
    if not preview_source_id:
        preview_source_id = root_source_id
    try:
        stage_source_id = int(body.get("stageImageId") or 0)
    except (TypeError, ValueError):
        stage_source_id = 0
    if not stage_source_id:
        stage_source_id = image_id
    payload = {
        "prompt": prompt,
        "model": model,
        "type": "image",
        "surface": "preview",
        "generationContext": {
            "surface": "preview",
            "previewSourceImageId": preview_source_id,
            "previewStageImageId": stage_source_id,
            "originImageId": image_id,
        },
        "params": {
            "refs": refs,
            "sourceImageId": preview_source_id,
            "rootSourceImageId": root_source_id,
            "stageImageId": stage_source_id,
            "previewEdit": True,
            **generation_params,
            **({"size": source_ratio} if source_ratio else {}),
            # 标量兜底：即使 local_edit 字典被参数清洗删掉，合成跳过判断仍能识别操作类型。
            "subjectOp": str(body.get("subjectOp") or ""),
            "generationContext": {
                "surface": "preview",
                "previewSourceImageId": preview_source_id,
                "previewStageImageId": stage_source_id,
                "originImageId": image_id,
            },
            "local_edit": {
                "tab": str(body.get("tab") or "prompt"),
                "subjectOp": str(body.get("subjectOp") or ""),
                "box": body.get("box"),
                "origBox": body.get("origBox"),
                "scalePercent": pct,
                "action": (_move_action(body, pct or 100)
                           if str(body.get("tab") or "").strip() == "move" else ""),
                "rotation": body.get("rotation") or 0,
                "objects": body.get("objects") or [],
                "palette": body.get("palette") if isinstance(body.get("palette"), dict) else None,
                "paletteDesc": str(body.get("paletteDesc") or ""),
                "maskPath": mask_path,
                "guidePath": guide_path or "",
            },
        },
    }
    if body.get("providerId"):
        payload["providerId"] = body["providerId"]
    if folder_id is not None:
        try:
            payload["folderId"] = int(folder_id)
        except (TypeError, ValueError):
            pass

    queue = _get_task_queue()
    try:
        tasks = queue.create_tasks(payload)
    except task_queue.DuplicateTaskError as exc:
        task_events.emit_rejected(queue.events, reason=str(exc))
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=409)
    except task_queue.TaskError as exc:
        task_events.emit_rejected(queue.events, reason=str(exc))
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    first = tasks[0] if tasks else None
    return JSONResponse({
        "ok": True,
        "task": first,
        "tasks": tasks,
        "count": len(tasks),
        "batchId": first.get("batchId") if first else "",
        "sourceImageId": preview_source_id,
        "previewSourceImageId": preview_source_id,
        "previewStageImageId": stage_source_id,
        "prompt": prompt,
    }, status_code=202)


def _snap_supported_aspect_ratio(width, height, model=None):
    return task_queue.gemini_image_size.snap_aspect_ratio(width, height, model)


def _local_edit_generation_params(body, source, model):
    generation_params = {}
    raw_params = body.get("generationParams")
    if isinstance(raw_params, dict):
        for key, value in raw_params.items():
            if not isinstance(key, str) or key in ("params", "sourceTaskId"):
                continue
            if isinstance(value, (str, int, float)) and not isinstance(value, bool):
                text = str(value).strip()
                if text:
                    generation_params[key] = value
    for key in ("quality", "resolution", "imageSize", "seedream_quality"):
        value = body.get(key)
        if isinstance(value, (str, int, float)) and not isinstance(value, bool) and str(value).strip():
            generation_params[key] = value
    source_w = source.get("width") or 0
    source_h = source.get("height") or 0
    try:
        source_w, source_h = int(source_w), int(source_h)
    except (TypeError, ValueError):
        source_w, source_h = 0, 0
    source_ratio = ""
    if source_w > 0 and source_h > 0:
        source_ratio = _snap_supported_aspect_ratio(source_w, source_h, model) or ""
    return generation_params, source_ratio


def _recover_generation_info(image_id):
    """Rebuild the generation provenance of an image from its task row.

    Images that were generated before the provenance columns existed still
    have their prompt and reference images in the task queue, so the
    lightbox can still show them.
    """
    try:
        tasks = _db.list_tasks_by_image(image_id)
    except Exception:
        return None
    for task in tasks:
        prompt = (task.get("prompt") or "").strip()
        refs = []
        for ref in ((task.get("params") or {}).get("refs") or []):
            if not isinstance(ref, dict):
                continue
            kind = ref.get("kind")
            value = str(ref.get("value") or "").strip()
            if not value:
                continue
            refs.append({
                "kind": kind or "id",
                "value": value,
                "name": ref.get("name") or "",
                "width": int(ref.get("width") or 0),
                "height": int(ref.get("height") or 0),
            })
        if prompt or refs:
            return {
                "prompt": prompt,
                "model": task.get("model") or "",
                "provider": task.get("providerName") or "",
                "refs": refs,
            }
    return None


def _image_generation_block(image_id):
    """The generation provenance of a picture, or ``None``.

    Same data the lightbox sidebar shows: the prompt, the model, the
    provider and the reference images the picture was generated from.
    """
    row = _db.conn.execute(
        "SELECT gen_prompt, gen_model, gen_provider, gen_refs_json "
        "FROM images WHERE id=?", (image_id,)).fetchone()
    if not row:
        return None
    try:
        refs = json.loads(row[3]) if row[3] else []
    except (ValueError, TypeError):
        refs = []
    if not isinstance(refs, list):
        refs = []
    generation = {
        "prompt": row[0] or "",
        "model": row[1] or "",
        "provider": row[2] or "",
        "refs": refs,
    }
    if not generation["prompt"] and not generation["refs"]:
        # A picture generated before the provenance columns existed still
        # knows its prompt — the task row keeps it.
        recovered = _recover_generation_info(image_id)
        if recovered:
            generation = recovered
    if not generation["prompt"] and not generation["refs"]:
        return None
    return generation


def _latest_task_for_image(image_id):
    """The task that produced a picture, or ``None``.

    The link is ``tasks.image_id``. The newest task wins — a picture can be
    produced by more than one task (the same file imported twice), and the
    newest one carries the parameters the user actually sent.

    The task is read through the queue, so it carries the same
    **backfilled** size as the queue's own "再次生成" answer. The gallery's
    「再来一次」 and the queue's 「再次生成」 have to answer with the very
    same parameters — otherwise the two buttons drift apart.
    """
    try:
        tasks = _db.list_tasks_by_image(image_id)
    except Exception:
        return None
    for task in tasks or []:
        if not (task.get("prompt") or "").strip():
            continue
        queue = _get_task_queue()
        try:
            return queue.get_task(task.get("id")) or task
        except Exception:
            return task
    return None


def _provider_id_for_name(provider_name):
    """The id of the provider with this name, or an empty string.

    The library stores the provider's *name* on the image row, but the
    composer matches models in their ``providerId::model`` form — so the
    name has to be resolved back to the id.
    """
    name = (provider_name or "").strip()
    if not name:
        return ""
    try:
        for provider in _db.list_providers():
            if (provider.get("name") or "").strip() == name:
                return provider.get("id") or ""
    except Exception:
        pass
    return ""



@app.get("/api/file/{image_id}")
def serve_file(image_id: int, download: str = ""):
    r = _db.conn.execute("SELECT filepath, filename FROM images WHERE id=?", (image_id,)).fetchone()
    if not r:
        raise HTTPException(status_code=404)
    filepath = r[0]
    if not os.path.exists(filepath):
        raise HTTPException(status_code=404, detail="File not found on disk")
    if download == "1":
        return FileResponse(filepath, filename=r[1], media_type='application/octet-stream',
                            headers={"Cache-Control": "public, max-age=86400"})
    # 原图按 id 内容基本不变：让浏览器缓存一天，重复打开 / 右侧卡来回切换不用重下整图。
    return FileResponse(filepath, headers={"Cache-Control": "public, max-age=86400"})


@app.get("/api/file/{image_id}/{filename}")
def serve_named_file(image_id: int, filename: str, download: str = ""):
    return serve_file(image_id, download=download)


@app.get("/api/generation-ref/{filename}")
def serve_generation_ref(filename: str):
    """Serve a reference image that was saved next to the library.

    An uploaded reference (``kind="url"`` with a data URL) is written into
    the library's ``refs`` folder when the task completes, so the lightbox
    can show it without storing a base64 blob in the database.
    """
    safe = os.path.basename(filename or "")
    if not safe:
        raise HTTPException(status_code=404)
    path = os.path.join(_lib_path or "", "refs", safe)
    if not os.path.exists(path):
        raise HTTPException(status_code=404, detail="Reference not found")
    return FileResponse(path)


@app.post("/api/images/{image_id}/show-file")
def show_file(image_id: int):
    r = _db.conn.execute("SELECT filepath FROM images WHERE id=?", (image_id,)).fetchone()
    if not r:
        raise HTTPException(status_code=404)
    filepath = r[0]
    if not os.path.exists(filepath):
        raise HTTPException(status_code=404, detail="File not found on disk")

    system = platform.system()
    try:
        if system == "Darwin":
            subprocess.Popen(["open", "-R", filepath])
        elif system == "Windows":
            subprocess.Popen(["explorer", "/select,", filepath])
        elif system == "Linux":
            if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
                return JSONResponse(
                    {
                        "ok": False,
                        "detail": "Show file is only available when Magpie is running in a local desktop session. Use Download in cloud or tunnel sessions.",
                    },
                    status_code=409,
                )
            subprocess.Popen(["xdg-open", os.path.dirname(filepath)])
        else:
            return JSONResponse({"ok": False, "detail": "Show file is not supported on this platform."}, status_code=409)
    except Exception as e:
        return JSONResponse({"ok": False, "detail": f"Could not open file manager: {e}"}, status_code=409)

    return {"ok": True}


@app.get("/api/thumb/{image_id}")
def serve_thumbnail(image_id: int, w: int = Query(480, ge=160, le=1200)):
    r = _db.conn.execute(
        "SELECT filepath, filename, modified_at, gen_layers_json "
        "FROM images WHERE id=?", (image_id,)).fetchone()
    if not r:
        raise HTTPException(status_code=404)
    filepath, filename, modified_at, layers_json = r
    if not os.path.exists(filepath):
        raise HTTPException(status_code=404, detail="File not found on disk")

    ext = os.path.splitext(filename)[1].lower()
    if ext == ".svg":
        return FileResponse(filepath, media_type="image/svg+xml", headers={"Cache-Control": "public, max-age=86400"})
    if ext == ".gif":
        return FileResponse(filepath, media_type="image/gif", headers={"Cache-Control": "public, max-age=86400"})

    cache_dir = os.path.join(_lib_path, ".thumbs")
    os.makedirs(cache_dir, exist_ok=True)
    # Layered pictures composite their parts for the tile when the
    # background is blank, so the cache key must include the group —
    # otherwise a stale blank thumbnail (cached before compositing
    # existed) would keep being served forever.
    #
    # The stored JSON tells us whether this is even a group: a single-layer
    # picture (the common case) needs no further query at all. Startup
    # already ran ``backfill_all_layer_groups()``, so nothing is missed by
    # not going through the lazy backfill here.
    _thumb_group = []
    try:
        _stored = json.loads(layers_json) if layers_json else []
    except (ValueError, TypeError):
        _stored = []
    if isinstance(_stored, list) and len(_stored) > 1:
        try:
            _thumb_group = _db.get_image_layers(image_id) if _db else []
        except Exception:
            _thumb_group = _stored
    _thumb_suffix = ""
    _thumb_mtime = os.path.getmtime(filepath)
    if isinstance(_thumb_group, list) and len(_thumb_group) > 1:
        _parts = []
        for _layer in _thumb_group:
            if not isinstance(_layer, dict):
                continue
            _lp = None
            if _layer.get("layerFile"):
                try:
                    _lp = _db.layer_file_path(image_id, _layer.get("layerFile"))
                except Exception:
                    _lp = None
            elif _layer.get("imageId"):
                try:
                    _legacy = _db.get_image(int(_layer["imageId"]))
                    _lp = _legacy.get("filepath") if _legacy else None
                except Exception:
                    _lp = None
            if _lp and os.path.isfile(_lp):
                try:
                    _thumb_mtime = max(_thumb_mtime, os.path.getmtime(_lp))
                except OSError:
                    pass
                # The workbench edits change the composite too: a tile
                # cached before a rescale or a hide would keep showing
                # the old picture. Key on everything compose_layers reads.
                _parts.append("%s:%s:%s:%s:%s:%s:%s:%s" % (
                    _lp, _layer.get("zIndex"), _layer.get("placement"),
                    _layer.get("offset"), _layer.get("scale"),
                    _layer.get("rotation"), _layer.get("opacity"),
                    _layer.get("hidden")))
        _thumb_suffix = "-L" + hashlib.md5(
            "|".join(_parts).encode("utf-8", "ignore")).hexdigest()[:8] if _parts else ""
    thumb_path = os.path.join(cache_dir, f"{image_id}-{w}{_thumb_suffix}.webp")
    source_mtime = _thumb_mtime
    if os.path.exists(thumb_path) and os.path.getmtime(thumb_path) >= source_mtime:
        return FileResponse(thumb_path, media_type="image/webp", headers={"Cache-Control": "public, max-age=86400"})

    # 同一张图已经有更大宽度的缓存时，从它缩小比重新解码原图快得多
    # （实测 2.5MB 原图：派生 19ms，而重新解码 + 缩放约 75ms）。缩略图
    # 只是展示用途，二次缩放的画质差别看不出来。
    #
    # 只按固定的宽度阶梯探测（每级一次 os.path.exists），不列目录：
    # 图库大时 .thumbs 里可能有上万个文件，listdir 本身就要几十毫秒，
    # 反而比省下来的解码时间还贵。
    try:
        from PIL import Image as _Image
        _best = None
        for _candidate_w in (320, 480, 520, 900, 1200):
            if _candidate_w <= w:
                continue
            _candidate_path = os.path.join(cache_dir, f"{image_id}-{_candidate_w}{_thumb_suffix}.webp")
            if not os.path.exists(_candidate_path):
                continue
            if os.path.getmtime(_candidate_path) < source_mtime:
                continue
            _best = _candidate_path
            break
        if _best is not None:
            with _Image.open(_best) as _cached_img:
                _derived = _cached_img.copy()
            _derived.thumbnail((w, w * 3), _Image.Resampling.LANCZOS)
            _derived.save(thumb_path, "WEBP", quality=82, method=4)
            return FileResponse(thumb_path, media_type="image/webp",
                                headers={"Cache-Control": "public, max-age=86400"})
    except Exception:
        pass  # 派生失败就退回从原图生成

    try:
        from PIL import Image
        img = None
        # A layered picture whose background is blank/white (Seedream
        # decomposition often returns a near-white background) would
        # otherwise show as an empty tile in the grid. Composite the
        # group at its native placements instead.
        group = _thumb_group
        if isinstance(group, list) and len(group) > 1:
            ordered = sorted(
                (layer for layer in group if isinstance(layer, dict)),
                key=lambda layer: layer.get("zIndex", 0))
            # Original picture underlays the group (banana-canvas'
            # protectBackground): fills blank/white backs with real pixels.
            _source_path = None
            for _candidate in ordered:
                _sid = _candidate.get("sourceImageId")
                if _sid:
                    try:
                        _src_img = _db.get_image(int(_sid))
                        _source_path = _src_img.get("filepath") if _src_img else None
                    except Exception:
                        _source_path = None
                    break
            background = None
            if _source_path and os.path.isfile(_source_path):
                try:
                    with Image.open(_source_path) as _src_base:
                        background = _src_base.convert("RGBA").copy()
                except Exception:
                    background = None
            parts = []
            canvas_size = None
            for layer in ordered:
                layer_path = None
                if layer.get("layerFile"):
                    try:
                        layer_path = _db.layer_file_path(image_id, layer.get("layerFile"))
                    except Exception:
                        layer_path = None
                elif layer.get("imageId"):
                    try:
                        legacy = _db.get_image(int(layer["imageId"]))
                        layer_path = legacy.get("filepath") if legacy else None
                    except Exception:
                        layer_path = None
                if layer_path and os.path.isfile(layer_path):
                    try:
                        with Image.open(layer_path) as part:
                            part_size = part.size
                    except Exception:
                        part_size = None
                    if part_size and canvas_size is None:
                        canvas_size = part_size
                    parts.append({
                        "path": layer_path,
                        "placement": layer.get("placement"),
                        "offset": layer.get("offset"),
                        "scale": layer.get("scale"),
                        "rotation": layer.get("rotation"),
                        "opacity": layer.get("opacity"),
                        "hidden": layer.get("hidden"),
                    })
            if background is not None:
                canvas_size = background.size
            # The workbench and the export draw through the same function,
            # so the tile can never disagree with what the user sees.
            canvas = layers_module.compose_layers(
                parts, canvas_size, background=background) \
                if canvas_size and parts else None
            if canvas is not None:
                # Only use the composite when the stored background alone
                # is near-blank; otherwise keep the original thumbnail.
                try:
                    with Image.open(filepath) as bg:
                        small = bg.convert("RGB")
                        small.thumbnail((64, 64))
                        px = list(small.getdata())
                        near_white = px and sum(
                            1 for p in px if p[0] > 244 and p[1] > 244 and p[2] > 244) >= len(px) * 0.98
                        transparent = False
                        if bg.mode in ("RGBA", "LA", "PA") or (bg.mode == "P" and "transparency" in bg.info):
                            alpha = bg.convert("RGBA").getchannel("A")
                            transparent = alpha.getextrema()[1] < 8
                except Exception:
                    near_white = transparent = False
                if near_white or transparent:
                    img = canvas
        if img is None:
            with Image.open(filepath) as src:
                # JPEG 的 draft() 让解码器直接按目标尺寸解（DCT 缩放），
                # 省掉「解出全尺寸再缩小」的那次大解码：实测 109ms -> 48ms。
                # 非 JPEG 时 draft() 是空操作，安全。
                try:
                    src.draft("RGB", (w, w * 3))
                except Exception:
                    pass
                img = src.copy()
        img.thumbnail((w, w * 3), Image.Resampling.LANCZOS)
        if img.mode in ("RGBA", "LA") or (img.mode == "P" and "transparency" in img.info):
            img = img.convert("RGBA")
        else:
            img = img.convert("RGB")
        img.save(thumb_path, "WEBP", quality=82, method=4)
        return FileResponse(thumb_path, media_type="image/webp", headers={"Cache-Control": "public, max-age=86400"})
    except Exception:
        return FileResponse(filepath)


@app.post("/api/images/{image_id}/tag")
async def add_tag(image_id: int, body: dict):
    # A tag may hold a comma — the tag bar used to send the whole input
    # field as one tag, and a tag named ``a,b`` was stored as one tag
    # whose name contains a comma. Then ``GROUP_CONCAT(t.name, ',')``
    # put it into the list, and the client split the list on commas
    # again — so ``a,b`` came back as the two tags ``a`` and ``b``.
    # A comma in the input is therefore a separator here.
    names = _split_tag_names(body.get("tag", ""))
    if not names:
        raise HTTPException(status_code=400, detail="Tag required")
    for tag_name in names:
        _db.add_tag(image_id, tag_name)
    return {"ok": True}


# The separator of the aggregated tag column.
#
# ``GROUP_CONCAT`` needs a separator that cannot occur inside a tag
# name — a comma can (the tag bar splits on commas, but the MCP tool
# and the API accept a tag with a comma in its name), so the tag list
# was split back into the wrong pieces. The ASCII unit separator
# (0x1F) cannot be typed into a tag and does not occur in a filename.
TAG_SEPARATOR = "\x1f"


def _split_tag_column(raw):
    """The tag names of an aggregated tag column."""
    if not raw:
        return []
    return [t for t in raw.split(TAG_SEPARATOR) if t]


def _split_tag_names(raw):
    """The tag names of one input field.

    The input is split on commas and whitespace; an empty piece is
    dropped. The names are lower-cased the way ``add_tag`` does it.
    """
    if not isinstance(raw, str):
        raw = str(raw or "")
    names = []
    for piece in raw.replace("，", ",").split(","):
        name = piece.strip().lower()
        if name and name not in names:
            names.append(name)
    return names


@app.post("/api/images/{image_id}/untag")
async def remove_tag(image_id: int, body: dict):
    tag_name = body.get("tag", "").strip().lower()
    _db.remove_tag(image_id, tag_name)
    return {"ok": True}


@app.post("/api/images/{image_id}/rate")
async def set_rating(image_id: int, body: dict):
    rating = body.get("rating", 0)
    # A rating outside 0..5 would violate the schema's CHECK constraint
    # and raise an IntegrityError — a 500 for something the caller got
    # wrong. It is refused with a 400 instead.
    try:
        value = int(round(float(rating)))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="评分必须是数字")
    if value < 0 or value > 5:
        raise HTTPException(status_code=400, detail="评分必须在 0 到 5 之间")
    _db.set_rating(image_id, value)
    return {"ok": True}


@app.post("/api/images/{image_id}/pin")
async def pin_image(image_id: int, body: dict):
    """置顶 / 取消置顶一张图片（按文件夹生效，可置顶多张）。"""
    row = _db.conn.execute(
        "SELECT id, pinned_at FROM images WHERE id=?", (image_id,)
    ).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail="图片不存在")
    pinned = bool((body or {}).get("pinned", True))
    if not _db.set_pinned(image_id, pinned):
        raise HTTPException(status_code=404, detail="图片不存在")
    _invalidate_stats()
    updated = _db.conn.execute(
        "SELECT pinned_at FROM images WHERE id=?", (image_id,)
    ).fetchone()
    return {"ok": True, "pinned": pinned, "pinnedAt": updated[0] if updated else None}


@app.post("/api/images/{image_id}/send-to-gallery")
async def send_image_to_gallery(image_id: int, body: dict = None):
    # 预览编辑的结果默认 hidden_in_gallery=1（不进图库网格）；用户在右侧卡悬浮
    # 点「发送到图库」后解除隐藏，回填主网格。body 可带 hidden 兼容反向操作。
    hidden = False
    if isinstance(body, dict) and "hidden" in body:
        hidden = bool(body.get("hidden"))
    ok = _db.set_generation_info(image_id, hidden_in_gallery=hidden)
    if not ok:
        raise HTTPException(status_code=404, detail="图片不存在")
    return {"ok": True, "hiddenInGallery": hidden}


@app.post("/api/images/{image_id}/preview-cover")
async def set_image_preview_cover(image_id: int, body: dict = None):
    """记下这张原图在图库里的预览封面（预览右侧选中图点完成时写入）。"""
    cover_raw = (body or {}).get("coverImageId") if isinstance(body, dict) else 0
    try:
        cover_id = int(cover_raw or 0)
    except (TypeError, ValueError):
        cover_id = 0
    if cover_id and _db.get_image(cover_id) is None:
        raise HTTPException(status_code=404, detail="封面图片不存在")
    if not _db.set_preview_cover(image_id, cover_id):
        raise HTTPException(status_code=404, detail="图片不存在")
    return {"ok": True, "coverImageId": cover_id}


@app.post("/api/images/{image_id}/note")
async def set_note(image_id: int, body: dict):
    note = body.get("note", "")
    _db.set_note(image_id, note)
    return {"ok": True}


@app.post("/api/images/{image_id}/rename")
async def rename_image(image_id: int, body: dict):
    filename = body.get("filename", "")
    try:
        new_name = _db.rename_image(image_id, filename)
        return {"ok": True, "filename": new_name}
    except ValueError as e:
        raise HTTPException(status_code=400, detail=str(e))


@app.delete("/api/images/{image_id}")
def delete_image(image_id: int, delete_file: bool = False):
    _db.delete_image(image_id, delete_file=delete_file)
    _invalidate_stats()
    return {"ok": True}


@app.post("/api/images/batch-delete")
async def batch_delete_images(body: dict):
    ids = body.get("ids") or []
    delete_files = bool(body.get("delete_files", False))
    deleted = 0
    for image_id in ids:
        try:
            if _db.delete_image(int(image_id), delete_file=delete_files):
                deleted += 1
        except Exception:
            continue
    if deleted:
        _invalidate_stats()
    return {"ok": True, "deleted": deleted}


@app.post("/api/images/{image_id}/move")
async def move_image(image_id: int, body: dict):
    """Move image to a folder. folder_id=null means unfiled."""
    folder_id = body.get("folder_id")  # null = unfiled
    _db.set_folder(image_id, folder_id)
    return {"ok": True}


@app.post("/api/images/batch-move")
async def batch_move_images(body: dict):
    """Move a batch of images to a folder in one request.

    Body: { ids: [int, ...], folder_id: int | null }
      - folder_id=null means "move out of any folder" (unfiled).
    Returns the number of images successfully moved.
    """
    ids = body.get("ids") or []
    folder_id = body.get("folder_id")  # may be None for unfiled
    if not isinstance(ids, list) or not ids:
        raise HTTPException(status_code=400, detail="ids must be a non-empty list")
    moved = 0
    failures = []
    for image_id in ids:
        try:
            _db.set_folder(int(image_id), folder_id)
            moved += 1
        except Exception as exc:
            failures.append({"id": image_id, "error": str(exc)})
    return {"ok": True, "moved": moved, "failures": failures}


@app.get("/api/folder-options")
def folder_options():
    """Simple folder list for dropdowns."""
    _visible = _db._layer_visible_clause()
    rows = _db.conn.execute(
        f"SELECT id, name, (SELECT COUNT(*) FROM images WHERE folder_id=f.id AND ({_visible})) AS cnt FROM folders f ORDER BY name"
    ).fetchall()
    return [{"id": r[0], "name": r[1], "count": r[2]} for r in rows] + [{"id": None, "name": "Unfiled", "count": 0}]


def _public_import_job(job):
    return {k: v for k, v in job.items() if k not in {"paths", "tmpdir"}}


def _update_import_job(job_id, **changes):
    with _import_jobs_lock:
        if job_id in _import_jobs:
            _import_jobs[job_id].update(changes)


def _upload_tmp_path(tmpdir, filename):
    safe_name = os.path.basename(filename or "").strip()
    if not safe_name:
        safe_name = f"upload-{uuid.uuid4().hex}"
    candidate = os.path.join(tmpdir, safe_name)
    if not os.path.exists(candidate):
        return candidate
    stem, ext = os.path.splitext(safe_name)
    return os.path.join(tmpdir, f"{stem}-{uuid.uuid4().hex[:8]}{ext}")


def _prune_import_jobs():
    cutoff = time.time() - IMPORT_JOB_RETENTION_SECONDS
    with _import_jobs_lock:
        stale_ids = [
            job_id for job_id, job in _import_jobs.items()
            if job.get("finished_at") and job["finished_at"] < cutoff
        ]
        for job_id in stale_ids:
            _import_jobs.pop(job_id, None)


def _run_import_job(job_id):
    global _last_import_ts
    with _import_jobs_lock:
        job = _import_jobs.get(job_id)
        if not job:
            return
        paths = list(job["paths"])
        folder_id = job["folder_id"]
        tmpdir = job["tmpdir"]
        job.update({"status": "running", "started_at": time.time()})

    try:
        for path in paths:
            img_id = None
            try:
                # 锁只盖住**写库**那一小段 —— 文件读取、解码、哈希都在
                # 锁外，所以两个导入作业不会互相等着对方算哈希。
                img_id = _db.import_image(path, folder_id=folder_id, mode="managed",
                                         write_lock=_db_lock)
                if img_id and folder_id:
                    with _db_lock:
                        _db.set_folder(img_id, folder_id)
            finally:
                with _import_jobs_lock:
                    current = _import_jobs.get(job_id)
                    if current:
                        current["processed"] += 1
                        if img_id:
                            current["imported"] += 1
                            _last_import_ts = time.time()
                        else:
                            current["skipped"] += 1
        _update_import_job(job_id, status="done", finished_at=time.time())
    except Exception as exc:
        _update_import_job(job_id, status="error", error=str(exc), finished_at=time.time())
    finally:
        # The library grew (or changed) → the cached counters are stale.
        _invalidate_stats()
        shutil.rmtree(tmpdir, ignore_errors=True)


@app.post("/api/upload-files")
async def upload_files(request: Request):
    """Receive uploaded files and import them in a background job."""
    _prune_import_jobs()
    try:
        form = await request.form()
    except Exception:
        return JSONResponse({"error": "No files"}, status_code=400)

    folder_id = request.query_params.get("folder_id")
    if folder_id:
        folder_id = int(folder_id)

    tmpdir = tempfile.mkdtemp(prefix="magpie-import-")
    paths = []
    total_bytes = 0
    for _, field in form.multi_items():
        if not hasattr(field, "filename") or not field.filename:
            continue
        original_name = os.path.basename(field.filename)
        ext = os.path.splitext(original_name)[1].lower()
        if ext not in IMAGE_EXTENSIONS:
            continue
        tmp_path = _upload_tmp_path(tmpdir, original_name)
        with open(tmp_path, "wb") as tmp:
            while True:
                chunk = await field.read(1024 * 1024)
                if not chunk:
                    break
                total_bytes += len(chunk)
                tmp.write(chunk)
        paths.append(tmp_path)

    if not paths:
        shutil.rmtree(tmpdir, ignore_errors=True)
        return JSONResponse({"error": "No supported image files"}, status_code=400)

    job_id = uuid.uuid4().hex
    job = {
        "id": job_id,
        "status": "queued",
        "folder_id": folder_id,
        "total": len(paths),
        "processed": 0,
        "imported": 0,
        "skipped": 0,
        "total_bytes": total_bytes,
        "error": None,
        "created_at": time.time(),
        "started_at": None,
        "finished_at": None,
        "paths": paths,
        "tmpdir": tmpdir,
    }
    with _import_jobs_lock:
        _import_jobs[job_id] = job
    _import_executor.submit(_run_import_job, job_id)
    return JSONResponse(_public_import_job(job), status_code=202)


@app.get("/api/import-jobs/{job_id}")
def import_job(job_id: str):
    with _import_jobs_lock:
        job = _import_jobs.get(job_id)
        if not job:
            raise HTTPException(status_code=404, detail="Import job not found")
        return _public_import_job(dict(job))


@app.post("/api/upload-references")
async def upload_references(request: Request):
    """Import reference images into the gallery and return their ids.

    The composer's "上传参考图" button needs a *library id* for every
    picture it attaches: the provider then receives the original file
    (resolved from the library) instead of a base64 blob that would have to
    travel inside the task row.

    ``/api/upload-files`` cannot serve that purpose — it imports in a
    background job and only reports a job id, so the caller never learns
    which image ids it got. This endpoint is therefore synchronous and
    returns the imported rows right away.

    The pictures land in the folder given by ``folder_id`` — the folder the
    user is looking at in the gallery — or in the unfiled library when no
    folder is given.
    """
    global _last_import_ts

    try:
        form = await request.form()
    except Exception:
        return JSONResponse({"error": "No files"}, status_code=400)

    folder_id = request.query_params.get("folder_id")
    if folder_id:
        try:
            folder_id = int(folder_id)
        except (TypeError, ValueError):
            folder_id = None
    # A folder that was deleted in the meantime must not fail the import —
    # the picture falls back to the unfiled library.
    if folder_id is not None and not _db.folder_exists(folder_id):
        folder_id = None

    tmpdir = tempfile.mkdtemp(prefix="magpie-ref-")
    imported = []
    try:
        for _, field in form.multi_items():
            if not hasattr(field, "filename") or not field.filename:
                continue
            original_name = os.path.basename(field.filename)
            ext = os.path.splitext(original_name)[1].lower()
            if ext not in IMAGE_EXTENSIONS:
                continue
            tmp_path = _upload_tmp_path(tmpdir, original_name)
            with open(tmp_path, "wb") as tmp:
                while True:
                    chunk = await field.read(1024 * 1024)
                    if not chunk:
                        break
                    tmp.write(chunk)
            try:
                image_id = _db.import_image(
                    tmp_path, folder_id=folder_id, mode="managed",
                    write_lock=_db_lock)
                if image_id and folder_id:
                    # ``import_image`` returns the row of an identical
                    # picture that is already in the library instead of a
                    # new one — and that row keeps the folder it was in.
                    # The picture belongs to the folder the user is
                    # looking at, so it is moved there.
                    with _db_lock:
                        _db.set_folder(image_id, folder_id)
            except Exception:
                image_id = None
            if not image_id:
                continue
            row = _db.conn.execute(
                "SELECT id, filename, width, height, folder_id FROM images WHERE id=?",
                (image_id,),
            ).fetchone()
            if not row:
                continue
            imported.append({
                "id": row[0],
                "filename": row[1],
                "width": row[2],
                "height": row[3],
                "folderId": row[4],
            })
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)

    if not imported:
        return JSONResponse({"error": "No supported image files", "images": []}, status_code=400)

    _last_import_ts = time.time()
    return JSONResponse({"ok": True, "images": imported})


# ═══════════════════════════════════════════════════════════════# AI Provider Configuration (ported from OpenTu)
# ═══════════════════════════════════════════════════════════════
AI_CONFIG_SETTING_KEY = "ai_config"

# The seeded default channel (defaults.py → provider_id "default") is
# OpenTu's LEGACY_DEFAULT_PROVIDER_PROFILE_ID. Together with the
# `tuzi-managed-*` profiles it forms the set of MANAGED profiles
# (provider-toggle-utils.ts:10-24 `isManagedProviderProfile`): the ones the
# UI refuses to delete and the ones the enable switch is disabled for.
#
# The canonical values live in `db`; they are imported above so the gallery
# endpoints and the store agree on one source of truth.


def _is_managed_provider(provider_id: str) -> bool:
    """Whether a provider is a managed (non-deletable) profile.

    Mirrors OpenTu's `isManagedProviderProfile`
    (provider-toggle-utils.ts:19-24): the built-in Tuzi profiles and every
    ``tuzi-managed-*`` profile are owned by the app, so they cannot be
    deleted.
    """
    provider_id = str(provider_id or "")
    if provider_id in BUILT_IN_PROVIDER_IDS:
        return True
    return provider_id.startswith(TUZI_MANAGED_PROVIDER_PREFIX)


def _ensure_seed_providers():
    """Guarantee the built-in default channel exists.

    The original version only seeded on a completely empty library
    (``count_providers() > 0`` → return), so deleting the 默认渠道 made it
    impossible to get back: the seed never ran again. The user was stuck
    with a permanently missing built-in profile.

    OpenTu has no such hole: the legacy default channel
    (``LEGACY_DEFAULT_PROVIDER_PROFILE_ID``) is a MANAGED profile
    (provider-toggle-utils.ts:19-24) that the settings dialog refuses to
    delete in the first place. Magpie's server-side delete guard already
    refuses it too (``_is_managed_provider``), but the row can still go
    missing through older data or a hand-edited database — so the seed is
    re-checked on every load, not just on first run.

    Only the *built-in* profiles are re-created. A user-created supplier is
    never resurrected, and an existing built-in row is left untouched (the
    user may have renamed it, changed its address, or stopped it).
    """
    try:
        from .defaults import default_providers
    except ImportError:
        from defaults import default_providers

    for provider in default_providers():
        # Never overwrite a row that is already there — `upsert_provider` would
        # reset the user's name, address, models and enabled state.
        if _db.get_provider(provider.get("id")):
            continue
        _db.upsert_provider(provider)


def _migrate_default_provider_base_url():
    """Upgrade the default channel's address to the canonical form.

    The default channel used to be seeded with the bare host
    (``https://api.tu-zi.com``) while the reference seeds it with
    ``TUZI_PROVIDER_DEFAULT_BASE_URL`` (``https://api.tu-zi.com/v1``,
    settings-manager.ts:83). Both address the same endpoint — ``build_api_url``
    appends the ``/v1`` segment when it is missing — but the panel showed the
    stored string, so the default channel read differently from every other
    profile and from the API 地址 field's own placeholder.

    Only the exact legacy value is rewritten. An address the user typed is
    left alone: the migration must never overwrite a deliberate choice.
    """
    try:
        provider = _db.get_provider(DEFAULT_PROVIDER_ID)
    except Exception:
        return
    if not provider:
        return
    current = str(provider.get("baseUrl") or "").strip()
    if current != api_config.OPENAI_BASE_URL:
        return
    provider["baseUrl"] = api_config.DEFAULT_MODEL_API_BASE_URL
    try:
        _db.upsert_provider(provider)
    except Exception:
        pass


def _active_preset():
    """The active model preset, or ``None`` when there is no active one.

    The preset carries the global default text model (see
    ``api_config.apply_preset_defaults``), so every reader of the AI config
    document needs it.
    """
    try:
        presets = _db.list_presets()
    except Exception:
        return None
    return next((p for p in presets if p.get("active")), None)


def _merge_text_field(body: dict, key: str, current: str):
    """Read an editable text field, honouring a deliberate clear.

    ``body.get(key) or current`` cannot express "the user emptied this
    field": an empty string is falsy, so it silently fell back to the old
    value and the field never actually changed. OpenTu writes its draft
    verbatim (settings-dialog.tsx:2760-2771), so an emptied field there is
    an emptied field.

    A missing key means the client did not send the field at all → keep the
    current value. A present key always wins, and an empty string clears.
    """
    if key not in body:
        return (current or "").strip()
    value = body.get(key)
    if value is None:
        return (current or "").strip()
    return str(value).strip()


def _normalize_base_url_for_format(base_url: str, api_format: str) -> str:
    """Normalize an API base URL according to the channel's protocol.

    OpenTu ``persistDrafts`` (settings-dialog.tsx:2798-2807) runs
    ``normalizeModelApiBaseUrl`` over every profile's API base URL before it
    stores it: ``/models`` is peeled off, a missing ``/v1`` is appended and
    a plain-HTTP ``*.tu-zi.com`` host is upgraded to HTTPS
    (``provider-base-url.ts:20-30``).

    Magpie applies that only to the ``openai`` protocol. Gemini calls
    ``/v1beta/models/...`` and Anthropic calls ``/v1/messages`` — appending
    ``/v1`` to those would rewrite a working address into a broken one. The
    other two protocols keep the address exactly as it was typed (trimmed).

    The frontend (``api-config.js``, ``readForm``) applies the same rule, so
    the two ends cannot drift apart.
    """
    value = (base_url or "").strip()
    if not value:
        return value
    if (api_format or "").strip().lower() != "openai":
        return value
    return api_config.normalize_model_api_base_url(value)


def _normalize_proxy_mode(mode) -> str:
    """The proxy mode of a channel, normalized to its three positions.

    ``auto`` measures the route once and uses the one that works, because
    the right answer depends on the machine rather than on the app.
    ``system`` and ``off`` are the two manual positions.

    A historical ``custom`` — a channel that once carried a hand-written
    proxy address — has no address to fall back to any more, so it
    degrades to ``off``: inheriting the *system* proxy would silently
    route its traffic somewhere the user never picked. Everything else
    (including an empty value) becomes ``auto``.
    """
    return image_http.normalize_proxy_mode(mode)


def _normalize_endpoint_mode(mode) -> str:
    """The endpoint selection mode of a channel: ``auto`` or ``manual``.

    ``auto`` is the 「自动选择」 position — the fastest measured endpoint is
    picked for every request. ``manual`` is a hand-picked endpoint, which
    has to survive a restart of the app: the choice lives in the channel
    record, so the endpoint panel opens on the same row next time.

    OpenTu keeps the mode in React state (settings-dialog.tsx:1252) and
    resets it to ``auto`` on every profile change (settings-dialog.tsx:1741),
    so it is forgotten when the dialog is reopened. Magpie persists it
    instead: the mode belongs to the channel, and the endpoint panel is
    where the user made the choice.
    """
    value = str(mode or "").strip().lower()
    if value == "manual":
        return "manual"
    return "auto"


def _provider_from_body(body: dict, existing=None):
    """Build a normalized provider record from an API payload.

    Field semantics follow OpenTu's settings-dialog.tsx:2760-2771, where the
    draft is the truth and every field is written as-is — an emptied API 地址
    or an emptied API Key really does clear the stored value.

    Magpie's payload has one twist: the API key is write-only, so the client
    omits the field entirely when the user did not touch it (to keep the
    stored secret). That makes "field missing" and "field present but empty"
    two genuinely different intents:

    * missing   → keep whatever is stored;
    * present   → overwrite, and an empty string CLEARS the secret.

    The distinction is made with a sentinel rather than a falsy check, because
    ``""`` is exactly the value that means "delete this".
    """
    provider = dict(existing or {})
    provider_type = (body.get("providerType")
                      or provider.get("providerType")
                      or "openai-compatible")
    # 协议跟着「接口类型」走。
    #
    # 前端换类型时会一并传 ``apiFormat``，但服务端不能只信它 ——
    # 旧版前端（或者第三方调用）不会传这个字段，于是「选了 Claude
    # 却按 OpenAI 的请求体发出去」，上游回一堆看不懂的 400。
    #
    # 所以这里做一次交叉校验：类型与协议对不上时，以类型为准
    # （「自定义」除外 —— 它可以落在任意协议上）。
    requested_format = api_config.normalize_api_format(
        body.get("apiFormat") or provider.get("apiFormat") or "openai")
    expected_format = api_config.api_format_for_provider_type(
        provider_type, requested_format)
    if provider_type != "custom" and requested_format != expected_format:
        requested_format = expected_format
    provider.update({
        "name": (body.get("name") or provider.get("name") or "").strip(),
        "iconUrl": body.get("iconUrl", provider.get("iconUrl", "")) or "",
        "homepageUrl": body.get("homepageUrl", provider.get("homepageUrl", "")) or "",
        "providerType": provider_type,
        "authType": body.get("authType") or provider.get("authType") or "bearer",
        "apiFormat": requested_format,
        # The API 地址 is a plain editable field: an emptied one clears the
        # stored endpoint. `or` would fall back to the old value here, which
        # is why deleting the address never took effect.
        #
        # It is normalized on save, exactly like OpenTu's `persistDrafts`
        # (settings-dialog.tsx:2798-2807) does — but ONLY for the `openai`
        # protocol. Gemini talks `/v1beta/models/...` and Anthropic talks
        # `/v1/messages`, so appending `/v1` to those would break them.
        # The frontend applies the same rule, so a request that came through
        # the settings dialog lands on the same value either way.
        "baseUrl": _normalize_base_url_for_format(
            _merge_text_field(body, "baseUrl", provider.get("baseUrl", "")),
            requested_format),
        "enabled": body.get("enabled", provider.get("enabled", True)),
        "capabilities": body.get("capabilities", provider.get("capabilities") or api_config.DEFAULT_CAPABILITIES),
        "extraHeaders": body.get("extraHeaders", provider.get("extraHeaders") or {}),
        "pricingUrl": body.get("pricingUrl", provider.get("pricingUrl", "")) or "",
        "cnyPerUsd": body.get("cnyPerUsd", provider.get("cnyPerUsd") or 0),
        "pricingGroup": body.get("pricingGroup", provider.get("pricingGroup", "")) or "",
        "preferAsyncImageEndpoint": body.get(
            "preferAsyncImageEndpoint", provider.get("preferAsyncImageEndpoint", False)),
        "imageApiCompatibility": body.get(
            "imageApiCompatibility", provider.get("imageApiCompatibility", "auto")) or "auto",
        "providerGroup": body.get(
            "providerGroup", provider.get("providerGroup", "")) or "",
        # The proxy has three positions — 「自动」, 「跟随系统」 and 「直连」.
        # `auto` measures the route once and uses the one that works; the
        # right answer depends on the machine, so the app measures it
        # instead of asking the user. The old third position, a
        # hand-written proxy address, is gone: there is no field to enter
        # it any more, so a stored address could only be stale. The column
        # stays in the database (no destructive migration), but nothing
        # writes it any more and nothing reads it either.
        "proxyMode": _normalize_proxy_mode(body.get(
            "proxyMode", provider.get("proxyMode", "auto"))),
        # The OpenTu 「保留原图」 switch (AI_KEEP_ORIGINAL_IMAGE_ENABLED).
        # With it on, a reference image travels uncompressed — the picture
        # keeps every detail, the upload and the generation get noticeably
        # slower. With it off (the default), a reference bigger than 1 MB is
        # compressed for the submission (OpenTu ``blobToBase64ForAI``).
        #
        # The field was MISSING here, so the switch never reached the
        # database: the panel showed it on, but the server always stored
        # ``False`` and the task queue compressed the reference anyway.
        "keepOriginalImage": bool(body.get(
            "keepOriginalImage", provider.get("keepOriginalImage", False))),
        # The endpoint selection mode: 「自动选择」 (auto) or a manual pick
        # (manual). It used to be session state only — the client reset it to
        # 'auto' whenever the profile changed — so un-checking 「自动选择」
        # was forgotten as soon as the dialog was reopened. The column was
        # already in the schema; it is read and written again here.
        "endpointMode": _normalize_endpoint_mode(body.get(
            "endpointMode", provider.get("endpointMode", "auto"))),
        "models": api_config.normalize_channel_models(
            body.get("models", provider.get("models") or [])),
    })

    # The API key is write-only. Three cases have to be told apart:
    #
    #   • field missing    → the client did not touch it → keep the secret;
    #   • field = mask     → the client echoed back the censored form → keep
    #     the real secret (never let the mask overwrite it);
    #   • field = ""       → the user deliberately cleared it → DELETE the
    #     stored secret.
    #
    # The old check compared ``mask_key(incoming) == incoming``, which is
    # also true for the empty string — so a deliberate clear was mistaken
    # for an echoed mask and the secret survived. An explicit emptiness
    # test has to come first.
    if "apiKey" not in body:
        provider["apiKey"] = provider.get("apiKey", "")
    else:
        incoming_key = body.get("apiKey")
        if incoming_key is None:
            provider["apiKey"] = provider.get("apiKey", "")
        elif not str(incoming_key).strip():
            # Deliberate clear — drop the stored secret.
            provider["apiKey"] = ""
        elif existing and api_config.mask_key(incoming_key) == incoming_key:
            # Client echoed back the masked value — keep the real secret.
            provider["apiKey"] = existing.get("apiKey", "")
        else:
            provider["apiKey"] = str(incoming_key).strip()

    if not provider.get("id"):
        provider["id"] = f"provider-{uuid.uuid4().hex[:12]}"
    if not provider.get("name"):
        provider["name"] = "未命名供应商"
    return provider


@app.get("/api/providers")
def list_providers():
    """List provider profiles. API keys are always masked."""
    _ensure_seed_providers()
    _migrate_default_provider_base_url()
    providers = _db.list_providers()
    return {
        "providers": [api_config.public_provider(item) for item in providers],
        "providerTypes": [
            {"value": value, "label": label}
            for value, label in api_config.PROVIDER_TYPE_OPTIONS
        ],
        "authTypes": api_config.PROVIDER_AUTH_TYPES,
        "imageApiCompatibility": api_config.IMAGE_API_COMPATIBILITY_OPTIONS,
        "capabilities": api_config.MODEL_CAPABILITIES,
    }


# ═══════════════════════════════════════════════════════════════# Setup wizard (阶段三.2)
# ═══════════════════════════════════════════════════════════════
#
# The minimal first-run wizard: base_url + api_key + model, then a
# connectivity probe. The server decides **whether** the wizard shows up
# — 「这个库配过 API 没有」 is a fact about the library, and a
# client-side guess would eventually say 「配好了」 when it is not.
#
@app.get("/api/setup/status")
def setup_status():
    """Whether the first-run wizard should be shown."""
    _ensure_seed_providers()
    return setup_wizard.setup_status(_db)


@app.post("/api/setup/probe")
def setup_probe(body: dict):
    """Probe an upstream for reachability and credential validity.

    Nothing is stored — a failed probe must not leave a half-configured
    channel behind.
    """
    body = body or {}
    return setup_wizard.probe(
        body.get("baseUrl") or "",
        body.get("apiKey") or "",
        body.get("apiFormat") or "openai",
        body.get("authType") or "bearer",
    )


@app.post("/api/setup/discover")
def setup_discover(body: dict):
    """Fetch the upstream model list for the wizard's model picker."""
    body = body or {}
    return setup_wizard.discover(
        body.get("baseUrl") or "",
        body.get("apiKey") or "",
        body.get("apiFormat") or "openai",
        body.get("authType") or "bearer",
    )


@app.post("/api/setup/apply")
def setup_apply(body: dict):
    """Persist the wizard's answer: the channel plus the model routes."""
    body = body or {}
    result = setup_wizard.apply_setup(
        _db,
        base_url=body.get("baseUrl") or "",
        api_key=body.get("apiKey") or "",
        model=body.get("model") or "",
        api_format=body.get("apiFormat") or "openai",
        auth_type=body.get("authType") or "bearer",
        provider_name=body.get("providerName") or "",
        provider_id=body.get("providerId") or "",
        image_model=body.get("imageModel") or "",
        text_model=body.get("textModel") or "",
        models=body.get("models") or [],
    )
    if not result.get("ok"):
        raise HTTPException(status_code=400, detail=result.get("error") or "保存失败")
    # The clients that render the model list have to learn about the new
    # channel — otherwise the composer still shows the old (empty) list.
    try:
        _ensure_seed_providers()
    except Exception:
        pass
    return result


@app.post("/api/setup/dismiss")
def setup_dismiss():
    """Record that the user dismissed the wizard.

    The wizard comes back only when the library has no usable channel
    **and** the user has not dismissed it.
    """
    return setup_wizard.mark_setup_completed(_db, False)


@app.post("/api/providers")
async def create_provider(body: dict):
    """Create a new provider profile."""
    provider = _provider_from_body(body)
    provider["id"] = body.get("id") or provider["id"]
    stored = _db.upsert_provider(provider)
    return JSONResponse({"ok": True, "provider": api_config.public_provider(stored)}, status_code=201)


@app.put("/api/providers/{provider_id}")
async def update_provider(provider_id: str, body: dict):
    """Update an existing provider profile."""
    existing = _db.get_provider(provider_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Provider not found")
    provider = _provider_from_body(body, existing)
    provider["id"] = provider_id
    stored = _db.upsert_provider(provider)
    return {"ok": True, "provider": api_config.public_provider(stored)}


@app.delete("/api/providers/{provider_id}")
async def delete_provider(provider_id: str):
    """Delete a provider profile.

    The built-in default channel cannot be deleted. It is the library's
    floor: every preset route resolves through it, and it is the profile
    OpenTu calls LEGACY_DEFAULT_PROVIDER_PROFILE_ID — a managed profile
    (settings-dialog.tsx:2096-2099, provider-toggle-utils.ts:19-24) that
    `handleDeleteProfile` refuses to remove.

    The guard lives on the server, not only in the UI, so the rule holds
    no matter which client issues the request.
    """
    if _is_managed_provider(provider_id):
        raise HTTPException(status_code=400, detail="默认渠道不可删除")
    if not _db.delete_provider(provider_id):
        raise HTTPException(status_code=404, detail="Provider not found")
    return {"ok": True}


@app.get("/api/providers/{provider_id}/secret")
def reveal_provider_secret(provider_id: str, request: Request):
    """Return the stored API key in plaintext, on explicit user request.

    Every other endpoint masks the secret, and so does this one everywhere
    else in the UI. This exists so the 「查看 API Key」 eye button can show the
    real key instead of the masked form: the settings panel needs the key back
    to let the user copy it, and until now there was no way to recover it
    without retyping it.

    The response is deliberately NOT cached by intermediaries.

    The endpoint is the one place in the app that hands out a plaintext
    credential, so it is guarded twice:

    * the same-origin middleware refuses a cross-origin request, so a
      web page cannot read the key out of the user's browser;
    * the caller has to send the ``X-Magpie-Secret: 1`` header, which
      the frontend adds — a plain ``GET`` from another program (a
      script on the machine, a browser extension) does not know to
      send it.

    The server binds to 127.0.0.1 by default (see the ``--host``
    argument), so this stays within the machine the user is sitting at.
    """
    if request.headers.get("x-magpie-secret") != "1":
        raise HTTPException(status_code=403, detail="需要显式的密钥请求头")
    provider = _db.get_provider(provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail="Provider not found")
    return JSONResponse(
        {"ok": True, "apiKey": provider.get("apiKey") or "", "hasKey": bool(provider.get("apiKey"))},
        headers={"Cache-Control": "no-store"},
    )


@app.get("/api/providers/{provider_id}/models")
def discover_provider_models(provider_id: str):
    """Proxy the upstream ``GET {baseUrl}/models`` call for a provider."""
    provider = _db.get_provider(provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail="Provider not found")
    result = api_config.discover_models(
        provider, fallback_base_urls=_model_discovery_fallbacks(provider))
    if result.get("ok"):
        catalog = provider.get("catalog") or {}
        catalog.update({
            "profileId": provider_id,
            "discoveredAt": int(time.time() * 1000),
            "discoveredModels": result["models"],
        })
        provider["catalog"] = catalog
        _db.upsert_provider(provider)
    return result


def _model_discovery_fallbacks(provider):
    """The fallback base URLs of a model-discovery request.

    OpenTu ``buildModelDiscoveryBaseUrls`` only hands the published TuZi
    site list to a TuZi profile — a third-party supplier has no fallback
    nodes, because the list belongs to the TuZi gateway.

    Magpie used to read the channel's own ``endpointUrls`` here, a field
    that no longer exists (the hand-added endpoints are session state on
    the client, exactly like OpenTu's ``customEndpointOptions``). The
    published list replaces it, so the semantics match the reference.
    """
    if not api_config.is_tuzi_base_url((provider or {}).get("baseUrl") or ""):
        return None
    try:
        endpoints, _source = tuzi.load_tuzi_api_endpoint_sources()
    except Exception:  # pragma: no cover - the built-in table is the fallback
        endpoints = [dict(item) for item in tuzi.TUZI_API_FALLBACK_ENDPOINTS]
    return [
        item.get("origin") for item in endpoints
        if item.get("origin")
    ]


@app.post("/api/providers/{provider_id}/test")
def test_provider_connection(provider_id: str, body: dict = None):
    """Probe a provider for reachability and credential validity."""
    provider = _db.get_provider(provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail="Provider not found")
    if body:
        # Allow testing unsaved credentials before persisting them.
        merged = dict(provider)
        for key in ("baseUrl", "apiFormat", "authType", "extraHeaders"):
            if body.get(key) is not None:
                merged[key] = body[key]
        # The API key needs the same care as the save path: an empty value
        # means "the user cleared the field", not "send an empty credential".
        # Overwriting the stored secret with "" here would make the probe
        # fail with a 401 and report the supplier as broken when it is fine.
        incoming_key = body.get("apiKey")
        if incoming_key is not None and str(incoming_key).strip():
            merged["apiKey"] = incoming_key
        provider = merged
    return api_config.test_provider(provider)


@app.get("/api/ai-config")
def get_ai_config():
    """Return the AI configuration document (channels + preferences)."""
    _ensure_seed_providers()
    providers = _db.list_providers()
    stored = _db.get_setting(AI_CONFIG_SETTING_KEY)
    config = api_config.build_ai_config(stored, providers, _active_preset())
    return api_config.serialize_ai_config(config)


@app.post("/api/ai-config")
async def save_ai_config(body: dict):
    """Persist the AI configuration document."""
    config = body.get("config") if isinstance(body.get("config"), dict) else body
    config = dict(config or {})

    # Channels are the persisted projection of the providers table.
    channels = config.get("channels")
    if isinstance(channels, list):
        for channel in channels:
            provider_id = channel.get("id")
            if not provider_id:
                continue
            existing = _db.get_provider(provider_id)
            payload = {
                "name": channel.get("name"),
                "baseUrl": channel.get("baseUrl"),
                "apiFormat": channel.get("apiFormat"),
                "apiKey": channel.get("apiKey"),
                "models": channel.get("models") or [],
                "enabled": channel.get("enabled", True),
            }
            provider = _provider_from_body(payload, existing)
            provider["id"] = provider_id
            _db.upsert_provider(provider)

    # Persist the non-secret portion (preferences, defaults).
    stored = {key: value for key, value in config.items() if key not in ("channels",)}
    # ``textModel`` is DERIVED from the active preset's text route (see
    # ``api_config.apply_preset_defaults``). Persisting the client's copy
    # would store a stale value that later reads could pick up before the
    # preset projection runs, so it is dropped from the stored document.
    stored.pop("textModel", None)
    preferences = stored.get("preferences")
    if isinstance(preferences, dict):
        preferences = dict(preferences)
        preferences.pop("textModel", None)
        stored["preferences"] = preferences
    _db.set_setting(AI_CONFIG_SETTING_KEY, json.dumps(stored, ensure_ascii=False))

    providers = _db.list_providers()
    # Pass the active preset so the rebuilt document projects the preset's
    # text route onto ``textModel`` again — without it, saving the config
    # would reset the global default text model to the bare constant and
    # silently drop the route the user configured in 模型预设.
    rebuilt = api_config.build_ai_config(
        json.dumps(stored, ensure_ascii=False), providers, _active_preset()
    )
    return {"ok": True, "config": api_config.serialize_ai_config(rebuilt)}


# ═══════════════════════════════════════════════════════════════# TuZi endpoints & account (ported from OpenTu provider-routing)
# ═══════════════════════════════════════════════════════════════
@app.get("/api/tuzi/endpoints")
def list_tuzi_endpoints():
    """The TuZi API endpoint list.

    Reads the upstream ``/api/status`` payload and falls back to the
    built-in table of six known sites when that call fails.
    """
    endpoints, source = tuzi.load_tuzi_api_endpoint_sources()
    return {
        "ok": True,
        "source": source,
        "endpoints": endpoints,
    }


@app.post("/api/tuzi/endpoints/speed-test")
def speed_test_tuzi_endpoints(body: dict = None):
    """Measure the latency of every TuZi endpoint.

    The published tuzi-api site list is the default. The settings panel
    also keeps a list of endpoints the user added by hand (OpenTu's
    ``customEndpointOptions``) — that list is session state on the client,
    so the server cannot know about it and the client sends it along in
    the request body as ``urls``.

    Only the *published* half is trusted by the server's own failover
    chain; the hand-added half is probed exactly like any other address,
    it just does not become a fallback node by itself.
    """
    endpoints, source = tuzi.load_tuzi_api_endpoint_sources()

    extra_urls = []
    if isinstance(body, dict):
        raw = body.get("urls")
        if isinstance(raw, list):
            for item in raw:
                origin = (item if isinstance(item, str) else "").strip()
                if origin:
                    extra_urls.append(origin)

    if extra_urls:
        known = {entry.get("origin") for entry in endpoints}
        for origin in extra_urls:
            if origin in known:
                continue
            known.add(origin)
            endpoints = endpoints + [{
                "id": origin,
                "name": origin,
                "origin": origin,
                "description": "自定义端点",
            }]

    results = tuzi.speed_test_endpoints(endpoints)
    return {
        "ok": True,
        "source": source,
        "endpoints": results,
    }


@app.get("/api/tuzi/account")
def tuzi_account():
    """The TuZi account profile, groups and tokens."""
    provider = None
    account = tuzi.fetch_account_info(_db, provider)
    groups = tuzi.fetch_account_groups(_db, provider)
    tokens = tuzi.fetch_account_tokens(_db, provider)
    return {
        "ok": bool(account.get("ok")),
        "error": account.get("error", ""),
        "user": account.get("user"),
        "metrics": account.get("metrics", {}),
        "system": account.get("system", {}),
        "groups": groups.get("groups", []),
        "tokens": tokens.get("tokens", []),
        "groupsError": groups.get("error", ""),
        "tokensError": tokens.get("error", ""),
    }


@app.post("/api/tuzi/account/groups")
async def tuzi_account_groups(body: dict):
    """Sync a TuZi group into the provider catalogue.

    Creates (or reuses) the ``tuzi-managed-<group>`` provider profile so
    the group shows up under "Tuzi 账户分组" in the sidebar.
    """
    group = (body.get("group") or "").strip()
    if not group:
        raise HTTPException(status_code=400, detail="group required")
    display_name = body.get("displayName") or f"{group} 分组"
    try:
        provider = tuzi.ensure_provider_for_group(_db, group, display_name)
    except Exception as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    return {
        "ok": True,
        "group": group,
        "provider": api_config.public_provider(provider),
    }


@app.post("/api/tuzi/account/tokens")
async def tuzi_account_tokens(body: dict):
    """Create a TuZi token, or import an existing one.

    ``mode: "create"`` creates a new token for the selected groups;
    ``mode: "import"`` attaches an existing token to a provider profile.
    """
    mode = (body.get("mode") or "create").strip()
    if mode == "import":
        api_key = (body.get("apiKey") or "").strip()
        if not api_key:
            raise HTTPException(status_code=400, detail="apiKey required")
        group = (body.get("group") or "").strip()
        display_name = body.get("displayName") or f"{group or 'TuZi'} 令牌"
        provider_id = body.get("providerId") or ""
        if provider_id:
            existing = _db.get_provider(provider_id)
            if not existing:
                raise HTTPException(status_code=404, detail="Provider not found")
            provider = _provider_from_body({"apiKey": api_key}, existing)
            provider["id"] = provider_id
            stored = _db.upsert_provider(provider)
        else:
            profile_id = f"tuzi-token-{tuzi.token_fingerprint(api_key)[:12]}"
            existing = _db.get_provider(profile_id)
            if existing:
                provider = _provider_from_body({"apiKey": api_key}, existing)
                provider["id"] = profile_id
                stored = _db.upsert_provider(provider)
            else:
                stored = _db.upsert_provider({
                    "id": profile_id,
                    "name": display_name,
                    "providerType": "openai-compatible",
                    "authType": "bearer",
                    "apiFormat": "openai",
                    "baseUrl": "https://api.tu-zi.com/v1",
                    "apiKey": api_key,
                    "enabled": True,
                    "capabilities": dict(api_config.DEFAULT_CAPABILITIES),
                    "extraHeaders": {},
                    "pricingUrl": "",
                    "cnyPerUsd": 0,
                    "pricingGroup": group,
                    "preferAsyncImageEndpoint": False,
                    "imageApiCompatibility": "tuzi-gpt-image",
                    "providerGroup": group,
                    "proxyMode": "system",
                    "models": [],
                    "catalog": {"profileId": profile_id, "discoveredAt": None,
                                "discoveredModels": [], "selectedModelIds": []},
                })
        return {"ok": True, "provider": api_config.public_provider(stored)}

    groups = body.get("groups") or []
    if isinstance(groups, str):
        groups = [groups]
    name = (body.get("name") or "OpenTu 日常使用").strip()
    result = tuzi.create_account_token(_db, None, name=name, groups=groups)
    if not result.get("ok"):
        return JSONResponse({
            "ok": False,
            "error": result.get("error", "创建令牌失败"),
            "fallback": "group",
        }, status_code=200)
    return {"ok": True, "token": result.get("token")}


# ═══════════════════════════════════════════════════════════════# Proxy settings
# ═══════════════════════════════════════════════════════════════
@app.get("/api/proxy-settings")
def get_proxy_settings():
    """The global proxy default plus every channel's EFFECTIVE mode.

    The channel block is what answers "which one should I pick": it
    carries the measured probe reason, not just the label. The user's
    question is "how do I know whether following the system proxy or
    connecting directly is better", and the honest answer is to show the
    measurement instead of making them guess.
    """
    default_mode = _db.get_proxy_default_mode() if _db else \
        image_http.DEFAULT_PROXY_MODE
    providers = (_db.list_providers() if _db else [])
    # How many channels sit on each host – the probe is per HOST, so two
    # channels on the same host share one measurement. The UI says so
    # instead of showing the same host for every row.
    origin_counts = {}
    for provider in providers:
        target = image_http._origin_of(provider.get("baseUrl") or "")
        if target:
            origin_counts[target] = origin_counts.get(target, 0) + 1
    channels = []
    for provider in providers:
        raw = str(provider.get("proxyMode") or "").strip().lower()
        effective = image_http.effective_proxy_mode(provider, default_mode)
        base_url = str(provider.get("baseUrl") or "").strip()
        origin = image_http._origin_of(base_url)
        record = image_http.probe_status(origin) if origin else None
        channels.append({
            "id": provider.get("id"),
            "name": provider.get("name") or "",
            # The channel's OWN address – not just the host. Several
            # channels share a host, and showing only the host made every
            # row look like it pointed at the same place.
            "baseUrl": base_url,
            "origin": origin,
            "shared": origin_counts.get(origin, 1) > 1 if origin else False,
            "configuredMode": raw or "inherit",
            "effectiveMode": effective,
            "probe": record,
        })
    return {
        "ok": True,
        "defaultMode": default_mode,
        "channels": channels,
    }


@app.put("/api/proxy-settings")
async def update_proxy_settings(body: dict):
    """Set the global proxy default."""
    mode = image_http.normalize_proxy_mode(body.get("defaultMode"))
    if _db:
        _db.set_proxy_default_mode(mode)
    return {"ok": True, "defaultMode": mode}


@app.post("/api/proxy-settings/reprobe")
async def reprobe_proxy_settings(body: dict = None):
    """Re-measure the route for one origin (or for every known origin).

    The probe is lazy — it only runs on the first real request — so the
    answer is often missing until then. This button answers it NOW.

    The response carries a SUMMARY of every channel that was probed, not
    just the single record: 「重新探测全部」 re-measures every channel, so
    without the summary the user had no way to see what the click
    actually did – only the one channel whose detail panel happened to be
    open showed a result.
    """
    body = body or {}
    origin = body.get("origin") or ""
    providers = (_db.list_providers() if _db else [])
    if origin:
        image_http.clear_probe_cache(origin)
        record = image_http.probe_proxy_mode(origin, force=True)
        targets = [origin]
    else:
        image_http.clear_probe_cache()
        record = None
        # Re-measure every channel that has an origin, so the status bar
        # shows a real answer instead of "尚未探测" for all of them.
        targets = []
        for provider in providers:
            target = image_http._origin_of(provider.get("baseUrl") or "")
            if target:
                targets.append(target)
        # The probes are INDEPENDENT network round-trips, and each one can
        # burn the full timeout when the origin is unreachable. Done one
        # after another, seven channels meant half a minute of waiting with
        # nothing on screen. In parallel it is one timeout.
        if targets:
            with ThreadPoolExecutor(max_workers=min(8, len(targets))) as pool:
                list(pool.map(
                    lambda target: image_http.probe_proxy_mode(target, force=True),
                    targets,
                ))
    if _db:
        image_http.save_probe_cache(_db)

    # The summary – one row per channel, so the UI can show the outcome of
    # the whole click instead of just the channel that is on screen.
    #
    # Two addresses are reported, because they are NOT the same thing:
    #
    #   baseUrl – the channel's OWN address, the one the user typed. This is
    #             what the row must show, because the origin alone is
    #             ambiguous: six channels share the host `api.tu-zi.com`,
    #             so a table of origins reads like every channel was
    #             pointing at the same place.
    #   origin  – the host that was actually probed. Two channels on the
    #             same host share one probe, so the row says so instead of
    #             pretending each channel was measured on its own.
    summary = []
    origin_counts = {}
    for provider in providers:
        target = image_http._origin_of(provider.get("baseUrl") or "")
        if target:
            origin_counts[target] = origin_counts.get(target, 0) + 1
    for provider in providers:
        base_url = str(provider.get("baseUrl") or "").strip()
        target = image_http._origin_of(base_url)
        if not target:
            continue
        probe = image_http.probe_status(target)
        summary.append({
            "id": provider.get("id"),
            "name": provider.get("name") or "",
            "baseUrl": base_url,
            "origin": target,
            "shared": origin_counts.get(target, 1) > 1,
            "mode": (probe or {}).get("mode"),
            "reason": (probe or {}).get("reason") or "尚未探测",
            "latencyMs": (probe or {}).get("latencyMs") or 0,
        })
    return {"ok": True, "probe": record, "summary": summary}


# ═══════════════════════════════════════════════════════════════# Provider pricing (ported from OpenTu model-pricing-service)
# ═══════════════════════════════════════════════════════════════
@app.get("/api/providers/{provider_id}/pricing")
def get_provider_pricing(provider_id: str, group: str = Query(None), refresh: bool = Query(False)):
    """The upstream pricing for a provider (cached unless refreshed)."""
    provider = _db.get_provider(provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail="Provider not found")
    if group:
        provider = dict(provider)
        provider["pricingGroup"] = group
    result = pricing.get_pricing(_db, provider, force=bool(refresh))
    if not result.get("ok"):
        return JSONResponse({
            "ok": False,
            "error": result.get("error", "获取价格失败"),
            "groups": [],
            "prices": {},
        }, status_code=200)
    return result


@app.post("/api/providers/{provider_id}/pricing/refresh")
async def refresh_provider_pricing(provider_id: str, body: dict = None):
    """Force a pricing refresh and cache the result."""
    provider = _db.get_provider(provider_id)
    if not provider:
        raise HTTPException(status_code=404, detail="Provider not found")
    body = body or {}
    if body.get("group"):
        provider = dict(provider)
        provider["pricingGroup"] = body["group"]
    result = pricing.get_pricing(_db, provider, force=True)
    if not result.get("ok"):
        return JSONResponse({
            "ok": False,
            "error": result.get("error", "获取价格失败"),
            "groups": [],
            "prices": {},
        }, status_code=200)
    # ``promoteToAutoRefresh`` keeps the freshly fetched payload in the
    # cache instead of falling back to the previous one.
    if body.get("promoteToAutoRefresh") is False:
        _db.delete_pricing_cache(provider_id)
    return result


# ═══════════════════════════════════════════════════════════════# Model presets
# ═══════════════════════════════════════════════════════════════
@app.get("/api/presets")
def list_presets():
    """All model presets.

    The routes are bound to a channel on the way out: a default route is
    stored as a bare model name (``gpt-image-2``), and once a configured
    provider offers that model it is promoted to ``channelId::modelName`` so
    the client sees the same reference the task queue resolves.
    """
    presets = _db.list_presets()
    providers = _db.list_providers()
    presets = [api_config.resolve_preset_routes(p, providers) for p in presets]
    active = next((p for p in presets if p.get("active")), None)
    return {"presets": presets, "activePresetId": active["id"] if active else ""}


@app.post("/api/presets")
async def create_preset(body: dict):
    """Create (or update) a model preset."""
    preset = body.get("preset") if isinstance(body.get("preset"), dict) else body
    if not (preset.get("name") or "").strip():
        raise HTTPException(status_code=400, detail="name required")
    stored = _db.upsert_preset(preset)
    return {"ok": True, "preset": stored}


@app.put("/api/presets/{preset_id}")
async def update_preset(preset_id: str, body: dict):
    """Update a model preset.

    The payload is merged onto the stored preset, so a partial update (the
    frontend saves the name and the three routes) never wipes the fields it
    did not mention — most importantly it never deactivates the preset.

    ``active`` is honoured only when the payload states it explicitly.
    """
    existing = _db.get_preset(preset_id)
    if not existing:
        raise HTTPException(status_code=404, detail="Preset not found")
    payload = body.get("preset") if isinstance(body.get("preset"), dict) else body
    payload = dict(payload or {})

    merged = dict(existing)
    for key in ("name", "imageRoute", "videoRoute", "textRoute", "segmentRoute"):
        if key in payload and payload[key] is not None:
            merged[key] = payload[key]
    # Only an explicit `active` in the payload may flip the flag.
    if "active" in payload:
        merged["active"] = bool(payload.get("active"))
    merged["id"] = preset_id

    # Bind the routes to the channel that serves them. A default route is
    # stored as a bare model name; once a configured provider offers that
    # model it becomes ``channelId::modelName`` (OpenTu's ModelRef pairing of
    # a model with its provider profile).
    merged = api_config.resolve_preset_routes(merged, _db.list_providers())

    if merged.get("active"):
        # Activating deactivates every other preset first.
        stored = _db.set_active_preset(preset_id)
        stored = _db.upsert_preset(merged)
    else:
        stored = _db.upsert_preset(merged)
    return {"ok": True, "preset": stored}


@app.delete("/api/presets/{preset_id}")
async def delete_preset(preset_id: str):
    """Delete a model preset.

    The built-in 「默认方案」 cannot be deleted. It is the library's floor:
    every preset route falls back to it, and it is OpenTu's
    DEFAULT_INVOCATION_PRESET_ID — the `isDefault` preset
    (settings-manager.ts:841-864) that `ensureLegacyCompatibility` always
    re-inserts at the head of the catalogue.

    The guard lives on the server, not only in the UI, so the rule holds no
    matter which client issues the request.
    """
    if _db._is_default_preset(preset_id):
        raise HTTPException(status_code=400, detail="默认方案不可删除")
    if not _db.delete_preset(preset_id):
        raise HTTPException(status_code=404, detail="Preset not found")
    return {"ok": True}


# ═══════════════════════════════════════════════════════════════# AI Task Queue (ported from OpenTu task queue service)
# ═══════════════════════════════════════════════════════════════
def _read_string(value):
    """A trimmed non-empty string, or an empty string."""
    if isinstance(value, str):
        return value.strip()
    return ""


def _get_task_queue():
    """Lazily create the singleton task queue (OpenTu task-queue-service)."""
    global _task_queue
    if _task_queue is None:
        _task_queue = task_queue.TaskQueue(_db, _lib_path)
        _task_queue.start()
    return _task_queue


def _default_image_model():
    """一个能用的生图模型（``providerId::model``）。

    批量画布裂变出来的卡片必须带模型 —— 没有模型提交到队列会被拒。
    前端通常会把当前模型传上来；这里只是兜底：从已配置的通道里
    挑第一个**生图**模型。
    """
    try:
        _ensure_seed_providers()
        providers = _db.list_providers()
        stored = _db.get_setting(AI_CONFIG_SETTING_KEY)
        config = api_config.build_ai_config(stored, providers, _active_preset())
    except Exception:
        return ""
    for channel in config.get("channels") or []:
        if channel.get("enabled") is False:
            continue
        for model in channel.get("models") or []:
            name = model.get("name") if isinstance(model, dict) else model
            if not name:
                continue
            if api_config.guess_capability(name) != "image":
                continue
            return api_config.encode_channel_model(channel.get("id", ""), name)
    return ""


@app.get("/api/tasks")
def list_tasks(status: str = Query(None), include_archived: bool = Query(False),
               archived_only: bool = Query(False), limit: int = Query(200)):
    """List queued AI tasks. Mirrors OpenTu's task list panel.

    ``archived_only`` returns the archived tasks *alone* — that is what the
    「历史」 tab asks for. Asking for ``include_archived=True`` instead
    returns the archived and the live tasks mixed together, so the archived
    ones get pushed out of the limit and the tab shows the *oldest* rows
    instead of the newest ones.

    The answer carries the counters of the five tabs (``counts``). The
    browser renders them as they are: a local tally would only count the
    rows the browser happened to have loaded, so the numbers would depend
    on the page size instead of on the size of the queue.

    The counters come with a ``countsRevision``. The list and the event
    stream are two independent channels, and their snapshots are taken at
    different moments — the revision tells the browser which of the two is
    the newer one, so a late answer cannot walk the numbers backwards.
    """
    queue = _get_task_queue()
    tasks = queue.list_tasks(
        status=status,
        include_archived=include_archived,
        archived_only=archived_only,
        limit=limit,
    )
    counts, counts_revision = queue.counts_snapshot()
    return {
        "tasks": tasks,
        "count": len(tasks),
        "active": queue.count_tasks(status=task_queue.TASK_STATUS_PROCESSING)
        + queue.count_tasks(status=task_queue.TASK_STATUS_PENDING),
        "counts": counts,
        "countsRevision": counts_revision,
        "statuses": task_queue.TASK_STATUSES,
        "types": task_queue.TASK_TYPES,
    }


@app.get("/api/tasks/stream")
async def stream_tasks():
    """Server-Sent Events feed of task lifecycle events.

    This is the server-side counterpart of OpenTu's RxJS ``taskUpdates$``
    stream. The browser subscribes once and receives every task transition
    as it happens, so the queue panel updates the moment a task is submitted
    or advances a phase — instead of waiting for the next poll.

    The stream replays the recent events on connect (so a reconnecting
    browser catches up rather than showing a stale list) and then forwards
    live events. A periodic keep-alive comment prevents proxies from
    closing an idle connection.
    """
    queue = _get_task_queue()
    bus = queue.events
    loop = asyncio.get_running_loop()
    queue_obj = asyncio.Queue()

    def _on_event(event):
        # The bus is called from worker threads — hop onto the event loop.
        try:
            loop.call_soon_threadsafe(queue_obj.put_nowait, event)
        except RuntimeError:
            pass

    unsubscribe = bus.subscribe(_on_event)

    async def _generator():
        try:
            # Replay the recent history so a reconnecting client is in sync.
            #
            # The replayed frames are marked: the browser has to tell
            # "this task just finished" from "this task finished a while
            # ago". Otherwise a page reload walks the whole task history
            # and every old task pops a notification at the assistant's
            # icon.
            #
            # The replayed frames carry the *current* counters, not the ones
            # that were true when the event was published. The browser has
            # already fetched the task list (with the up-to-date counters)
            # by the time it connects, so stamping the stale ones onto the
            # replay would walk the counters backwards — the 「历史」 tab
            # would suddenly show fewer archived tasks than before the
            # reload.
            #
            # The revision has to be refreshed along with them: the browser
            # drops a snapshot whose revision is not newer than the one it
            # already shows. A replayed frame that kept the *old* revision
            # of the event would therefore be thrown away — and the
            # counters of the reload would never land.
            #
            # One snapshot serves the whole replay: every frame reports the
            # same state of the queue, so asking the database once per
            # frame would only cost time.
            try:
                replay_counts, replay_revision = queue.counts_snapshot()
            except Exception:  # noqa: BLE001 - the counters are a nicety
                replay_counts, replay_revision = None, None
            for event in bus.replay():
                frame = dict(event, replay=True)
                if replay_counts is not None:
                    frame["counts"] = replay_counts
                    frame["countsRevision"] = replay_revision
                yield task_events.format_sse(frame)
            while True:
                try:
                    event = await asyncio.wait_for(queue_obj.get(), timeout=15.0)
                except asyncio.TimeoutError:
                    # Keep-alive comment — keeps the connection warm.
                    yield ": keep-alive\n\n"
                    continue
                yield task_events.format_sse(event)
        finally:
            unsubscribe()

    return StreamingResponse(
        _generator(),
        media_type="text/event-stream",
        headers={
            "Cache-Control": "no-cache, no-transform",
            "Connection": "keep-alive",
            "X-Accel-Buffering": "no",
        },
    )


@app.get("/api/tasks/diagnostics")
def task_diagnostics(days: int = Query(7, ge=1, le=90),
                     limit: int = Query(2000, ge=1, le=20000)):
    """Aggregate the image task timings of the last ``days`` days.

    A slow task is impossible to diagnose without this: the task row says
    "failed" or "completed", but not *where* the time went. This endpoint
    answers the three questions that actually matter:

    * **which models are slow** — the p50 / p95 duration per model, so the
      slow model is visible instead of guessed;
    * **where the time goes** — the upload / upstream / download split, so
      "the upstream is slow" and "the download never made it" stop looking
      the same;
    * **what fails** — the distribution of the machine-readable error
      codes, so a network failure is not counted as a provider error.

    The answer also carries the **error groups** — one entry per error
    code, with a sentence the reader can act on and the ids of the
    tasks that failed with it. The ids are what makes "retry these 12
    timeouts" possible: without them the panel can only show a count,
    and the user has to hunt the failures down in the queue one by one.
    """
    queue = _get_task_queue()
    tasks = queue.list_tasks(status=None, include_archived=True, limit=limit)
    cutoff = time.time() - days * 24 * 60 * 60

    by_model = {}
    by_error = {}
    by_phase = {}
    compression = {"count": 0, "before": 0, "after": 0}
    samples = []
    # The ids of the failed tasks, per error code — the handle the
    # diagnostic panel uses to retry a whole group at once.
    error_task_ids = {}

    def _parse_time(value):
        if not value:
            return None
        for fmt in ("%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S"):
            try:
                return time.mktime(time.strptime(str(value)[:19], fmt))
            except ValueError:
                continue
        return None

    for task in tasks:
        started = _parse_time(task.get("startedAt"))
        completed = _parse_time(task.get("completedAt"))
        if started and started < cutoff:
            continue

        model = task.get("model") or "(unknown)"
        status = task.get("status") or ""
        duration_ms = None
        if started and completed and completed >= started:
            duration_ms = int((completed - started) * 1000)

        timings = (task.get("params") or {}).get("timings") or {}
        if not duration_ms and timings.get("total_ms"):
            duration_ms = int(timings["total_ms"])

        entry = by_model.setdefault(model, {
            "count": 0, "failed": 0, "durations": [],
            "upload_ms": [], "upstream_ms": [], "download_ms": [],
        })
        entry["count"] += 1
        if status == "failed":
            entry["failed"] += 1
        if duration_ms is not None:
            entry["durations"].append(duration_ms)
        for key in ("upload_ms", "upstream_ms", "download_ms"):
            value = timings.get(key)
            if isinstance(value, (int, float)):
                entry[key].append(int(value))

        phase = task.get("phase") or ""
        if phase:
            by_phase[phase] = by_phase.get(phase, 0) + 1

        if status == "failed":
            code = task.get("errorCode") or "(none)"
            by_error[code] = by_error.get(code, 0) + 1
            if task.get("id"):
                error_task_ids.setdefault(code, []).append(task.get("id"))

        refs = timings.get("compressedRefs")
        if isinstance(refs, list) and refs:
            for entry_ref in refs:
                if not isinstance(entry_ref, dict):
                    continue
                compression["count"] += 1
                compression["before"] += int(entry_ref.get("from") or 0)
                compression["after"] += int(entry_ref.get("to") or 0)

        if len(samples) < 50:
            samples.append({
                "id": task.get("id"),
                "model": model,
                "status": status,
                "phase": phase,
                "durationMs": duration_ms,
                "errorCode": task.get("errorCode") or "",
                "error": task.get("error") or "",
                "requestId": task.get("requestId") or "",
                "timings": timings,
            })
    def _percentile(values, pct):
        if not values:
            return None
        ordered = sorted(values)
        index = min(len(ordered) - 1,
                    max(0, int(round((pct / 100.0) * (len(ordered) - 1)))))
        return ordered[index]

    models = {}
    for model, entry in by_model.items():
        models[model] = {
            "count": entry["count"],
            "failed": entry["failed"],
            "p50Ms": _percentile(entry["durations"], 50),
            "p95Ms": _percentile(entry["durations"], 95),
            "maxMs": max(entry["durations"]) if entry["durations"] else None,
            "uploadP50Ms": _percentile(entry["upload_ms"], 50),
            "upstreamP50Ms": _percentile(entry["upstream_ms"], 50),
            "downloadP50Ms": _percentile(entry["download_ms"], 50),
        }

    if compression["count"]:
        compression["savedBytes"] = compression["before"] - compression["after"]
        compression["avgBeforeBytes"] = compression["before"] // compression["count"]
        compression["avgAfterBytes"] = compression["after"] // compression["count"]

    # One entry per error code — the sentence, the retry advice and the
    # ids of the tasks that failed with it.
    #
    # The order is by count, descending: the failure the user has to deal
    # with first is the one that happened most often.
    error_groups = []
    for code, count in sorted(by_error.items(), key=lambda item: -item[1]):
        verdict = image_errors.human_readable_reason(code)
        ids = error_task_ids.get(code) or []
        error_groups.append({
            "code": code,
            "count": count,
            "reason": verdict.get("reason") or "",
            "retryable": bool(verdict.get("retryable")),
            "taskIds": ids,
        })

    return {
        "days": days,
        "total": sum(entry["count"] for entry in by_model.values()),
        "models": models,
        "errors": by_error,
        "errorGroups": error_groups,
        "phases": by_phase,
        "compression": compression,
        "samples": samples,
    }


@app.get("/api/tasks/{task_id}")
def get_task(task_id: str):
    """Single-task polling endpoint (same shape as /api/import-jobs/{job_id})."""
    queue = _get_task_queue()
    task = queue.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    return task


@app.get("/api/tasks/batch/{batch_id}")
def get_batch_tasks(batch_id: str):
    """Every task in a batch — the OpenTu ``batchId`` linkage."""
    queue = _get_task_queue()
    tasks = queue.list_batch_tasks(batch_id)
    return {"tasks": tasks, "count": len(tasks), "batchId": batch_id}


@app.get("/api/tasks/{task_id}/prefill")
def get_task_prefill(task_id: str):
    """Rebuild the composer payload from a finished task.

    This is the server-side counterpart of OpenTu's
    ``requestAIInputPrefill`` (``services/ai-input-ui-events.ts``): the
    "以当前提示词再次生成" and "编辑" buttons ask the server to reconstruct
    the prompt, model, parameters and reference images, and the browser
    hands the answer to the composer.
    """
    queue = _get_task_queue()
    task = queue.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    result = {
        "ok": True,
        "prefill": task_prefill.build_task_prefill_data(task),
        "edit": task_prefill.build_task_edit_data(task),
    }
    warning = task_prefill.missing_reference_warning(task)
    if warning:
        result["warning"] = warning
    return result


@app.get("/api/images/{image_id}/prefill")
def get_image_prefill(image_id: int):
    """Rebuild the composer payload from a picture in the gallery.

    The gallery grid's 「再来一次」 button does the very same thing as the
    task queue's 「以当前提示词再次生成」 button — so the payload has to be
    built the very same way.

    A picture that a task produced keeps the link to that task
    (``tasks.image_id``), so the task row is used directly: the payload is
    then byte-for-byte the one the queue would hand out. A picture from an
    older build (or one whose task was deleted) is rebuilt from the
    generation provenance the library stores on the image row.
    """
    generation = _image_generation_block(image_id)
    if not generation:
        raise HTTPException(status_code=404, detail="Image has no generation info")

    # The task row is the richer source: it carries the model, the provider
    # id and the full parameter set (size, aspect ratio, count).
    task = _latest_task_for_image(image_id)
    if task:
        prefill = task_prefill.build_task_prefill_data(task)
        if prefill:
            return {"ok": True, "prefill": prefill, "source": "task"}

    provider_id = _provider_id_for_name(generation.get("provider"))
    prefill = task_prefill.build_image_prefill_data(
        generation, provider_id=provider_id)
    if not prefill:
        raise HTTPException(status_code=404, detail="Image has no generation info")
    return {"ok": True, "prefill": prefill, "source": "gallery"}


@app.get("/api/tasks/{task_id}/download")
def download_task_result(task_id: str):
    """Download the result of a finished task.

    OpenTu's download button (``TaskItem.tsx`` → ``DownloadIcon``) fetches
    the result and hands it to the browser as a blob. Magpie keeps the
    generated file on disk, so the download is served straight from there —
    the library copy for images, the stored media file for audio, and the
    upstream URL for video.
    """
    queue = _get_task_queue()
    task = queue.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")

    result = task.get("result") or {}
    filename = _task_download_filename(task, result)

    # A library image: serve the file that was imported into the gallery.
    image_id = task.get("imageId")
    if image_id:
        row = _db.conn.execute(
            "SELECT filepath, filename FROM images WHERE id=?", (image_id,)).fetchone()
        if row and os.path.exists(row[0]):
            return FileResponse(row[0], filename=filename or row[1],
                                media_type=mimetypes.guess_type(row[0])[0]
                                or "application/octet-stream")

    # A locally stored media file (audio / video bytes written to disk).
    path = result.get("path")
    if path and os.path.exists(path):
        return FileResponse(path, filename=filename,
                            media_type=mimetypes.guess_type(path)[0]
                            or "application/octet-stream")

    # Otherwise the result is only a remote URL — hand it back so the
    # browser can fetch it (and fall back to opening it in a new tab).
    url = result.get("url")
    if url:
        return JSONResponse({"ok": True, "url": url, "filename": filename})
    raise HTTPException(status_code=404, detail="任务没有可下载的结果")


@app.post("/api/tasks/{task_id}/download-batch")
def download_task_results_batch(task_id: str, body: dict):
    """Download several results of one task as a single ZIP.

    Ported from OpenTu ``downloadAsZip`` (``utils/download-utils.ts``):
    when a task produced more than one file, the browser packs them into a
    ZIP. The browser has no ZIP writer, so the archive is built here — the
    files are already on disk.
    """
    queue = _get_task_queue()
    task = queue.get_task(task_id)
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")

    items = (body or {}).get("items") or []
    result = task.get("result") or {}

    # The local file of the task is the only one the server can pack.
    local_path = None
    image_id = task.get("imageId")
    if image_id:
        row = _db.conn.execute(
            "SELECT filepath FROM images WHERE id=?", (image_id,)).fetchone()
        if row and os.path.exists(row[0]):
            local_path = row[0]
    if local_path is None:
        candidate = result.get("path")
        if candidate and os.path.exists(candidate):
            local_path = candidate

    if local_path is None:
        # Nothing local to pack — let the browser download them one by one.
        return JSONResponse({"ok": True, "url": "", "filename": "",
                             "fallback": True, "count": len(items)})

    handle, archive_path = tempfile.mkstemp(prefix="magpie-download-", suffix=".zip")
    os.close(handle)
    try:
        with zipfile.ZipFile(archive_path, "w", zipfile.ZIP_DEFLATED) as archive:
            used = {}
            for index, item in enumerate(items):
                name = (item or {}).get("filename") or os.path.basename(local_path)
                # OpenTu de-duplicates the names inside one archive.
                if name in used:
                    used[name] += 1
                    stem, ext = os.path.splitext(name)
                    name = "%s_%d%s" % (stem, used[name], ext)
                else:
                    used[name] = 0
                archive.write(local_path, arcname=name)
        filename = _task_download_filename(task, result).rsplit(".", 1)[0] + ".zip"
        return FileResponse(archive_path, filename=filename,
                            media_type="application/zip")
    except Exception as exc:
        if os.path.exists(archive_path):
            os.unlink(archive_path)
        raise HTTPException(status_code=500, detail="打包失败：%s" % exc)


def _task_download_filename(task, result):
    """The download filename of a task result (OpenTu ``buildDownloadFilename``).

    OpenTu derives the name from the clip title, then the result title, then
    the task title, then the prompt — sanitised and suffixed with the
    extension.
    """
    base = ""
    for candidate in (result.get("title"), (task.get("params") or {}).get("title"),
                      task.get("prompt")):
        base = _read_string(candidate)
        if base:
            break
    base = _sanitize_filename(base) or (task.get("type") or "media")
    extension = _read_string(result.get("format")) or _guess_extension(result.get("url"))
    if not extension:
        extension = {"image": "png", "video": "mp4", "audio": "mp3"}.get(
            task.get("type"), "bin")
    extension = extension.lstrip(".").lower()
    if len(extension) > 6 or not extension.isalnum():
        extension = "bin"
    return "%s.%s" % (base, extension)


def _sanitize_filename(text, max_length=50):
    """OpenTu ``sanitizeFilename`` (packages/utils/src/string/index.ts)."""
    cleaned = re.sub(r"[^a-zA-Z0-9\u4e00-\u9fa5\s.-]", "", str(text or ""))
    cleaned = re.sub(r"\s+", "-", cleaned)
    return cleaned[:max_length]


def _guess_extension(url):
    """The file extension of a URL, or an empty string."""
    if not url:
        return ""
    path = str(url).split("?")[0].split("#")[0]
    suffix = os.path.splitext(path)[1]
    return suffix.lstrip(".").lower()


@app.post("/api/tasks")
async def create_task(body: dict):
    """Enqueue a new generation task.

    A request that asks for several outputs fans out into one task per
    output (OpenTu ``createQueueTask``), all sharing a ``batchId``.
    """
    queue = _get_task_queue()
    try:
        tasks = queue.create_tasks(body or {})
    except task_queue.DuplicateTaskError as exc:
        # OpenTu TaskEvent 'taskRejected' — the browser learns about the
        # rejection through the event stream, not only through the response.
        task_events.emit_rejected(queue.events, reason=str(exc))
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=409)
    except task_queue.TaskError as exc:
        task_events.emit_rejected(queue.events, reason=str(exc))
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    first = tasks[0] if tasks else None
    return JSONResponse({
        "ok": True,
        "task": first,
        "tasks": tasks,
        "count": len(tasks),
        "batchId": first.get("batchId") if first else "",
    }, status_code=202)


@app.post("/api/tasks/retry")
def retry_tasks(body: dict):
    """Retry several tasks at once (OpenTu ``batchRetryTasks``)."""
    queue = _get_task_queue()
    ids = (body or {}).get("taskIds") or []
    tasks = queue.retry_tasks(ids)
    return {"ok": True, "tasks": tasks, "count": len(tasks)}


@app.post("/api/tasks/cancel")
def cancel_tasks(body: dict):
    """Cancel several tasks at once (OpenTu ``batchCancelTasks``)."""
    queue = _get_task_queue()
    ids = (body or {}).get("taskIds") or []
    tasks = queue.cancel_tasks(ids)
    return {"ok": True, "tasks": tasks, "count": len(tasks)}


@app.post("/api/tasks/delete")
def delete_tasks(body: dict):
    """Delete several tasks at once (OpenTu ``batchDeleteTasks``)."""
    queue = _get_task_queue()
    ids = (body or {}).get("taskIds") or []
    count = queue.delete_tasks(ids)
    return {"ok": True, "count": count}


@app.post("/api/tasks/clear")
def clear_tasks(body: dict):
    """Clear tasks by status (OpenTu ``clearCompletedTasks`` / ``clearFailedTasks``)."""
    queue = _get_task_queue()
    statuses = (body or {}).get("statuses") or []
    count = queue.clear_tasks(statuses)
    return {"ok": True, "count": count}


@app.post("/api/tasks/{task_id}/retry")
def retry_task(task_id: str, body: dict = None):
    """Retry a failed or cancelled task (OpenTu retryTask semantics).

    A task that is 「疑似卡住」 — still running, but it has used most of
    its time budget — may be retried early with ``{"stalled": true}``.
    The old attempt is cancelled, so it cannot deliver a picture over the
    fresh one.
    """
    queue = _get_task_queue()
    allow_stalled = bool((body or {}).get("stalled"))
    try:
        task = queue.retry_task(task_id, allow_stalled=allow_stalled)
    except task_queue.TaskError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    return {"ok": True, "task": task}


@app.post("/api/tasks/{task_id}/cancel")
def cancel_task(task_id: str):
    """Cancel a pending or running task."""
    queue = _get_task_queue()
    try:
        task = queue.cancel_task(task_id)
    except task_queue.TaskError as exc:
        return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
    return {"ok": True, "task": task}


@app.delete("/api/tasks/{task_id}")
def delete_task(task_id: str):
    """Remove a task from the queue."""
    queue = _get_task_queue()
    if not queue.delete_task(task_id):
        raise HTTPException(status_code=404, detail="Task not found")
    return {"ok": True}


# ═══════════════════════════════════════════════════════════════# Amazon 参考图
# ═══════════════════════════════════════════════════════════════
@app.post("/api/amazon/extract")
async def amazon_extract_images(body: dict):
    """从亚马逊链接提取主图与 A+ 图，导进图库。

    抓不到时返回 ``ok=False`` + ``reason``，前端据此提示手动上传
    —— 不能让一次风控把整条链路卡死。
    """
    url = (body or {}).get("url") or ""
    folder_id = (body or {}).get("folderId")
    try:
        asin = amazon_extract.extract_asin(url)
        html = amazon_extract.fetch_product_page(
            url,
            scrape_api_url=_db.get_setting("amazon_scrape_api_url", "") or "",
            scrape_api_key=_db.get_setting("amazon_scrape_api_key", "") or "")
        images = amazon_extract.parse_product_html(html, asin)
        if not images:
            return JSONResponse(
                {"ok": False, "reason": "not_found",
                 "error": "这个页面里没有找到商品图（可能不是商品详情页）"},
                status_code=200)
        result = amazon_extract.import_into_library(_db, asin, images, folder_id)
        return {"ok": True, "asin": asin, **result}
    except amazon_extract.ExtractError as exc:
        return JSONResponse(
            {"ok": False, "reason": exc.reason, "error": str(exc)},
            status_code=200)


@app.get("/api/amazon/settings")
def amazon_settings_get():
    """第三方抓取服务的配置。

    亚马逊有 IP 风控 —— 直抓经常被拦。配了第三方抓取服务
    （Rainforest / ScraperAPI 之类）就能绕过去。
    """
    return {
        "scrapeApiUrl": _db.get_setting("amazon_scrape_api_url", "") or "",
        "hasScrapeApiKey": bool(_db.get_setting("amazon_scrape_api_key", "")),
    }


@app.post("/api/amazon/settings")
def amazon_settings_set(body: dict):
    payload = body or {}
    if "scrapeApiUrl" in payload:
        _db.set_setting("amazon_scrape_api_url",
                        str(payload.get("scrapeApiUrl") or "").strip())
    if "scrapeApiKey" in payload:
        _db.set_setting("amazon_scrape_api_key",
                        str(payload.get("scrapeApiKey") or "").strip())
    return {"ok": True}


# ═══════════════════════════════════════════════════════════════# 批量生图 · 链接提取
# ═══════════════════════════════════════════════════════════════
#
# 提取是慢操作（抓页面 + 下载十几张图），所以做成**后台作业**：
# 前端开一个作业拿到 jobId，然后轮询进度。
#
# 提取入口在**图库助手**里（不是批量画布）—— 用户是从助手面板发起
# 一次批量生图的，画布是后面的编排台。
@app.post("/api/batch/extract")
def batch_extract_start(body: dict):
    """开一个提取作业。

    ``mode`` 是提取方式：``main``（只提取主图）或 ``aplus``（只提取
    A+ 图）。**不提供「全部提取」** —— 全部抓回来会让图池里塞满用不上的
    缩略图，裂变时每张都变成一个候选版式，反而更乱。
    """
    payload = body or {}
    url = payload.get("url") or ""
    mode = payload.get("mode") or batch_extract.MODE_MAIN
    folder_id = payload.get("folderId")
    if folder_id is not None:
        try:
            folder_id = int(folder_id)
        except (TypeError, ValueError):
            folder_id = None
    try:
        job_id, job = batch_extract.start_extract(
            url, mode=mode, folder_id=folder_id)
    except batch_extract.ExtractJobError as exc:
        return JSONResponse(
            {"ok": False, "reason": exc.reason, "error": str(exc)},
            status_code=200)
    return JSONResponse({"ok": True, "job": job, "jobId": job_id},
                        status_code=202)


@app.get("/api/batch/extract/{job_id}")
def batch_extract_status(job_id: str):
    """取一个提取作业的进度。"""
    job = batch_extract.get_job(job_id)
    if not job:
        raise HTTPException(status_code=404, detail="提取作业不存在或已过期")
    return {"ok": True, "job": job}


@app.get("/api/batch/extract/{job_id}/preview/{key}")
def batch_extract_preview(job_id: str, key: str):
    """暂存区里某一张图的预览。

    暂存的图**还没有图库 id** —— ``/api/thumb/{id}`` 用不了。所以要
    有个端点把临时目录里的文件送回浏览器。

    这就是「先看着再决定要不要」的关键：用户得**看得见**图，才能
    挑出不要的那张。

    ``key`` 可以是**代号**（推荐）也可以是**序号**（旧的地址）。

    代号跟着图走：用户删掉一张之后，剩下那些图的序号会往前挪，但
    它们的代号不变 —— 浏览器按 URL 缓存，URL 不变就还会拿旧图糊弄
    用户（表现为「点了要删的那张，它还在，反而最后一张消失了」）。
    带上代号就不会有这个问题。
    """
    try:
        path = None
        # 先按代号找 —— 代号是十六进制串，序号是纯数字。
        if key and not key.isdigit():
            path = batch_extract.get_staged_path_by_token(job_id, key)
        else:
            try:
                path = batch_extract.get_staged_path(job_id, int(key))
            except (TypeError, ValueError):
                path = None
        if not path:
            # 代号没命中，试试当成序号（老地址 / 序号刚好是数字）。
            path = batch_extract.get_staged_path_by_token(job_id, key)
    except batch_extract.ExtractJobError:
        raise HTTPException(status_code=404, detail="提取作业不存在或已过期")
    if not path:
        raise HTTPException(status_code=404, detail="这张图不在暂存区里")
    return FileResponse(path)


@app.post("/api/batch/extract/{job_id}/remove")
def batch_extract_remove(job_id: str, body: dict):
    """删掉暂存区里的一张图。

    还没入库，所以删了就是**真删** —— 文件直接从磁盘上消失，图库里
    不会有残留。

    删的是**代号**（``token``）—— 暂存的图还没有 id，而代号跟着**这张
    图**走，不跟着它在清单里的位置走。序号会动（删掉一张，后面几张的
    序号往前挪），所以按序号删会删错图：双击、或者一个没刷新的标签页，
    删掉的就是**另一张**。

    序号仍然接受 —— 那是旧前端发的请求，两者都在时以代号为准。
    """
    payload = body or {}
    token = payload.get("token")
    try:
        if token:
            remaining = batch_extract.remove_staged_by_token(job_id, str(token))
        else:
            index = int(payload.get("index"))
            remaining = batch_extract.remove_staged(job_id, index)
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="要删哪一张？")
    except batch_extract.ExtractJobError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return {"ok": True, "remaining": remaining,
            "job": batch_extract.get_job(job_id)}


@app.post("/api/batch/extract/{job_id}/commit")
def batch_extract_commit(job_id: str, body: dict = None):
    """把暂存区的图**真正入库**。

    逐张校验 —— 一张导入失败不影响其余。返回入库后的清单（带图库 id），
    前端拿它更新卡片，然后把图送进批量画布的参考图池。
    """
    payload = body or {}
    folder_id = payload.get("folderId")
    if folder_id is not None:
        try:
            folder_id = int(folder_id)
        except (TypeError, ValueError):
            folder_id = None
    try:
        images = batch_extract.commit_staged(job_id, folder_id=folder_id)
    except batch_extract.ExtractJobError as exc:
        # 「作业不存在」是 404，「没有待入库的图」是 400 —— 两回事。
        status = 404 if exc.reason == "not_found" else 400
        raise HTTPException(status_code=status, detail=str(exc))
    return {"ok": True, "images": images,
            "job": batch_extract.get_job(job_id)}


@app.post("/api/batch/extract/{job_id}/discard")
def batch_extract_discard(job_id: str):
    """整个提取作业作废 —— 临时目录删掉，暂存区清空。

    用户改主意了，不要这批图。还没入库，所以没什么要撤销的。
    """
    try:
        batch_extract.discard_staged(job_id)
    except batch_extract.ExtractJobError as exc:
        raise HTTPException(status_code=404, detail=str(exc))
    return {"ok": True}


# ═══════════════════════════════════════════════════════════════
# 批量生图画布
# ═══════════════════════════════════════════════════════════════
@app.get("/api/batch/canvases")
def batch_canvases():
    return {"canvases": batch_canvas.list_canvases(_db)}


@app.patch("/api/batch/canvases/{canvas_id}/name")
def batch_canvas_rename(canvas_id: str, body: dict):
    """给画布改名字 —— 历史列表里一排时间戳是分不清的。"""
    payload = body or {}
    canvas = batch_canvas.rename_canvas(
        _db, canvas_id, payload.get("name") or "")
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "canvas": canvas}


@app.delete("/api/batch/canvases/{canvas_id}")
def batch_canvas_delete(canvas_id: str):
    """删掉一张画布。

    出的图留在图库里 —— 画布是**编排**，图才是成果。
    """
    if not batch_canvas.delete_canvas(_db, canvas_id):
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True}


@app.post("/api/batch/canvases")
def batch_canvas_create(body: dict):
    payload = body or {}
    return {"ok": True,
            "canvas": batch_canvas.create_canvas(
                _db,
                name=payload.get("name") or "",
                folder_id=payload.get("folderId"))}


@app.get("/api/batch/canvases/{canvas_id}")
def batch_canvas_get(canvas_id: str):
    canvas = batch_canvas.get_canvas(_db, canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "canvas": canvas}


@app.post("/api/batch/canvases/{canvas_id}/text-session")
def batch_canvas_text_session(canvas_id: str, body: dict = None):
    """确保画布绑定了「文本生成」的持续对话会话，返回 ``sessionId``。

    ``new: true`` 时另开一条新会话并改绑到这张画布 —— 旧会话保留在
    图库助手的历史里，不删。
    """
    from magpie.chat import store as chat_store

    canvas = batch_canvas.get_canvas(_db, canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    payload = body or {}
    target_sid = payload.get("sessionId")
    if target_sid:
        session = batch_canvas.bind_text_session(_db, canvas, target_sid)
        if not session:
            raise HTTPException(
                status_code=400, detail="这条对话不属于当前画布")
        return {"ok": True, "sessionId": session["id"], "session": session}
    if payload.get("new"):
        session = chat_store.create_session(
            _db, title="画布 · " + (canvas.get("name") or "未命名批量画布"),
            agent_name="batch-canvas", canvas_id=canvas_id)
        batch_canvas.set_canvas_chat_session(_db, canvas_id, session["id"])
        return {"ok": True, "sessionId": session["id"], "session": session}
    session_id = batch_canvas.ensure_text_session(_db, canvas)
    return {"ok": True, "sessionId": session_id,
            "session": chat_store.get_session(_db, session_id)}


@app.get("/api/batch/canvases/{canvas_id}/text-sessions")
def batch_canvas_text_sessions(canvas_id: str):
    """这张画布的文本生成历史对话列表（按最近更新排序）。"""
    canvas = batch_canvas.get_canvas(_db, canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True,
            "currentSessionId": canvas.get("chatSessionId") or "",
            "sessions": batch_canvas.list_canvas_sessions(_db, canvas)}


@app.get("/api/batch/canvases/{canvas_id}/pool")
def batch_canvas_pool(canvas_id: str):
    """整池读取 —— 画布和助手共用这一份。"""
    if not batch_canvas.get_canvas(_db, canvas_id):
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "pool": batch_canvas.get_pool(_db, canvas_id)}


@app.put("/api/batch/canvases/{canvas_id}/pool")
def batch_canvas_save_pool(canvas_id: str, body: dict):
    """整池覆盖写入。

    助手侧删了一张绑定图、画布侧取消勾选，都走这一条路 ——
    两端共用一个写入点，才不会出现「各写各的」。
    """
    payload = body or {}
    if not batch_canvas.get_canvas(_db, canvas_id):
        raise HTTPException(status_code=404, detail="画布不存在")
    pool = batch_canvas.save_pool(
        _db, canvas_id,
        main_image_id=payload.get("mainImageId"),
        refs=payload.get("refs") or [])
    return {"ok": True, "pool": pool}


@app.post("/api/batch/canvases/{canvas_id}/cards")
def batch_canvas_add_card(canvas_id: str, body: dict):
    payload = body or {}
    if not batch_canvas.get_canvas(_db, canvas_id):
        raise HTTPException(status_code=404, detail="画布不存在")
    for _key in ("prompt", "title", "model"):
        if payload.get(_key) is not None and not isinstance(payload.get(_key), str):
            raise HTTPException(status_code=400, detail="%s 必须是字符串" % _key)
    for _key in ("params", "overrides"):
        if payload.get(_key) is not None and not isinstance(payload.get(_key), dict):
            raise HTTPException(status_code=400, detail="%s 必须是对象" % _key)
    return {"ok": True, "card": batch_canvas.add_card(
        _db, canvas_id,
        prompt=payload.get("prompt") or "",
        title=payload.get("title") or "",
        model=payload.get("model") or "",
        params=payload.get("params") or {},
        overrides=payload.get("overrides") or {},
        main_image_id=payload.get("mainImageId"),
        ref_image_id=payload.get("refImageId"))}


@app.patch("/api/batch/canvases/{canvas_id}/params")
def batch_canvas_set_params(canvas_id: str, body: dict):
    """改画布级的生成参数（模型 / 宽高比 / 分辨率 / 数量）。

    这是「全局参数 + 单卡可改」里的**全局**那半：这里是默认值，
    每张卡片还有自己的参数，改卡片只影响自己。

    存的是**合并** —— 前端只改一个下拉框时不必把整套参数重发一遍。
    """
    payload = body or {}
    canvas = batch_canvas.update_canvas_params(_db, canvas_id, payload)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "canvas": canvas}


@app.patch("/api/batch/canvases/{canvas_id}/folder")
def batch_canvas_set_folder(canvas_id: str, body: dict):
    """改画布的**目标项目** —— 画布上生成的图落进这个项目。

    用户在图库里选中了项目 A，进批量画布生成的图就该落在 A 里，
    而不是散在「所有图片」里 —— 画布生成跟输入栏生成是同一条
    链路，**去哪儿必须一致**。

    传 ``{"folderId": null}`` 表示「不指定项目」，图落进未分类库。
    """
    payload = body or {}
    raw = payload.get("folderId")
    folder_id = None
    if raw is not None and raw != "":
        folder_id = _normalize_folder_id(raw)
        if folder_id is None:
            raise HTTPException(status_code=400, detail="folderId 必须是整数")
    # 先看画布在不在 —— 「画布不存在」是 404，比「项目不存在」更基础。
    if not batch_canvas.get_canvas(_db, canvas_id):
        raise HTTPException(status_code=404, detail="画布不存在")
    # 指向一个不存在的项目会让入库失败 —— 拦在门口。
    if folder_id is not None and not _db.folder_exists(folder_id):
        raise HTTPException(status_code=400, detail="项目不存在")
    canvas = batch_canvas.set_canvas_folder(_db, canvas_id, folder_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "canvas": canvas}


@app.patch("/api/batch/canvases/{canvas_id}/global-prompt")
def batch_canvas_set_global_prompt(canvas_id: str, body: dict):
    """改画布上的**全局提示词**。

    只改提示词本身 —— 卡片里的提示词要等用户点「应用到全部卡片」
    才变。用户改了个错字就冲掉所有卡片的内容，那太吓人了。

    ``sync=True`` 时顺手把**跟随全局**的卡片同步过去 ——
    「已独立微调」的卡不动。这是新的默认行为：全局就该是全局。
    """
    payload = body or {}
    canvas = batch_canvas.set_global_prompt(
        _db, canvas_id, payload.get("prompt"))
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    changed = 0
    if payload.get("sync"):
        mode = str(payload.get("mode") or "append").strip().lower()
        if mode not in ("append", "prepend"):
            mode = "append"
        canvas, changed = batch_canvas.apply_global_prompt(
            _db, canvas_id, mode=mode)
    return {"ok": True, "canvas": canvas, "changed": changed,
            "dirty": batch_canvas.global_prompt_is_dirty(canvas)}


@app.post("/api/batch/canvases/{canvas_id}/global-prompt/apply")
def batch_canvas_apply_global_prompt(canvas_id: str, body: dict):
    """把全局提示词**套用到所有卡片**。

    这是「一键匹配到下面的所有项目卡片」—— 用户在画布上写一次
    全局提示词，点一下，下面每张卡片的提示词都带上它。

    请求体：
      mode  ``"append"``（默认，追加到后面）或 ``"prepend"``
            （拼到前面）。追加适合「所有图都要遵守的那句话」；
            前置适合「整体风格」这种约束。
      prompt  可选 —— 不给就用画布上存的那份。
      cardIds  可选 —— 只套用到这几张卡（单卡「恢复同步」用）。
      includeDetached  可选 —— 连「已独立微调」的卡一起套用
            （「强制重置全部跟随全局」用）。

    **重复点不会叠加** —— 卡片上带的那段会被替换掉，不是接着往后
    追加。

    **已独立微调的卡默认跳过** —— 用户亲手改过的那张卡，全局
    不该把它冲掉。
    """
    payload = body or {}
    mode = str(payload.get("mode") or "append").strip().lower()
    if mode not in ("append", "prepend"):
        mode = "append"

    card_ids = payload.get("cardIds")
    if card_ids is not None and not isinstance(card_ids, list):
        card_ids = None

    canvas, changed = batch_canvas.apply_global_prompt(
        _db, canvas_id, mode=mode, prompt=payload.get("prompt"),
        card_ids=card_ids,
        include_detached=bool(payload.get("includeDetached")))
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "canvas": canvas, "changed": changed,
            "dirty": batch_canvas.global_prompt_is_dirty(canvas)}


@app.post("/api/batch/canvases/{canvas_id}/global-prompt/reset")
def batch_canvas_reset_cards_to_global(canvas_id: str, body: dict):
    """把所有卡片**拉回跟随全局**。

    这是「强制重置」那条路 —— 无论哪张卡之前是不是被单独微调过，
    都重新变成跟随全局，并带上**当前**那一版全局提示词。

    请求体：
      mode  ``"append"``（默认）或 ``"prepend"``。
    """
    payload = body or {}
    mode = str(payload.get("mode") or "append").strip().lower()
    if mode not in ("append", "prepend"):
        mode = "append"

    canvas, changed = batch_canvas.reset_cards_to_global(
        _db, canvas_id, mode=mode)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "canvas": canvas, "changed": changed,
            "dirty": batch_canvas.global_prompt_is_dirty(canvas)}


@app.post("/api/batch/cards/{card_id}/follow-global")
def batch_card_follow_global(card_id: str, body: dict):
    """让**一张**卡重新跟随全局。

    用户在卡片上单独改过提示词之后，卡片进入「已独立微调」的保护
    状态 —— 全局同步不再碰它。想让它回到统一的样子，就点这个。

    请求体：
      mode  ``"append"``（默认）或 ``"prepend"`` —— 重新套用全局
            提示词时按哪个规则拼。
    """
    payload = body or {}
    mode = str(payload.get("mode") or "append").strip().lower()
    if mode not in ("append", "prepend"):
        mode = "append"

    card = batch_canvas.get_card(_db, card_id)
    if not card:
        raise HTTPException(status_code=404, detail="卡片不存在")

    # 先把「独立微调」标记摘掉 —— 然后套用全局时它就不会被跳过。
    batch_canvas.set_card_detached(_db, card_id, False)
    canvas, changed = batch_canvas.apply_global_prompt(
        _db, card["canvasId"], mode=mode, card_ids=[card_id])
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "canvas": canvas, "changed": changed,
            "card": batch_canvas.get_card(_db, card_id)}


@app.post("/api/batch/canvases/{canvas_id}/cards/fissure")
def batch_canvas_fissure_cards(canvas_id: str, body: dict):
    """把一大段提示词**裂变成卡片** —— **纯本地拆分，不调 LLM**。

    用户在画布的提示词框里粘一段「图库助手写的那种提示词」，点
    「裂变成卡片」，这一段就被切成一张张独立的卡片。

    请求体：
      prompts  要拆的内容 —— 助手产出的 JSON、编号列表、按空行
               分段的段落都行（规则见 ``prompt_split``）。
      count    最多拆出几张（默认不限，上限 50）。

    为什么**不调 LLM**：助手已经把提示词写好了，用户只是要把它
    切成卡片。再过一遍模型既慢又可能把提示词改写掉 —— 那种
    「助手写的」和「用户写的」混在一起，卡片就说不清是谁的了。
    """
    payload = body or {}
    canvas = batch_canvas.get_canvas(_db, canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")

    entries = prompt_split.normalize(payload.get("prompts"))
    if not entries:
        raise HTTPException(
            status_code=400,
            detail="没能从这段内容里拆出提示词 —— 试试每组提示词之间空一行")

    try:
        limit = int(payload.get("count") or 0)
    except (TypeError, ValueError):
        limit = 0
    if limit > 0:
        entries = entries[:min(limit, 50)]

    pool = batch_canvas.get_pool(_db, canvas_id)
    main_image_id = pool.get("mainImageId")
    # 参考图按池子里的顺序配给卡片 —— 一张卡一张参考图。卖点图例外：
    # 每张卡只挂轮到的那 1 张（见 batch_canvas.split_pool_refs），其余
    # 槽位仍整池挂。
    selected_pool_refs = [ref for ref in (pool.get("refs") or [])
                          if ref.get("selected") is not False]
    common_ids, selling_ids = batch_canvas.split_pool_refs(
        selected_pool_refs, main_image_id)

    cards = []
    # 参考图**轮着分**给卡片 —— 池子里的图常常比卡片少（一张主图 +
    # 一张参考图，却要裂出六张卡）。按序号取的话，后面的卡
    # ``refImageId`` 全是 ``None``，界面上「图2」那一格是空的，
    # 用户看着像没绑上参考图。轮着分，每张卡都绑上了。有卖点图时
    # 「图2」绑轮到的卖点图；没有时退回对 common 轮询。
    assigned_refs = batch_canvas.assign_ref_image_ids(
        selling_ids or common_ids, len(entries))
    for index, entry in enumerate(entries):
        card = {
            "title": prompt_split.title_for(entry, index),
            "prompt": entry.get("prompt") or "",
            "mainImageId": main_image_id,
            "refImageId": assigned_refs[index],
            # 模型和参数**跟着顶部走** —— 新卡片不锁死任何东西。
            "overrides": {},
        }
        # 参考图挂在 ``params.refs`` 里 —— 它是「这张卡绑定了哪些
        # 图」，不是生成参数。``merge_card_params`` 会原样带过去。
        # 每卡单独构造：主图 + 整池 common + 本卡那 1 张卖点图。
        per_card_refs = batch_canvas.card_refs(
            main_image_id, common_ids, selling_ids, index)
        if per_card_refs:
            card["params"] = {"refs": per_card_refs}
        cards.append(card)

    saved = _write_cards(_db, canvas_id, cards, mode=payload.get("mode"))
    return {"ok": True, "canvas": batch_canvas.get_canvas(_db, canvas_id),
            "cards": saved, "count": len(saved)}


def _write_cards(_db, canvas_id, cards, mode="replace"):
    """把一组卡片写进画布 —— ``replace`` 覆盖，``append`` 追加。

    ``replace``（默认）保持原语义：整批删掉旧的、写新的。
    这是「助手一键分发」和「裂变成卡片」一直在用的语义。

    ``append`` 是新增的：一张卡一张卡地**加到末尾**，画布上原有的
    卡片**原封不动**。

    为什么值得加这一条：``replace`` 会把既有卡片整批 DELETE 掉 ——
    它们的 ``task_id`` / ``result_image_id`` 跟着一起没了。用户
    已经出了十张图，再点一次「裂变成卡片」，那十张图在画布上就
    消失了（图片本身还在图库里，但画布上的卡片没了）。加一条
    ``append`` 让他能选择「加一批」而不是「换一批」。
    """
    text = str(mode or "replace").strip().lower()
    if text == "append":
        return batch_canvas.append_cards(_db, canvas_id, cards or [])
    return batch_canvas.replace_cards(_db, canvas_id, cards or [])


@app.patch("/api/batch/cards/{card_id}")
def batch_card_update(card_id: str, body: dict):
    try:
        card = batch_canvas.update_card(_db, card_id, **(body or {}))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if not card:
        raise HTTPException(status_code=404, detail="卡片不存在")
    return {"ok": True, "card": card}


@app.delete("/api/batch/cards/{card_id}")
def batch_card_delete(card_id: str):
    if not batch_canvas.delete_card(_db, card_id):
        raise HTTPException(status_code=404, detail="卡片不存在")
    return {"ok": True}


@app.patch("/api/batch/canvases/{canvas_id}/cards/order")
def batch_canvas_reorder_cards(canvas_id: str, body: dict):
    """按前端给定的顺序重排卡片。

    请求体：
      cardIds  卡片 id 列表 —— 画布上卡片的**新顺序**。

    规则见 ``batch_canvas.reorder_cards``：只认本画布的 id，
    没列出的卡排到末尾（保持原相对顺序），slot 从 1 开始连续。
    """
    payload = body or {}
    raw = payload.get("cardIds")
    if raw is None:
        raw = payload.get("card_ids")
    if not isinstance(raw, list):
        raise HTTPException(status_code=400, detail="cardIds 必须是数组")
    if any(not isinstance(cid, str) for cid in raw):
        raise HTTPException(status_code=400, detail="cardIds 必须是字符串数组")

    cards = batch_canvas.reorder_cards(_db, canvas_id, raw)
    if cards is None:
        raise HTTPException(status_code=404, detail="画布不存在")
    return {"ok": True, "cards": cards}


@app.post("/api/batch/cards/{card_id}/duplicate")
def batch_card_duplicate(card_id: str):
    """复制一张卡片 —— 新卡插在原卡正后方。

    复制的是内容（提示词 / 参数 / 参考图绑定 / 独立微调状态），
    不复制执行状态（任务、结果图）—— 新卡是待生成的。
    """
    card = batch_canvas.duplicate_card(_db, card_id)
    if not card:
        raise HTTPException(status_code=404, detail="卡片不存在")
    return {"ok": True, "card": card,
            "cards": batch_canvas.list_cards(_db, card["canvasId"])}


@app.post("/api/batch/cards/{card_id}/restore")
def batch_card_restore(card_id: str, body: dict):
    """恢复一张被删掉的卡片 —— 删除的后悔药。

    请求体：
      card  删除**之前**存下来的完整卡片快照。带着它才能把
            ``taskId`` / ``resultImageId`` / ``status`` 一起恢复
            —— 那张卡如果已经出图了，撤销之后图还在。
      slot  放回第几位。不给就放末尾。
    """
    payload = body or {}
    snapshot = payload.get("card")
    if not isinstance(snapshot, dict):
        snapshot = None
    try:
        slot = int(payload.get("slot")) if payload.get("slot") is not None else None
    except (TypeError, ValueError):
        slot = None

    card = batch_canvas.restore_card(_db, card_id, snapshot=snapshot,
                                     slot=slot)
    if not card:
        raise HTTPException(status_code=404, detail="卡片不存在")
    return {"ok": True, "card": card,
            "cards": batch_canvas.list_cards(_db, card["canvasId"])}


@app.post("/api/batch/canvases/{canvas_id}/plan")
def batch_canvas_plan(canvas_id: str, body: dict):
    """在画布上就地触发 LLM 提示词裂变。

    这是「画布里什么都没有」的直接解法 —— 助手不在场时，用户也能
    自己在画布上点「裂变出卡片」，不用先去聊天窗口喊一嗓子。

    请求体：
      requirement  需求描述
      count        裂变出的卡片数，默认 6
      mainImageId  基准主图（图库 id），可省
      refImageIds  参考图 id 列表，可省
    """
    payload = body or {}
    canvas = batch_canvas.get_canvas(_db, canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")

    requirement = str(payload.get("requirement") or "").strip()
    try:
        count = max(1, min(int(payload.get("count") or 6), 20))
    except (TypeError, ValueError):
        raise HTTPException(status_code=400, detail="count 必须是整数")
    main_image_id = payload.get("mainImageId")

    # 参考图有两种传法：
    #   refs        —— 前端把图池原样传上来（带 REF_01 这种代号），
    #                  模型回的 refCode 要能映射回来，代号必须一致；
    #   refImageIds —— 只有 id，代号由服务端按顺序编。
    raw_refs = payload.get("refs")
    if not raw_refs:
        raw_refs = [{"id": raw, "code": "REF_%02d" % (index + 1)}
                    for index, raw in enumerate(payload.get("refImageIds") or [])]

    # plan_prompts 要的是**图片记录**，不是 id —— 提示词里要给模型
    # 文件名和尺寸，模型才知道主图长什么样。
    main_image = None
    if main_image_id:
        try:
            main_image = _db.get_image(int(main_image_id))
        except (TypeError, ValueError):
            main_image = None

    refs = []
    for index, raw in enumerate(raw_refs):
        if not isinstance(raw, dict):
            try:
                raw = {"id": raw}
            except (TypeError, ValueError):
                continue
        try:
            image_id = int(raw.get("id"))
        except (TypeError, ValueError):
            continue
        row = None
        try:
            row = _db.get_image(image_id)
        except Exception:
            row = None
        code = str(raw.get("code") or "REF_%02d" % (index + 1))
        def _safe_dim(value):
            try:
                return int(value or 0)
            except (TypeError, ValueError):
                return 0
        refs.append({
            "id": image_id,
            "code": code,
            # 槽位要留住 —— 裂变落卡时卖点图要按卡只挂一张分区用。
            "slotType": str(raw.get("slotType") or raw.get("slot_type") or ""),
            "category": raw.get("category") or "参考图",
            "label": raw.get("label")
                     or (row or {}).get("filename") or "",
            "filename": (row or {}).get("filename") or "",
            "width": _safe_dim((row or {}).get("width")),
            "height": _safe_dim((row or {}).get("height")),
        })

    # 基准主图要**从参考图池里剔掉**。
    #
    # 抓取亚马逊时第一张图既是主图又进了图池 —— 它要是留在池里，
    # 「图1=主图、图2=池[0]」的编号就错位了：主图会被挂两次，
    # 而且模型看到的 [图2] 和 [图1] 是同一张图。
    if main_image_id:
        try:
            _main_int = int(main_image_id)
        except (TypeError, ValueError):
            _main_int = None
        if _main_int is not None:
            refs = [ref for ref in refs if ref["id"] != _main_int]

    # 需求描述**可以**空着 —— 只要有图。
    #
    # 「AI 裂变」的整个前提就是「模型看着图池自己写」：用户配好主图
    # 和参考图，点一下就想要一组提示词，硬要他先写一段需求描述
    # 是把「看图说话」降级成了「看图 + 听话」。
    #
    # 但**没图就不行** —— 没有图，模型只能凭空编，那不叫裂变。
    if not requirement and not main_image and not refs:
        raise HTTPException(
            status_code=400,
            detail="请填写需求描述，或先给画布配一张基准主图或参考图")

    try:
        plan = batch_prompts.plan_prompts(
            _db,
            main_image=main_image,
            ref_images=refs,
            requirement=requirement,
            count=count,
            # 注意：这里的 model 是**文本模型**（用来写提示词），
            # 不是卡片拿去生图的那个模型。前端传的 imageModel 不能
            # 用在这 —— 拿生图模型做文本裂变，回来的东西根本不是 JSON。
            model_value=payload.get("textModel") or "",
        )
    except Exception as exc:  # LLM 挂了不该 500 掉整个画布
        raise HTTPException(status_code=502, detail=f"提示词裂变失败：{exc}")

    cards = plan.get("cards") if isinstance(plan, dict) else plan
    if not cards:
        raise HTTPException(status_code=502, detail="没有裂变出任何提示词")

    # refCode → 参考图 id。模型给的是 ``REF_01`` 这种代号，要映射回
    # 图库 id，卡片才知道自己复刻的是哪一张版式图。
    #
    # 模型不一定照抄代号 —— 它也可能回「图2」「第2张」这种说法。
    # 所以除了代号，再按**序号**兜一份映射（编号和 refs 的顺序一致，
    # 图1 是主图，图2 是 refs[0]）。
    # 分区：common 整池挂每卡，selling 每卡只挂 1 张（见下方落卡）。
    common_ids, selling_ids = batch_canvas.split_pool_refs(refs, main_image_id)

    code_to_id = {}
    for ref in refs:
        code_to_id[str(ref.get("code") or "")] = ref["id"]
    for index, ref in enumerate(refs):
        code_to_id.setdefault(str(index + 2), ref["id"])
        code_to_id.setdefault("图%d" % (index + 2), ref["id"])

    def _ref_id_for(card, index):
        """这张卡片复刻的是哪张参考图。"""
        if card.get("refImageId"):
            return card["refImageId"]
        raw = str(card.get("refCode") or "").strip()
        if raw in code_to_id:
            return code_to_id[raw]
        # 从代号里抠出数字（REF_02 / ref2 / 02 都算）。
        digits = re.search(r"(\d+)", raw)
        if digits:
            return code_to_id.get(digits.group(1))
        # 没有代号就用顺序兜底 —— 但卖点图要**轮着分**：每张卡的
        # 「图2」绑轮到的那张卖点图，和落卡时挂在 params.refs 里的
        # 那张对得上，不让卖点图整池塞进每张卡。
        if selling_ids:
            return selling_ids[index % len(selling_ids)]
        if index < len(refs):
            return refs[index]["id"]
        # 参考图比卡片少 —— **轮着分**，别让这张卡没有参考图。
        #
        # 池子里只有一张主图 + 一张参考图，却裂变出六张卡时，
        # 按序号取的话后面几张卡的「图2」是空的：用户看着像
        # 「没绑参考图」，实际生成时也会丢掉那张版式图。
        if refs:
            return refs[index % len(refs)]["id"]
        return None

    # 裂变结果直接落成画布卡片 —— 落库和返回一次做完，前端刷新即可。
    #
    # 分区挂参考图：主图 + 整池 common（四视图/人物/调性/旧参考图）
    # 每卡都带；卖点图每卡只挂 1 张 —— 模型用 refCode 指名了某张
    # 卖点图就挂那张，没指名就按 index 轮询（common_ids/selling_ids
    # 已在上方分区）。提示词里没挂到本卡的 [图N] 标记生成时会被
    # 丢弃，这是「每卡一张卖点图」的取舍。

    # 卡片必须带**生图模型** —— 提交队列时没有模型会被拒。
    #
    # imageModel = 卡片拿去生图用的模型（前端传当前模型）。
    # textModel  = 写提示词用的文本模型，是另一回事。
    fallback_model = payload.get("imageModel") or ""
    if not fallback_model:
        fallback_model = _default_image_model()
    _plan_cards = []
    for index, c in enumerate(cards):
        designated_ref = _ref_id_for(c, index)
        # 指定到卖点图就挂那张；指定到 common 图则卖点仍轮询分一张。
        if designated_ref is not None and str(designated_ref) in {
                str(v) for v in selling_ids}:
            card_selling = [designated_ref]
        else:
            card_selling = selling_ids
        per_card_refs = batch_canvas.card_refs(
            main_image_id, common_ids, card_selling, index)
        _plan_cards.append({
          "title": c.get("title") or c.get("layout") or "",
          "prompt": c.get("prompt") or "",
          "model": c.get("model") or fallback_model,
          "mainImageId": main_image_id,
          "refImageId": designated_ref,
          "params": dict(c.get("params") if isinstance(c.get("params"), dict) else {},
                         size=((c.get("params") if isinstance(c.get("params"), dict) else {}).get("size", "1:1")),
                         resolution=((c.get("params") if isinstance(c.get("params"), dict) else {}).get("resolution", "2K")),
                         count=1,
                         refs=per_card_refs)})
    _write_cards(_db, canvas_id, _plan_cards, mode=payload.get("mode"))
    return {"ok": True, "canvas": batch_canvas.get_canvas(_db, canvas_id),
            "cards": batch_canvas.list_cards(_db, canvas_id)}


@app.post("/api/batch/canvases/{canvas_id}/skill-generate")
async def batch_canvas_skill_generate(canvas_id: str, body: dict):
    """在画布里用可选 Skill + 文本模型生成提示词，并把思考过程流式推给前端。

    Skill 是可选项：不选 Skill 时，用户在文字需求栏写下的要求本身
    就是生成依据（也可以纯文字、不带图直接生成）。

    这是「不通过图库助手」的一条直通车：把参考图池里的图作为多模态
    输入、选中的 Skill 全文作为系统提示、图库助手配置的文本模型作为
    生成模型，边生成边推 ``reasoning.delta`` / ``message.delta``，
    结束后由服务端把正文裂变成卡片。

    事件形状与 ``/api/chat/sessions/{id}/stream`` 一致（``event: chat``），
    前端可以复用同一套解析；额外多一条 ``canvas.cards`` 事件带上落库的卡片。
    """
    from magpie.chat import agent as chat_agent, events as chat_events, runner as chat_runner, tools as chat_tools, llm as chat_llm
    from magpie.skills import prompt as skills_prompt

    def _get_lib_path():
        return _lib_path or ""

    # 技能清单和全文都靠 ``library/skills`` 这个路径解析 —— 图库助手
    # 走的是 ``skills.configure(lambda: _db, lambda: _lib_path)`` 注入的
    # 闭包；测试里如果只设了 gallery._lib_path，这里补一道兜底。
    from magpie.skills import routes as skill_routes
    if skill_routes._LIB_PATH_GETTER is None and _lib_path:
        from magpie import skills as skills_pkg
        skills_pkg.configure(lambda: _db, _get_lib_path)
    # 与图库助手一致：首次访问时把随包发布的内置技能装进技能库，
    # 用户没建过自定义 Skill 也能直接选。
    from magpie.skills import store as skill_store
    skill_store.seed_builtin_skills(_get_lib_path())


    payload = body or {}
    canvas = batch_canvas.get_canvas(_db, canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")

    # 技能名与图库助手一样走白名单校验 —— 它会被拼进文件路径。
    # Skill **可不选** —— 不选时文字需求（requirement）就是唯一依据；
    # 两者都没有才没法生成。
    skill_names = chat.routes._normalize_skills(payload.get("skills"))
    if not skill_names and not str(payload.get("requirement") or "").strip():
        raise HTTPException(status_code=400, detail="请填写文字需求，或选择一个 Skill")

    refs_raw = payload.get("refs")
    if not isinstance(refs_raw, list):
        refs_raw = []
    main_image_id = payload.get("mainImageId")
    # 兜底：请求没带 refs（老前端 / 外部调用）时，从持久化画布池里补全，
    # 避免人物 / 调性 / 卖点槽位图片漏发给文本模型。
    if not refs_raw and not main_image_id and canvas.get("mainImageId"):
        main_image_id = canvas.get("mainImageId")
    if not refs_raw:
        pool = batch_canvas.get_pool(_db, canvas_id)
        refs_raw = [
            r for r in (pool.get("refs") or [])
            if r.get("selected") is not False
        ]
        if not main_image_id:
            main_image_id = pool.get("mainImageId")

    _SLOT_CATEGORIES = {
        "fourView": "主图",
        "person": "人物",
        "mood": "调性图",
        "sellingPoint": "卖点图",
        "ref": "参考图",
    }

    # 把图池里的主图和选中的参考图还原成带本地路径的多模态图片描述，
    # 与 ``chat/routes.py:_resolve_images`` 完全同构。
    def _describe_image(raw):
        if not isinstance(raw, dict):
            return None
        try:
            image_id = int(raw.get("id"))
        except (TypeError, ValueError):
            return None
        row = None
        try:
            row = _db.get_image(image_id)
        except Exception:
            row = None
        if not row:
            return None
        path = row.get("filepath")
        if not path or not os.path.isfile(path):
            return None
        return {
            "kind": "library",
            "id": image_id,
            "name": row.get("filename"),
            "path": path,
            "mime": mimetypes.guess_type(path)[0] or "image/png",
            "url": f"/api/thumb/{image_id}",
        }

    images = []
    seen = set()

    def _add_image(raw):
        described = _describe_image(raw)
        if described and described["id"] not in seen:
            seen.add(described["id"])
            images.append(described)

    if main_image_id:
        _add_image({"id": main_image_id})
    for raw in refs_raw:
        _add_image(raw)

    if not images and not str(payload.get("requirement") or "").strip():
        raise HTTPException(
            status_code=400,
            detail="请先上传或选择基准主图 / 参考图，或填写文字需求，再点生成")

    # 参考图代号清单 —— 让 Skill 里的 REF_xx 和附图的顺序对得上。
    ref_lines = []
    main_image_int = None
    if main_image_id:
        try:
            main_image_int = int(main_image_id)
        except (TypeError, ValueError):
            main_image_int = None
    if main_image_int is not None:
        ref_lines.append("[图1] = 基准主图")
    for index, raw in enumerate(refs_raw):
        if not isinstance(raw, dict) or raw.get("id") in (None, ""):
            continue
        try:
            image_id = int(raw["id"])
        except (TypeError, ValueError):
            continue
        if main_image_int is not None and image_id == main_image_int:
            continue
        if image_id not in seen:
            continue
        ref_number = len(ref_lines) + 1
        category = raw.get("category") or _SLOT_CATEGORIES.get(
            raw.get("slotType") or "ref", "参考图")
        label = raw.get("label") or category
        ref_lines.append("[图%d] = %s（%s）" % (
            ref_number,
            raw.get("code") or ("REF_%02d" % (index + 1)),
            label))

    slot_lines = []
    for raw in refs_raw:
        if not isinstance(raw, dict):
            continue
        try:
            image_id = int(raw.get("id"))
        except (TypeError, ValueError):
            continue
        if image_id not in seen or (
                main_image_int is not None and image_id == main_image_int):
            continue
        slot_type = raw.get("slotType")
        if slot_type not in _SLOT_CATEGORIES:
            slot_type = "ref"
        category = raw.get("category") or _SLOT_CATEGORIES[slot_type]
        slot_lines.append("- %s（%s）：%s" % (
            raw.get("code") or ("REF_%02d" % (len(slot_lines) + 1)),
            category,
            raw.get("label") or (category + " #" + str(len(slot_lines) + 1))))

    count = 0
    try:
        count = max(1, min(int(payload.get("count") or 0), 50))
    except (TypeError, ValueError):
        count = 0

    # 系统提示 = 画布裂变契约（最高优先级）+ 图库助手的 Skill 段落。
    # 不复用 DEFAULT_SYSTEM_PROMPT 的工具说明 —— 这里不给模型开放图库工具，
    # 让它专心看着附图按 Skill 写提示词。
    #
    # 注意：有些 Skill（如 selling-point-recreate）本身要求先输出调性解码表、
    # 企划表等长篇分析，再输出提示词。画布要的是**可直接落卡的提示词**，
    # 不是分析报告 —— 必须把「只输出 JSON」写成硬约束，否则模型按 Skill
    # 输出 Markdown 报告，本地切分器只能按空行兜底，把标题/表格/分隔线
    # 误切成一堆假卡片。
    # 没选 Skill 就**完全不注入**技能段落 —— 不是「可选读」，是压根
    # 不给：模型只能按用户亲手写的文字需求办事，不会自作主张套模板。
    skills_section = (
        skills_prompt.build_skills_section(_lib_path, skill_names)
        if skill_names else "")
    if skill_names:
        parts = [
            "你是 Magpie 批量画布的提示词策划。用户已经把基准主图和参考图作为"
            "多模态图片附在消息里，请**直接看图**并按下面选中的 Skill 写提示词。",
            "不要解释、不要寒暄，只输出 Skill 要求的提示词内容。",
            "参考图与代号的对应关系（按槽位分类，全部附图都在消息里）：",
            "\n".join(ref_lines) if ref_lines else "（无参考图）",
            "\n".join(slot_lines) if slot_lines else "",
        ]
    else:
        parts = [
            "你是 Magpie 批量画布的提示词策划。本次没有选用任何 Skill，"
            "用户已经把基准主图和参考图作为多模态图片附在消息里（可能没有图片），"
            "请**直接看图**，并严格按用户在消息里写的文字需求写提示词。",
            "不要解释、不要寒暄，只输出提示词内容。不要套用任何预设风格、"
            "结构或模板，不要替用户脑补需求之外的方案。",
            "参考图与代号的对应关系（按槽位分类，全部附图都在消息里）：",
            "\n".join(ref_lines) if ref_lines else "（无参考图）",
            "\n".join(slot_lines) if slot_lines else "",
        ]
    if count:
        parts.append(
            "本次最多输出 %d 张卡片；如果用户的需求里已经写好了一条完整提示词，"
            "就只输出这一条，不要擅自扩写成多组。如果 Skill 本身按参考图逐张对应产出"
            "（如传 N 张出 N 组），以 Skill 和用户的实际素材为准，不要为了凑数虚构额外方案。" % count)
    # 输出契约放在系统提示**末尾**：长篇 Skill 正文里往往自带「先出拆解表、
    # 再出企划表、最后出提示词」的格式要求，把契约压在最后才压得住。
    output_contract = (
        "【输出格式硬性要求 · 覆盖 Skill 里的报告格式】"
        "最终回答只能是 {\"cards\": [{\"title\": \"...\", \"prompt\": \"...\", "
        "\"refCode\": \"REF_xx\"}]} 这一段 JSON，"
        "不要 Markdown 标题、拆解表、企划表、解释、寒暄或代码块围栏。"
        "cards 数组每一项 = 一张画布卡片，prompt 是该卡片唯一一条完整生图提示词。")
    system_prompt = "\n".join(parts) + "\n" + skills_section + "\n" + output_contract

    requirement = str(payload.get("requirement") or "").strip()
    user_lines = []
    if requirement:
        user_lines.append("补充要求：" + requirement)
    global_prompt = str(payload.get("globalPrompt") or "").strip()
    if global_prompt:
        user_lines.append("画布全局提示词（供参考，不要原样重复）：" + global_prompt)
    user_lines.append(
        "请直接依据附图和所选 Skill 输出提示词，由批量画布自动裂变成卡片。"
        if skill_names else
        "请直接依据附图（如果有）和上面写的文字需求输出提示词，"
        "由批量画布自动裂变成卡片。")
    user_text = "\n".join(user_lines)

    # 文本模型：与图库助手共用同一个配置源（激活预设的「文本」路由）。
    # 客户端传来的 model / imageModel 一律忽略 —— 避免和设置里的模型漂移。
    text_model = chat_llm.preferred_text_model(_db)
    messages = [
        {"role": "system", "content": system_prompt},
        chat_agent.build_user_message(user_text, images),
    ]

    job_id = "bcskill_" + uuid.uuid4().hex[:12]
    bus = chat_events.ChatEventBus(history_size=200)
    emitter = chat_events.CoalescingEmitter(bus, job_id)

    def _run():
        _terminal_sent = False
        try:
            (final_text, _reasoning, _trace, _degraded, _meta) = chat_runner.run_turn(
                _db, bus, job_id, job_id, job_id, messages,
                # 画布直出不开放图库写工具，也不开放生图 / 提取工具 ——
                # 只需要 skill_read 这类技能读取能力即可。
                [t for t in chat_tools.TOOL_DEFINITIONS
                 if t["function"]["name"] not in (
                     "image_delete", "folder_delete", "skill_delete",
                     "image_tag", "image_untag", "image_rate", "image_note",
                     "image_rename", "image_move", "image_blur",
                     "folder_create", "folder_rename", "folder_merge",
                     "fill_composer", "prompt_create",
                     "extract_amazon_images", "plan_batch_prompts",
                     "split_prompts")],
                text_model,
                lib_path=_lib_path or "",
                attached_images=images,
            )
            entries = _extract_card_entries(final_text, count)
            if count:
                entries = entries[:count]
            # 落卡分区挂图：文本模型看的是整池 images（不变），但每张卡
            # 只挂主图 + 整池 common + 轮到的那 1 张卖点图。images 本身
            # 没带槽位 —— 从 refs_raw 同 id 条目补 slotType/category
            # 再分区（主图条目会被 split_pool_refs 剔掉）。
            _pool_by_id = {}
            for _raw in refs_raw:
                if not isinstance(_raw, dict):
                    continue
                try:
                    _pool_by_id[int(_raw.get("id"))] = _raw
                except (TypeError, ValueError):
                    continue
            _enriched = [{
                "id": described["id"],
                "slotType": (_pool_by_id.get(described["id"]) or {}).get("slotType") or "",
                "category": (_pool_by_id.get(described["id"]) or {}).get("category") or "",
            } for described in images]
            common_ids, selling_ids = batch_canvas.split_pool_refs(
                _enriched, main_image_id)
            assigned_refs = batch_canvas.assign_ref_image_ids(
                selling_ids or common_ids, len(entries))
            cards = []
            for index, entry in enumerate(entries):
                per_card_refs = batch_canvas.card_refs(
                    main_image_id, common_ids, selling_ids, index)
                cards.append({
                    "title": prompt_split.title_for(entry, index),
                    "prompt": entry.get("prompt") or "",
                    "mainImageId": main_image_id,
                    "refImageId": assigned_refs[index] if assigned_refs else None,
                    "overrides": {},
                    "params": {"refs": per_card_refs} if per_card_refs else {},
                })
            mode = str(payload.get("mode") or "replace").strip().lower()
            if mode not in ("append", "replace"):
                mode = "replace"
            saved = _write_cards(_db, canvas_id, cards, mode=mode)
            emitter.emit("canvas.cards", {
                "count": len(cards),
                "cards": saved,
                "mode": mode,
            })
            emitter.emit(chat_events.AGENT_END, {
                "content": final_text,
                "cardCount": len(saved),
            })
            _terminal_sent = True
        except Exception as exc:
            emitter.emit(chat_events.AGENT_ERROR, {
                "code": getattr(exc, "kind", "llm_error"),
                "message": str(exc),
            })
            _terminal_sent = True
        finally:
            if not _terminal_sent:
                try:
                    emitter.emit(chat_events.AGENT_ERROR, {
                        "code": "llm_error",
                        "message": "技能生成中断，请重试",
                    })
                except Exception:
                    pass
            emitter.flush()

    # run_turn() 自己会发一条 agent.end；后端随后裂变卡片、再发
    # canvas.cards 与带 cardCount 的最终 agent.end。若碰到第一条
    # agent.end 就关闭流，前端既拿不到 canvas.cards 也不知道已落库，
    # 表现就是「思考完了但不出卡片」。所以过滤掉 run_turn 的那条，
    # 只以最终（带 cardCount 或最后一条）agent.end 收尾。
    async def _stream():
        queue = asyncio.Queue()
        loop = asyncio.get_running_loop()

        def _on_event(event):
            loop.call_soon_threadsafe(queue.put_nowait, event)

        unsubscribe = bus.subscribe(job_id, _on_event)
        try:
            # 把订阅前已经发生的事件补发出来（正常帧只有几条，不是全量历史）。
            for event in bus.replay(job_id):
                queue.put_nowait(event)
            while True:
                event = await queue.get()
                event_type = event.get("type")
                if (event_type == chat_events.AGENT_END
                        and event.get("data", {}).get("cardCount") is None):
                    continue
                yield chat_events.format_sse(event)
                if event_type in (
                        chat_events.AGENT_END, chat_events.AGENT_ERROR):
                    break
        finally:
            unsubscribe()

    threading.Thread(target=_run, name=job_id, daemon=True).start()
    return StreamingResponse(
        _stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )


# 报告型 Skill（如 selling-point-recreate）会把「调性解码表 / 企划表 /
# 逐一对应的 N 组提示词」写成一整篇 Markdown，而不是 {"cards": [...]}。
# 直接丢给 prompt_split.normalize() 会走「按空行分段」兜底，把标题、
# 表格、分隔线切成一堆假卡片 —— 用户看到的就是「提示词只有一条，
# 却裂变出 6 个碎片卡片」。这里优先把真正的提示词段落捞出来。
_FIGURE_BLOCK_RE = re.compile(
    r"^\s*(?:\*\*)?【图\s*(\d{1,2})\s*[｜|][^\n]*?】(?:\*\*)?\s*$")
_SECTION_RE = re.compile(r"^\s*#{1,6}\s+\S")
_RULE_RE = re.compile(r"^\s*(?:-{3,}|\*{3,}|_{3,})\s*$")


def _extract_card_entries(final_text, count=0):
    """从模型回答里取真正的提示词条目，绝不把报告结构当卡片。"""
    text = str(final_text or "").strip()
    if not text:
        return []

    # 1) 标准 JSON / 编号列表 —— 交给共享的切分器。
    #    只有「文本形状」才需要后面的报告提取；JSON 形状直接认。
    stripped = prompt_split._strip_fence(text)
    looks_structured = stripped.startswith(("{", "["))
    entries = prompt_split.normalize(text)
    if looks_structured and entries:
        return entries

    # 2) 报告型输出：认「【图 01｜...】」这种提示词块头，抓它下面的正文。
    #    块头单独一行，正文可能是裸段落，也可能是 Markdown 引用（> ...）。
    lines = text.splitlines()
    blocks = []
    current = None
    for line in lines:
        match = _FIGURE_BLOCK_RE.match(line)
        if match:
            if current and current["body"]:
                blocks.append(current)
            current = {
                "title": line.strip().strip("*").strip(),
                "body": [],
                "index": int(match.group(1)),
            }
            continue
        if current is None:
            continue
        # 下一个大章节或水平线意味着提示词段结束。
        if _SECTION_RE.match(line) or _RULE_RE.match(line):
            if current["body"]:
                blocks.append(current)
            current = None
            continue
        # 块头之后非空行都算提示词正文；去掉引用前缀 >。
        body_line = re.sub(r"^\s*>\s?", "", line).strip()
        if body_line:
            current["body"].append(body_line)
    if current and current["body"]:
        blocks.append(current)
    if blocks:
        # 剔除明显只是说明/注脚的短块，留下真正可生图的提示词。
        return [{"title": b["title"][:40],
                 "prompt": "\n".join(b["body"]).strip(),
                 "refCode": ""}
                for b in blocks if len("\n".join(b["body"]).strip()) >= 40]

    # 3) 编号列表（如 1. [图1] ...）—— 保留共享切分器这条规则，
    #    但不允许它在散文/表格上走「按空行兜底」。
    chunks = re.split(r"\n(?=\s*(?:\d+[\.\、)]|【\d+】|#\d+[：:]))", text)
    if len(chunks) > 1:
        numbered = [{"title": "", "prompt": prompt_split._strip_number(c),
                     "refCode": ""} for c in chunks]
        numbered = [e for e in numbered if e["prompt"]]
        if numbered:
            return numbered

    # 4) 兜底：整篇回答作为**一张**卡片，而不是把标题/表格切碎。
    #    标题用第一行，正文去掉 Markdown 标题标记与列表/表格噪声也无所谓，
    #    至少用户拿到的是模型完整输出，不会凭空多出 6 个碎片。
    return [{"title": prompt_split.title_for({"prompt": text}, 0),
             "prompt": text, "refCode": ""}]


@app.post("/api/batch/canvases/{canvas_id}/cards/replace")
def batch_canvas_replace_cards(canvas_id: str, body: dict):
    """整批替换卡片 —— 助手「一键分发」用。

    请求体可以带 ``mode``：

      * ``"replace"``（默认）—— 整批覆盖，原有卡片被替换掉；
      * ``"append"`` —— 追加到末尾，原有卡片原封不动。

    ``append`` 是给「我已经有一批卡片了，再加一批」的场景准备的 ——
    ``replace`` 会把既有卡片整批删掉，它们身上的任务和结果图也
    跟着没了。
    """
    payload = body or {}
    if not batch_canvas.get_canvas(_db, canvas_id):
        raise HTTPException(status_code=404, detail="画布不存在")
    cards = payload.get("cards") or []
    if not isinstance(cards, list):
        raise HTTPException(status_code=400, detail="cards 必须是数组")
    if any(not isinstance(card, dict) for card in cards):
        raise HTTPException(status_code=400, detail="卡片必须是对象")
    main_image_id = payload.get("mainImageId")
    for card in cards:
        if card.get("mainImageId") is None and main_image_id is not None:
            card["mainImageId"] = main_image_id
    try:
        saved = _write_cards(_db, canvas_id, cards,
                             mode=payload.get("mode"))
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    return {"ok": True, "cards": saved}


def _normalize_folder_id(raw):
    """把请求里的 ``folderId`` 归一成「项目 id 或 None」。

    ``None`` 的含义是「不指定项目」—— 图落进未分类库。空串和
    非法值都按「不指定」处理，省得每个调用点各写一遍判断。
    """
    if raw is None or raw == "":
        return None
    try:
        value = int(raw)
    except (TypeError, ValueError):
        return None
    return value


# 「请求里没有这个字段」和「请求里明确说了 null」是两件事：
#
#   * 没有        → 用画布自己记着的那一个（持久的选择）；
#   * 明确是 null → 用户当前停在「所有图片」，图落进未分类库。
#
# 用一个哨兵把两者分开 —— 否则「用户主动选了未分类」会被
# 画布里记着的项目悄悄覆盖掉。
_UNSET = object()


def _requested_folder_id(body):
    """从请求体里读出目标项目，区分「没给」和「明确给了 null」。"""
    if not isinstance(body, dict) or "folderId" not in body:
        return _UNSET
    return _normalize_folder_id(body.get("folderId"))


def _card_task_payload(card, canvas, batch_id, index, total, folder_id=_UNSET):
    """一张画布卡片 → 一个队列任务的 payload。

    单卡生成和批量生成**必须走同一个函数** —— 否则单卡那条路
    少挂了参考图、少了 referenceBlock，出来的图跟批量那批不一样。

    ``folder_id`` 是**这次生成**要去的目标项目：

      * ``_UNSET``（默认）→ 用画布自己记着的那一个 —— 它是**持久**
        的，用户明天再打开这张画布，图还该落进同一个项目；
      * 一个 id        → 这次生成明确要去这个项目；
      * ``None``       → 不指定项目，图落进未分类库。
    """
    canvas_params = canvas.get("params") or {}
    overrides = card.get("overrides") or {}
    params = batch_canvas.merge_card_params(
        canvas_params, overrides, card.get("params") or {})

    # 模型同理：画布顶部的模型是默认值，卡片 overrides 里的
    # "model" 优先（用户在卡片上单独选过型号）。
    #
    # **渠道前缀必须一起换** —— 卡片存的可能是
    # ``provider-xxx::gpt-image-2``，而顶部现在是 ``default::gpt-image-2``。
    # 只取型号名会让这张卡用另一个供应商的 Key 去请求。
    model = overrides.get("model") or canvas_params.get("model") \
        or card.get("model") or ""

    # 参考图来自卡片存的 params.refs —— 裂变出来的提示词里可能
    # 引用了 [图3]、[图4]，只挂主图 + 一张参考图的话那些标记
    # 在生成时会静默丢掉，模型就不知道图3是什么了。
    refs = [dict(r) for r in (params.get("refs") or [])
            if isinstance(r, dict)]
    if not refs:
        # 老卡片（或者助手分发的卡片）没有 refs —— 按主图 + 参考图兜底。
        if card.get("mainImageId"):
            refs.append({"kind": "id", "value": str(card["mainImageId"])})
        if card.get("refImageId"):
            refs.append({"kind": "id", "value": str(card["refImageId"])})
    if refs:
        params["refs"] = refs
    else:
        params.pop("refs", None)

    # 提示词里的「[图1]的剃须刀」需要翻译成模型看得懂的映射块。
    # 这一步和输入栏走的是同一个函数（reference_hints），所以两条
    # 路径发给上游的东西长得一模一样。
    vendor = api_config.infer_vendor(api_config.model_option_name(model))
    params["referenceBlock"] = reference_hints.build_reference_block(
        card.get("prompt") or "", refs, vendor)

    # 目标项目 —— 这次生成的图落进哪儿。
    #
    # 优先级：**这次请求指定的** > **画布记着的**。
    #
    # 画布记着的那一个通常是「用户进这张画布时所在的项目」——
    # 持久存在 ``batch_canvases.folder_id`` 里，所以下次打开这张
    # 画布，图还是落进同一个项目。
    target_folder = folder_id
    if target_folder is _UNSET:
        target_folder = canvas.get("folderId")

    return {
        "prompt": card.get("prompt") or "",
        "model": model,
        "type": "image",
        "params": params,
        "folderId": target_folder,
        # 批次的三个字段。batchIndex 非 0 时队列不会把这次请求
        # 再扇出（_create_tasks 里 requested_count 被强制成 1）。
        "batchId": batch_id,
        "batchIndex": index + 1,
        "batchTotal": total,
        "globalIndex": index + 1,
    }


# 「每卡出几张」的上限。
#
# 上游一次最多认 10 张（``image_params.MAX_REQUEST_IMAGE_COUNT``），
# 队列自己的扇出上限也是 10（``task_queue.MAX_BATCH_SIZE``）。
# 画布的展开只是把这一次提交拆成 N 个任务 —— 每张卡出 20 张就
# 意味着 20 次上游调用，用户点一次按钮就烧掉 20 份钱。
#
# 所以这里夹住：**顶部选的数量**决定「每张卡出几张」，不是「总共
# 出几张」。
MAX_CARD_OUTPUTS = 10


def _card_output_counts(cards, canvas):
    """每张卡要出几张 —— 按画布的合并规则算出来。

    走的是 ``batch_canvas.merge_card_params`` —— 和真正生成时
    发给上游的那份参数**同一套规则**（顶部默认值 < 单卡 overrides）。
    前端算出来的数量和这里算出来的必须一致，否则用户看到「1 个」
    而实际发出去 3 个。

    规则跟 ``merge_card_params`` 里 count 的那三条一样：
        overrides.count  >  canvas.count  >  card.count
    """
    counts = []
    for card in cards:
        params = batch_canvas.merge_card_params(
            canvas.get("params") or {},
            card.get("overrides") or {},
            card.get("params") or {})
        raw = params.get("count")
        try:
            count = int(raw)
        except (TypeError, ValueError):
            count = 1
        counts.append(max(1, min(count, MAX_CARD_OUTPUTS)))
    return counts


def _card_output_count(card, canvas):
    """这张卡要出几张（单张版）。"""
    counts = _card_output_counts([card], canvas)
    return counts[0]


def _expand_card_payloads(card, canvas, batch_id, card_index, counts,
                          folder_id=_UNSET):
    """一张卡 → **若干个**队列 payload（每张图一个）。

    为什么要在画布这一层展开，而不是让队列按 ``count`` 自己扇出：

    队列里 ``_create_tasks`` 有一行 ``if batch_index: requested_count = 1``
    —— 只要 ``batchIndex`` 非 0，就把「出几张」压成 1。而画布的
    批量路径 ``batchIndex`` 恒为非 0（它是批次槽位），于是顶部选的
    「每卡 4 张」在批量生成时**完全失效**；单卡生成时第一张卡
    （``batchIndex=0``）却生效 —— 同一份代码，两种行为。

    与其去改那一行（那是 OpenTu 的兼容语义，别处依赖它），不如让
    **画布自己**把「出 N 张」拆成 N 个任务。这样：

      * ``count`` 在单卡和批量两条路上走**完全同一段代码**；
      * 每个任务是独立的一行 —— 出图了、失败了，各自有各的缩略图；
      * 一张卡挂多张图有地方放（``batch_canvas_card_results``）。

    每个 payload 的 ``params["count"]`` 恒为 **1** —— 数量已经在
    这一层变成「几个任务」了，再让上游按 count 出多张就是重复劳动。

    ``batchIndex`` / ``globalIndex`` 在**整张画布范围内全局唯一**
    （跨卡连续编号），队列面板据此把这一批排成一组，用户看到的是
    「1..N」而不是每张卡都从 1 开始。

    ``counts`` 是**整批**每张卡各自的张数 —— 用来算全局序号和总数。
    """
    count = counts[card_index] if card_index < len(counts) else 1
    # 这张卡之前已经占掉的槽位 —— 前面每张卡出几张，序号就往后挪
    # 多少。这样全局序号才是连续的 1..N。
    offset = sum(counts[:card_index])
    total_tasks = sum(counts) or 1

    payloads = []
    for slot in range(count):
        global_index = offset + slot + 1
        payload = _card_task_payload(card, canvas, batch_id, global_index - 1,
                                     total_tasks, folder_id=folder_id)
        params = dict(payload.get("params") or {})
        # 数量已经变成「几个任务」了 —— 上游只出 1 张。
        params["count"] = 1
        payload["params"] = params
        payload["batchIndex"] = global_index
        payload["globalIndex"] = global_index
        payload["batchTotal"] = total_tasks
        # 同一张卡的 N 个请求参数**完全一样** —— 队列的重复提交
        # 保护（5 秒窗口）会把第 2..N 个当成「用户手抖双击」拒掉。
        #
        # 这里告诉队列：这一组里的重复是**故意**的。但只对**同一组
        # 内部**放行 —— 组与组之间（比如用户手抖点了两次「批量生成
        # 全部」）照样拒，否则用户会为同一批图付两次钱。
        #
        # 靠 ``duplicateGroup`` 分组：队列只放行「同一个组里、且组
        # 还没放行过」的重复。
        # 组名到**批次**为止：同一批里内容相同的卡（复制卡）是用户
        # 明确要的，放行；另一批（手抖双击）batch_id 不同，仍会被拒。
        payload["duplicateGroup"] = batch_id
        payloads.append(payload)
    return payloads


def _canvas_batch_id(canvas_id):
    """一次提交的批次 id。

    带上一个随机后缀 —— 以前所有批次共用 ``batch_<canvas_id>``，
    用户点两次「批量生成全部」，两个批次在队列面板里会**混成一组**
    （「批量 5/3」这种对不上的序号）。加了后缀，两次就是两组。
    """
    return "batch_%s_%s" % (canvas_id.replace("canvas-", ""),
                            uuid.uuid4().hex[:8])


@app.post("/api/batch/canvases/{canvas_id}/generate")
def batch_canvas_generate(canvas_id: str, body: dict):
    """把画布上的卡片一次性提交到任务队列。

    关键点：**所有卡片共享一个 batchId**。队列面板靠
    ``batchId`` / ``batchIndex`` / ``batchTotal`` 把它们归成一组，
    于是「一次点按 = 一个批次」在队列里也是成立的。

    请求体可以带 ``folderId`` —— 这次生成的图落进哪个项目。
    不带就用画布自己记着的那一个。

    请求体还可以带 ``cardIds`` —— **只生成这几张**。不带就是
    「全部卡片」（保持原有语义）。这是多选批量操作的入口：
    用户勾了三张卡，点的就是这个。
    """
    payload_body = body or {}
    canvas = batch_canvas.get_canvas(_db, canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")

    cards = canvas.get("cards") or []
    if not cards:
        return JSONResponse({"ok": False, "error": "画布上还没有卡片"},
                            status_code=400)

    # 只生成选中的卡 —— 顺序按画布上的 slot 走，跟前端展示一致。
    selected = _requested_card_ids(payload_body)
    if selected is not None:
        wanted = {str(cid) for cid in selected}
        cards = [card for card in cards if str(card["id"]) in wanted]
        if not cards:
            return JSONResponse(
                {"ok": False, "error": "选中的卡片都不在画布上了"},
                status_code=400)

    folder_id = _requested_folder_id(payload_body)
    if folder_id is not _UNSET and folder_id is not None \
            and not _db.folder_exists(folder_id):
        raise HTTPException(status_code=400, detail="项目不存在")

    queue = _get_task_queue()
    batch_id = _canvas_batch_id(canvas_id)
    # 每张卡各出几张 —— 顶部参数栏的「数量」在这里生效。
    counts = _card_output_counts(cards, canvas)
    total_tasks = sum(counts) or 1

    created = []
    rejected = []
    for index, card in enumerate(cards):
        payloads = _expand_card_payloads(card, canvas, batch_id, index, counts,
                                         folder_id=folder_id)
        card_tasks = []
        for payload in payloads:
            try:
                task = queue.create_task(payload)
            except task_queue.DuplicateTaskError as exc:
                # 5 秒窗口内 prompt+params 完全相同的提交会被拒。
                # 一张卡片重复不该让整批失败 —— 单独记下来回给前端。
                rejected.append({"cardId": card["id"], "error": str(exc)})
                continue
            except task_queue.TaskError as exc:
                rejected.append({"cardId": card["id"], "error": str(exc)})
                continue

            created.append(task)
            card_tasks.append(task)

        if card_tasks:
            # 重新生成 → **旧结果保留**。
            #
            # 以前这里先把旧结果清空再记新的，卡片上的图列表顿时
            # 变成空的 —— 右上角的历史按钮就掉成「0 张」，用户刚出
            # 的图也找不到了。旧图并不会跟新图混：新任务各占一个
            # 更大的 slot（``record_card_result`` 自己取 MAX+1），
            # 预览区在生成中显示进度卡、完成后取最新的一张。
            for task in card_tasks:
                # 每个任务都记进结果子表 —— 一张卡出多张时，图各有各的
                # 位置，失败的那张也不会拖累成功的那张。
                #
                # ``slot`` 不传：它接着现有结果往下排，不会和旧结果
                # 抢同一个序号（``(card_id, slot)`` 上有唯一索引）。
                batch_canvas.record_card_result(
                    _db, card["id"], task.get("id") or "", None,
                    batch_canvas.STATUS_GENERATING)
            # 卡片的主结果字段 = 第一个任务 —— 只认单值的旧调用点
            # （历史列表的计数、悬停预览）靠它。
            #
            # ``resultImageId`` 不传：新图出来之前，上一张主结果还得
            # 留着当预览兜底。
            batch_canvas.update_card(_db, card["id"],
                                     taskId=card_tasks[0].get("id") or "",
                                     status=batch_canvas.STATUS_GENERATING)

    return {"ok": True, "batchId": batch_id, "tasks": created,
            "count": len(created), "rejected": rejected,
            # 这一批一共要出多少张图 —— 前端在提交前用它做规模预览。
            "cardCount": len(cards), "totalTasks": total_tasks}


def _requested_card_ids(body):
    """从请求体里读出「只处理这几张卡」。

    ``None`` 表示「不限定」—— 走全部卡片那条路（保持原语义）。
    空列表表示「一张都不处理」—— 调用方自己决定怎么处理。
    """
    if not isinstance(body, dict):
        return None
    raw = body.get("cardIds")
    if raw is None:
        raw = body.get("card_ids")
    if not isinstance(raw, list):
        return None
    return [str(item) for item in raw]


@app.post("/api/batch/canvases/{canvas_id}/cards/batch")
def batch_canvas_batch_ops(canvas_id: str, body: dict):
    """对画布上的**一组**卡片做同一个动作。

    请求体：
      action   ``"generate"`` | ``"delete"`` | ``"applyGlobal"``
               | ``"resetGlobal"``
      cardIds  要处理的卡片 id 列表（不能为空）
      mode     全局提示词的拼法 —— ``"append"``（默认）/
               ``"prepend"``。``applyGlobal`` / ``"resetGlobal"``
               用得上。

    ``applyGlobal`` **复用** ``apply_global_prompt`` 的既有规则 ——
    幂等替换、跳过「已独立微调」的卡 —— 不另写一套。批量操作
    和单卡操作的结果必须一模一样，否则用户会发现「批量套用之后
    的样子跟一张张套不一样」。
    """
    payload = body or {}
    action = str(payload.get("action") or "").strip()
    card_ids = _requested_card_ids(payload) or []
    if not card_ids:
        raise HTTPException(status_code=400, detail="cardIds 不能为空")

    canvas = batch_canvas.get_canvas(_db, canvas_id)
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")

    mode = str(payload.get("mode") or "append").strip().lower()
    if mode not in ("append", "prepend"):
        mode = "append"

    if action == "generate":
        # 走同一条提交路径 —— 单卡和批量生成的 payload 组装必须一致。
        #
        # ``folderId`` 只在调用方**明确给了**的时候才往里传 ——
        # 「没给」和「明确给 null」是两件事（前者用画布记着的项目，
        # 后者表示不指定项目），不能一律塞成 None。
        generate_body = {"cardIds": card_ids}
        if isinstance(payload, dict) and "folderId" in payload:
            generate_body["folderId"] = payload.get("folderId")
        return batch_canvas_generate(canvas_id, generate_body)

    if action == "delete":
        # 只删属于这张画布的卡 —— 越界 id 跳过，绝不跨画布删卡。
        owned_ids = {c["id"] for c in (canvas.get("cards") or [])}
        deleted = []
        skipped = []
        for card_id in card_ids:
            if card_id not in owned_ids:
                skipped.append(card_id)
                continue
            if batch_canvas.delete_card(_db, card_id):
                deleted.append(card_id)
        return {"ok": True, "action": action, "deleted": deleted,
                "skipped": skipped,
                "count": len(deleted),
                "cards": batch_canvas.list_cards(_db, canvas_id)}

    if action == "applyGlobal":
        canvas, changed = batch_canvas.apply_global_prompt(
            _db, canvas_id, mode=mode, card_ids=card_ids)
        if not canvas:
            raise HTTPException(status_code=404, detail="画布不存在")
        return {"ok": True, "action": action, "changed": changed,
                "canvas": canvas,
                "dirty": batch_canvas.global_prompt_is_dirty(canvas)}

    if action == "resetGlobal":
        # 「拉回跟随全局」—— 先摘掉独立微调标记，再套用全局。
        # 只动属于这张画布的卡 —— 越界 id 跳过，绝不跨画布改标记。
        owned_ids = {c["id"] for c in (canvas.get("cards") or [])}
        for card_id in card_ids:
            if card_id in owned_ids:
                batch_canvas.set_card_detached(_db, card_id, False)
        canvas, changed = batch_canvas.apply_global_prompt(
            _db, canvas_id, mode=mode, card_ids=card_ids,
            include_detached=True)
        if not canvas:
            raise HTTPException(status_code=404, detail="画布不存在")
        return {"ok": True, "action": action, "changed": changed,
                "canvas": canvas,
                "dirty": batch_canvas.global_prompt_is_dirty(canvas)}

    raise HTTPException(
        status_code=400,
        detail="action 只能是 generate / delete / applyGlobal / resetGlobal")


@app.post("/api/batch/cards/{card_id}/generate")
def batch_card_generate(card_id: str, body: dict = None):
    """只生成这一张卡片。

    单卡也带 batchId —— 队列里它是一个只有一张的批次，
    用户在队列面板里能一眼看出「这张是画布第 N 张」。

    **和批量路径走同一段展开代码**（``_expand_card_payloads``）——
    顶部选的「每卡出几张」在单卡上一样生效。这是这次修复的核心：
    以前单卡和批量的 count 行为不一样（第一张卡生效、其余卡失效）。
    """
    card = batch_canvas.get_card(_db, card_id)
    if not card:
        raise HTTPException(status_code=404, detail="卡片不存在")
    canvas = batch_canvas.get_canvas(_db, card["canvasId"])
    if not canvas:
        raise HTTPException(status_code=404, detail="画布不存在")

    folder_id = _requested_folder_id(body)
    if folder_id is not _UNSET and folder_id is not None \
            and not _db.folder_exists(folder_id):
        raise HTTPException(status_code=400, detail="项目不存在")

    queue = _get_task_queue()
    batch_id = _canvas_batch_id(card["canvasId"])

    # 单卡的那一批**就是这一张卡的那些输出** —— 队列里显示
    # 「批量 1/4 … 4/4」，用户一眼看出这张卡出了几张。
    #
    # （批量生成时序号是跨卡连续的 —— 那是另一条路径。）
    counts = [_card_output_count(card, canvas)]

    payloads = _expand_card_payloads(card, canvas, batch_id, 0, counts,
                                     folder_id=folder_id)
    created = []
    rejected = []
    for payload in payloads:
        try:
            task = queue.create_task(payload)
        except task_queue.DuplicateTaskError as exc:
            rejected.append({"cardId": card_id, "error": str(exc)})
            continue
        except task_queue.TaskError as exc:
            rejected.append({"cardId": card_id, "error": str(exc)})
            continue
        created.append(task)

    if not created:
        error = (rejected[0].get("error") if rejected else "提交失败")
        status_code = 409 if rejected else 400
        return JSONResponse({"ok": False, "error": error,
                             "rejected": rejected}, status_code=status_code)

    # 重新生成 → 旧结果保留（跟批量路径一致）。
    #
    # 清空旧结果会让历史按钮掉成「0 张」，也会把用户刚出的图弄丢。
    # 新任务接着现有 slot 往下排，``resultImageId`` 也不动。
    for task in created:
        batch_canvas.record_card_result(
            _db, card_id, task.get("id") or "", None,
            batch_canvas.STATUS_GENERATING)

    # 卡片的主结果字段 = 第一个任务 —— 只认单值的旧调用点靠它。
    batch_canvas.update_card(_db, card_id,
                             taskId=created[0].get("id") or "",
                             status=batch_canvas.STATUS_GENERATING)
    return {"ok": True, "task": created[0], "tasks": created,
            "count": len(created), "rejected": rejected,
            "card": batch_canvas.get_card(_db, card_id)}


@app.post("/api/batch/cards/{card_id}/results")
def batch_card_report_result(card_id: str, body: dict):
    """上报一个任务的结果 —— 一张卡出多张时，**逐个**上报。

    为什么要有这个端点：以前前端把结果直接 PATCH 到卡片上
    （``PATCH /api/batch/cards/{id}`` 带 ``resultImageId``），那是
    **单值**的 —— 一张卡只装得下一张图。

    现在一张卡可以挂 N 张（``count`` > 1），前端得逐个报：哪个任务
    出了哪张图。前端每秒跑一次，同一个任务会被报很多次，所以这个
    端点按 ``taskId`` **幂等**。

    请求体：
      taskId    哪个队列任务（必填）
      imageId   出来了的图（还在跑就没有）
      status    这个结果自己的状态：``generating`` / ``completed`` /
                ``failed``

    卡片的状态由**所有结果**聚合出来 —— 任一还在跑就是「生成中」；
    全部完成是「已出图」；出了 3 张一共 4 张是「已出图 3/4」。
    """
    payload = body or {}
    card = batch_canvas.get_card(_db, card_id)
    if not card:
        raise HTTPException(status_code=404, detail="卡片不存在")

    task_id = str(payload.get("taskId") or "").strip()
    if not task_id:
        raise HTTPException(status_code=400, detail="taskId 不能为空")

    raw_status = str(payload.get("status") or "").strip().lower()
    status = raw_status or batch_canvas.STATUS_GENERATING
    if status not in (batch_canvas.STATUS_READY,
                      batch_canvas.STATUS_GENERATING,
                      batch_canvas.STATUS_COMPLETED,
                      batch_canvas.STATUS_FAILED):
        status = batch_canvas.STATUS_GENERATING

    image_id = payload.get("imageId")
    try:
        image_id = int(image_id) if image_id is not None else None
    except (TypeError, ValueError):
        image_id = None

    slot = payload.get("slot")
    try:
        slot = int(slot) if slot is not None else None
    except (TypeError, ValueError):
        slot = None

    batch_canvas.record_card_result(_db, card_id, task_id, image_id, status,
                                    slot=slot,
                                    error=str(payload.get("error") or ""))

    # 卡片的主结果字段 = **第一个完成的**结果 —— 只认单值的旧调用点
    # （历史列表的计数、悬停预览）靠它。
    fresh = batch_canvas.get_card(_db, card_id)
    if fresh:
        images = fresh.get("resultImageIds") or []
        update = {"status": fresh.get("status") or status}
        if images:
            update["resultImageId"] = images[0]
        elif image_id:
            update["resultImageId"] = image_id
        batch_canvas.update_card(_db, card_id, **update)

    return {"ok": True, "card": batch_canvas.get_card(_db, card_id)}


@app.post("/api/batch/canvases/{canvas_id}/results")
def batch_canvas_report_results(canvas_id: str, body: dict):
    """一次上报**多张卡**的结果 —— 前端每秒跑一次的进度同步走这条。

    为什么要有这个端点
    ------------------

    以前前端对**每一个**变化了的任务发一个 POST
    （``POST /api/batch/cards/{id}/results``）。一次同步里：

        40 张卡 × 每卡 2 个任务 = **80 个并发写请求**

    这不是「慢一点」的问题 —— 80 个并发写请求会互相抢 SQLite 的写
    锁（SQLite 同一时刻只允许一个写事务），于是它们排成一队一个个
    来。浏览器还会给同一个域名**限流**（HTTP/1.1 下 6 个并发），
    于是那 80 个请求变成好几轮往返。

    聚合之后是**一个**请求 —— 一次写事务，一轮往返。

    请求体::

        {
          "results": [
            {"cardId": "card-xxx", "taskId": "task-yyy",
             "imageId": 42, "status": "completed"},
            ...
          ]
        }

    返回 ``{"ok": true, "cards": [...]}`` —— 那些**真的变了**的卡。

    幂等：跟单张的端点一样，按 ``taskId`` 幂等 —— 同一个任务报几次
    都只留一行。前端每秒报一次，这一条必须成立。
    """
    payload = body or {}
    if not batch_canvas.get_canvas(_db, canvas_id):
        raise HTTPException(status_code=404, detail="画布不存在")
    entries = payload.get("results")
    if not isinstance(entries, list):
        entries = []
    if not entries:
        return {"ok": True, "cards": []}

    # 这张画布的卡片 —— 只接受**属于它**的卡片。
    #
    # 为什么要在后端校验：前端会把它看到的卡片 id 都发上来，而那张
    # 表可能已经被别的标签页改过了。认一张不属于自己的卡，等于把
    # 结果写到别人的画布上。
    owned = {card["id"] for card in batch_canvas.list_cards(_db, canvas_id)}

    changed_cards = []
    touched = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        card_id = str(entry.get("cardId") or "").strip()
        task_id = str(entry.get("taskId") or "").strip()
        if not card_id or not task_id:
            continue
        if card_id not in owned:
            continue

        image_id = entry.get("imageId")
        try:
            image_id = int(image_id) if image_id is not None else None
        except (TypeError, ValueError):
            image_id = None

        raw_status = str(entry.get("status") or "").strip().lower()
        status = raw_status or batch_canvas.STATUS_GENERATING
        if status not in (batch_canvas.STATUS_READY,
                          batch_canvas.STATUS_GENERATING,
                          batch_canvas.STATUS_COMPLETED,
                          batch_canvas.STATUS_FAILED):
            status = batch_canvas.STATUS_GENERATING

        slot = entry.get("slot")
        try:
            slot = int(slot) if slot is not None else None
        except (TypeError, ValueError):
            slot = None

        batch_canvas.record_card_result(_db, card_id, task_id, image_id,
                                        status, slot=slot,
                                        error=str(entry.get("error") or ""))
        if card_id not in touched:
            touched.append(card_id)

    # 卡片的主结果字段 = **第一个完成的**结果 —— 只认单值的旧调用点
    # （历史列表的计数、悬停预览）靠它。
    #
    # 只更新**真的报了结果**的卡 —— 其余的卡不用重查。
    for card_id in touched:
        fresh = batch_canvas.get_card(_db, card_id)
        if not fresh:
            continue
        images = fresh.get("resultImageIds") or []
        update = {"status": fresh.get("status") or batch_canvas.STATUS_GENERATING}
        if images:
            update["resultImageId"] = images[0]
        batch_canvas.update_card(_db, card_id, **update)
        changed_cards.append(batch_canvas.get_card(_db, card_id))

    return {"ok": True, "cards": changed_cards}


# ═══════════════════════════════════════════════════════════════# Gallery HTML
# ═══════════════════════════════════════════════════════════════
TEMPLATE_DIR = Path(__file__).with_name("templates")
STATIC_DIR = Path(__file__).with_name("static")
app.mount("/static", StaticFiles(directory=str(STATIC_DIR)), name="static")

# The chat drawer shares the gallery's database and library path. Both are
# globals assigned in ``main()``, so we hand the chat package a *closure*
# that resolves them on every call — otherwise the routes would capture a
# stale ``None``.
chat.configure(lambda: _db, lambda: _lib_path)
chat.register_chat_routes(app)


def _recover_interrupted_chat_turns():
    """启动时收敛「卡在生成中」的对话轮次。

    移植自 99AI ``chat-turn-persistence.service.ts:296`` 的
    ``recoverOrphanedTurns``。

    服务重启后，之前正在生成的助手消息会永远停在「生成中」——
    前端一直转圈，用户只能刷新整个页面。启动时把它们统一标成
    失败/中断，并写清原因。
    """
    try:
        # ``_db`` 本身就是数据库实例（``main()`` 里 ``_db = ImageDB(...)``），
        # ``recover_orphaned_turns`` 要的也是实例本身。之前这里写成 ``_db()``，
        # 会抛 ``'ImageDB' object is not callable``，恢复功能形同虚设。
        result = chat.store.recover_orphaned_turns(_db)
        if result.get("messages") or result.get("turns"):
            print(f"   已收敛中断的对话轮次："
                  f"messages={result.get('messages')} turns={result.get('turns')}")
    except Exception as exc:  # pragma: no cover - 恢复失败不该挡住启动
        print(f"   ⚠ 收敛中断的对话轮次失败：{exc}")

# The skill manager shares the gallery's database and library path too --
# a skill lives in ``<lib>/skills/<name>/`` and its metadata lives in the
# same ``library.db``.
skills.configure(lambda: _db, lambda: _lib_path)
skills.register_skill_routes(app)

# The prompt library shares the gallery's database — 「历史提示词」and
# 「我的收藏」are part of the library, not of the browser. The prompts
# live in the same ``library.db`` as the pictures and the chat history,
# so they survive a browser wipe and follow the library to another
# machine.
prompts.configure(lambda: _db, lambda: _db_lock)
prompts.register_prompt_routes(app)

# The style library shares the same library.db — StyleKits reference
# gallery pictures by id, exactly like prompt schemes do.
styles_lib.configure(lambda: _db, lambda: _db_lock)
styles_lib.register_style_routes(app)


def _init_for_reload_worker():
    """在 uvicorn 的 reload 子进程里初始化数据库。

    ``--reload`` 时 uvicorn 起一个子进程，只 ``import magpie.gallery`` ——
    ``main()`` 不会跑，所以 ``_db`` / ``_lib_path`` 停在 None。图库路由
    和技能路由全都靠这两个全局变量，不初始化的话，子进程里的每个请求
    都会拿到一个空库（或者直接 503）。

    库路径由父进程通过 ``MAGPIE_LIB_DIR`` 传进来 —— 环境变量会跟着子
    进程一起继承。

    没有这个环境变量就什么都不做：那说明这是普通的导入（比如跑测试），
    不该在这里偷偷开一个数据库连接。
    """
    global _db, _lib_path
    lib_path = os.environ.get("MAGPIE_LIB_DIR")
    if not lib_path:
        return
    lib_path = os.path.expanduser(lib_path)
    try:
        os.makedirs(lib_path, exist_ok=True)
        _db = ImageDB(os.path.join(lib_path, "library.db"))
        _lib_path = lib_path
        # 注入数据库句柄，让代理探测结果能自动落库。
        try:
            image_http.set_db(_db)
        except Exception:
            pass
        try:
            skills.seed_builtin_skills(lib_path)
        except Exception:
            pass
        _get_task_queue()
        print(f"🔁 reload worker: library {lib_path}")
    except Exception as exc:  # pragma: no cover - 起不来就报出来
        print(f"   ⚠ reload worker 初始化失败：{exc}")


# 只有在「被 uvicorn 当作 import string 载入」时才初始化。直接
# ``import magpie.gallery``（跑测试、跑脚本）不会触发 —— 那种情况下
# 库路径得由调用方自己设。
if os.environ.get("MAGPIE_RELOAD_WORKER") == "1":
    _init_for_reload_worker()


def _read_template(name: str) -> str:
    return (TEMPLATE_DIR / name).read_text(encoding="utf-8")


def _asset_version() -> str:
    # Every asset contributes, so a change to ANY one of them busts the cache
    # for all. `max()` alone was wrong here: a big binary (opentu-logo.png)
    # whose mtime dwarfs the scripts kept the newest `max()` forever, so an
    # edit to api-config.js never changed `?v=` and browsers kept serving the
    # stale bundle. Hashing the full set makes the stamp change on every edit.
    #
    # The list is derived from gallery.html's `/static/...?v={{ASSET_VERSION}}`
    # references instead of being maintained by hand. Previously a hand-written
    # list repeatedly drifted (aurora-orb.js, chat-picker.js, blur-tool.js,
    # gallery-picker.js ...): editing an omitted file left `?v=` unchanged and
    # browsers silently served the stale copy. Deriving the set closes that
    # whole class of bug; unversioned files referenced by HTML (if any) are
    # included too so they still get a stamp when they change.
    html = _read_template("gallery.html")
    names = set(re.findall(r'/static/([A-Za-z0-9._/-]+)', html))
    # Keep a few assets that are loaded indirectly (CSS @import, dynamic URLs)
    # in the hash as well.
    names.update((
        "404.svg",
        "aurora-orb.js",
        "chat-picker.js",
        "gallery-picker.js",
        "blur-tool.js",
    ))
    parts = []
    for name in sorted(names):
        path = STATIC_DIR / name
        if path.is_file():
            parts.append(f"{name}:{path.stat().st_mtime_ns}")
    digest = hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()[:16]
    return digest


@app.get("/", response_class=HTMLResponse)
def gallery():
    html = _read_template("gallery.html").replace("{{ASSET_VERSION}}", _asset_version()).replace("{{APP_VERSION}}", __version__)
    return HTMLResponse(
        content=html,
        headers={"X-Asset-Signature": MAGPIE_SIGNATURE_HEADER},
    )


# ═══════════════════════════════════════════════════════════════# Main
# ═══════════════════════════════════════════════════════════════
_last_import_ts = 0  # epoch timestamp of last import, for frontend polling

def main():
    global _db, _lib_path, _last_import_ts
    import time as _time
    _last_import_ts = _time.time()

    parser = argparse.ArgumentParser(description="Magpie Gallery Server")
    parser.add_argument("--lib", default=default_library_dir())
    parser.add_argument("--port", type=int, default=8899)
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--watch", default=None, help="Watch folder for new images (auto-import)")
    parser.add_argument(
        "--reload", action="store_true",
        help="开发模式：改了 Python 代码自动重启服务。"
             "只用于本地开发 —— 它会多开一个子进程。")
    args = parser.parse_args()

    lib_path = os.path.expanduser(args.lib)
    db_path = os.path.join(lib_path, "library.db")
    
    # Auto-initialize library if it doesn't exist
    if not os.path.exists(lib_path):
        os.makedirs(lib_path, exist_ok=True)

    _db = ImageDB(db_path)
    _lib_path = lib_path

    # 把上次测出来的代理线路读回来。
    #
    # 探测结果是按 origin 缓存的（30 分钟 TTL），存进 meta 表就是为了
    # 服务重启后不必重新探测一遍 —— 每次启动都重新测一遍会让第一个
    # 请求平白多花几秒。
    #
    # 句柄注入进去之后，之后每次新探测出的结果也会自动落库。
    try:
        image_http.set_db(_db)
    except Exception as exc:  # pragma: no cover - 读不到不该挡住启动
        print(f"   ⚠ 代理探测缓存载入失败：{exc}")

    # 把随包发布的内置技能装进技能库。
    #
    # 批量画布那条链路靠它们：助手面板上的「✨ 批量生词」快捷胶囊
    # 按名字找 ``batch-fission`` / ``batch-light``。名字对不上，后端
    # 会把技能名静默丢掉 —— 胶囊就退化成一次普通对话。
    try:
        seeded = skills.seed_builtin_skills(lib_path)
        if seeded:
            print("   已装入内置技能：" + "、".join(seeded))
    except Exception as exc:  # pragma: no cover - 装不上不该挡住启动
        print(f"   ⚠ 内置技能装入失败：{exc}")

    # 把任务行里残留的内联图片从库里挤出去。
    #
    # 旧版本把上游返回的整份 base64 图片写进了 tasks.result_json，
    # 几百张图就把 library.db 撑到了 500 多 MB，/api/tasks 于是要吐出
    # 半 GB 的 JSON，浏览器解析时内存爆掉 —— 页面变灰，还报
    # 「DevTools was disconnected from the page」。
    #
    # 库在打开时已经重写了这些行（见 ImageDB._shrink_task_results），
    # 但 SQLite 只是把空间标记为可复用，文件本身不会变小 —— 需要
    # VACUUM 才会真正还给磁盘。
    try:
        before = os.path.getsize(db_path)
        if _db.compact_task_results():
            after = os.path.getsize(db_path)
            if after < before:
                print(f"   已回收图库空间：{before // 1048576} MB → {after // 1048576} MB")
    except Exception as exc:  # pragma: no cover - 回收失败不该挡住启动
        print(f"   ⚠ 回收图库空间失败：{exc}")

    # Repair libraries created before layer groups were stored on the
    # image row: copy every task-held group onto its member pictures so
    # lightbox lists appear and foreground layers leave the gallery grid.
    try:
        _db.backfill_all_layer_groups()
    except Exception as exc:  # pragma: no cover - repair must not block startup
        print(f"   ⚠ 图层组回填失败：{exc}")

    # Initialise the AI task queue (OpenTu task-queue-service parity).
    _get_task_queue()

    # 收敛重启前中断的对话轮次 —— 否则那些气泡会永远停在「生成中」。
    _recover_interrupted_chat_turns()

    # Start watchdog if --watch is set
    if args.watch:
        watch_dir = os.path.expanduser(args.watch)
        if not os.path.isdir(watch_dir):
            print(f"Error: Watch folder not found: {watch_dir}")
            sys.exit(1)
        _start_watchdog(watch_dir, _db)
        print(f"   Watching: {watch_dir}")

    print(f"🐦 Magpie Gallery: http://{args.host}:{args.port}")
    print(f"   Library: {lib_path} ({_db.conn.execute('SELECT COUNT(*) FROM images').fetchone()[0]} images)")
    print(f"   Pixso bridge token: {pixso_bridge.bridge_token(lib_path)}")

    if args.reload:
        # 开发模式。
        #
        # ``uvicorn.run(app, ...)`` 传的是 app 对象，uvicorn 没法监控文件
        # 变化 —— reload 只在传 import string 时可用。所以这里传
        # ``"magpie.gallery:app"``，让 uvicorn 起一个子进程去 import
        # 这个模块。
        #
        # 但子进程只 ``import magpie.gallery``，**不会**跑 ``main()`` ——
        # 于是 ``_db`` 和 ``_lib_path`` 会是 None，技能路由和图库路由
        # 全都拿到一个空数据库。库路径得用环境变量传过去，然后在模块
        # 导入时初始化。
        os.environ["MAGPIE_LIB_DIR"] = lib_path
        os.environ["MAGPIE_RELOAD_WORKER"] = "1"
        uvicorn.run(
            "magpie.gallery:app", host=args.host, port=args.port,
            log_level="info", reload=True,
            # 只盯 magpie 包，别盯整个项目 —— 数据目录、日志和 .venv
            # 都在项目里，盯着它们会让服务无休止地重启。
            reload_dirs=[str(Path(__file__).parent)],
            reload_excludes=["*.pyc", "__pycache__/*"],
            # SSE 连接（``/api/tasks/stream``、对话的 stream）不会自己断，
            # uvicorn 的优雅关闭会一直等它们 —— 于是「改一行代码」就变成
            # 「服务卡住不重启，浏览器一直转圈」。给它一个上限：等 3 秒
            # 还不断就强制砍掉。
            timeout_graceful_shutdown=3,
        )
        return

    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


def _start_watchdog(watch_dir, db):
    """Start watchdog to auto-import new images dropped into watch_dir."""
    from watchdog.observers import Observer
    from watchdog.events import FileSystemEventHandler

    IMAGE_EXTS = {'.png', '.jpg', '.jpeg', '.gif', '.bmp', '.webp', '.tiff', '.svg', '.ico', '.heic', '.heif'}

    class ImportHandler(FileSystemEventHandler):
        def on_created(self, event):
            global _last_import_ts
            if event.is_directory:
                return
            ext = os.path.splitext(event.src_path)[1].lower()
            if ext not in IMAGE_EXTS:
                return
            # Small delay to let file finish writing
            import time
            time.sleep(0.5)
            try:
                imported, skipped = db.import_directory(os.path.dirname(event.src_path), recursive=False, mode="managed")
                if imported > 0:
                    _last_import_ts = time.time()
                    print(f"   📥 Auto-imported: {os.path.basename(event.src_path)}")
            except Exception as e:
                print(f"   ⚠️ Import error: {e}")

    observer = Observer()
    observer.schedule(ImportHandler(), watch_dir, recursive=True)
    observer.daemon = True
    observer.start()


@app.get("/api/last-import")
def last_import():
    """The state of the library — the frontend polls this to detect changes.

    ``ts`` is the timestamp of the most recent picture in the library and
    ``total`` is the number of pictures. Both are read from the database
    rather than from a counter that every import path has to remember to
    bump: the task queue, the MCP tools and the folder watchdog all write
    to the library, and a counter that one of them forgets would leave the
    sidebar showing a picture that is no longer the cover.

    The frontend compares both values — the timestamp catches a picture
    that replaced another one, the count catches a picture that was added
    to a folder that already had pictures.
    """
    row = _db.conn.execute(
        "SELECT COUNT(*), MAX(imported_at) FROM images"
    ).fetchone()
    total = row[0] if row else 0
    latest = row[1] if row and row[1] else None
    # The timestamp is only comparable when it is a number, so the newest
    # row's id is used as the signal instead. It grows with every insert,
    # so it changes whenever a picture is added — and it also changes
    # when a picture is removed, which the count alone would not catch
    # if another picture took its place.
    newest_id = _db.conn.execute(
        "SELECT COALESCE(MAX(id), 0) FROM images"
    ).fetchone()[0]
    return {
        "ts": _last_import_ts,
        "latest": latest,
        "max_id": newest_id,
        "total": total,
    }


if __name__ == "__main__":
    main()
