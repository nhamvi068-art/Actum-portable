"""会话与消息的持久化。

会话存在图库的 ``library.db`` 里（``chat_sessions`` / ``chat_messages``
两张表），这样重启服务后历史还在。

``store.py`` 只负责读写，不碰 HTTP。
"""

from __future__ import annotations

import json
import uuid

from . import context as ctx


# 会话标题取用户首条消息的前 N 个字。
TITLE_MAX_CHARS = 30

# 没有文字、只有图时，标题用这个兜底。
IMAGE_ONLY_TITLE = "参考图"


def _now():
    """当前时间，格式与表里的 ``datetime('now','localtime')`` 一致。"""
    import datetime
    return datetime.datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _loads(raw, fallback):
    try:
        value = json.loads(raw)
    except (ValueError, TypeError):
        return fallback
    return value if value is not None else fallback


# ── 会话 ───────────────────────────────────────────────────────────────

def create_session(db, title="", agent_name="chat", model="", canvas_id=""):
    """新建一个会话，返回它的 dict。"""
    session_id = f"chat-{uuid.uuid4().hex[:12]}"
    db.conn.execute(
        "INSERT INTO chat_sessions(id, title, agent_name, model, created_at, updated_at, canvas_id) "
        "VALUES(?,?,?,?,?,?,?)",
        (session_id, title or "", agent_name or "chat", model or "", _now(), _now(), canvas_id or ""),
    )
    db.conn.commit()
    return get_session(db, session_id)


def get_session(db, session_id):
    """取一个会话，不存在时返回 ``None``。"""
    row = db.conn.execute(
        "SELECT id, title, agent_name, model, created_at, updated_at, canvas_id "
        "FROM chat_sessions WHERE id=?",
        (session_id,),
    ).fetchone()
    if not row:
        return None
    return _session_row_to_dict(row)


def _session_row_to_dict(row):
    return {
        "id": row[0],
        "title": row[1] or "",
        "agentName": row[2] or "chat",
        "model": row[3] or "",
        "createdAt": row[4] or "",
        "updatedAt": row[5] or "",
        "canvasId": (row[6] or "") if len(row) > 6 else "",
    }


def list_sessions(db, limit=100):
    """会话列表，按最近更新排序，附带消息数。

    顺带把**空标题**的会话补上标题。

    补标题这件事以前只发生在「发消息」的那一刻 —— 所以老会话（标题
    写空之后就没人再往里发消息了）一直显示「未命名对话」。其中不少是
    「只发图没发字」的那种，旧的标题推导要求文本非空，于是连标题都
    推不出来。

    回填用的是一条 SQL（不是每个会话查一次 —— 那是 N+1），而且推出来
    的标题会写回数据库，所以只补一次。
    """
    _backfill_titles(db)
    rows = db.conn.execute(
        "SELECT s.id, s.title, s.agent_name, s.model, s.created_at, s.updated_at, s.canvas_id, "
        "       (SELECT COUNT(*) FROM chat_messages m "
        "         WHERE m.session_id = s.id AND m.role IN ('user','assistant')) ,"
        "       (SELECT COUNT(*) FROM chat_messages m "
        "         WHERE m.session_id = s.id AND m.role = 'batch') "
        "FROM chat_sessions s ORDER BY s.updated_at DESC LIMIT ?",
        (int(limit or 100),),
    ).fetchall()
    result = []
    for row in rows:
        item = _session_row_to_dict(row)
        item["messageCount"] = row[7] or 0
        # 卡片消息（批量生图的提取卡片）单独计数。
        #
        # 它**不是**一轮对话 —— 只是搭在时间线上的一张卡片。所以不
        # 能混进 ``messageCount``：混进去会出现两个 bug ——
        #   1. 历史列表里「只有一张卡片」的会话会显示「1 条消息」，
        #      而它其实一个字都没说；
        #   2. 前端 ``purgeEmptySessions`` 按 ``messageCount === 0``
        #      判定空会话并把它删掉 —— 卡片就跟着没了。
        item["batchCount"] = row[8] or 0
        result.append(item)
    return result


def _backfill_titles(db):
    """给所有**空标题**的会话补上从首条用户消息推导出来的标题。

    只填空标题 —— 用户手动改过的名字留着不动。

    用一条 SQL 拿到每个会话的首条用户消息（``MIN(id)`` 那条）。
    """
    rows = db.conn.execute(
        "SELECT m.session_id, m.content, m.images_json FROM chat_messages m "
        "JOIN (SELECT session_id, MIN(id) AS first_id FROM chat_messages "
        "      WHERE role='user' GROUP BY session_id) f "
        "  ON f.first_id = m.id "
        "JOIN chat_sessions s ON s.id = m.session_id "
        "WHERE m.role='user' AND (s.title IS NULL OR s.title='')"
    ).fetchall()
    if not rows:
        return
    updates = []
    for row in rows:
        text = (row[1] or "").strip()
        if text:
            title = text.splitlines()[0][:TITLE_MAX_CHARS]
        else:
            # 只有图、没有字 —— 用「参考图」兜底。
            try:
                images = _loads(row[2], [])
            except Exception:
                images = []
            if not images:
                continue
            title = IMAGE_ONLY_TITLE
        updates.append((title, row[0]))
    if not updates:
        return
    db.conn.executemany(
        "UPDATE chat_sessions SET title=? WHERE id=? AND (title IS NULL OR title='')",
        updates,
    )
    db.conn.commit()


def rename_session(db, session_id, title):
    """重命名会话。"""
    db.conn.execute(
        "UPDATE chat_sessions SET title=?, updated_at=? WHERE id=?",
        (title or "", _now(), session_id),
    )
    db.conn.commit()
    return get_session(db, session_id)


