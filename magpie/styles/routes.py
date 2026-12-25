"""风格库 HTTP 路由，挂在图库服务上，与 prompts/routes 同构。"""
from __future__ import annotations

import os
import shutil
import tempfile
import uuid

from fastapi import HTTPException, Request

try:
    from . import store
except ImportError:  # pragma: no cover
    from styles import store  # type: ignore

_DB_GETTER = None
_IMPORT_LOCK_GETTER = None
MAX_ASSET_UPLOAD_BYTES = 20 * 1024 * 1024


def configure(get_db, get_import_lock=None):
    global _DB_GETTER, _IMPORT_LOCK_GETTER
    _DB_GETTER = get_db
    if get_import_lock is not None:
        _IMPORT_LOCK_GETTER = get_import_lock


def _db():
    if _DB_GETTER is None:
        raise HTTPException(status_code=503, detail="数据库尚未初始化")
    return _DB_GETTER()


async def _save_uploaded_files(form):
    tmpdir = tempfile.mkdtemp(prefix="magpie-style-")
    paths = []
    total = 0
    try:
        for field_name, field in form.multi_items():
            if not hasattr(field, "filename") or not field.filename:
                continue
            ext = os.path.splitext(os.path.basename(field.filename))[1].lower()
            if ext not in (".png", ".jpg", ".jpeg", ".webp", ".gif"):
                ext = ".png"
            tmp_path = os.path.join(tmpdir, "ref-%s%s" % (uuid.uuid4().hex[:8], ext))
            with open(tmp_path, "wb") as tmp:
                while True:
                    chunk = await field.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_ASSET_UPLOAD_BYTES:
                        raise HTTPException(status_code=400, detail="上传的图片太大了（上限 20MB）")
                    tmp.write(chunk)
            paths.append((field_name, tmp_path))
    except Exception:
        shutil.rmtree(tmpdir, ignore_errors=True)
        raise
    if not paths:
        shutil.rmtree(tmpdir, ignore_errors=True)
    return paths


def _import_one(path):
    db = _db()
    lock = _IMPORT_LOCK_GETTER() if _IMPORT_LOCK_GETTER else None
    try:
        if lock:
            with lock:
                return db.import_image(path, folder_id=None, mode="managed")
        return db.import_image(path, folder_id=None, mode="managed")
    except Exception:
        return None


