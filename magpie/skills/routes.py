"""技能管理的 HTTP 路由。

挂在图库服务（``magpie.gallery``）上，所以和图库共用同一个
``ImageDB`` 与同一个端口。

端点一览：

* ``GET    /api/skills``                 技能清单
* ``GET    /api/skills/{name}``          技能详情（所有文件）
* ``POST   /api/skills``                 创建技能
* ``PUT    /api/skills/{name}``          更新技能
* ``DELETE /api/skills/{name}``          删除技能
* ``POST   /api/skills/{name}/enabled``  启用 / 停用
* ``POST   /api/skills/{name}/display-name`` 设中文显示名
* ``POST   /api/skills/{name}/rename``   改目录名（仍是英文标识）
* ``POST   /api/skills/draft``           用 LLM 生成技能草稿（不落盘）
* ``POST   /api/skills/{name}/run``      试运行技能脚本
* ``GET    /api/skills/{name}/export``   导出成 zip 技能包
* ``POST   /api/skills/package/preview`` 解开一个 zip 技能包（不落盘）
"""

from __future__ import annotations

from fastapi import File, HTTPException, UploadFile
from fastapi.responses import JSONResponse, Response

from . import builder, package, prompt, runner, store, templates
from .manifest import SkillError


# 由 ``gallery.py`` 注入：一个返回当前 ``ImageDB`` 的可调用对象。
_DB_GETTER = None
_LIB_PATH_GETTER = None


def configure(get_db, get_lib_path=None):
    """注入图库的 db 与 library 路径。

    收的是**闭包**而不是值 —— 每次调用都取最新的。
    """
    global _DB_GETTER, _LIB_PATH_GETTER
    _DB_GETTER = get_db
    _LIB_PATH_GETTER = get_lib_path


def _db():
    if _DB_GETTER is None:
        raise HTTPException(status_code=503, detail="图库尚未初始化")
    return _DB_GETTER()


def _lib_path():
    if _LIB_PATH_GETTER is None:
        return ""
    return _LIB_PATH_GETTER() or ""