def derive_title(db, session_id):
    """从会话的第一条用户消息推导标题。

    标题取用户首条消息的第一行前 ``TITLE_MAX_CHARS`` 个字。

    只有图片没有文字的那一轮（用户直接丢图过来问）也算一条消息 ——
    这时标题是空的，用 ``IMAGE_ONLY_TITLE`` 兜底，否则这个会话在历史
    列表里会一直显示「未命名对话」。

    返回推导出来的标题；推不出来（还没发过消息）时返回空串。
    """
    row = db.conn.execute(
        "SELECT content, images_json FROM chat_messages "
        "WHERE session_id=? AND role='user' ORDER BY id LIMIT 1",
        (session_id,),
    ).fetchone()
    if not row:
        return ""
    text = (row[0] or "").strip()
    if text:
        return text.splitlines()[0][:TITLE_MAX_CHARS]
    # 只有图、没有字 —— 用「参考图」兜底。
    try:
        images = _loads(row[1], [])
    except Exception:
        images = []
    return IMAGE_ONLY_TITLE if images else ""


def sync_title(db, session_id):
    """标题还空着的时候，把它按首条用户消息补上。

    这是标题**实时**更新的关键：以前标题要等整轮对话结束
    （``routes.py`` 里的 ``touch_session``）才落库 —— 生成过程动辄几十秒，
    这期间历史列表里那条对话一直显示「未命名对话」，顶部的大标题也
    停在「新对话」。

    现在第一条用户消息一落库就调用它，标题立刻就有了。

    已经有标题的会话不动 —— 用户手动改过的名字不该被覆盖。
    """
    session = get_session(db, session_id)
    if not session:
        return None
    if (session.get("title") or "").strip():
        return session
    title = derive_title(db, session_id)
    if not title:
        return session
    db.conn.execute(
        "UPDATE chat_sessions SET title=? WHERE id=?",
        (title, session_id),
    )
    db.conn.commit()
    return get_session(db, session_id)


def retitle_from_message(db, session_id, previous_derived=""):
    """首条用户消息被**改写**之后，把标题重新推导一遍。

    「编辑重发」会删掉那条消息再重建一条 —— 标题是从首条用户消息推导
    出来的，所以改了它，标题也得跟着改，否则标题和内容对不上。

    但只动「自动推导出来的」标题：如果用户手动重命名过，这个标题
    就跟首条消息没关系了，不该被改回去。

    ``previous_derived`` 是**改写前**首条消息的推导结果，由调用方在
    删旧消息之前取到（消息删掉之后就取不到了）。当前标题跟它一致，
    说明这个标题是自动推导来的，可以跟着更新；不一致，说明用户手动
    改过，保持不动。
    """
    session = get_session(db, session_id)
    if not session:
        return None
    current = (session.get("title") or "").strip()
    if not current:
        # 还没标题 —— 直接按新的首条消息推导。
        return sync_title(db, session_id)
    if previous_derived and current != previous_derived:
        # 用户手动改过的标题 —— 不动。
        return session

    fresh = derive_title(db, session_id)
    if not fresh or fresh == current:
        return session
    db.conn.execute(
        "UPDATE chat_sessions SET title=? WHERE id=?",
        (fresh, session_id),
    )
    db.conn.commit()
    return get_session(db, session_id)


def touch_session(db, session_id, model=None):
    """更新会话的 ``updated_at``（以及可选的模型）。

    会话标题还是空的时候，用第一条用户消息填上。
    """
    session = get_session(db, session_id)
    if not session:
        return None
    title = session.get("title") or ""
    if not title:
        title = derive_title(db, session_id)
    fields = ["updated_at=?", "title=?"]
    values = [_now(), title]
    if model:
        fields.append("model=?")
        values.append(model)
    values.append(session_id)
    db.conn.execute(
        f"UPDATE chat_sessions SET {', '.join(fields)} WHERE id=?", values
    )
    db.conn.commit()
    return get_session(db, session_id)


def delete_session(db, session_id):
    """删除会话及其消息。返回是否删掉了东西。"""
    cursor = db.conn.execute("DELETE FROM chat_messages WHERE session_id=?", (session_id,))
    deleted_messages = cursor.rowcount
    cursor = db.conn.execute("DELETE FROM chat_references WHERE session_id=?", (session_id,))
    cursor = db.conn.execute("DELETE FROM chat_sessions WHERE id=?", (session_id,))
    deleted_session = cursor.rowcount
    db.conn.commit()
    return bool(deleted_session or deleted_messages)


# ── 引用（对话输入框里钉住的图库图片）───────────────────────────────
#
# 引用是「还没发出去」的状态 —— 用户把图库里的图钉在输入框上，
# 补一句话再一起发出去。
#
# 它以前只活在浏览器内存里：刷新一下就没了，切会话还会串（引用列表
# 不属于任何会话）。落到服务端后，引用跟着会话走。

def list_references(db, session_id):
    """这个会话钉住的引用，按钉入顺序。

    返回的是图片 id 的列表 —— 具体信息（文件名、缩略图）前端自己
    去 ``/api/images/{id}`` 取，或者用下面 ``get_references`` 的完整版。
    """
    rows = db.conn.execute(
        "SELECT image_id FROM chat_references WHERE session_id=? "
        "ORDER BY position, id",
        (session_id,),
    ).fetchall()
    return [row[0] for row in rows]


