"""提示词管理的 HTTP 路由。

挂在图库服务（``magpie.gallery``）上，和图库共用同一个 ``ImageDB``
与同一个端口。

端点一览：

* ``GET    /api/prompts``                提示词清单（``?favorite=1`` 只取收藏）
* ``GET    /api/prompts/previews``       某条提示词生成的图片缩略图
* ``GET    /api/prompts/stream``         提示词变更的实时推送（SSE）
* ``POST   /api/prompts``                新增一条
* ``PATCH  /api/prompts/{id}``           改内容 / 改分类 / 改标题 / 换封面
* ``POST   /api/prompts/cover``          上传提示词方案的封面（落进图库）
* ``POST   /api/prompts/{id}/favorite``  收藏 / 取消收藏
* ``POST   /api/prompts/{id}/pin``       置顶 / 取消置顶
* ``DELETE /api/prompts/{id}``           删除
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import shutil
import tempfile
import uuid

from fastapi import HTTPException, Query, Request
from fastapi.responses import JSONResponse, StreamingResponse

from . import events, store

# 由 ``gallery.py`` 注入：一个返回当前 ``ImageDB`` 的可调用对象。
#
# 收的是**闭包**而不是值 —— ``gallery.py`` 里的 ``_db`` 是在 ``main()``
# 中赋值的全局变量，每次调用都取最新的，闭包才不会捕获一个 stale 的 None。
_DB_GETTER = None

# 由 ``gallery.py`` 注入：导入图片时用的锁。
#
# 封面走的是图库自己的导入路径（和 ``/api/upload-references`` 一样），
# 所以它也要排队 —— 两个线程同时写同一个 SQLite 连接会炸。
_IMPORT_LOCK_GETTER = None


def configure(get_db, get_import_lock=None):
    """注入图库的 db。"""
    global _DB_GETTER, _IMPORT_LOCK_GETTER
    _DB_GETTER = get_db
    if get_import_lock is not None:
        _IMPORT_LOCK_GETTER = get_import_lock


def _db():
    if _DB_GETTER is None:
        raise HTTPException(status_code=503, detail="数据库尚未初始化")
    return _DB_GETTER()


async def _save_uploaded_files(form):
    """把上传的文件写到临时目录。

    返回 ``[(字段名, 路径), …]`` 和临时目录路径（第一个元素的第二个
    值就是它）—— 调用方负责在结束时把临时目录删掉。

    The total size is capped: a cover is a picture, and a request that
    carries a 10GB file named ``cover.png`` used to be written to the
    disk in full before Pillow finally refused to open it.
    """
    tmpdir = tempfile.mkdtemp(prefix="magpie-cover-")
    paths = []
    total = 0
    try:
        for field_name, field in form.multi_items():
            if not hasattr(field, "filename") or not field.filename:
                continue
            original_name = os.path.basename(field.filename)
            ext = os.path.splitext(original_name)[1].lower()
            if ext not in (".png", ".jpg", ".jpeg", ".webp", ".gif"):
                ext = ".png"
            tmp_path = os.path.join(tmpdir, f"cover-{uuid.uuid4().hex[:8]}{ext}")
            with open(tmp_path, "wb") as tmp:
                while True:
                    chunk = await field.read(1024 * 1024)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > MAX_COVER_UPLOAD_BYTES:
                        raise HTTPException(
                            status_code=400,
                            detail="上传的图片太大了"
                            f"（上限 {MAX_COVER_UPLOAD_BYTES // (1024 * 1024)}MB）",
                        )
                    tmp.write(chunk)
            paths.append((field_name, tmp_path))
    except Exception:
        shutil.rmtree(tmpdir, ignore_errors=True)
        raise
    if not paths:
        shutil.rmtree(tmpdir, ignore_errors=True)
    return paths


#: 三个图片槽位的名字 —— 和前端一一对应。
_SLOTS = ("ref1", "ref2", "gen")

# The total size of the files of one cover upload.
MAX_COVER_UPLOAD_BYTES = 20 * 1024 * 1024


def _own_images(body):
    """读出「这张卡自己拥有」的图片 id 列表。

    没传就是 ``None`` —— 意思是「保持原样」。传了空数组就是
    「一张都不拥有」—— 卡片上的图全是引用来的。
    """
    if not isinstance(body, dict) or "ownImages" not in body:
        return None
    raw = body.get("ownImages")
    if raw is None:
        return []
    if not isinstance(raw, list):
        return []
    clean = []
    for value in raw:
        try:
            ident = int(value)
        except (TypeError, ValueError):
            continue
        if ident not in clean:
            clean.append(ident)
    return clean


def _pool_images(body):
    """读出指令四模块池图；没传是 None（保持原样），传了就归一化。

    非法 slotType / 非整数 id 直接丢弃，避免脏数据进库。
    """
    if not isinstance(body, dict) or "poolImages" not in body:
        return None
    return store._loads_pool_images(body.get("poolImages"))


def _slot_name(field_name):
    """上传字段的名字 → 槽位的名字。

    前端把每张图放在自己的字段里（``ref1`` / ``ref2`` / ``gen``），
    这里把名字原样带回去 —— 前端就不必靠顺序去猜哪张图是哪一张。
    """
    name = str(field_name or "")
    if name in _SLOTS:
        return name
    # 指令四模块池图：前端按 pool_<slotType>_<序号> 命名，名字原样带回对号入座。
    if re.fullmatch(r"pool_(fourView|person|mood|sellingPoint)_\d+", name):
        return name
    # ``file0`` / ``file1`` … 是老版本的写法，按顺序对回去。
    match = re.fullmatch(r"file(\d+)", name)
    if match:
        index = int(match.group(1))
        if 0 <= index < len(_SLOTS):
            return _SLOTS[index]
    return ""


def _import_one(path):
    """把一张图片导进图库，返回它的 id。

    导入走图库自己的锁 —— 两个线程同时写同一个 SQLite 连接会炸。
    """
    db = _db()
    lock = _IMPORT_LOCK_GETTER() if _IMPORT_LOCK_GETTER else None
    try:
        if lock:
            with lock:
                return db.import_image(path, folder_id=None, mode="managed")
        return db.import_image(path, folder_id=None, mode="managed")
    except Exception:
        return None


def db_row(db, image_id):
    """图库里那张图片的一行（id / 文件名 / 宽 / 高）。"""
    return db.conn.execute(
        "SELECT id, filename, width, height FROM images WHERE id=?", (image_id,)
    ).fetchone()


def register_prompt_routes(app):
    """把提示词相关的路由注册到 FastAPI 应用上。"""

    @app.get("/api/prompts")
    def list_prompts(favorite: int | None = None, category: str | None = None,
                     archived: int | None = None, limit: int = 200):
        """提示词清单。

        ``favorite=1`` 只取收藏，``favorite=0`` 只取未收藏，不传则全取。

        ``archived=1`` 只取已归档的，``archived=0`` 只取进行中的，
        不传则全取 —— 和项目文件夹的归档筛选是同一套语义。
        """
        flag = None if favorite is None else bool(favorite)
        arch = None if archived is None else bool(archived)
        return {"ok": True,
                "prompts": store.list_prompts(_db(), flag, category, limit, arch)}

    @app.get("/api/prompts/previews")
    def prompt_previews(prompt: str = Query(None), limit: int = Query(3, ge=1, le=12)):
        """某条提示词生成的图片。

        「我的提示词」面板里，鼠标停在一条提示词上时，右侧会浮出一张
        卡片：上面是提示词的全文，下面是这条提示词生成过的图片缩略图。

        缩略图走 ``/api/thumb/{id}``，所以这里只回图片的 id 和尺寸。
        """
        text = str(prompt or "").strip()
        if not text:
            return {"ok": True, "images": []}
        images = _db().find_images_by_prompt(text, limit)
        return {"ok": True, "images": images}

    @app.get("/api/prompts/stream")
    async def prompt_stream():
        """提示词变更的实时推送（Server-Sent Events）。

        提示词住在服务端的 ``library.db`` 里，写它的人不止浏览器 ——
        图库助手在服务端建的卡片、另一个浏览器窗口改的提示词，
        都落在同一个库里。

        以前浏览器只在**自己**写完的时候重画界面，所以服务端建的那张
        卡片要等页面刷新才看得见。这条流把「提示词变了」这件事直接
        推给所有连着的浏览器 —— 输入栏的「我的提示词」浮层当场重画，
        不用刷新，也不用等下一次轮询。

        帧的格式和 ``magpie/task_events.py`` 一样::

            event: prompts
            data: {"type": "prompts.changed", "payload": {...}}

        空闲时每 15 秒发一个注释帧，把连接焐热 —— 免得代理把它掐了。
        """
        loop = asyncio.get_running_loop()
        queue = asyncio.Queue()

        def _on_event(event):
            # 总线是从工作线程里调用的 —— 跳回事件循环再入队。
            try:
                loop.call_soon_threadsafe(queue.put_nowait, event)
            except RuntimeError:
                pass

        unsubscribe = events.bus().subscribe(_on_event)

        async def _generator():
            try:
                while True:
                    try:
                        event = await asyncio.wait_for(queue.get(), timeout=15.0)
                    except asyncio.TimeoutError:
                        # Keep-alive —— 把连接焐热。
                        yield ": keep-alive\n\n"
                        continue
                    payload = json.dumps(event, ensure_ascii=False, default=str)
                    yield "event: prompts\ndata: " + payload + "\n\n"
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

    @app.post("/api/prompts")
    def add_prompt(body: dict = None):
        """新增一条提示词。"""
        body = body or {}
        record = store.add_prompt(
            _db(),
            body.get("content") or "",
            body.get("category") or store.DEFAULT_CATEGORY,
            bool(body.get("favorite")),
            bool(body.get("pinned")),
            body.get("title") or "",
            body.get("coverImageId"),
            body.get("ref1ImageId"),
            body.get("ref2ImageId"),
            body.get("genImageId"),
            # 这张卡自己拥有的图片 —— 删卡片时只删这些。
            _own_images(body),
            # 工作区的「新建提示词」是显式新增；标题/文案撞车时也要建新卡。
            force_create=bool(body.get("createOnly")),
            pool_images=_pool_images(body),
        )
        if not record:
            raise HTTPException(status_code=400, detail="提示词内容不能为空")
        return {"ok": True, "prompt": record}

    @app.patch("/api/prompts/{prompt_id}")
    def update_prompt(prompt_id: str, body: dict = None):
        """改内容 / 改分类 / 改标题 / 改收藏 / 换封面 / 换图。

        字段没传就是「保持原样」；图片字段显式传 ``null`` 是「把这一格
        清空」—— 用户把一张图从卡片上拿掉时就是这个意思。
        """
        body = body or {}

        def field(name):
            """读一个字段：没传 → 保持原样，显式 null → 清空。"""
            if name not in body:
                return None
            value = body.get(name)
            return store.CLEAR if value is None else value

        pool = None
        if "poolImages" in body:
            pool = store.CLEAR if body.get("poolImages") is None else _pool_images(body)
        record = store.update_prompt(
            _db(), prompt_id,
            body.get("content"),
            body.get("category"),
            body.get("title"),
            body.get("favorite"),
            field("coverImageId"),
            field("ref1ImageId"),
            field("ref2ImageId"),
            field("genImageId"),
            _own_images(body),
            pool_images=pool,
        )
        if not record:
            raise HTTPException(status_code=404, detail="提示词不存在")
        return {"ok": True, "prompt": record}

    @app.post("/api/prompts/cover")
    async def upload_cover(request: Request):
        """上传提示词方案的封面。

        浏览器把参考图和生成图在 Canvas 里拼成一张封面，再把这张图传
        上来。它走的是图库自己的导入路径 —— 所以封面就是图库里的一张
        普通的图片，能被缩略、能被看见，删提示词时也能一起清掉。

        没有 ``folder_id`` —— 封面不属于任何项目，它只是提示词的配图。
        """
        try:
            form = await request.form()
        except Exception:
            return JSONResponse({"error": "No files"}, status_code=400)

        paths = await _save_uploaded_files(form)
        if not paths:
            return JSONResponse({"error": "No supported image files"}, status_code=400)

        try:
            image_id = _import_one(paths[0])
            if not image_id:
                return JSONResponse({"error": "封面导入失败"}, status_code=400)

            row = db_row(_db(), image_id)
            if not row:
                return JSONResponse({"error": "封面导入失败"}, status_code=400)

            return {
                "ok": True,
                "imageId": row[0],
                "filename": row[1],
                "width": row[2],
                "height": row[3],
                "url": "/api/thumb/%s?w=640" % row[0],
            }
        finally:
            shutil.rmtree(paths[0][1], ignore_errors=True)

    @app.post("/api/prompts/assets")
    async def upload_assets(request: Request):
        """上传提示词方案的那几张原图。

        卡片要按用户摆的方式排版（一张大的旁边一两张小的），所以原图
        也得进图库。这里一次收几张，每一张都带着自己的槽位名
        （``ref1`` / ``ref2`` / ``gen``）—— 服务端把这个名字原样回
        回去，前端就能对号入座，不会因为少了一张就把后面的图错位。
        """
        try:
            form = await request.form()
        except Exception:
            return JSONResponse({"error": "No files"}, status_code=400)

        paths = await _save_uploaded_files(form)
        if not paths:
            return JSONResponse({"error": "No supported image files"}, status_code=400)

        tmpdir = paths[0][1]
        try:
            assets = []
            for field, path in paths:
                image_id = _import_one(path)
                if not image_id:
                    continue
                row = db_row(_db(), image_id)
                if not row:
                    continue
                assets.append({
                    # The slot this picture belongs to — the frontend
                    # matches on it, so a missing picture cannot shift
                    # the others into the wrong slot.
                    "slot": _slot_name(field),
                    "field": field,
                    "imageId": row[0],
                    "filename": row[1],
                    "width": row[2],
                    "height": row[3],
                    "url": "/api/thumb/%s?w=400" % row[0],
                })
            return {"ok": True, "assets": assets}
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    @app.post("/api/prompts/{prompt_id}/favorite")
    def set_favorite(prompt_id: str, body: dict = None):
        """收藏 / 取消收藏。"""
        body = body or {}
        record = store.set_favorite(_db(), prompt_id, bool(body.get("favorite")))
        if not record:
            raise HTTPException(status_code=404, detail="提示词不存在")
        return {"ok": True, "prompt": record}

    @app.post("/api/prompts/{prompt_id}/pin")
    def set_pin(prompt_id: str, body: dict = None):
        """置顶 / 取消置顶。"""
        body = body or {}
        record = store.set_pinned(_db(), prompt_id, bool(body.get("pinned")))
        if not record:
            raise HTTPException(status_code=404, detail="提示词不存在")
        return {"ok": True, "prompt": record}

    @app.post("/api/prompts/{prompt_id}/archive")
    def set_archive(prompt_id: str, body: dict = None):
        """归档 / 取消归档。

        归档只是把这条提示词从「进行中」列表里收起来 —— 内容本身
        还在库里，取消归档后原样回来。
        """
        body = body or {}
        record = store.set_archived(_db(), prompt_id, bool(body.get("archived", True)))
        if not record:
            raise HTTPException(status_code=404, detail="提示词不存在")
        return {"ok": True, "prompt": record}

    @app.delete("/api/prompts/{prompt_id}")
    def delete_prompt(prompt_id: str):
        """删除一条提示词（封面图一起清掉）。"""
        store.remove_prompt(_db(), prompt_id)
        return {"ok": True}