def register_skill_routes(app):
    """把技能相关的路由注册到 FastAPI 应用上。"""

    # ── 模板（必须排在 ``/api/skills/{name}`` 之前）─────────────
    #
    # ``{name}`` 是通配段 —— 它会吃掉 ``templates``，所以模板路由
    # 要先注册。FastAPI 按注册顺序匹配，先注册先生效。

    @app.get("/api/skills/templates")
    def list_templates():
        """现成技能库：内置模板 + 用户自建模板。"""
        return {"ok": True,
                "templates": templates.list_templates(_lib_path(), _db())}

    @app.post("/api/skills/templates/{name}/install")
    async def install_template(name: str):
        """把一个模板装进技能库。已存在则拒绝（绝不覆盖）。"""
        try:
            result = templates.install_template(_lib_path(), name, _db())
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return {"ok": True, "skill": result}

    # ── 读取 ────────────────────────────────────────────────────────────

    @app.get("/api/skills")
    def list_skills():
        """技能清单。"""
        return {"ok": True, "skills": store.list_skills(_lib_path(), _db())}

    @app.get("/api/skills/{name}")
    def get_skill(name: str):
        """技能详情：所有文件的内容。"""
        try:
            skill = store.read_skill(_lib_path(), name)
        except SkillError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        return {"ok": True, "skill": skill}

    # ── 写入 ────────────────────────────────────────────────────────────

    @app.post("/api/skills")
    async def create_skill(body: dict = None):
        """创建一个技能。

        ``body`` 形状::

            {"name": "batch-rename", "description": "...",
             "files": [{"path": "SKILL.md", "content": "..."}],
             "enabled": false, "overwrite": false,
             "meta": {"scenario": "...", "usage": "...",
                      "kind": "...", "cover": "...", "favorite": false}}

        ``meta`` 是「创建 Skill」表单里的展示字段，只写数据库。
        """
        body = body or {}
        try:
            result = store.write_skill(
                _lib_path(),
                body.get("name"),
                body.get("files") or [],
                description=body.get("description") or "",
                enabled=bool(body.get("enabled")),
                db=_db(),
                overwrite=bool(body.get("overwrite")),
                meta=_read_meta(body.get("meta")),
            )
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        prompt.invalidate_cache()
        return {"ok": True, "skill": result}

    @app.put("/api/skills/{name}")
    async def update_skill(name: str, body: dict = None):
        """更新一个技能。

        只有 ``files`` 里列出的文件会被替换，技能目录里其它文件原样保留。
        """
        body = body or {}
        try:
            result = store.write_skill(
                _lib_path(),
                name,
                body.get("files") or [],
                description=body.get("description"),
                enabled=body.get("enabled"),
                db=_db(),
                overwrite=True,
                meta=_read_meta(body.get("meta")),
            )
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        prompt.invalidate_cache()
        return {"ok": True, "skill": result}

    @app.delete("/api/skills/{name}")
    def delete_skill(name: str):
        """删除一个技能目录与它的元信息。"""
        removed = store.delete_skill(_lib_path(), name, _db())
        prompt.invalidate_cache()
        return {"ok": removed}

    @app.post("/api/skills/{name}/rename")
    async def rename_skill(name: str, body: dict = None):
        """给技能目录改名。

        目录名是磁盘上的路径，所以它必须还是英文的安全标识。想给技能
        起中文名请用 ``/display-name`` —— 那是显示名，不动磁盘。
        """
        body = body or {}
        try:
            new_name = store.rename_skill(
                _lib_path(), name, body.get("newName") or body.get("new_name") or "",
                db=_db())
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        prompt.invalidate_cache()
        return {"ok": True, "name": new_name}

    @app.post("/api/skills/{name}/enabled")
    async def set_enabled(name: str, body: dict = None):
        """启用或停用一个技能。

        启用是「我看过这个技能的脚本了，可以让��跑」的意思 —— 它是
        执行脚本的前提。**只有含可执行脚本的技能才需要它**：纯提示词
        技能没有代码可跑，那道闸自动放行。
        """
        body = body or {}
        try:
            store.set_enabled(_db(), name, bool(body.get("enabled")))
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return {"ok": True}

    @app.post("/api/skills/{name}/favorite")
    async def set_favorite(name: str, body: dict = None):
        """收藏 / 取消收藏一个技能。

        技能面板的「收藏我的」分组只看这个标记。
        """
        body = body or {}
        try:
            store.set_favorite(_db(), name, bool(body.get("favorite")))
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return {"ok": True}

    @app.post("/api/skills/{name}/display-name")
    async def set_display_name(name: str, body: dict = None):
        """给技能设一个中文显示名。

        目录名（``name``）保持英文 —— 它是路径，必须安全。显示名只是
        界面上的一行字，可以是中文。传空串表示清除中文名。
        """
        body = body or {}
        try:
            value = store.set_display_name(
                _db(), name, body.get("displayName") or body.get("display_name") or "")
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return {"ok": True, "displayName": value}

    # ── LLM 草稿 ───────────────────────────────────────────────────────

    @app.post("/api/skills/draft")
    async def draft(body: dict = None):
        """用 LLM 生成一份技能草稿。

        **不落盘** —— 返回的内容由用户在技能窗口里确认后才写入。
        """
        body = body or {}
        try:
            result = builder.draft_skill(
                _db(), body.get("idea") or "", model_value=body.get("model"))
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        except _chat_error() as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return result

    # ── 试运行 ──────────────────────────────────────────────────────────

    @app.post("/api/skills/{name}/run")
    async def run(name: str, body: dict = None):
        """试运行技能里的一个脚本。

        返回 ``{"ok", "exitCode", "stdout", "stderr"}``。脚本自己失败
        （退出码非 0）不是 HTTP 错误 —— 那是一次正常的执行结果。
        """
        body = body or {}
        try:
            result = runner.run_skill(
                _lib_path(),
                name,
                body.get("script") or "",
                args=body.get("args") or "",
                db=_db(),
                timeout=int(body.get("timeout") or runner.DEFAULT_TIMEOUT),
            )
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return result

    # ── 导出 / 导入技能包 ──────────────────────────────────────────────

    @app.get("/api/skills/{name}/export")
    def export_skill(name: str):
        """把一个技能打成 zip 技能包。

        响应是**文件流**而不是 JSON —— 前端拿到 blob 直接存到磁盘，
        用户手上就有了一个可以拿去别的机器装的技能包。

        包里的文件名是相对路径（``SKILL.md``、``run.py``），没有外层
        目录 —— 导入端会自己剥掉那一层，跟「选文件夹」那条路径保持
        一样的结果。
        """
        try:
            data, filename = package.export_skill(_lib_path(), name)
        except SkillError as exc:
            raise HTTPException(status_code=404, detail=str(exc))
        return Response(
            content=data,
            media_type="application/zip",
            headers={
                "Content-Disposition": f'attachment; filename="{filename}"',
                "Content-Length": str(len(data)),
            },
        )

    @app.post("/api/skills/package/preview")
    async def preview_package(file: UploadFile = File(...)):
        """读一个 zip 技能包，返回里面的文件列表（**不落盘**）。

        导入流程是「先看内容、再决定要不要装」：这个接口只负责把包拆
        开来给人看，真正写进技能库的是后面那一步（``POST /api/skills``）。

        拆包时每一项都过一遍路径白名单，所以一个精心构造的 zip 不能
        把文件写到技能目录外面去。
        """
        raw = await file.read()
        try:
            files = package.read_package(raw)
        except SkillError as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)
        return {
            "ok": True,
            "files": files,
            # 一个**建议**的技能目录名。前端可以改，用户改过就以后端
            # 给的为准。
            "suggestedName": package.package_name_from_files(
                files, file.filename or ""),
        }


def _read_meta(raw):
    """把请求里的 ``meta`` 收拾成能存库的形状。

    只保留已知的键，并且只把「键存在」当成「要改」—— 缺键不能把
    已有值抹掉。
    """
    if not isinstance(raw, dict):
        return None
    meta = {}
    for key in ("scenario", "usage", "output", "kind", "cover"):
        if key in raw and raw[key] is not None:
            meta[key] = str(raw[key])
    # 中文显示名：``displayName``（前端）与 ``display_name``（内部）
    # 两种写法都接受。
    for key in ("display_name", "displayName"):
        if key in raw and raw[key] is not None:
            meta["display_name"] = str(raw[key])
            break
    if "favorite" in raw and raw["favorite"] is not None:
        meta["favorite"] = 1 if raw["favorite"] else 0
    return meta or None


def _chat_error():
    """对话层的 LLM 错误类型。

    ``magpie.chat.llm`` 可能因为缺依赖而 import 失败，所以这里延迟到
    调用时才取。
    """
    try:
        from ..chat.llm import ChatError
        return ChatError
    except Exception:  # pragma: no cover - 兜底
        return Exception