def get_references(db, session_id):
    """这个会话钉住的引用，带上图片的展示信息。

    已经从图库里删掉的图片会被跳过 —— 引用表里有它，但它已经没法
    作为参考图发出去了，留着只会让前端渲染一张裂图。
    """
    rows = db.conn.execute(
        "SELECT r.image_id, i.filename, i.width, i.height, i.format, i.rating "
        "FROM chat_references r "
        "JOIN images i ON i.id = r.image_id "
        "WHERE r.session_id=? ORDER BY r.position, r.id",
        (session_id,),
    ).fetchall()
    result = []
    for row in rows:
        fmt = (row[4] or "png").lower()
        if fmt == "jpg":
            fmt = "jpeg"
        result.append({
            "id": row[0],
            "title": row[1] or f"#{row[0]}",
            "url": f"/api/thumb/{row[0]}?w=300",
            "width": row[2],
            "height": row[3],
            "mimeType": f"image/{fmt}",
            "rating": row[5] or 0,
        })
    return result


def add_reference(db, session_id, image_id, position=None):
    """钉住一张图。同一张再钉一次是空操作。

    ``position`` 指定它排在第几位 —— 不给就排在最后。

    为什么要位置：批量画布的**基准主图**必须排在第一位。提示词里
    的「[图1]」指的是主图，而发给模型的图片是按引用顺序排的 ——
    主图不排第一，「[图1]」就对不上号了。
    """
    try:
        image_id = int(image_id)
    except (TypeError, ValueError):
        raise ValueError("image_id 必须是整数")
    if not db.get_image(image_id):
        raise ValueError(f"找不到 #{image_id} 这张图片")

    existing = db.conn.execute(
        "SELECT id FROM chat_references WHERE session_id=? AND image_id=?",
        (session_id, image_id),
    ).fetchone()
    if existing:
        # 已经钉过了 —— 但带了 ``position`` 就得**挪位置**。
        #
        # 批量画布换主图时，基准主图要挪到第一位。它本来就在引用
        # 列表里（去重逻辑不许重复钉），不挪的话顺序就错了，
        # 提示词里的「[图1]」会对不上号。
        if position is not None:
            try:
                slot = max(0, int(position))
            except (TypeError, ValueError):
                slot = None
            if slot is not None:
                db.conn.execute(
                    "UPDATE chat_references SET position=position+1 "
                    "WHERE session_id=? AND position>=? AND image_id<>?",
                    (session_id, slot, image_id),
                )
                db.conn.execute(
                    "UPDATE chat_references SET position=? "
                    "WHERE session_id=? AND image_id=?",
                    (slot, session_id, image_id),
                )
                db.conn.commit()
        return get_references(db, session_id)

    # 新钉的排在最后。
    row = db.conn.execute(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM chat_references "
        "WHERE session_id=?",
        (session_id,),
    ).fetchone()
    slot = row[0] or 0
    if position is not None:
        try:
            slot = max(0, int(position))
        except (TypeError, ValueError):
            slot = row[0] or 0
        # 插到中间的话，后面的统统往后挪一位。
        db.conn.execute(
            "UPDATE chat_references SET position=position+1 "
            "WHERE session_id=? AND position>=?",
            (session_id, slot),
        )
    db.conn.execute(
        "INSERT INTO chat_references(session_id, image_id, position, created_at) "
        "VALUES(?,?,?,?)",
        (session_id, image_id, slot, _now()),
    )
    db.conn.commit()
    return get_references(db, session_id)


def remove_reference(db, session_id, image_id):
    """移除一张引用。"""
    try:
        image_id = int(image_id)
    except (TypeError, ValueError):
        raise ValueError("image_id 必须是整数")
    db.conn.execute(
        "DELETE FROM chat_references WHERE session_id=? AND image_id=?",
        (session_id, image_id),
    )
    db.conn.commit()
    return get_references(db, session_id)


def clear_references(db, session_id):
    """清空这个会话的引用。"""
    db.conn.execute("DELETE FROM chat_references WHERE session_id=?", (session_id,))
    db.conn.commit()
    return []


# ── 消息 ───────────────────────────────────────────────────────────────

def append_message(db, session_id, role, content="", images=None, tool_calls=None,
                   turn_id="", reasoning="", assets=None, status="completed",
                   submission_id=""):
    """追加一条消息，返回它的 dict。"""
    cursor = db.conn.execute(
        "INSERT INTO chat_messages(session_id, role, content, images_json, "
        "tool_calls_json, created_at, turn_id, reasoning_text, assets_json, "
        "status, submission_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (
            session_id,
            role or "user",
            content or "",
            json.dumps(images or [], ensure_ascii=False),
            json.dumps(tool_calls or [], ensure_ascii=False),
            _now(),
            turn_id or "",
            reasoning or "",
            json.dumps(assets or [], ensure_ascii=False),
            status or "completed",
            submission_id or "",
        ),
    )
    db.conn.commit()
    return get_message(db, cursor.lastrowid)


# ── 卡片消息（批量生图）───────────────────────────────────────────────
#
# 卡片消息是搭在对话时间线上的一张卡 —— 批量生图的提取面板（贴链接 →
# 选方式 → 提取 → 看进度）。它不是一轮对话：模型从没说过这句话，
# 用户也没发过这条提问。
#
# 所以它用 ``role='batch'`` 存，而不是 user 或 assistant ——
# ``get_history_for_llm`` 只回放 user/assistant 两种角色，卡片天然
# **不会进入模型上下文**。这一点很重要：卡片里贴着一个亚马逊链接和
# 一堆提取出来的图，回灌给模型的话模型会以为用户在问这个链接，
# 然后自己去调 ``extract_amazon_images`` —— 白跑一遍。
#
# 卡片的状态（链接、方式、进度、提取结果）整条塞在 ``tool_calls_json``
# 里的一条**伪工具调用**中：那里本来就是「结构化的附加信息」的存放处，
# 前端 ``normalizeToolCall`` 已经会把它读出来，不必再加一列。