def register_style_routes(app):
    @app.get("/api/styles")
    def list_styles(favorite: int | None = None, category: str | None = None,
                    archived: int | None = None, limit: int = 200):
        fav = None if favorite is None else bool(favorite)
        arch = None if archived is None else bool(archived)
        return {"ok": True, "styles": store.list_styles(_db(), fav, category, arch, limit)}

    @app.post("/api/styles")
    def add_style(body: dict = None):
        try:
            record = store.add_style(_db(), body or {})
        except store.StyleNameError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except Exception as e:  # 让前端能看到具体失败原因，而不是无详情的 500
            raise HTTPException(status_code=500, detail="保存风格失败：%s" % e)
        return {"ok": True, "style": record}

    @app.patch("/api/styles/{style_id}")
    def update_style(style_id: str, body: dict = None):
        try:
            record = store.update_style(_db(), style_id, body or {})
        except store.StyleNameError as e:
            raise HTTPException(status_code=400, detail=str(e))
        except Exception as e:
            raise HTTPException(status_code=500, detail="保存风格失败：%s" % e)
        if not record:
            raise HTTPException(status_code=404, detail="风格不存在")
        return {"ok": True, "style": record}

    @app.get("/api/styles/export")
    def export_styles():
        records = []
        for s in store.list_styles(_db(), None, None, None, 1000):
            records.append({
                "name": s.get("name") or "",
                "slug": s.get("slug") or "",
                "category": s.get("category") or "",
                "version": s.get("version") or "v1.0",
                "description": s.get("description") or "",
                "instruction": s.get("instruction") or "",
                "guidelines": s.get("guidelines") or {},
                "colors": s.get("colors") or [],
                "avoidRules": s.get("avoidRules") or "",
                "references": [
                    {"imageId": r.get("imageId"), "subjectType": r.get("subjectType") or "style_reference"}
                    for r in (s.get("references") or []) if isinstance(r, dict) and r.get("imageId") not in (None, "")
                ],
                "favorite": bool(s.get("favorite")),
                "pinned": bool(s.get("pinned")),
                "archived": bool(s.get("archived")),
            })
        return {"ok": True, "magpie": "styles", "version": 1, "styles": records}

    @app.post("/api/styles/import")
    def import_styles(body: dict = None):
        payload = body or {}
        records = payload.get("styles") or payload.get("items") or []
        if isinstance(payload, list):
            records = payload
        db = _db()
        imported = 0
        skipped = []
        for rec in records or []:
            if not isinstance(rec, dict):
                continue
            name = str(rec.get("name") or "").strip()
            if not name:
                continue
            # 参考图最多 5 张，且 imageId 必须在本机图库存在，不存在的直接过滤（计划约定）。
            refs = []
            for r in (rec.get("references") or [])[:5]:
                if not isinstance(r, dict):
                    continue
                try:
                    iid = int(r.get("imageId", r.get("id")))
                except (TypeError, ValueError):
                    continue
                if db.conn.execute("SELECT id FROM images WHERE id=?", (iid,)).fetchone():
                    refs.append({"imageId": iid, "subjectType": str(r.get("subjectType") or "style_reference")})
            body_rec = dict(rec)
            body_rec["references"] = refs
            try:
                store.add_style(db, body_rec)
                imported += 1
            except store.StyleNameError:
                skipped.append(name)
            except Exception:
                skipped.append(name)
        return {"ok": True, "imported": imported, "skipped": skipped}

    @app.post("/api/styles/assets")
    async def upload_assets(request: Request):
        try:
            form = await request.form()
        except Exception:
            return {"error": "No files"}
        paths = await _save_uploaded_files(form)
        if not paths:
            return {"error": "No supported image files"}
        # paths 里存的是临时文件路径，必须取其所在目录再整目录清理；
        # 若直接对单个文件路径调用 rmtree 会抛 NotADirectoryError，导致带图保存必失败。
        tmpdir = os.path.dirname(paths[0][1]) or paths[0][1]
        try:
            db = _db()
            assets = []
            for field, path in paths:
                image_id = _import_one(path)
                if not image_id:
                    continue
                row = db.conn.execute(
                    "SELECT id, filename, width, height FROM images WHERE id=?", (image_id,)).fetchone()
                if not row:
                    continue
                assets.append({
                    "slot": field, "field": field, "imageId": row[0],
                    "filename": row[1], "width": row[2], "height": row[3],
                    "url": "/api/thumb/%s?w=400" % row[0],
                })
            return {"ok": True, "assets": assets}
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    @app.post("/api/styles/{style_id}/favorite")
    def set_favorite(style_id: str, body: dict = None):
        record = store.set_favorite(_db(), style_id, bool((body or {}).get("favorite")))
        if not record:
            raise HTTPException(status_code=404, detail="风格不存在")
        return {"ok": True, "style": record}

    @app.post("/api/styles/{style_id}/pin")
    def set_pin(style_id: str, body: dict = None):
        record = store.set_pinned(_db(), style_id, bool((body or {}).get("pinned")))
        if not record:
            raise HTTPException(status_code=404, detail="风格不存在")
        return {"ok": True, "style": record}

    @app.post("/api/styles/{style_id}/archive")
    def set_archive(style_id: str, body: dict = None):
        record = store.set_archived(_db(), style_id, bool((body or {}).get("archived", True)))
        if not record:
            raise HTTPException(status_code=404, detail="风格不存在")
        return {"ok": True, "style": record}

    @app.delete("/api/styles/{style_id}")
    def delete_style(style_id: str):
        store.remove_style(_db(), style_id)
        return {"ok": True}
