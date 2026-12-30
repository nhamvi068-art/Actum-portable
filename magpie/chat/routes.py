"""对话面板的 HTTP 路由。

这些路由挂在图库服务（``magpie.gallery``）上，所以和图库共用同一个
``ImageDB`` 与同一个端口。

端点一览：

* ``POST   /api/chat/upload``            上传会话附件
* ``GET    /api/chat/image/{token}``     回显附件
* ``GET    /api/chat/models``            可选的文本模型列表
* ``GET    /api/chat/agents``            可用的 Agent 列表
* ``GET    /api/chat/sessions``          会话列表
* ``POST   /api/chat/sessions``          新建会话
* ``GET    /api/chat/sessions/{sid}``    会话详情 + 全部消息
* ``PATCH  /api/chat/sessions/{sid}``    重命名会话
* ``DELETE /api/chat/sessions/{sid}``    删除会话
* ``POST   /api/chat/sessions/{sid}/messages``  发消息（核心）
* ``POST   /api/chat/sessions/{sid}/batch-cards``  建一张批量生图卡片
* ``PUT    /api/chat/sessions/{sid}/batch-cards/{cid}``  更新卡片（写回提取结果）
* ``DELETE /api/chat/sessions/{sid}/batch-cards/{cid}``  删掉一张卡片
* ``GET    /api/chat/sessions/{sid}/stream``    订阅该会话的事件流（SSE）
* ``POST   /api/chat/sessions/{sid}/stop``      停止当前轮次
* ``POST   /api/chat/sessions/{sid}/regenerate`` 重新生成某一轮
"""

from __future__ import annotations

import asyncio
import mimetypes
import threading
import time
import uuid

from fastapi import HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse

from . import agent as agent_module
from . import events
from . import llm
from . import runner
from . import store
from . import uploads
from .. import api_config


# 由 ``gallery.py`` 注入：一个返回当前 ``ImageDB`` 的可调用对象。
_DB_GETTER = None
_LIB_PATH_GETTER = None

# 对话事件总线。全局一份 —— 按 session 分频道。
_BUS = events.ChatEventBus()

# 正在跑的轮次：session_id -> StopFlag。用于「停止生成」。
_ACTIVE_TURNS = {}
_ACTIVE_LOCK = threading.Lock()

# 编辑重发/分支的进程内锁：session_id -> Lock。
#
# 「删掉旧轮次 + 建新轮次」必须串行 —— 两次并发编辑同一会话会交错，
# 结果是一半旧一半新。99AI 用数据库的会话写锁解决同一问题
# （``chat-turn-persistence.service.ts`` 的 transaction + pessimistic
# write lock），Magpie 是单机 SQLite，用进程内锁等价替代。
_EDIT_LOCKS = {}
_EDIT_LOCKS_GUARD = threading.Lock()

# The most edit-locked sessions kept alive.
#
# The lock table is keyed by session id, and a session id is never
# reused -- so without an eviction the table grows with every session
# that was ever edited. Only the *idle* locks are evicted: a lock that
# is currently held is never dropped, or two threads would end up with
# two different locks for the same session.
_EDIT_LOCKS_MAX = 256


def _edit_lock(session_id):
    """取某个会话的编辑锁。

    The whole check-and-create happens **inside** the guard. Doing the
    lookup under the guard but the insert outside it let two threads
    both see ``None``, both build a lock, and the second assignment
    overwrote the first -- so the two threads ended up with two
    *different* locks for the same session and the edits interleaved,
    which is exactly what this lock exists to prevent.
    """
    with _EDIT_LOCKS_GUARD:
        lock = _EDIT_LOCKS.get(session_id)
        if lock is None:
            if len(_EDIT_LOCKS) >= _EDIT_LOCKS_MAX:
                # Drop the idle locks -- a lock nobody holds can be
                # rebuilt on demand without breaking anything.
                for key in [k for k, v in _EDIT_LOCKS.items()
                            if not getattr(v, "locked", lambda: False)()]:
                    del _EDIT_LOCKS[key]
                while len(_EDIT_LOCKS) >= _EDIT_LOCKS_MAX and _EDIT_LOCKS:
                    _EDIT_LOCKS.pop(next(iter(_EDIT_LOCKS)))
            lock = threading.Lock()
            _EDIT_LOCKS[session_id] = lock
        return lock