BATCH_CARD_ROLE = "batch"
BATCH_CARD_CALL = "batch.card"


def append_batch_message(db, session_id, card):
    """追加一张卡片消息，返回它的 dict。

    ``card`` 是前端的卡片状态::

        {"id": "local_x", "url": "https://amazon…", "mode": "aplus",
         "status": "extracting", "images": [...], "error": ""}

    ``images`` 里的每一项都带图库 id —— 服务端会重新校验一遍，
    查不到的直接丢掉。
    """
    payload = _normalize_batch_card(card)
    cursor = db.conn.execute(
        "INSERT INTO chat_messages(session_id, role, content, images_json, "
        "tool_calls_json, created_at, turn_id, reasoning_text, assets_json, "
        "status, submission_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
        (
            session_id,
            BATCH_CARD_ROLE,
            "",
            "[]",
            json.dumps([payload], ensure_ascii=False),
            _now(),
            "",
            "",
            "[]",
            "completed",
            "",
        ),
    )
    db.conn.commit()
    return get_message(db, cursor.lastrowid)


def update_batch_message(db, message_id, card):
    """更新一张卡片消息。返回它的 dict。"""
    payload = _normalize_batch_card(card)
    db.conn.execute(
        "UPDATE chat_messages SET tool_calls_json=? WHERE id=? AND role=?",
        (json.dumps([payload], ensure_ascii=False), message_id,
         BATCH_CARD_ROLE),
    )
    db.conn.commit()
    message = get_message(db, message_id)
    # 不是卡片（或者压根没有这条消息）—— 返回 ``None``，让路由回 404。
    #
    # 不能只看 ``get_message`` 有没有返回东西：那条消息可能是一条**用户
    # 消息**。UPDATE 里的 ``role=?`` 挡住了它，但返回值照样有 —— 于是
    # 端点会回 200，说「更新成功了」，其实什么都没改。
    if not message or message.get("role") != BATCH_CARD_ROLE:
        return None
    return message


def delete_batch_message(db, message_id):
    """删掉一张卡片消息。返回是否真的删了。

    只删**卡片**（``role='batch'``）—— 拿一条用户消息的 id 来调它必须
    删不掉，否则卡片端点就成了「删任意消息」的后门。

    卡片是搭在时间线上的一条气泡，但它不参与模型上下文
    （``get_history_for_llm`` 只回放 user/assistant），所以删掉它不会
    影响已经说过的话。
    """
    message = get_message(db, message_id)
    if not message or message.get("role") != BATCH_CARD_ROLE:
        return False
    cursor = db.conn.execute(
        "DELETE FROM chat_messages WHERE id=? AND role=?",
        (message_id, BATCH_CARD_ROLE))
    db.conn.commit()
    return bool(cursor.rowcount)


def get_batch_card(db, message_id):
    """取一张卡片的结构化状态。卡片不在（或不是卡片）时返回 ``None``。"""
    message = get_message(db, message_id)
    if not message or message.get("role") != BATCH_CARD_ROLE:
        return None
    trace = message.get("toolCalls") or []
    for call in trace:
        if call.get("name") == BATCH_CARD_CALL:
            return call.get("arguments") or {}
    return {}


def _normalize_batch_card(card):
    """把前端传来的卡片状态整理成一条**伪工具调用**。

    只留认识的字段 —— 前端多塞什么都不会进库。

    图片那一项额外做了**取整**：图库 id 是整数，传 ``"21"`` 或
    ``21.0`` 都应该指同一张图。
    """
    card = card or {}
    images = []
    for item in card.get("images") or []:
        if not isinstance(item, dict):
            continue
        try:
            image_id = int(item.get("id"))
        except (TypeError, ValueError):
            continue
        images.append({
            "id": image_id,
            "code": str(item.get("code") or ""),
            "category": str(item.get("category") or ""),
            "label": str(item.get("label") or ""),
            # A+ 的分组信息 —— 前端据此把横幅接成一条长版式。
            "group": item.get("group"),
            "isLastInGroup": bool(item.get("isLastInGroup")),
            "isAplus": bool(item.get("isAplus")),
            "url": "/api/thumb/%d" % image_id,
        })
    return {
        "id": str(card.get("id") or ""),
        "name": BATCH_CARD_CALL,
        "arguments": {
            # ``id`` 也要进 ``arguments`` —— 卡片的**全部**状态都在
            # 那一层里（``get_batch_card`` 返回的就是 ``arguments``）。
            # 留在外层的话，存进去再读出来就没了。
            "id": str(card.get("id") or ""),
            "url": str(card.get("url") or ""),
            "mode": str(card.get("mode") or "main"),
            "status": str(card.get("status") or "idle"),
            "error": str(card.get("error") or ""),
            "total": _as_int(card.get("total")),
            "processed": _as_int(card.get("processed")),
            "images": images,
            # 提取作业的 id —— 暂存区的增删查都要用它。
            #
            # 暂存的图**没有图库 id**（还没入库），所以它们不会被
            # ``images`` 收下 —— 刷新页面之后前端拿着 ``jobId`` 去
            # 重新问作业要暂存清单，图片就能重新显示出来。
            "jobId": str(card.get("jobId") or ""),
            # 图还在暂存区，等用户确认入库。
            "staged": bool(card.get("staged")),
        },
        "status": "success",
    }


def _as_int(value, default=0):
    """尽最大努力把一个值读成整数。读不出来就用默认值。

    卡片状态是前端给的 —— 传个 ``None`` 或者 ``"3"`` 不该让整个
    端点 500。
    """
    try:
        return int(value)
    except (TypeError, ValueError):
        return default


def get_message(db, message_id):
    row = db.conn.execute(
        "SELECT id, session_id, role, content, images_json, tool_calls_json, "
        "created_at, turn_id, reasoning_text, assets_json, status, submission_id, "
        "error, error_kind, error_retryable "
        "FROM chat_messages WHERE id=?",
        (message_id,),
    ).fetchone()
    if not row:
        return None
    return _message_row_to_dict(row)


def _message_row_to_dict(row):
    return {
        "id": row[0],
        "sessionId": row[1],
        "role": row[2] or "user",
        "text": row[3] or "",
        "images": _loads(row[4], []),
        "toolCalls": _loads(row[5], []),
        "createdAt": row[6] or "",
        "turnId": row[7] or "",
        "reasoning": row[8] or "",
        "assets": _loads(row[9], []),
        "status": row[10] or "completed",
        "submissionId": row[11] or "",
        # 失败原因。与 ``content`` 分开存 —— content 是正文，
        # 把错误文案塞进去会被下一轮当成助手说过的话回放给模型。
        "error": row[12] or "",
        "errorKind": row[13] or "",
        "errorRetryable": bool(row[14]) if len(row) > 14 else False,
        # 轮次状态与 token 用量（来自 ``chat_turns``）。只有助手消息
        # 有意义 —— 用户消息没有对应的轮次记录。
        "turnStatus": (row[15] or "") if len(row) > 15 else "",
        "usage": {
            "inputTokens": (row[16] or 0) if len(row) > 16 else 0,
            "outputTokens": (row[17] or 0) if len(row) > 17 else 0,
            "totalTokens": (row[18] or 0) if len(row) > 18 else 0,
        } if len(row) > 18 else None,
        # 精确的终止原因（``normal_stop`` / ``output_limit`` / …）。
        "stopReason": (row[19] or "") if len(row) > 19 else "",
    }


def get_messages(db, session_id):
    """取一个会话的全部消息，按时间正序。

    连上 ``chat_turns`` 一起取 —— 前端要显示「这一轮是怎么结束的」
    （正常完成 / 输出被截断 / 轮次超限 / 循环打转）和 token 用量。
    这些只存在轮次表里；没有它们，刷新页面后「回复可能没写完」
    这类提示就消失了。
    """
    rows = db.conn.execute(
        "SELECT m.id, m.session_id, m.role, m.content, m.images_json, "
        "m.tool_calls_json, m.created_at, m.turn_id, m.reasoning_text, "
        "m.assets_json, m.status, m.submission_id, m.error, m.error_kind, "
        "m.error_retryable, t.status, t.input_tokens, t.output_tokens, "
        "t.total_tokens, t.stop_reason "
        "FROM chat_messages m "
        "LEFT JOIN chat_turns t ON t.turn_id = m.turn_id "
        "WHERE m.session_id=? ORDER BY m.id",
        (session_id,),
    ).fetchall()
    return [_message_row_to_dict(row) for row in rows]


def get_context_window(db):
    """模型上下文窗口（token 数）。

    配置项 ``chat_context_window``；读不到就用默认 64000。
    """
    try:
        raw = db.get_setting("chat_context_window", "")
    except Exception:
        raw = ""
    try:
        window = int(raw)
    except (TypeError, ValueError):
        window = 0
    if window <= 0:
        window = ctx.DEFAULT_TOTAL_CONTEXT_TOKENS
    return window


def get_history_for_llm(db, session_id, limit=40, max_tokens=None):
    """把已存的消息还原成给 LLM 的历史。

    改造点：原来只回放纯文本，模型不知道上一轮调过什么工具。改成回放
    完整轮次 —— 助手消息的 ``tool_calls_json`` 还原成 OpenAI 的
    ``assistant(tool_calls)`` + ``tool`` 消息对。

    参考 99AI ``chat-turn-persistence.service.ts:836`` 的
    ``writeTurnInTransaction``：一次对话成对写两行，工具轨迹存在助手
    消息里。

    再往前一步：**不再用裸 ``limit`` 截断**。``limit`` 只作为「还原
    多少条」的上限，真正的裁剪交给 :func:`context.project_messages` ——
    它按 token 预算从最旧开始丢，而且保证 ``assistant(tool_calls)``
    与它的 ``tool`` 结果不被拆散（拆散会让上游直接 400）。

    移植自 99AI ``packages/runtime-core/src/message-assembler.ts`` 的
    ``groupAgentRuntimeMessages`` + ``projectAgentRuntimeMessages``。
    """
    messages = get_messages(db, session_id)
    history = []
    for message in messages[-limit:] if limit else messages:
        role = message["role"]
        if role not in ("user", "assistant"):
            continue
        trace = message.get("toolCalls") or []
        if role == "assistant" and trace:
            assistant_msg = {"role": "assistant", "content": message.get("text") or ""}
            assistant_msg["tool_calls"] = [{
                "id": call.get("id") or f"call_{index}",
                "type": "function",
                "function": {
                    "name": call.get("name") or "",
                    "arguments": json.dumps(call.get("arguments") or {},
                                           ensure_ascii=False),
                },
            } for index, call in enumerate(trace)]
            history.append(assistant_msg)
            for index, call in enumerate(trace):
                history.append({
                    "role": "tool",
                    "tool_call_id": call.get("id") or f"call_{index}",
                    "content": call.get("result") or "",
                })
            continue
        text = message.get("text") or ""
        if not text:
            continue
        history.append({"role": role, "content": text})

    # 序列修复：补齐缺失的 tool 结果、删掉孤儿 tool 消息。
    ctx.sanitize_message_sequence(history)

    if max_tokens is None:
        max_tokens = ctx.resolve_context_max_tokens(get_context_window(db))
    return ctx.project_messages(history, max_tokens)