def configure(get_db, get_lib_path=None):
    """注入图库的 db 与 library 路径。

    ``gallery.py`` 里 ``_db`` 是在 ``main()`` 中赋值的全局变量，所以这里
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


def _build_skills_section(skills):
    """拼出系统提示里的技能段落。

    ``skills`` 是本轮被用户固定引用的技能名列表。技能包不存在或
    没装好时这一段就是空的 —— 助手照常工作，只是没有技能可用。
    """
    if not skills:
        return ""
    try:
        from ..skills import prompt as skills_prompt
        return skills_prompt.build_skills_section(_lib_path(), skills)
    except Exception:
        # 技能层出问题不该让整轮对话失败 —— 没有技能而已。
        return ""


def _normalize_skills(raw):
    """校验并去重前端传来的技能名列表。

    名称必须合法（字母、数字、下划线、连字符）—— 它会拼进文件路径，
    不能让前端塞一个 ``../`` 进来。非法的一律丢掉，而不是报错：
    用户选错了技能，不该让整条消息发不出去。
    """
    if not isinstance(raw, list):
        return []
    try:
        from ..skills.manifest import skill_name
    except Exception:
        return []
    result = []
    for item in raw:
        try:
            name = skill_name(item)
        except Exception:
            continue
        if name not in result:
            result.append(name)
    return result


def get_bus():
    """对话事件总线。

    参照 ``gallery.py:1563`` 的 ``/api/tasks/stream``：任务队列有自己
    的一只总线，对话也有一只 —— 两条流互不干扰。
    """
    return _BUS


def _register_turn(session_id, flag):
    with _ACTIVE_LOCK:
        _ACTIVE_TURNS[session_id] = flag


def _unregister_turn(session_id, flag):
    with _ACTIVE_LOCK:
        if _ACTIVE_TURNS.get(session_id) is flag:
            _ACTIVE_TURNS.pop(session_id, None)


def _stop_turn(session_id):
    """请求停止某个会话当前正在跑的轮次。"""
    with _ACTIVE_LOCK:
        flag = _ACTIVE_TURNS.get(session_id)
    if flag is None:
        return False
    flag.stop()
    return True


def _build_canvas_context(canvas):
    """把画布当前图池整理成给 BatchCanvasAgent 的每轮系统提示上下文。"""
    from .. import batch_canvas as batch_canvas_module

    pool = batch_canvas_module.get_pool(_db(), canvas.get("id"))
    main_id = pool.get("mainImageId")
    refs = pool.get("refs") or []

    slot_categories = {
        "fourView": "主图", "person": "人物", "mood": "调性图",
        "sellingPoint": "卖点图", "ref": "参考图",
    }
    ref_lines = []
    main_int = None
    if main_id is not None:
        try:
            main_int = int(main_id)
        except (TypeError, ValueError):
            main_int = None
    if main_int is not None:
        ref_lines.append("[图1] = 基准主图")
    for index, raw in enumerate(refs):
        if not isinstance(raw, dict) or raw.get("id") in (None, ""):
            continue
        try:
            image_id = int(raw["id"])
        except (TypeError, ValueError):
            continue
        if main_int is not None and image_id == main_int:
            continue
        category = raw.get("category") or slot_categories.get(
            raw.get("slotType") or "ref", "参考图")
        ref_lines.append("[图%d] = %s（%s）" % (
            len(ref_lines) + 1,
            raw.get("code") or ("REF_%02d" % (index + 1)),
            raw.get("label") or category))

    slot_lines = []
    for raw in refs:
        if not isinstance(raw, dict):
            continue
        try:
            image_id = int(raw.get("id"))
        except (TypeError, ValueError):
            continue
        if main_int is not None and image_id == main_int:
            continue
        slot_type = raw.get("slotType")
        if slot_type not in slot_categories:
            slot_type = "ref"
        category = raw.get("category") or slot_categories[slot_type]
        slot_lines.append("- %s（%s）：%s" % (
            raw.get("code") or ("REF_%02d" % (len(slot_lines) + 1)),
            category,
            raw.get("label") or (category + " #" + str(len(slot_lines) + 1))))

    params = canvas.get("params") or {}
    raw_count = params.get("count")
    try:
        count = int(raw_count) if raw_count not in (None, "") else 0
        count = max(1, min(count, 50)) if count else 0
    except (TypeError, ValueError):
        count = 0
    return {
        "refLines": ref_lines,
        "slotLines": slot_lines,
        "count": count,
        "globalPrompt": canvas.get("globalPrompt") or "",
    }


def _fission_canvas_turn(db, session_id, turn_id, final_text, mode="replace"):
    """batch-canvas 回合结束：把模型 JSON 裂变落卡并发 canvas.cards 事件。

    复用 ``/api/batch/canvases/{id}/skill-generate`` 的卡片构造规则
    （槽位分区、卖点图轮询、全局提示词），但由 chat 会话的回合挂钩驱动。
    """
    from .. import batch_canvas as batch_canvas_module
    from .. import prompt_split
    from ..gallery import _extract_card_entries, _write_cards

    canvas = batch_canvas_module.get_canvas_by_session(db, session_id)
    if not canvas:
        return
    canvas_id = canvas["id"]
    entries = _extract_card_entries(final_text)
    params = canvas.get("params") or {}
    raw_count = params.get("count")
    try:
        count = int(raw_count) if raw_count not in (None, "") else 0
        count = max(1, min(count, 50)) if count else 0
    except (TypeError, ValueError):
        count = 0
    if count:
        entries = entries[:count]
    if not entries:
        get_bus().publish(
            session_id, "canvas.cards",
            data={"count": 0, "cards": [], "mode": mode,
                  "turnId": turn_id, "empty": True},
            turnId=turn_id,
        )
        return

    pool = batch_canvas_module.get_pool(db, canvas_id)
    main_image_id = pool.get("mainImageId")
    refs = [r for r in (pool.get("refs") or []) if r.get("selected") is not False]
    common_ids, selling_ids = batch_canvas_module.split_pool_refs(
        refs, main_image_id)
    assigned_refs = batch_canvas_module.assign_ref_image_ids(
        selling_ids or common_ids, len(entries))
    cards = []
    for index, entry in enumerate(entries):
        per_card_refs = batch_canvas_module.card_refs(
            main_image_id, common_ids, selling_ids, index)
        cards.append({
            "title": prompt_split.title_for(entry, index),
            "prompt": entry.get("prompt") or "",
            "mainImageId": main_image_id,
            "refImageId": assigned_refs[index] if assigned_refs else None,
            "overrides": {},
            "params": {"refs": per_card_refs} if per_card_refs else {},
        })
    saved = _write_cards(db, canvas_id, cards, mode=mode)
    get_bus().publish(
        session_id, "canvas.cards",
        data={"count": len(saved), "cards": saved, "mode": mode,
              "turnId": turn_id},
        turnId=turn_id,
    )


def register_chat_routes(app):
    """把对话相关的路由注册到 FastAPI 应用上。"""

    @app.post("/api/chat/tools/confirm")
    async def chat_confirm_tool(body: dict = None):
        """用户对一次破坏性工具调用做明确确认 / 拒绝。

        前端在模型请求删除类工具时弹出确认框；确认后带着同一组
        ``tool`` / ``arguments`` / ``sessionId`` 调这个接口，服务端
        为这一组参数签发一次性 token（5 分钟内有效），并唤醒正在
        等待的执行线程。
        """
        body = body or {}
        name = str(body.get("tool") or "")
        if name not in tools.DANGEROUS_TOOLS:
            raise HTTPException(status_code=400, detail="该工具不需要确认")
        if not tools.dangerous_tools_enabled(_db()):
            return JSONResponse(
                {"ok": False, "error": "破坏性工具当前已禁用，请先在设置里开启"},
                status_code=403,
            )
        arguments = body.get("arguments") or {}
        if not isinstance(arguments, dict):
            raise HTTPException(status_code=400, detail="arguments 必须是对象")
        # 只保留处理函数真正认识的参数，和 run_tool 的过滤保持一致。
        handler = tools.build_tool_map(_db()).get(name)
        if handler is not None:
            import inspect
            accepted = set(inspect.signature(handler).parameters)
            arguments = {k: v for k, v in arguments.items() if k in accepted}
        session_id = str(body.get("sessionId") or "")
        rejected = body.get("decision") == "reject"
        db = _db()
        token = tools._confirmation_token(session_id, name, arguments)
        try:
            raw = db.get_setting("chat_tool_confirmations", "")
            approvals = json.loads(raw or "[]")
            if not isinstance(approvals, list):
                approvals = []
        except (TypeError, ValueError):
            approvals = []
        now = int(time.time())
        approvals = [a for a in approvals
                     if isinstance(a, dict) and now - int(a.get("ts") or 0) <= 300]
        approvals.append({"token": token, "ts": now, "rejected": rejected})
        db.set_setting("chat_tool_confirmations",
                       json.dumps(approvals[-50:], ensure_ascii=False))
        tools.consume_confirmation(db, session_id, name, arguments)
        return {"ok": True, "rejected": rejected}

# ── 附件 ────────────────────────────────────────────────────────────

    @app.post("/api/chat/upload")
    async def chat_upload(files: list[UploadFile]):
        """上传一张或多张会话附件。

        文件类型由 multipart 的 ``files`` 字段承载；一次最多 8 张。
        """
        if not files:
            raise HTTPException(status_code=400, detail="没有收到文件")
        if len(files) > uploads.MAX_FILES_PER_REQUEST:
            raise HTTPException(
                status_code=400,
                detail=f"一次最多上传 {uploads.MAX_FILES_PER_REQUEST} 张图片",
            )

        saved = []
        errors = []
        for upload_file in files:
            try:
                # The file is written **while it arrives** — the whole
                # body used to be read into memory first and only then
                # checked against the size limit, so a request with a few
                # huge parts could take down the process before it was
                # rejected.
                async def _chunks(file=upload_file):
                    while True:
                        chunk = await file.read(1024 * 256)
                        if not chunk:
                            break
                        yield chunk

                saved.append(await uploads.save_upload_stream(
                    _lib_path(),
                    upload_file.filename or "",
                    upload_file.content_type or "",
                    _chunks(),
                ))
            except uploads.UploadError as exc:
                errors.append(str(exc))
            except Exception as exc:  # pragma: no cover - 兜底
                errors.append(str(exc))

        if not saved and errors:
            return JSONResponse(
                {"ok": False, "error": "；".join(errors)}, status_code=400
            )
        return {
            "ok": True,
            "uploads": [
                {
                    "token": item["token"],
                    "filename": item["filename"],
                    "mime": item["mime"],
                    "size": item["size"],
                    "url": item["url"],
                }
                for item in saved
            ],
            "errors": errors,
        }

    @app.get("/api/chat/image/{token}")
    def chat_image(token: str):
        """回显一张会话附件。"""
        path = uploads.resolve_upload(_lib_path(), token)
        if not path:
            raise HTTPException(status_code=404, detail="附件不存在")
        return FileResponse(path, headers={"Cache-Control": "public, max-age=3600"})

    # ── 元信息 ──────────────────────────────────────────────────────────

    @app.get("/api/chat/models")
    def chat_models():
        """全局默认文本模型。

        ``defaultModel`` —— 激活预设的文本路由（``providerId::model``），
        没有预设路由时是 ``api_config.DEFAULT_TEXT_MODEL`` 兜底。

        对话助手不再自己提供选模型的菜单，这个值是它唯一的模型来源，
        所以「设置里配的默认模型」和「对话栏实际用的模型」永远是同一个。
        """
        db = _db()
        provider, model = llm.resolve_default_text_model(db)
        default_model = ""
        if provider and model:
            default_model = api_config.encode_channel_model(provider.get("id"), model)
        elif model:
            # The route names a model whose provider could not be resolved
            # (it was deleted). The preset value is still the truth, so hand
            # it over unchanged instead of dropping the model on the floor.
            default_model = llm.preferred_text_model(db)
        return {
            "ok": True,
            "defaultModel": default_model,
            "defaultModelName": model,
        }

    @app.get("/api/chat/agents")
    def chat_agents():
        """可用的 Agent 列表。"""
        return {"ok": True, "agents": agent_module.list_agents()}

    # ── 会话 ────────────────────────────────────────────────────────────

    @app.get("/api/chat/sessions")
    def chat_list_sessions():
        """会话列表，按最近更新排序。"""
        return {"ok": True, "sessions": store.list_sessions(_db())}

    @app.post("/api/chat/sessions")
    async def chat_create_session(body: dict = None):
        """新建一个会话。

        ``references`` 是**建会话时就要钉住的图库图片 id** ——
        批量画布的 Skill 调用靠它把参考图一次性带进新对话：
        建会话和钉图必须是一步，否则中间那一瞬的「空会话」
        会被「新建对话」的复用逻辑抢走。
        """
        body = body or {}
        agent_name = body.get("agentName") or "chat"
        # 只接受注册表里真实存在的 Agent —— 不接受客户端自造的角色名。
        agent_module.get_agent(agent_name)
        session = store.create_session(
            _db(),
            title=(body.get("title") or "").strip(),
            agent_name=agent_name,
            model=body.get("model") or "",
        )
        for image_id in body.get("references") or []:
            try:
                store.add_reference(_db(), session["id"], image_id)
            except ValueError:
                # 图已经不在库里了 —— 跳过，不建会话失败。
                continue
        return {"ok": True, "session": session}

    @app.get("/api/chat/sessions/{session_id}")
    def chat_get_session(session_id: str):
        """会话详情与全部消息。"""
        session = store.get_session(_db(), session_id)
        if not session:
            raise HTTPException(status_code=404, detail="会话不存在")
        messages = store.get_messages(_db(), session_id)
        return {"ok": True, "session": session, "messages": messages}

    @app.patch("/api/chat/sessions/{session_id}")
    async def chat_rename_session(session_id: str, body: dict):
        """重命名会话。"""
        title = (body.get("title") or "").strip()
        if not title:
            raise HTTPException(status_code=400, detail="标题不能为空")
        session = store.rename_session(_db(), session_id, title)
        if not session:
            raise HTTPException(status_code=404, detail="会话不存在")
        return {"ok": True, "session": session}

    @app.delete("/api/chat/sessions/{session_id}")
    def chat_delete_session(session_id: str):
        """删除会话、消息，并清掉它的附件文件。"""
        db = _db()
        tokens = []
        for message in store.get_messages(db, session_id):
            for image in message.get("images") or []:
                if isinstance(image, dict) and image.get("kind") == "upload":
                    token = image.get("token")
                    if token:
                        tokens.append(token)
        deleted = store.delete_session(db, session_id)
        if not deleted:
            raise HTTPException(status_code=404, detail="会话不存在")
        uploads.purge_session_uploads(_lib_path(), tokens)
        return {"ok": True}

    # ── 引用（输入框里钉住的图库图片）──────────────────────────────────
    #
    # 引用是「还没发出去」的图库图片。放在服务端是为了刷新不丢、
    # 切会话不串 —— 以前它只活在浏览器内存里。

    @app.get("/api/chat/sessions/{session_id}/references")
    def chat_list_references(session_id: str):
        """这个会话当前钉住的引用。"""
        return {"ok": True, "references": store.get_references(_db(), session_id)}

    @app.post("/api/chat/sessions/{session_id}/references")
    async def chat_add_reference(session_id: str, body: dict):
        """钉住一张图库图片。

        ``position`` 可选 —— 指定它排在第几位。批量画布的基准主图
        用它排到第一位，好让提示词里的「[图1]」对得上号。
        """
        image_id = body.get("imageId", body.get("image_id"))
        position = body.get("position")
        try:
            references = store.add_reference(_db(), session_id, image_id,
                                             position=position)
        except ValueError as exc:
            raise HTTPException(status_code=400, detail=str(exc))
        return {"ok": True, "references": references}

    @app.delete("/api/chat/sessions/{session_id}/references/{image_id}")
    def chat_remove_reference(session_id: str, image_id: int):
        """移除一张引用。"""
        references = store.remove_reference(_db(), session_id, image_id)
        return {"ok": True, "references": references}

    @app.delete("/api/chat/sessions/{session_id}/references")
    def chat_clear_references(session_id: str):
        """清空这个会话的引用。"""
        store.clear_references(_db(), session_id)
        return {"ok": True, "references": []}

    # ── 卡片消息（批量生图）────────────────────────────────────────────
    #
    # 卡片是搭在时间线上的一张卡（贴 listing 链接 → 选方式 → 提取 →
    # 看进度）。它不是一轮对话，所以用 ``role='batch'`` 存 ——
    # 详见 ``store.append_batch_message`` 的说明。
    #
    # 前端要落库两次：建卡时一次（POST），提取完成后一次（PUT，把
    # 结果写回去）。中间那段时间里卡片的状态只在浏览器里 ——
    # 用户刷新页面会退回到「还没提取」，这是可以接受的：提取作业
    # 本来就是一次性的，重新点一次「提取」就行。

    def _card_payload(card):
        """把卡片状态整理成给前端的形状。

        图片的 ``url`` 由服务端生成（图库缩略图地址）—— 前端不该
        自己拼这个地址，否则拼错了图就裂了，而图片本身在图库里。
        """
        images = []
        for item in (card.get("images") or []):
            images.append({
                "id": item.get("id"),
                "code": item.get("code") or "",
                "category": item.get("category") or "",
                "label": item.get("label") or "",
                "group": item.get("group"),
                "isLastInGroup": bool(item.get("isLastInGroup")),
                "isAplus": bool(item.get("isAplus")),
                "url": item.get("url") or "",
            })
        return {
            "id": card.get("id") or "",
            "url": card.get("url") or "",
            "mode": card.get("mode") or "main",
            "status": card.get("status") or "idle",
            "error": card.get("error") or "",
            "total": int(card.get("total") or 0),
            "processed": int(card.get("processed") or 0),
            "images": images,
            # 提取作业的 id + 暂存标志。
            #
            # 暂存的图没有图库 id，所以存不进 ``images`` —— 刷新页面
            # 之后前端拿着 ``jobId`` 去重新问作业要暂存清单。
            "jobId": card.get("jobId") or "",
            "staged": bool(card.get("staged")),
        }

    def _verify_card_images(db, images):
        """校验卡片引用的图片**真的在图库里**。

        不校验的话前端可以塞任意 id 进来 —— 卡片里就会出现一堆
        指向不存在图片的缩略图，点了也是 404。查不到的直接丢掉，
        而不是让整个请求失败：丢一张不该让另外七张也进不来。
        """
        verified = []
        for item in images or []:
            if not isinstance(item, dict):
                continue
            try:
                image_id = int(item.get("id"))
            except (TypeError, ValueError):
                continue
            try:
                row = db.get_image(image_id)
            except Exception:
                row = None
            if not row:
                continue
            entry = dict(item)
            entry["id"] = image_id
            entry["url"] = "/api/thumb/%d" % image_id
            verified.append(entry)
        return verified

    @app.post("/api/chat/sessions/{session_id}/batch-cards")
    async def chat_create_batch_card(session_id: str, body: dict):
        """建一张批量生图卡片。"""
        db = _db()
        session = store.get_session(db, session_id)
        if not session:
            raise HTTPException(status_code=404, detail="会话不存在")
        payload = body or {}
        card = payload.get("card") or {}
        images = _verify_card_images(db, card.get("images"))
        message = store.append_batch_message(db, session_id, {
            "id": card.get("id") or "",
            "url": card.get("url") or "",
            "mode": card.get("mode") or "main",
            "status": card.get("status") or "idle",
            "error": card.get("error") or "",
            "total": card.get("total") or 0,
            "processed": card.get("processed") or 0,
            "images": images,
            "jobId": card.get("jobId") or "",
            "staged": bool(card.get("staged")),
        })
        return {
            "ok": True,
            "cardId": message.get("id"),
            "card": _card_payload(store.get_batch_card(db, message.get("id")) or {}),
        }

    @app.put("/api/chat/sessions/{session_id}/batch-cards/{card_id}")
    async def chat_update_batch_card(session_id: str, card_id: int, body: dict):
        """更新一张卡片（提取完成后把结果写回去）。

        只能改**这个会话里的卡片**。别的地方的 id（或者一条用户消息
        的 id）传进来一律 404 —— 没有这道检查，这个端点就成了
        「改任意会话的任意消息」的后门。
        """
        db = _db()
        session = store.get_session(db, session_id)
        if not session:
            raise HTTPException(status_code=404, detail="会话不存在")
        existing = store.get_message(db, card_id)
        if not existing or existing.get("role") != "batch":
            raise HTTPException(status_code=404, detail="找不到这张卡片")
        if existing.get("sessionId") != session_id:
            raise HTTPException(status_code=404, detail="这张卡片不在这个会话里")
        payload = body or {}
        card = payload.get("card") or {}
        images = _verify_card_images(db, card.get("images"))
        message = store.update_batch_message(db, card_id, {
            "id": card.get("id") or "",
            "url": card.get("url") or "",
            "mode": card.get("mode") or "main",
            "status": card.get("status") or "idle",
            "error": card.get("error") or "",
            "total": card.get("total") or 0,
            "processed": card.get("processed") or 0,
            "images": images,
            "jobId": card.get("jobId") or "",
            "staged": bool(card.get("staged")),
        })
        if not message:
            raise HTTPException(status_code=404, detail="找不到这张卡片")
        return {
            "ok": True,
            "cardId": message.get("id"),
            "card": _card_payload(store.get_batch_card(db, card_id) or {}),
        }

    @app.delete("/api/chat/sessions/{session_id}/batch-cards/{card_id}")
    async def chat_delete_batch_card(session_id: str, card_id: int):
        """删掉一张批量生图卡片。

        卡片是搭在时间线上的一条气泡，用户点「✕」就该能把它收掉 ——
        留着它的话时间线会越积越长，而它本身只是个过程入口。

        只能删**这个会话里的卡片**。别的地方的 id（或者一条用户消息的
        id）传进来一律 404 —— 免得这个端点变成「删任意消息」的后门。
        """
        db = _db()
        message = store.get_message(db, card_id)
        if not message or message.get("role") != "batch":
            raise HTTPException(status_code=404, detail="找不到这张卡片")
        if message.get("sessionId") != session_id:
            raise HTTPException(status_code=404, detail="这张卡片不在这个会话里")
        if not store.delete_batch_message(db, card_id):
            raise HTTPException(status_code=404, detail="找不到这张卡片")
        return {"ok": True, "cardId": card_id}

    # ── 发消息 ──────────────────────────────────────────────────────────

    def _resolve_images(db, images):
        """把前端传来的附件引用还原成带本地路径的描述。"""
        resolved = []
        for image in images or []:
            if not isinstance(image, dict):
                continue
            kind = image.get("kind")
            if kind == "upload":
                described = uploads.describe_upload(_lib_path(), image.get("token"))
                if described:
                    resolved.append(described)
            elif kind == "library":
                library_id = image.get("id")
                try:
                    library_id = int(library_id)
                except (TypeError, ValueError):
                    continue
                record = db.get_image(library_id)
                if not record:
                    continue
                resolved.append({
                    "kind": "library",
                    "id": library_id,
                    "name": record.get("filename"),
                    "path": record.get("filepath"),
                    "mime": mimetypes.guess_type(record.get("filepath") or "")[0] or "image/png",
                    "url": f"/api/thumb/{library_id}",
                })
        return resolved

    def _run_turn_background(db, session_id, turn_id, message_id, agent_name,
                             history, text, resolved_images, model, scope,
                             skills=None, canvas_context=None,
                             canvas_mode="replace", store_turn_id=None):
        """在后台线程里跑一轮对话，把事件推到总线。

        流式生成是长任务 —— 放在请求线程里会一直占着连接。放到后台
        线程里跑，SSE 端点负责把结果推给前端。

        ``skills`` 是本轮被用户固定引用的技能名 —— 它们的 SKILL.md 全文
        会被注入系统提示，模型不必再调用工具去读。

        ``canvas_context`` 是 batch-canvas Agent 的本轮图池上下文；
        ``store_turn_id`` 用来给落卡后的 ``canvas.cards`` 事件打上
        与 ``turn.persisted`` 相同的 turnId。
        """
        flag = runner.StopFlag()
        _register_turn(session_id, flag)
        try:
            skills_section = _build_skills_section(skills)
            agent = agent_module.get_agent(agent_name)
            if hasattr(agent, "run_streaming"):
                (text_out, reasoning, trace, degraded,
                 turn_meta) = agent.run_streaming(
                    db, get_bus(), session_id, turn_id, message_id,
                    history, text, images=resolved_images, model=model,
                    scope=scope, should_stop=flag.stopped,
                    skills=skills_section, lib_path=_lib_path(),
                    canvas_context=canvas_context,
                )
            else:  # pragma: no cover - 自定义 Agent 没有流式实现时兜底
                reply = agent.run(db, history, text, images=resolved_images,
                                  model=model, scope=scope,
                                  skills=skills_section, lib_path=_lib_path())
                text_out, reasoning, trace = reply.text, "", reply.tool_calls
                turn_meta = {"stopReason": "normal_stop", "status": "completed",
                             "stopMessage": "", "usage": {}}

            # 收集这一轮产出的成果文件 —— 它们要跟着助手消息一起落库，
            # 这样刷新页面后成果文件还在对话里。
            assets = []
            for call in trace or []:
                for asset in call.get("assets") or []:
                    if asset not in assets:
                        assets.append(asset)

            # 终止原因与 token 用量。
            #
            # 终止原因来自 runner 发出的 ``turn.end`` 事件 —— 可能是
            # ``normal_stop``（正常完成）、``length``（输出被截断）、
            # ``max_rounds``（轮次超限）、``loop_detected``（工具打转）。
            # 这些状态要落进 ``chat_turns.status``，前端才能区分
            # 「完成」与「没写完」。
            stop_reason = (turn_meta or {}).get("stopReason") or "normal_stop"
            usage = (turn_meta or {}).get("usage") or None
            turn_status = (turn_meta or {}).get("status") or "completed"

            store.update_assistant_message(
                db, message_id,
                content=text_out, reasoning=reasoning, assets=assets,
                tool_calls=trace, status="completed",
            )
            store.finish_turn(db, turn_id, status=turn_status,
                              tool_rounds=trace, usage=usage,
                              stop_reason=stop_reason)
            store.touch_session(db, session_id, model=model)

            if agent_name == "batch-canvas":
                _fission_canvas_turn(
                    db, session_id, store_turn_id or turn_id,
                    text_out, canvas_mode or "replace")

            # 落库之后再发一次「这一轮已经定稿」。
            #
            # ``agent.end`` 是在生成结束时发的，那一刻工具轨迹还没写进
            # 数据库；而事件总线的环形缓冲又装不下整轮对话（见
            # ``events.py`` 的 ``history_size``），长回答的文本增量会把
            # 这一轮自己的工具事件挤出去。前端光靠 ``agent.end`` 永远
            # 看不到完整的工具轨迹 —— 「N 次工具调用」在刷新后就没了。
            #
            # 这个事件带着权威的轨迹与成果文件，前端拿它补齐时间线。
            get_bus().publish(
                session_id, events.TURN_PERSISTED,
                data={
                    "turnId": turn_id,
                    "messageId": message_id,
                    "content": text_out,
                    "reasoning": reasoning,
                    "toolCalls": trace or [],
                    "assets": assets or [],
                    "status": turn_status,
                    "stopReason": stop_reason,
                    "usage": usage or {},
                },
                messageId=message_id, turnId=turn_id,
            )
        except llm.ChatError as exc:
            # 上游调用失败（负载饱和 / Key 错 / 模型不存在 / 断网）。
            #
            # 这里**不把错误文案写进 content** —— content 是给模型/用户
            # 看的正文，塞一句「对话失败：…」进去会：
            #   1. 让对话历史里多出一条假正文，刷新后仍然可见；
            #   2. 让下一轮的历史回放把它当成助手说过的话。
            #
            # 错误走独立的字段（``error`` / ``error_kind``），前端把它
            # 渲染成错误条。``status`` 必须是 ``failed`` —— 之前这里
            # 落成 ``completed``，前端就把它显示成了「完成」。
            message = str(exc)
            store.update_assistant_message(
                db, message_id, content="", status="failed",
                error=message, error_kind=getattr(exc, "kind", "upstream"),
                error_retryable=bool(getattr(exc, "retryable", False)),
            )
            store.finish_turn(db, turn_id, status="failed")
            get_bus().publish(
                session_id, events.TURN_PERSISTED,
                data={
                    "turnId": turn_id,
                    "messageId": message_id,
                    "content": "",
                    "reasoning": "",
                    "toolCalls": [],
                    "assets": [],
                    "status": "failed",
                    "error": message,
                    "errorKind": getattr(exc, "kind", "upstream"),
                    "retryable": bool(getattr(exc, "retryable", False)),
                },
                messageId=message_id, turnId=turn_id,
            )
        except Exception as exc:  # pragma: no cover - 兜底
            store.update_assistant_message(
                db, message_id, content="", status="failed",
                error=f"对话失败：{exc}", error_kind="internal",
                error_retryable=True,
            )
            store.finish_turn(db, turn_id, status="failed")
            get_bus().publish(
                session_id, events.TURN_PERSISTED,
                data={
                    "turnId": turn_id,
                    "messageId": message_id,
                    "content": "",
                    "reasoning": "",
                    "toolCalls": [],
                    "assets": [],
                    "status": "failed",
                    "error": f"对话失败：{exc}",
                    "errorKind": "internal",
                    "retryable": True,
                },
                messageId=message_id, turnId=turn_id,
            )
        finally:
            _unregister_turn(session_id, flag)

    @app.post("/api/chat/sessions/{session_id}/messages")
    async def chat_send_message(session_id: str, body: dict):
        """核心端点：发一条消息，立刻建轮次并返回。

        真正的生成在后台线程里跑，结果通过 ``/api/chat/sessions/{sid}/stream``
        推给前端。这样前端不用阻塞等待整个回答。

        ``body`` 形状::

            {"text": "...", "images": [{"kind": "upload", "token": "..."}],
             "model": "providerId::model", "agentName": "chat",
             "submissionId": "...", "skills": ["image-watermark"]}

        ``skills`` 是本轮固定引用的技能名 —— 它们的 SKILL.md 全文会
        注入系统提示。
        """
        db = _db()
        body = body or {}
        text = (body.get("text") or "").strip()
        images = body.get("images") or []
        if not isinstance(images, list):
            images = []
        if not text and not images:
            return JSONResponse(
                {"ok": False, "error": "消息内容不能为空"}, status_code=400
            )

        session = store.get_session(db, session_id)
        if not session:
            raise HTTPException(status_code=404, detail="会话不存在")

        agent_name = body.get("agentName") or session.get("agentName") or "chat"
        # 服务端只认注册表里的 Agent，避免客户端用任意名字绕过工具限制。
        agent_module.get_agent(agent_name)
        # The conversation assistant has no model picker: the model is decided
        # by the active model preset (设置 → 模型预设 → 文本). Any model the
        # client sends — or that an older session stored — is ignored on
        # purpose, so 「设置里配的默认模型」 and 「对话栏实际用的模型」 can
        # never drift apart.
        #
        # ``preferred_text_model`` already falls back to the ``textModel``
        # preference and then to the built-in default, so it is never empty
        # in practice; the client/session values only matter if the server
        # has no default at all.
        model = llm.preferred_text_model(db) or body.get("model") or session.get("model") or ""

        # 检索范围：助手面板上的「当前项目 / 全局主图库」切换。
        scope = body.get("scope")
        if not isinstance(scope, dict):
            scope = None
        else:
            kind = scope.get("scope")
            scope = {
                "scope": "current" if kind == "current" else "all",
                "folderId": scope.get("folderId"),
                "folderName": scope.get("folderName") or "",
            }

        # 幂等：同一次提交不重复落库。前端连点两次或网络重试时，
        # 第二次会被这里挡住。
        submission_id = (body.get("submissionId") or "").strip()
        if submission_id:
            existing = store.find_by_submission_id(db, session_id, submission_id)
            if existing:
                # 提交指纹校验（移植自 99AI
                # ``chat-turn-persistence.service.ts:734`` 的
                # ``findDuplicateTurn``）：同一个 submissionId 配同样的
                # 内容 → 幂等重试，返回原结果；配不同的内容 → 说明
                # 客户端把 id 用在了另一项请求上，要报冲突而不是当
                # 重复吞掉（否则用户会发现自己的新问题被静默丢弃）。
                fingerprint = store.submission_fingerprint(
                    text, images, model, scope)
                stored_fp = store.get_submission_fingerprint(
                    db, existing.get("id"))
                if stored_fp and stored_fp != fingerprint:
                    return JSONResponse(
                        {
                            "ok": False,
                            "error": "提交号已用于另一项请求，请重新发送",
                            "code": "SUBMISSION_CONFLICT",
                        },
                        status_code=409,
                    )
                return {
                    "ok": True,
                    "duplicate": True,
                    "turnId": existing.get("turnId") or "",
                    "messageId": existing.get("id"),
                    "session": session,
                }

        resolved_images = _resolve_images(db, images)

        # 本轮固定引用的技能：助手面板上的 Skill 按钮选中的那些。
        # 它们的 SKILL.md 全文会进系统提示，模型不必再调用工具去读。
        skills = _normalize_skills(body.get("skills"))

        turn_id = f"turn_{uuid.uuid4().hex[:12]}"

        # 落库：用户消息。
        stored_images = [
            {
                "kind": item.get("kind"),
                "token": item.get("token"),
                "id": item.get("id"),
                "name": item.get("name"),
                "url": item.get("url"),
            }
            for item in resolved_images
        ]
        user_message = store.append_message(
            db, session_id, "user", text, images=stored_images,
            turn_id=turn_id, status="completed", submission_id=submission_id,
        )
        # 记下这次提交的摘要 —— 之后同一个 submissionId 带着不同内容
        # 再来时会被判为冲突（而不是被静默当成重复）。
        if user_message:
            store.set_submission_fingerprint(
                db, user_message.get("id"),
                store.submission_fingerprint(text, images, model, scope))

        # 批量画布的「文本生成」持续对话：把当前图池代号表 + 全局提示词
        # 注入系统提示，回合结束后由落卡挂钩解析 JSON 裂变成卡片。
        canvas_context = None
        canvas_mode = ""
        if agent_name == "batch-canvas":
            from .. import batch_canvas as batch_canvas_module
            canvas = batch_canvas_module.get_canvas_by_session(db, session_id)
            if not canvas:
                raise HTTPException(status_code=404, detail="画布不存在")
            canvas_mode = str(body.get("mode") or "replace").strip().lower()
            if canvas_mode not in ("append", "replace"):
                canvas_mode = "replace"
            canvas_context = _build_canvas_context(canvas)
            scope = None  # 画布 Agent 不带图库检索工具，范围提示没有意义

        # 标题立刻落库 —— 不等这一轮跑完。
        #
        # 以前标题要等 ``touch_session``（在 ``_run_turn_background`` 里，
        # 也就是整轮对话结束）才写。生成动辄几十秒，这期间：
        #   - 顶部的大标题停在「新对话」；
        #   - 历史列表里这条对话显示「未命名对话」。
        # 第一条用户消息一落库，标题就能推导出来，所以在这里同步。
        session = store.sync_title(db, session_id) or session

        # 助手消息先落一条空的 —— 流式期间持续更新它。
        assistant_message = store.append_message(
            db, session_id, "assistant", "",
            turn_id=turn_id, status="generating",
        )

        store.create_turn(
            db, session_id, turn_id,
            user_message_id=user_message.get("id") if user_message else None,
            assistant_message_id=assistant_message.get("id") if assistant_message else None,
        )

        # 组装给 LLM 的历史 + 本轮消息。
        history = store.get_history_for_llm(db, session_id)
        # 历史里已经包含刚落库的本条用户消息，去掉避免重复。
        if history and history[-1].get("role") == "user" and history[-1].get("content") == text:
            history = history[:-1]

        thread = threading.Thread(
            target=_run_turn_background,
            args=(db, session_id, turn_id,
                  assistant_message.get("id") if assistant_message else 0,
                  agent_name, history, text, resolved_images, model, scope,
                  skills),
            kwargs={"canvas_context": canvas_context,
                    "canvas_mode": canvas_mode,
                    "store_turn_id": turn_id},
            daemon=True,
        )
        thread.start()

        return {
            "ok": True,
            "turnId": turn_id,
            "messageId": assistant_message.get("id") if assistant_message else 0,
            "userMessageId": user_message.get("id") if user_message else 0,
            "session": session,
        }

    # ── 事件流 ──────────────────────────────────────────────────────────

    @app.get("/api/chat/sessions/{session_id}/stream")
    async def chat_stream(session_id: str, since: int = 0, request: Request = None):
        """订阅一个会话的对话事件流。

        照抄 ``gallery.py:1563`` 的 SSE 端点结构：先 replay 补发断线期间
        的事件，再转发生效事件，15 秒一个 keep-alive 注释防止代理掐连接。

        ``since`` 是客户端最后收到的 ``seq``，断线重连时带上就能补齐。

        同时支持标准的 ``Last-Event-ID`` 请求头 —— 浏览器原生
        ``EventSource`` 重连时会自动带上它。与 ``since`` 参数共存，
        头优先（对齐 99AI ``workflowManager.service.ts`` 的 seq 断点续传）。
        """
        # 标准 SSE 语义：Last-Event-ID 头优先于 since 查询参数。
        if request is not None:
            header_since = request.headers.get("last-event-id")
            if header_since:
                try:
                    since = int(header_since)
                except (TypeError, ValueError):
                    pass
        bus = get_bus()
        loop = asyncio.get_running_loop()
        queue = asyncio.Queue()

        def _on_event(event):
            # 事件总线在 worker 线程里被调用 —— 切回事件循环。
            try:
                loop.call_soon_threadsafe(queue.put_nowait, event)
            except RuntimeError:
                pass

        # 订阅这一刻的序号边界。边界之前的事件在客户端连上之前就已经
        # 存在了 —— 那是历史，不是「刚刚发生」。
        boundary = bus.current_sequence()

        unsubscribe = bus.subscribe(session_id, _on_event)

        async def _generator():
            try:
                # 重放的事件打个标记。浏览器端用它来区分「这是刚刚发生
                # 的一轮」和「这是一段旧历史」—— 页面刚打开时连接一次，
                # 整段历史都会被重放一遍，前端不该为它们弹提示气泡。
                #
                # 只重放订阅之前就存在的事件（序号 <= boundary）。
                # 订阅之后才发生的事件走队列那条路，不会被发两遍。
                for event in bus.replay(session_id, since):
                    if event.get("seq", 0) > boundary:
                        continue
                    yield events.format_sse(dict(event, replay=True))
                while True:
                    try:
                        event = await asyncio.wait_for(queue.get(), timeout=15.0)
                    except asyncio.TimeoutError:
                        yield ": keep-alive\n\n"
                        continue
                    yield events.format_sse(event)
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

    # ── 停止生成 ────────────────────────────────────────────────────────

    @app.post("/api/chat/sessions/{session_id}/stop")
    async def chat_stop(session_id: str):
        """停止当前轮次。

        runner 在每个轮次边界检查这个标志 —— 已经推出去的内容会留在
        对话里，只是不会继续往下生成。
        """
        stopped = _stop_turn(session_id)
        return {"ok": True, "stopped": stopped}

    # ── 重新生成 ────────────────────────────────────────────────────────

    @app.post("/api/chat/sessions/{session_id}/regenerate")
    async def chat_regenerate(session_id: str, body: dict):
        """重新生成某一轮的回答。

        软删掉原来的助手消息，用同样的用户消息重跑一遍。

        参考 99AI ``chat-turn-persistence.service.ts:842`` 的
        ``replaceFromCid``。
        """
        db = _db()
        body = body or {}
        target_id = body.get("messageId")
        if not target_id:
            return JSONResponse(
                {"ok": False, "error": "缺少 messageId"}, status_code=400)

        messages = store.get_messages(db, session_id)
        target = None
        user_message = None
        for message in messages:
            if message.get("id") == target_id:
                target = message
            if target is None and message.get("role") == "user" \
                    and message.get("id") == body.get("userMessageId"):
                user_message = message
        if not target:
            return JSONResponse(
                {"ok": False, "error": "找不到这条消息"}, status_code=404)
        if not user_message:
            # 往前找最近的一条用户消息作为重跑的输入。
            for message in reversed(messages):
                if message.get("role") == "user" and message.get("id") < target.get("id"):
                    user_message = message
                    break
        if not user_message:
            return JSONResponse(
                {"ok": False, "error": "找不到对应的用户消息"}, status_code=404)

        # 软删原助手消息。
        store.delete_message(db, target_id)

        session = store.get_session(db, session_id)
        agent_name = session.get("agentName") or "chat"
        model = llm.preferred_text_model(db) or session.get("model") or ""

        turn_id = f"turn_{uuid.uuid4().hex[:12]}"
        assistant_message = store.append_message(
            db, session_id, "assistant", "", turn_id=turn_id, status="generating")
        store.create_turn(
            db, session_id, turn_id,
            assistant_message_id=assistant_message.get("id") if assistant_message else None,
        )
        # 把用户消息也迁到这个新轮次上。重新生成的答案带着新的
        # turn_id，而它对应的问题还挂在旧轮次里 —— 前端靠两者共享
        # 同一个 turn_id 配成一问一答，不迁的话新答案会跟自己的
        # 问题分家，在时间线上被甩到最后。
        store.update_message_turn(db, user_message.get("id"), turn_id)

        history = store.get_history_for_llm(db, session_id)
        resolved_images = _resolve_images(db, user_message.get("images") or [])

        thread = threading.Thread(
            target=_run_turn_background,
            args=(db, session_id, turn_id,
                  assistant_message.get("id") if assistant_message else 0,
                  agent_name, history, user_message.get("text") or "",
                  resolved_images, model, None, _normalize_skills(body.get("skills"))),
            daemon=True,
        )
        thread.start()

        return {
            "ok": True,
            "turnId": turn_id,
            "messageId": assistant_message.get("id") if assistant_message else 0,
        }

    # ── 编辑重发 ────────────────────────────────────────────────────────

    @app.post("/api/chat/sessions/{session_id}/messages/{message_id}/edit")
    async def chat_edit_message(session_id: str, message_id: int, body: dict):
        """编辑某条用户消息并重新发送。

        删掉这条消息**及之后**的所有问答，然后用新内容重跑一遍。

        移植自 99AI ``chat-turn-persistence.service.ts`` 的
        ``replaceRequestOf`` + ``replaceFromCidInTransaction``：新轮次
        在「替换旧轮次」的同一事务里创建，回滚时旧问答保留。Magpie
        是单机 SQLite，用进程内的会话锁（``_edit_lock``）把
        「删旧 + 建新」串起来，达到同样的效果。
        """
        db = _db()
        body = body or {}
        text = (body.get("text") or "").strip()
        if not text:
            return JSONResponse(
                {"ok": False, "error": "消息内容不能为空"}, status_code=400)

        session = store.get_session(db, session_id)
        if not session:
            raise HTTPException(status_code=404, detail="会话不存在")

        messages = store.get_messages(db, session_id)
        target = next((m for m in messages if m.get("id") == message_id), None)
        if not target:
            return JSONResponse(
                {"ok": False, "error": "找不到这条消息"}, status_code=404)
        if target.get("role") != "user":
            return JSONResponse(
                {"ok": False, "error": "只能编辑用户消息"}, status_code=400)

        # 被替换掉的那一轮 —— 新轮次记住它（``parentTurnId``），
        # 这样「这条是从哪条改出来的」是可追溯的。
        old_turn = store.find_turn_by_message(db, message_id)
        parent_turn_id = (old_turn or {}).get("turnId") or ""

        with _edit_lock(session_id):
            # 改写前的标题推导结果 —— 必须在删旧消息**之前**取，
            # 删了就取不到了。它用来判断「当前标题是自动推导的还是
            # 用户手动改的」：自动的跟着新内容更新，手动的保持不动。
            previous_derived = store.derive_title(db, session_id)

            store.replace_from_message(db, session_id, message_id)

            agent_name = session.get("agentName") or "chat"
            model = llm.preferred_text_model(db) or session.get("model") or ""

            scope = body.get("scope")
            if not isinstance(scope, dict):
                scope = None
            else:
                kind = scope.get("scope")
                scope = {
                    "scope": "current" if kind == "current" else "all",
                    "folderId": scope.get("folderId"),
                    "folderName": scope.get("folderName") or "",
                }

            turn_id = f"turn_{uuid.uuid4().hex[:12]}"
            user_message = store.append_message(
                db, session_id, "user", text, images=[],
                turn_id=turn_id, status="completed")
            assistant_message = store.append_message(
                db, session_id, "assistant", "",
                turn_id=turn_id, status="generating")
            store.create_turn(
                db, session_id, turn_id,
                user_message_id=user_message.get("id") if user_message else None,
                assistant_message_id=assistant_message.get("id") if assistant_message else None,
                parent_turn_id=parent_turn_id,
            )

            # 标题跟着改写后的首条消息走（只动自动推导出来的那个）。
            store.retitle_from_message(db, session_id, previous_derived)

            history = store.get_history_for_llm(db, session_id)
            if history and history[-1].get("role") == "user" \
                    and history[-1].get("content") == text:
                history = history[:-1]

            thread = threading.Thread(
                target=_run_turn_background,
                args=(db, session_id, turn_id,
                      assistant_message.get("id") if assistant_message else 0,
                      agent_name, history, text, [], model, scope,
                      _normalize_skills(body.get("skills"))),
                daemon=True,
            )
            thread.start()

        return {
            "ok": True,
            "turnId": turn_id,
            "messageId": assistant_message.get("id") if assistant_message else 0,
            "userMessageId": user_message.get("id") if user_message else 0,
        }

    # ── 分支 ────────────────────────────────────────────────────────────

    @app.post("/api/chat/sessions/{session_id}/messages/{message_id}/branch")
    async def chat_branch_message(session_id: str, message_id: int, body: dict):
        """从某条消息处分出一条新的会话线。

        保留到这条消息为止的对话，复制到一个新会话里 —— 原会话不动。
        这是「试另一个思路」而不是「改写历史」。

        对齐 99AI 的 ``parentTurnId`` 树形结构。
        """
        db = _db()
        body = body or {}
        messages = store.get_messages(db, session_id)
        target = next((m for m in messages if m.get("id") == message_id), None)
        if not target:
            return JSONResponse(
                {"ok": False, "error": "找不到这条消息"}, status_code=404)

        with _edit_lock(session_id):
            new_session = store.copy_session_up_to(
                db, session_id, message_id,
                title=(body.get("title") or ""))
        if not new_session:
            return JSONResponse(
                {"ok": False, "error": "创建分支会话失败"}, status_code=500)
        return {
            "ok": True,
            "session": new_session,
            "sessionId": new_session.get("id"),
        }