# ── 轮次（turn）────────────────────────────────────────────────────────

def create_turn(db, session_id, turn_id, user_message_id=None,
                assistant_message_id=None, parent_turn_id=""):
    """建一个轮次记录。

    ``parent_turn_id`` 指向被替换/分支自的那一轮 —— 对齐 99AI 的
    ``parentTurnId``。
    """
    db.conn.execute(
        "INSERT OR REPLACE INTO chat_turns(turn_id, session_id, "
        "user_message_id, assistant_message_id, status, created_at, "
        "parent_turn_id) VALUES(?,?,?,?,?,?,?)",
        (turn_id, session_id, user_message_id, assistant_message_id,
         "running", _now(), parent_turn_id or ""),
    )
    db.conn.commit()
    return get_turn(db, turn_id)


def get_turn(db, turn_id):
    """取一个轮次。"""
    row = db.conn.execute(
        "SELECT turn_id, session_id, user_message_id, assistant_message_id, "
        "status, created_at, finished_at, tool_rounds_json, parent_turn_id, "
        "input_tokens, output_tokens, total_tokens, stop_reason "
        "FROM chat_turns WHERE turn_id=?", (turn_id,)
    ).fetchone()
    if not row:
        return None
    return {
        "turnId": row[0],
        "sessionId": row[1],
        "userMessageId": row[2],
        "assistantMessageId": row[3],
        "status": row[4] or "running",
        "createdAt": row[5] or "",
        "finishedAt": row[6] or "",
        "toolRounds": _loads(row[7], []),
        "parentTurnId": row[8] or "",
        "usage": {
            "inputTokens": row[9] or 0,
            "outputTokens": row[10] or 0,
            "totalTokens": row[11] or 0,
        },
        "stopReason": row[12] or "",
    }


def finish_turn(db, turn_id, status="completed", tool_rounds=None, usage=None,
                stop_reason=""):
    """收尾一个轮次。

    ``status`` 不只有 ``completed`` —— 对齐 99AI 的终止原因归一，
    可能是 ``length``（输出被截断）、``max_rounds``（轮次超限）、
    ``loop_detected``（工具打转）、``stopped``（用户中止）、``failed``。
    前端据此给不同的提示。

    ``usage`` 是本轮的 token 用量 ``{inputTokens, outputTokens,
    totalTokens}``。

    ``stop_reason`` 是精确的终止原因（``normal_stop`` /
    ``output_limit`` / ``ping_pong`` / ``malformed`` …）。它与
    ``status`` 分开存：``status`` 是归一后的状态，提示语需要的是
    原因本身。
    """
    fields = ["status=?", "finished_at=?"]
    values = [status, _now()]
    if tool_rounds is not None:
        fields.append("tool_rounds_json=?")
        values.append(json.dumps(tool_rounds, ensure_ascii=False))
    if usage:
        fields.append("input_tokens=?")
        values.append(int(usage.get("inputTokens") or 0))
        fields.append("output_tokens=?")
        values.append(int(usage.get("outputTokens") or 0))
        fields.append("total_tokens=?")
        values.append(int(usage.get("totalTokens") or 0))
    if stop_reason:
        fields.append("stop_reason=?")
        values.append(stop_reason)
    values.append(turn_id)
    db.conn.execute(
        f"UPDATE chat_turns SET {', '.join(fields)} WHERE turn_id=?", values
    )
    db.conn.commit()
    return get_turn(db, turn_id)


def update_assistant_message(db, message_id, content=None, reasoning=None,
                              assets=None, tool_calls=None, status=None,
                              error=None, error_kind=None, error_retryable=None):
    """流式期间增量更新助手消息。

    只更新传了的字段 —— 流式期间每次 delta 都重写整条消息会拖慢，
    调用方按节流频率调用它即可。

    ``error`` / ``error_kind`` / ``error_retryable`` 记录失败原因，
    与 ``content`` 分开 —— ``content`` 是正文，失败时它应该留空。
    """
    fields = []
    values = []
    if content is not None:
        fields.append("content=?")
        values.append(content)
    if reasoning is not None:
        fields.append("reasoning_text=?")
        values.append(reasoning)
    if assets is not None:
        fields.append("assets_json=?")
        values.append(json.dumps(assets, ensure_ascii=False))
    if tool_calls is not None:
        fields.append("tool_calls_json=?")
        values.append(json.dumps(tool_calls, ensure_ascii=False))
    if status is not None:
        fields.append("status=?")
        values.append(status)
    if error is not None:
        fields.append("error=?")
        values.append(error)
    if error_kind is not None:
        fields.append("error_kind=?")
        values.append(error_kind)
    if error_retryable is not None:
        fields.append("error_retryable=?")
        values.append(1 if error_retryable else 0)
    if not fields:
        return None
    values.append(message_id)
    db.conn.execute(
        f"UPDATE chat_messages SET {', '.join(fields)} WHERE id=?", values
    )
    db.conn.commit()
    return get_message(db, message_id)


def find_by_submission_id(db, session_id, submission_id):
    """按幂等提交号查已存在的用户消息。

    前端每次发送都带一个 ``submissionId``。网络重试或用户连点两次时，
    第二次会被这里挡住，不会重复落库。

    参考 99AI ``chat-turn-persistence.service.ts:734`` 的
    ``findDuplicateTurn``。
    """
    if not submission_id:
        return None
    # The column list has to match ``get_message``'s -- ``_message_row_to_dict``
    # indexes up to row[12] ("error"), so a shorter list blew up with
    # "tuple index out of range" and the whole send endpoint 500'd on a
    # duplicate submission (exactly the case this function exists for).
    row = db.conn.execute(
        "SELECT id, session_id, role, content, images_json, tool_calls_json, "
        "created_at, turn_id, reasoning_text, assets_json, status, submission_id, "
        "error, error_kind, error_retryable "
        "FROM chat_messages WHERE session_id=? AND submission_id=? "
        "ORDER BY id LIMIT 1",
        (session_id, submission_id),
    ).fetchone()
    if not row:
        return None
    return _message_row_to_dict(row)


def delete_message(db, message_id):
    """删掉一条消息。返回是否真的删了。"""
    cursor = db.conn.execute(
        "DELETE FROM chat_messages WHERE id=?", (message_id,))
    db.conn.commit()
    return bool(cursor.rowcount)


def update_message_turn(db, message_id, turn_id):
    """把一条消息挂到另一个轮次上。

    重新生成时，后端会为新回答建一个**新**的 ``turn_id``，但产生它的
    用户消息还留在旧轮次里。前端靠「用户消息与助手消息共享同一个
    ``turn_id``」来配对一问一答，所以这里必须把用户消息也迁到新轮次，
    否则重新生成的答案在时间线上就配不上自己的问题。
    """
    db.conn.execute(
        "UPDATE chat_messages SET turn_id=? WHERE id=?", (turn_id or "", message_id))
    db.conn.commit()
    return get_message(db, message_id)


# ── 编辑重发与分支 ─────────────────────────────────────────────────────
#
# 移植自 99AI ``server/src/modules/chat/chat-turn-persistence.service.ts``：
# ``replaceRequestOf``（读 ``replaceFromCid``）、
# ``assertReplaceableInTransaction``（预检）、
# ``replaceFromCidInTransaction``（在写新轮的同一事务里删掉旧回合）。
#
# Magpie 是单机 SQLite，没有事务管理器，但「删旧的 + 建新的」这一步
# 由路由层的进程内锁串行化（见 ``routes.py`` 的 ``_EDIT_LOCKS``），
# 效果与 99AI 的会话写锁一致。

def replace_from_message(db, session_id, message_id):
    """删掉该消息**及之后**的所有消息与轮次，返回删掉的消息数。

    这是「编辑重发」的底层操作：用户在第 3 条消息处改了问题，
    那么第 3 条之后的所有问答都不再成立。

    99AI 那边是在写新轮次的同一事务里做这件事，失败回滚时旧问答
    保留。Magpie 分两步：路由层先删旧轮次，再走正常的发送流程建
    新轮次 —— 中间失败会留下「删了旧的但新的没建起来」的窗口，
    所以路由层要用锁把整个编辑流程串起来。
    """
    rows = db.conn.execute(
        "SELECT id FROM chat_messages WHERE session_id=? AND id>=? ORDER BY id",
        (session_id, message_id),
    ).fetchall()
    if not rows:
        return 0
    ids = [row[0] for row in rows]
    placeholders = ",".join("?" * len(ids))
    db.conn.execute(
        f"DELETE FROM chat_messages WHERE id IN ({placeholders})", ids)
    db.conn.execute(
        f"DELETE FROM chat_turns WHERE user_message_id IN ({placeholders}) "
        f"OR assistant_message_id IN ({placeholders})", ids + ids)
    db.conn.commit()
    return len(ids)


def find_turn_by_message(db, message_id):
    """找一条消息所属的轮次。找不到返回 ``None``。"""
    row = db.conn.execute(
        "SELECT turn_id FROM chat_messages WHERE id=?", (message_id,)).fetchone()
    if not row or not row[0]:
        return None
    return get_turn(db, row[0])


def copy_session_up_to(db, session_id, message_id, title=""):
    """从某条消息处复制出一个新会话，返回新会话的 dict。

    这是「分支」：保留到第 N 条消息为止的对话，另起一条线继续，
    而不是把原会话改掉。对齐 99AI 的 ``parentTurnId`` 树形结构 ——
    新会话的第一个轮次会记住自己是从哪个轮次分出来的。
    """
    source = get_session(db, session_id)
    if not source:
        return None
    new_session = create_session(
        db, title=title or f"{source.get('title') or '对话'} (分支)",
        agent_name=source.get("agentName") or "chat",
        model=source.get("model") or "",
    )
    new_id = new_session["id"]

    rows = db.conn.execute(
        "SELECT id, role, content, images_json, tool_calls_json, created_at, "
        "turn_id, reasoning_text, assets_json, status, error, error_kind, "
        "error_retryable FROM chat_messages "
        "WHERE session_id=? AND id<=? ORDER BY id",
        (session_id, message_id),
    ).fetchall()

    # 插入新成交记录时要建立「旧 id → 新 id」的映射。
    #
    # ``chat_messages.id`` 是主键、自增，新会话里的新文件
    # 会取得新 id。``chat_turns`` 里存的却是旧 id，
    # 不建这层映射的话，轮次记录会指向别的会话的应答。
    id_map = {}
    for row in rows:
        # ``row[0]`` 是旧的主键 id —— 新会话里的行会拿到新 id，
        # 所以要把它从待插入的列里剔掉（INSERT 的列清单里没有 id）。
        # 少剔一个就会变成「13 个占位符塞 14 个值」，
        # sqlite3 直接抛 ``Incorrect number of bindings supplied``。
        cur = db.conn.execute(
            "INSERT INTO chat_messages(session_id, role, content, images_json, "
            "tool_calls_json, created_at, turn_id, reasoning_text, assets_json, "
            "status, error, error_kind, error_retryable) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (new_id,) + tuple(row[1:]),
        )
        id_map[row[0]] = cur.lastrowid

    # 轮次记录也要一起拷。分支会话只是把页面另起一份，
    # 原会话保持不动。
    #
    # 只拷 ``chat_messages`` 会把工具轨迹、终止原因、
    # token 统计全都丢在门外 —— 分支出来的会话就成了一具空壳。
    # 只拷「截止到这条消息为止」的轮次。
    #
    # 轮次是用消息 id 关联的，所以这里按关联的用户消息 id 过滤 ——
    # 否则会把后面的轮次也拖进分支，会话里就出现了「没有问句的回答」。
    turn_rows = db.conn.execute(
        "SELECT turn_id, user_message_id, assistant_message_id, parent_turn_id, "
        "input_tokens, output_tokens, total_tokens, status, created_at, "
        "finished_at, tool_rounds_json, stop_reason FROM chat_turns "
        "WHERE session_id=? AND (user_message_id IS NULL OR user_message_id<=?) "
        "ORDER BY created_at",
        (session_id, message_id),
    ).fetchall()

    # ``chat_turns.turn_id`` 是全局主键，跨会话不能重名。
    #
    # 分支出来的轮次要换成新的 turn_id，同时把消息行上的
    # ``turn_id`` 一并改掉 —— 消息与轮次之间靠这个字段对齐。
    # ``parent_turn_id`` 保留原会话的 turn_id：它记的正是
    # 「这一轮是从哪儿分出来的」。
    for row in turn_rows:
        (turn_id, user_mid, assistant_mid, parent, tin, tout, ttot,
         status, created_at, finished_at, tool_rounds, stop_reason) = row
        new_turn_id = f"turn_{uuid.uuid4().hex[:12]}"
        db.conn.execute(
            "INSERT INTO chat_turns(session_id, turn_id, user_message_id, "
            "assistant_message_id, parent_turn_id, input_tokens, "
            "output_tokens, total_tokens, status, created_at, finished_at, "
            "tool_rounds_json, stop_reason) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (new_id, new_turn_id,
             id_map.get(user_mid), id_map.get(assistant_mid),
             turn_id, tin, tout, ttot, status, created_at, finished_at,
             tool_rounds, stop_reason),
        )
        # 消息上的 turn_id 要跟着换成新 id。
        for mid in (id_map.get(user_mid), id_map.get(assistant_mid)):
            if not mid:
                continue
            db.conn.execute(
                "UPDATE chat_messages SET turn_id=? WHERE id=? AND session_id=?",
                (new_turn_id, mid, new_id),
            )
    db.conn.commit()
    return get_session(db, new_id)


# ── 提交指纹 ───────────────────────────────────────────────────────────
#
# 移植自 99AI ``chat-turn-persistence.service.ts:734`` 的
# ``findDuplicateTurn``：同一个 ``submissionId`` 若内容摘要不同，
# 说明客户端把 id 用在了另一项请求上 —— 要报冲突，不能当成重复吞掉。

def submission_fingerprint(text="", images=None, model="", scope=None):
    """算一条提交的摘要（sha256 十六进制）。

    同样的 ``submissionId`` + 同样的内容 → 幂等重试；
    同样的 ``submissionId`` + 不同的内容 → 冲突。
    """
    import hashlib
    payload = json.dumps({
        "text": text or "",
        "images": images or [],
        "model": model or "",
        "scope": scope or {},
    }, ensure_ascii=False, sort_keys=True, default=str)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def set_submission_fingerprint(db, message_id, fingerprint):
    """给一条已落库的消息补上提交摘要。"""
    if not fingerprint:
        return
    db.conn.execute(
        "UPDATE chat_messages SET submission_fp=? WHERE id=?",
        (fingerprint, message_id))
    db.conn.commit()


def get_submission_fingerprint(db, message_id):
    """读一条消息的提交摘要。"""
    row = db.conn.execute(
        "SELECT submission_fp FROM chat_messages WHERE id=?",
        (message_id,)).fetchone()
    return (row[0] if row else "") or ""


def recover_orphaned_turns(db):
    """启动时把「卡在生成中」的轮次收敛成中断态。

    移植自 99AI ``chat-turn-persistence.service.ts:296`` 的
    ``recoverOrphanedTurns``。

    服务重启后，之前正在生成的助手消息会永远停在「生成中」——
    前端一直转圈，用户只能刷新。启动时把它们统一标成失败/中断，
    并写清原因。
    """
    now = _now()
    messages = db.conn.execute(
        "SELECT id FROM chat_messages WHERE status IN ('generating', 'running')"
    ).fetchall()
    for row in messages:
        db.conn.execute(
            "UPDATE chat_messages SET status='failed', error=?, error_kind=?, "
            "error_retryable=1 WHERE id=?",
            ("服务重启，上次生成已中断", "interrupted", row[0]))
    turns = db.conn.execute(
        "SELECT turn_id FROM chat_turns WHERE status='running'").fetchall()
    for row in turns:
        # 状态用 ``failed`` 而不是另造一个 ``interrupted`` ——
        # 前端的 ``normalizeTurnStatus`` 只认 completed / failed /
        # generating 三种。给它一个不认识的词，界面会把中断的轮次
        # 当成「正常完成」显示。
        db.conn.execute(
            "UPDATE chat_turns SET status='failed', finished_at=?, "
            "stop_reason='interrupted' WHERE turn_id=?", (now, row[0]))
    db.conn.commit()
    return {"messages": len(messages), "turns": len(turns)}
