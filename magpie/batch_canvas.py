"""批量生图画布的读写。

画布 = 一组生成卡片。卡片是**编排**，任务才是**执行** ——
``batch_canvas_cards.task_id`` 是两者的桥：卡片提交后拿到 task_id，
之后进度就靠它和队列对上号。

这一层不碰生成链路 —— 提交仍然是 ``task_queue.create_task``，
所以队列面板、进度卡、事件流全是现成的。
"""

from __future__ import annotations

import json
import uuid


STATUS_READY = "ready"
STATUS_GENERATING = "generating"
STATUS_COMPLETED = "completed"
STATUS_FAILED = "failed"

# 历史画布的悬停预览最多带多少张产出图。
#
# 为什么有上限：一张画布可能出了几十张图，预览面板是一屏那么大的
# 小方块 —— 全带上既拉不动（每张都是一次缩略图请求），用户也看
# 不过来。多出来的用「+N」表示。
RESULT_IMAGE_LIMIT = 12

# _card_result_columns 的结果缓存（error 列在迁移期就定型，运行中不变）。
_CARD_RESULT_COLS_CACHE = {}


def _params(raw):
    if isinstance(raw, dict):
        return raw
    try:
        parsed = json.loads(raw or "{}")
    except (TypeError, ValueError):
        return {}
    return parsed if isinstance(parsed, dict) else {}


def assign_ref_image_ids(ref_ids, count):
    """把参考图池分配给 N 张卡片 —— 每张卡都有一张参考图。

    为什么要「轮着分」而不是「按序号取」：
    参考图池里的图往往**比卡片少** —— 用户池子里只有一张主图和一张
    参考图，却要裂变出六张卡片。按序号取的话，前面的卡拿到了参考图，
    后面的卡 ``refImageId`` 全是 ``None`` —— 界面上那些卡的「图2」位置
    是**空的**，用户看着像没绑上参考图。

    轮着分（``refs[i % len(refs)]``）就对了：一张参考图被六张卡共用，
    每张卡都绑上了它，界面上的「图1 + 图2」配对浮层也是满的。

    参考图比卡片还多的时候，行为不变 —— 一张卡一张参考图，按顺序
    覆盖，多出来的参考图不用。

    返回长度是 ``count`` 的列表；没有参考图时是等长的 ``None``。
    """
    ids = [i for i in (ref_ids or []) if i is not None]
    if not ids:
        return [None] * max(0, int(count or 0))
    total = max(0, int(count or 0))
    return [ids[index % len(ids)] for index in range(total)]


# 卖点图是池子里唯一的「一卡一张」槽位：其余槽位（四视图/人物/调性/旧
# 参考图）是每张卡都要看的版式/人物/氛围依据，裂变时整池跟着卡走；卖点
# 图却是**这张卡要复刻的那一张**，全部塞进每张卡的参考图只会让模型把
# 卖点认混。所以分区挂载：common 整池挂，selling 按卡轮询挂一张。
_SELLING_SLOT_TYPE = "sellingPoint"
_SELLING_CATEGORIES = {"卖点图", "卖点"}


def is_selling_point_ref(ref):
    """这条池子记录是不是卖点图（slotType 与 category 双路兜底）。"""
    if not isinstance(ref, dict):
        return False
    slot_type = str(ref.get("slotType") or ref.get("slot_type") or "")
    if slot_type == _SELLING_SLOT_TYPE:
        return True
    return str(ref.get("category") or "") in _SELLING_CATEGORIES


def _ref_entry_id(ref):
    """池子条目（dict 或裸 id）→ 图库 id，取不到返回 None。"""
    raw = ref.get("id") if isinstance(ref, dict) else ref
    if raw is None or raw == "":
        return None
    try:
        return int(raw)
    except (TypeError, ValueError):
        return raw


def split_pool_refs(refs, main_image_id=None):
    """把图池分区为 ``(common_ids, selling_ids)``。

    - 卖点图（slotType/category 任一命中）进 ``selling_ids``，其余进
      ``common_ids``；
    - 等于主图的条目剔除（主图由卡片单独挂，避免挂两次）；
    - 保序、按 id 去重。

    裂变建卡的四个入口（本地裂变 / AI 裂变 / 技能生成 / 助手分发）
    共用这份分区规则，改规则只改这一处。
    """
    main_id = _ref_entry_id(main_image_id) if main_image_id is not None else None
    common_ids = []
    selling_ids = []
    seen = set()
    for ref in refs or []:
        entry_id = _ref_entry_id(ref)
        if entry_id is None:
            continue
        key = str(entry_id)
        if key in seen:
            continue
        seen.add(key)
        if main_id is not None and str(entry_id) == str(main_id):
            continue
        if is_selling_point_ref(ref):
            selling_ids.append(entry_id)
        else:
            common_ids.append(entry_id)
    return common_ids, selling_ids


def card_refs(main_image_id, common_ids, selling_ids, index):
    """第 ``index`` 张裂变卡要挂的参考图列表（``params.refs`` 形态）。

    = 主图（如有） + 全部 common 图 + 本卡轮到的那 1 张卖点图
    （``selling_ids[index % len]``，卡比卖点图多时循环复用）；没有卖点
    图时只有前两段。主图重复出现时只挂一次。

    注意语义变化：提示词里的 ``[图N]`` 按这张卡自己的 refs 顺序编号，
    没挂到本卡的图N 标记在生成时会被丢弃 —— 这正是「每卡一张卖点图」
    想要的效果，不做标记重编号。
    """
    refs = []
    seen = set()

    def _append(image_id):
        if image_id is None or image_id == "":
            return
        key = str(image_id)
        if key in seen:
            return
        seen.add(key)
        refs.append({"kind": "id", "value": str(image_id)})

    _append(main_image_id)
    for image_id in common_ids or []:
        _append(image_id)
    selling_ids = list(selling_ids or [])
    if selling_ids:
        try:
            position = int(index or 0)
        except (TypeError, ValueError):
            position = 0
        _append(selling_ids[position % len(selling_ids)])
    return refs


def merge_card_params(canvas_params, card_overrides, card_params=None):
    """画布默认值 + 卡片 overrides → 这张卡真正拿去生成的参数。

    **这是唯一一份合并规则** —— 前端（画布参数条、卡片选择器）和
    后端（生成 payload）都必须走它，否则两边算出来的参数会漂移，
    用户看到的比例和真正发出去的比例就对不上。

    优先级（从低到高）：

        1. 卡片存的完整参数（``card_params``）—— 老卡片上带的历史值，
           只在**别的都没有**时才用；
        2. 画布级的默认值（``canvas_params``）—— 顶部生成参数条改的；
        3. 卡片自己的 overrides（``card_overrides``）—— 用户在这张卡上
           显式改过的，优先级最高。

    所以「卡片没单独改过」时，它**完全跟着顶部走** —— 顶部换了型号
    或比例，所有没被单独改过的卡片都跟着换。

    ``refs`` 这种「不属于生成参数」的键原样带过去 —— 它们不是选项，
    是这张卡绑定的参考图。
    """
    merged = {}

    def apply(source):
        if not isinstance(source, dict):
            return
        for key, value in source.items():
            if value is None:
                continue
            merged[key] = value

    apply(card_params)     # 1) 卡片存的历史值 —— 最低
    apply(canvas_params)   # 2) 顶部的默认值 —— 覆盖它
    apply(card_overrides)  # 3) 用户在这张卡上改的 —— 最高

    # 数量走**单独的规则** —— 它跟别的参数不一样。
    #
    # 卡片存的 ``count`` 是建卡时的旧快照，不该比用户后来在顶部选的
    # 更权威；而用户在这张卡上单独改的数量又该压过顶部的。
    #
    #     overrides.count  >  canvas.count  >  card.count
    #
    # 前端（``cardParams``）用的一模一样的规则 —— 两边算出来的数量
    # 必须一致，否则用户看到「1 个」而实际发出去 3 个。
    if isinstance(card_overrides, dict) and card_overrides.get("count") is not None:
        merged["count"] = card_overrides["count"]
    elif isinstance(canvas_params, dict) and canvas_params.get("count") is not None:
        merged["count"] = canvas_params["count"]
    return merged


def list_canvases(db):
    """列出所有画布 —— 「历史画布」下拉弹窗用的就是这份数据。

    每条都带上**卡片数**和**出图数**。

    为什么：光有 id 和时间戳，用户在历史列表里根本认不出哪张是
    「上次做了一半的那张」。他记得的是「那张有 6 张卡、出了 4 张图
    的画布」—— 所以这两个计数得直接摆在他眼前。

    ``folderName`` 是画布的目标项目名 —— 用户在图库里换项目工作，
    历史画布按项目分组看才认得出来。

    ``resultImageIds`` 是这张画布**已经产出的图**（图库 id）—— 悬停
    预览靠它把「这张画布里有什么图」直接摆出来。

    为什么单独查一次而不是用子查询拼字符串：那串 id 要在 Python
    侧去重、截断、变成整数列表，而 ``GROUP_CONCAT`` 给回来的是一
    坨字符串，拆起来还得处理分隔符和空值 —— 不如一次把行取出来
    在 Python 里分组。画布和卡片都不多，这点内存换来的清晰是划算的。
    """
    rows = db.conn.execute(
        "SELECT c.id, c.name, c.folder_id, c.created_at, c.updated_at,"
        "       (SELECT COUNT(*) FROM batch_canvas_cards k"
        "         WHERE k.canvas_id=c.id),"
        # 出了多少张图 —— **数结果子表**，不是数「有主结果的卡」。
        # 一张卡出 4 张图算 4 张，不是 1 张。老卡片（子表里没有行）
        # 仍然按卡片自己的 ``result_image_id`` 算。
        "       (SELECT COUNT(DISTINCT r.image_id) FROM batch_canvas_card_results r"
        "         JOIN batch_canvas_cards k ON k.id = r.card_id"
        "         WHERE k.canvas_id=c.id AND r.image_id IS NOT NULL)"
        "       + (SELECT COUNT(*) FROM batch_canvas_cards k"
        "         WHERE k.canvas_id=c.id AND k.result_image_id IS NOT NULL"
        "           AND NOT EXISTS (SELECT 1 FROM batch_canvas_card_results r2"
        "                             WHERE r2.card_id = k.id)),"
        "       f.name"
        "  FROM batch_canvases c"
        "  LEFT JOIN folders f ON f.id = c.folder_id"
        # 排序的兜底键：**同一秒里更新的画布必须有确定的次序** ——
        # ``updated_at`` 只精确到秒，只按它排的话顺序会随着刷新
        # 抖动，用户刚记住的位置就跑了。
        " ORDER BY c.updated_at DESC, c.created_at DESC, c.id DESC").fetchall()

    # 每张画布的产出图 —— 按卡片的 ``slot`` 排序（画布上的顺序），
    # 去重（同一张图可能被多张卡引用），截断到 ``RESULT_IMAGE_LIMIT``。
    #
    # 产出图来自**两个地方**：结果子表（一张卡出多张时，每张都在那儿）
    # 和卡片自己的 ``result_image_id``（老卡片，子表里没有行）。
    # 两边都收，然后去重。
    image_rows = db.conn.execute(
        "SELECT c.canvas_id, c.slot, r.image_id"
        "  FROM batch_canvas_card_results r"
        "  JOIN batch_canvas_cards c ON c.id = r.card_id"
        " WHERE r.image_id IS NOT NULL"
        " ORDER BY c.canvas_id ASC, c.slot ASC, r.slot ASC").fetchall()
    legacy_rows = db.conn.execute(
        "SELECT canvas_id, slot, result_image_id"
        "  FROM batch_canvas_cards"
        " WHERE result_image_id IS NOT NULL"
        "   AND NOT EXISTS (SELECT 1 FROM batch_canvas_card_results r2"
        "                     WHERE r2.card_id = batch_canvas_cards.id)"
        " ORDER BY canvas_id ASC, slot ASC").fetchall()
    images_by_canvas = {}
    for canvas_id, _slot, image_id in list(image_rows) + list(legacy_rows):
        if not image_id:
            continue
        bucket = images_by_canvas.setdefault(canvas_id, [])
        if len(bucket) >= RESULT_IMAGE_LIMIT:
            # 这张画布的产出图已经够看了 —— 后面的跳过，但**别的**
            # 画布还得继续收集，所以不能 ``break``。
            continue
        # 去重 —— 同一张图挂在多张卡上是常事（复制卡片的场景）。
        if image_id in bucket:
            continue
        bucket.append(image_id)

    return [{"id": r[0], "name": r[1] or "", "folderId": r[2],
             "createdAt": r[3], "updatedAt": r[4],
             # 有几张卡片 / 出了几张图 —— 历史列表里的「一眼认得出」。
             "cardCount": int(r[5] or 0),
             "resultCount": int(r[6] or 0),
             "folderName": r[7] or "",
             # 产出图的 id —— 悬停预览直接拿它拼缩略图。
             "resultImageIds": images_by_canvas.get(r[0], [])}
            for r in rows]


def rename_canvas(db, canvas_id, name):
    """给画布改个名字。

    历史列表里一排「批量画布 2026/11/23 10:32」是分不清的 ——
    用户得能给它们起名（「双十一主图」「A+ 裂变」）。
    """
    row = db.conn.execute(
        "SELECT id FROM batch_canvases WHERE id=?", (canvas_id,)).fetchone()
    if not row:
        return None
    text = str(name or "").strip()
    db.conn.execute(
        "UPDATE batch_canvases SET name=?, "
        "updated_at=datetime('now','localtime') WHERE id=?",
        (text or "未命名批量画布", canvas_id))
    db.conn.commit()
    return get_canvas(db, canvas_id)


def delete_canvas(db, canvas_id):
    """删掉一张画布（连同它的卡片和参考图池）。

    四张表都要清 —— 卡片、结果和池子都是**从属于**画布的，
    留着它们就是一堆没人认领的孤儿行。

    卡片上的 ``result_image_id`` 指向的是**图库里的图** ——
    那些图是用户的成果，不跟着画布一起消失。
    """
    row = db.conn.execute(
        "SELECT id FROM batch_canvases WHERE id=?", (canvas_id,)).fetchone()
    if not row:
        return False
    # 结果子表是**从属于卡片**的 —— 先按卡片清掉，再删卡片。
    db.conn.execute(
        "DELETE FROM batch_canvas_card_results WHERE card_id IN"
        " (SELECT id FROM batch_canvas_cards WHERE canvas_id=?)",
        (canvas_id,))
    db.conn.execute(
        "DELETE FROM batch_canvas_cards WHERE canvas_id=?", (canvas_id,))
    db.conn.execute(
        "DELETE FROM batch_canvas_refs WHERE canvas_id=?", (canvas_id,))
    db.conn.execute("DELETE FROM batch_canvases WHERE id=?", (canvas_id,))
    db.conn.commit()
    return True


def create_canvas(db, name="", folder_id=None):
    canvas_id = "canvas-" + uuid.uuid4().hex[:12]
    db.conn.execute(
        "INSERT INTO batch_canvases(id, name, folder_id) VALUES(?,?,?)",
        (canvas_id, name or "未命名批量画布", folder_id))
    db.conn.commit()
    return get_canvas(db, canvas_id)


def set_canvas_folder(db, canvas_id, folder_id):
    """改画布的**目标项目** —— 画布上生成的图落到这个项目里。

    为什么画布要记着这个：

      * 用户在图库里选中了项目 A → 进批量画布 → 生成的图应该
        落在 A 里，而不是「所有图片」；
      * 画布是**持久的** —— 明天再打开这张画布，图还该落进 A。

    ``folder_id`` 传 ``None`` 表示「不指定项目」—— 图落进未分类
    库（等价于「所有图片」里的散图）。这跟用户在图库里停在
    「所有图片」是一致的。

    **不动** ``updated_at`` —— 换项目不算「这张画布有了新内容」。
    加载一张画布时前端会自动把项目同步过来（``syncCanvasFolder``），
    要是这里刷新了时间戳，用户每切一张画布它就顶到历史列表第一
    位，列表顺序就在他手底下不停重排。
    """
    row = db.conn.execute(
        "SELECT id FROM batch_canvases WHERE id=?", (canvas_id,)).fetchone()
    if not row:
        return None
    db.conn.execute(
        "UPDATE batch_canvases SET folder_id=? WHERE id=?",
        (folder_id, canvas_id))
    db.conn.commit()
    return get_canvas(db, canvas_id)


def get_canvas(db, canvas_id):
    row = db.conn.execute(
        "SELECT id, name, folder_id, params_json, created_at, updated_at,"
        "       main_image_id, global_prompt, global_prompt_applied, chat_session_id "
        "FROM batch_canvases WHERE id=?", (canvas_id,)).fetchone()
    if not row:
        return None
    return {"id": row[0], "name": row[1] or "", "folderId": row[2],
            "params": _params(row[3]),
            "createdAt": row[4], "updatedAt": row[5],
            "mainImageId": row[6],
            "globalPrompt": row[7] or "",
            # 已经套用到卡片上的那一份 —— 跟 ``globalPrompt`` 比一下
            # 就知道「改了但还没套用」。
            "globalPromptApplied": row[8] or "",
            "chatSessionId": row[9] or "",
            "cards": list_cards(db, canvas_id)}


def get_canvas_by_session(db, session_id):
    """按绑定的 chat 会话反查画布（回合结束落卡挂钩用）。"""
    if not session_id:
        return None
    row = db.conn.execute(
        "SELECT id FROM batch_canvases WHERE chat_session_id=?",
        (session_id,)).fetchone()
    return get_canvas(db, row[0]) if row else None


def set_canvas_chat_session(db, canvas_id, session_id):
    """把画布绑定到一条 chat 会话（或解绑 / 换成新会话）。"""
    row = db.conn.execute(
        "SELECT id FROM batch_canvases WHERE id=?", (canvas_id,)).fetchone()
    if not row:
        return None
    db.conn.execute(
        "UPDATE batch_canvases SET chat_session_id=? WHERE id=?",
        (session_id or "", canvas_id))
    db.conn.commit()
    return get_canvas(db, canvas_id)


def ensure_text_session(db, canvas):
    """确保画布有一条绑定的文本对话会话，返回 ``session_id``。

    会话用 ``batch-canvas`` Agent 建在 ``chat_sessions`` 里 —— 与图库
    助手共用同一套会话、消息、事件流和停止机制，所以刷新页面 / 切走
    再回来都能接着聊。
    """
    from magpie.chat import store as chat_store

    existing = (canvas or {}).get("chatSessionId") or ""
    if existing and chat_store.get_session(db, existing):
        return existing
    canvas_id = (canvas or {}).get("id") or ""
    name = (canvas or {}).get("name") or "未命名批量画布"
    session = chat_store.create_session(
        db, title="画布 · " + name, agent_name="batch-canvas",
        canvas_id=canvas_id)
    set_canvas_chat_session(db, canvas_id, session["id"])
    return session["id"]


def _canvas_session_title(canvas):
    return "画布 · " + ((canvas or {}).get("name") or "未命名批量画布")


def _backfill_legacy_canvas_sessions(db, canvas):
    """把本功能上线前建的画布会话补上 canvas_id。

    老会话只有标题「画布 · <画布名>」和当时的绑定能认出来。认定的
    条件收紧为：还没被任何画布绑定（``chat_session_id`` 不指向它）、
    canvas_id 为空、标题与本画布名完全一致 —— 补完之后它就只属于
    这张画布了，不会再被另一张同名画布捞走。
    """
    canvas_id = (canvas or {}).get("id") or ""
    if not canvas_id:
        return
    db.conn.execute(
        "UPDATE chat_sessions SET canvas_id=? "
        "WHERE agent_name='batch-canvas' AND COALESCE(canvas_id,'')='' "
        "AND title=? AND id NOT IN "
        "(SELECT chat_session_id FROM batch_canvases "
        " WHERE COALESCE(chat_session_id,'')<>'')",
        (canvas_id, _canvas_session_title(canvas)),
    )
    db.conn.commit()


def session_belongs_to_canvas(db, canvas, session):
    """这条会话是不是这张画布的文本生成历史之一。"""
    if not canvas or not session:
        return False
    if (session.get("agentName") or "") != "batch-canvas":
        return False
    canvas_id = canvas.get("id") or ""
    if (session.get("canvasId") or "") == canvas_id:
        return True
    if (canvas.get("chatSessionId") or "") == session.get("id"):
        return True
    # 老会话兜底：标题对得上、且没被别的画布绑走。
    if (session.get("title") or "") != _canvas_session_title(canvas):
        return False
    bound = db.conn.execute(
        "SELECT id FROM batch_canvases WHERE chat_session_id=? AND id<>?",
        (session.get("id"), canvas_id),
    ).fetchone()
    return bound is None


def bind_text_session(db, canvas, session_id):
    """把画布当前会话切换到历史里的一条。返回会话 dict，校验不过返回 None。"""
    from magpie.chat import store as chat_store

    session = chat_store.get_session(db, session_id)
    if not session_belongs_to_canvas(db, canvas, session):
        return None
    if not (session.get("canvasId") or ""):
        db.conn.execute(
            "UPDATE chat_sessions SET canvas_id=? WHERE id=?",
            (canvas.get("id") or "", session_id),
        )
        db.conn.commit()
        session = chat_store.get_session(db, session_id)
    set_canvas_chat_session(db, canvas.get("id") or "", session_id)
    return session


def list_canvas_sessions(db, canvas, limit=50):
    """这张画布的全部文本生成会话，按最近更新排序（历史列表用）。"""
    canvas_id = (canvas or {}).get("id") or ""
    current_id = (canvas or {}).get("chatSessionId") or ""
    _backfill_legacy_canvas_sessions(db, canvas)
    rows = db.conn.execute(
        "SELECT s.id, s.title, s.agent_name, s.model, s.created_at, "
        "       s.updated_at, s.canvas_id, "
        "       (SELECT COUNT(*) FROM chat_messages m "
        "         WHERE m.session_id=s.id "
        "           AND m.role IN ('user','assistant')) "
        "FROM chat_sessions s "
        "LEFT JOIN batch_canvases bc ON bc.chat_session_id=s.id "
        "WHERE s.agent_name='batch-canvas' "
        "AND (s.canvas_id=? OR bc.id=? OR s.id=?) "
        "ORDER BY s.updated_at DESC LIMIT ?",
        (canvas_id, canvas_id, current_id, int(limit or 50)),
    ).fetchall()
    result = []
    for row in rows:
        result.append({
            "id": row[0],
            "title": row[1] or "",
            "agentName": row[2] or "batch-canvas",
            "model": row[3] or "",
            "createdAt": row[4] or "",
            "updatedAt": row[5] or "",
            "canvasId": row[6] or "",
            "messageCount": row[7] or 0,
            "current": row[0] == current_id,
        })
    return result


def update_canvas_params(db, canvas_id, params):
    """更新画布级的生成参数。

    「全局参数 + 单卡可改」：这里存的是**默认值**。卡片自己的
    ``params_json`` 还在 —— 用户改了某一张卡片的参数，只影响那一张。

    存的是**合并**而不是整体替换 —— 前端只改一个下拉框时不必把
    整套参数再发一遍，漏发的字段也不会被抹掉。

    **不动** ``updated_at`` —— 改参数不算「这张画布有了新内容」。
    历史列表按 ``updated_at`` 排序，而切换画布时前端会先存参数
    —— 要是这里刷新了时间戳，用户每选中一张画布它就顶到列表
    第一位，列表在他手底下不停重排。
    """
    row = db.conn.execute(
        "SELECT params_json FROM batch_canvases WHERE id=?",
        (canvas_id,)).fetchone()
    if not row:
        return None
    merged = _params(row[0])
    if isinstance(params, dict):
        merged.update(params)
    # count 在写入时钳制（1–10，与生成时 MAX_CARD_OUTPUTS 一致）——
    # 否则前端确认框可能显示 100、实际只提 10 张。
    if "count" in merged:
        try:
            merged["count"] = max(1, min(int(merged["count"]), 10))
        except (TypeError, ValueError):
            merged["count"] = 1
    db.conn.execute(
        "UPDATE batch_canvases SET params_json=? WHERE id=?",
        (json.dumps(merged, ensure_ascii=False), canvas_id))
    db.conn.commit()
    return get_canvas(db, canvas_id)


# ═══════════════════════════════════════════════════════════════
# 全局提示词
# ═══════════════════════════════════════════════════════════════
#
# 「全局提示词」是一段**所有卡片共用**的提示词 —— 用户在一个项目
# （画布）里写一次，点一下就套用到下面所有的卡片上。
#
# 它和「生成参数」是两回事：
#
#   * 生成参数（模型 / 比例 / 数量）→ 决定「怎么生成」；
#   * 全局提示词              → 决定「生成什么」，是提示词的一部分。
#
# 所以它**不**跟参数挤在一张表里 —— 参数表会被整个发给上游模型，
# 提示词混进去就成了每次生图都带的一句莫名其妙的话。


def set_global_prompt(db, canvas_id, prompt):
    """改画布上的全局提示词。

    **只改提示词本身，不动卡片** —— 卡片里的提示词要等用户点
    「应用到全部卡片」才变。用户改了个错字就冲掉所有卡片的内容，
    那太吓人了。
    """
    row = db.conn.execute(
        "SELECT id FROM batch_canvases WHERE id=?", (canvas_id,)).fetchone()
    if not row:
        return None
    text = str(prompt or "").strip()
    db.conn.execute(
        "UPDATE batch_canvases SET global_prompt=?, "
        "updated_at=datetime('now','localtime') WHERE id=?",
        (text, canvas_id))
    db.conn.commit()
    return get_canvas(db, canvas_id)


def global_prompt_is_dirty(canvas):
    """全局提示词改了、但还没套用到卡片上吗。

    界面靠它提示「下面的卡片用的还是旧的那版」。
    """
    if not isinstance(canvas, dict):
        return False
    current = str(canvas.get("globalPrompt") or "").strip()
    if not current:
        return False
    applied = str(canvas.get("globalPromptApplied") or "").strip()
    return current != applied


def apply_global_prompt(db, canvas_id, mode="append", prompt=None,
                        card_ids=None, include_detached=False):
    """把全局提示词套用到**所有**卡片。

    ``mode``：

      * ``"append"`` —— 追加到每张卡片的提示词**后面**（默认）。
        用户写的全局提示词是「所有图都要遵守的那句话」，放在后面
        不会打断卡片自己的具体描述。
      * ``"prepend"`` —— 拼到**前面**。全局提示词是「整体风格」
        的时候更合适（风格约束放在最前面，模型先看到）。

    ``prompt`` 不给就用画布上存的那份。

    ``card_ids`` 给了就只套用到那几张卡（单卡「恢复同步」用）。

    ``include_detached`` 为真时，连「已独立微调」的卡一起套用 ——
    「强制重置全部卡片跟随全局」走这条路。

    返回 ``(画布, 改了几张卡)``。

    **重复套用不会叠加** —— 每张卡记着「它已经带了哪一版全局
    提示词」。用户改了全局提示词再点一次，是**替换**掉旧的那段，
    不是接着往后追加 —— 否则点三次就变成三段重复的话。

    **已独立微调的卡会被跳过** —— 用户在这张卡上亲手改过提示词，
    全局同步不该把它冲掉。要动它，得用户自己点「恢复同步」。
    """
    canvas = get_canvas(db, canvas_id)
    if not canvas:
        return None, 0

    if prompt is None:
        global_text = str(canvas.get("globalPrompt") or "").strip()
    else:
        global_text = str(prompt or "").strip()
        # 手动指定的那一份也算「画布上的全局提示词」—— 两处同步，
        # 用户刷新页面看到的还是他写的那段。
        set_global_prompt(db, canvas_id, global_text)

    if not global_text:
        return canvas, 0

    wanted = None
    if card_ids is not None:
        wanted = {str(cid) for cid in card_ids}

    changed = 0
    # 每张卡的新提示词 —— 先算好，再**一条** UPDATE 落库。
    #
    # 原来每张卡一条 UPDATE：一张画布四十张卡就是四十条语句，每条
    # 都要走一遍解析 + 计划 + 写事务。合成一条之后只走一遍。
    updates = []
    for card in list_cards(db, canvas_id):
        # 只处理指定的那些卡。
        if wanted is not None and str(card["id"]) not in wanted:
            continue
        # 「已独立微调」的卡**跳过** —— 它是用户自己说了算的。
        if card.get("detached") and not include_detached:
            continue
        original = str(card.get("prompt") or "")
        applied = str(card.get("globalPrompt") or "")
        body = original

        if applied:
            # 卡片已经带过一版全局提示词 —— 先把它摘掉，再按新规则拼。
            body = _remove_applied(original, applied)

        if mode == "prepend":
            body = (global_text + "\n\n" + body).strip()
        else:
            body = (body + "\n\n" + global_text).strip() if body else global_text

        updates.append((body, global_text, _default_title(body), card["id"]))
        changed += 1

    if updates:
        # ``executemany`` —— 语句**只解析一次**，然后逐行执行。
        #
        # 原来每张卡一条 ``execute``：每条都要重新解析、重新计划，
        # 而且各自是一次写事务。合成一次之后只有一遍解析 + 一个
        # 事务 —— 一张画布四十张卡就是四十条语句变成一条。
        db.conn.executemany(
            "UPDATE batch_canvas_cards SET prompt=?, global_prompt=?,"
            " title=COALESCE(NULLIF(title,''), ?) "
            "WHERE id=?",
            updates)

    db.conn.execute(
        "UPDATE batch_canvases SET global_prompt=?, global_prompt_applied=?, "
        "updated_at=datetime('now','localtime') WHERE id=?",
        (global_text, global_text, canvas_id))
    db.conn.commit()
    _touch(db, canvas_id)
    return get_canvas(db, canvas_id), changed


def reset_cards_to_global(db, canvas_id, mode="append"):
    """把**所有**卡片拉回「跟随全局」的状态。

    这是「强制重置」那条路 —— 无论某张卡之前是不是被单独微调过，
    都重新变成跟随全局，并且带上**当前**那一版全局提示词。

    为什么要有它：用户改了好几张卡的提示词，改着改着乱了，
    需要一个「全部拉回统一」的后悔药。没有它，用户只能一张张
    点「恢复同步」。
    """
    canvas = get_canvas(db, canvas_id)
    if not canvas:
        return None, 0
    db.conn.execute(
        "UPDATE batch_canvas_cards SET detached=0 WHERE canvas_id=?",
        (canvas_id,))
    db.conn.commit()
    _, changed = apply_global_prompt(
        db, canvas_id, mode=mode, include_detached=True)
    return get_canvas(db, canvas_id), changed


def set_card_detached(db, card_id, detached):
    """标记一张卡是「已独立微调」还是「跟随全局」。

    ``detached=True`` —— 这张卡被用户单独改过，全局同步不再碰它。
    ``detached=False`` —— 拉回跟随全局（提示词本身由调用方再套一次）。
    """
    card = get_card(db, card_id)
    if not card:
        return None
    db.conn.execute(
        "UPDATE batch_canvas_cards SET detached=? WHERE id=?",
        (1 if detached else 0, card_id))
    db.conn.commit()
    _touch(db, card["canvasId"])
    return get_card(db, card_id)


def _remove_applied(prompt, applied):
    """把卡片提示词里**已经套用过的那段全局提示词**摘掉。

    摘的是**两端** —— 全局提示词可能在**末尾**（``append`` 追加
    到后面），也可能在**开头**（``prepend`` 拼到前面）。

    只摘末尾是不够的：``prepend`` 模式下全局段在开头，末尾摘不到，
    旧的那段就留下了 —— 用户点两次「应用到全部卡片」，提示词里
    就出现两遍全局提示词。

    两端都试摘，摘到才算成功；都摘不到（说明卡片上那段不是这版
    全局提示词）就原样返回 —— 不能瞎删。
    """
    text = str(prompt or "")
    tail = str(applied or "").strip()
    if not tail:
        return text
    stripped = text.rstrip()

    # 末尾 —— ``append`` 模式的全局段在这儿。
    if stripped.endswith(tail):
        body = stripped[:len(stripped) - len(tail)].rstrip()
        return body if body != stripped else text

    # 开头 —— ``prepend`` 模式的全局段在这儿。
    if stripped.startswith(tail):
        body = stripped[len(tail):].lstrip()
        return body if body != stripped else text

    return text


def _default_title(prompt):
    """卡片没有名字时，用提示词的第一行兜一个。

    卡片在画布上要有个名字 —— 用户一眼得认出哪张是哪张。
    """
    first = str(prompt or "").strip().splitlines()
    if not first or not first[0].strip():
        return ""
    return first[0].strip()[:24]


def list_cards(db, canvas_id):
    rows = db.conn.execute(
        "SELECT id, slot, title, prompt, model, params_json,"
        "       overrides_json, main_image_id, ref_image_id, task_id,"
        "       status, result_image_id, global_prompt, detached "
        "FROM batch_canvas_cards WHERE canvas_id=? ORDER BY slot ASC",
        (canvas_id,)).fetchall()
    cards = [{
        "id": r[0], "slot": r[1], "title": r[2] or "", "prompt": r[3] or "",
        "model": r[4] or "", "params": _params(r[5]),
        "overrides": _params(r[6]),
        "mainImageId": r[7], "refImageId": r[8],
        "taskId": r[9] or "", "status": r[10] or STATUS_READY,
        "resultImageId": r[11],
        # 这一张卡已经带了哪一版全局提示词 —— 空的是「还没套用」。
        "globalPrompt": r[12] or "",
        # 用户在这张卡上**单独微调过** —— 这种卡不会被全局同步碰到。
        "detached": bool(r[13]),
    } for r in rows]
    _attach_card_results(db, canvas_id, cards)
    return cards


# ═══════════════════════════════════════════════════════════════
# 卡片结果（一张卡 → N 张图）
# ═══════════════════════════════════════════════════════════════
#
# 为什么是**子表**而不是卡片表上的一个字段：
#
#   卡片表上的 ``task_id`` / ``result_image_id`` 是单值列 —— 一张卡
#   只装得下一个任务、一张结果图。但用户在顶部参数栏可以选「每卡
#   出 4 张」，一张卡就该挂**四个**任务、四张结果图。塞不下的那
#   几张会在队列和图库里出现，却在画布上永远看不见 —— 用户付了钱
#   却以为没生成。
#
# 所以「多结果」是**多值关系**，落在 ``batch_canvas_card_results``。
# 卡片表上的那两个字段保留，当**主结果**（第一个完成的）用 ——
# 历史列表的计数和悬停预览还在读它们。


def list_card_results(db, card_id):
    """一张卡的全部结果 —— 按卡内序号排。"""
    cols = _card_result_columns(db)
    rows = db.conn.execute(
        "SELECT task_id, image_id, status, slot" + (", error" if "error" in cols else ", ''")
        + " FROM batch_canvas_card_results"
        " WHERE card_id=? ORDER BY slot ASC, id ASC",
        (card_id,)).fetchall()
    return [{"taskId": r[0] or "", "imageId": r[1], "status": r[2] or "",
             "slot": r[3] or 0, "error": r[4] or ""} for r in rows]


def _card_result_columns(db):
    key = id(db)
    cached = _CARD_RESULT_COLS_CACHE.get(key)
    if cached is not None:
        return cached
    try:
        cols = {row[1] for row in db.conn.execute(
            "PRAGMA table_info(batch_canvas_card_results)").fetchall()}
    except Exception:
        cols = set()
    _CARD_RESULT_COLS_CACHE[key] = cols
    return cols


def list_canvas_card_results(db, canvas_id):
    """整张画布的全部结果 —— 按卡分组。

    一次查询拿完，避免 ``list_cards`` 逐卡查一遍变成 N+1。
    """
    cols = _card_result_columns(db)
    error_expr = ", r.error" if "error" in cols else ", ''"
    rows = db.conn.execute(
        "SELECT r.card_id, r.task_id, r.image_id, r.status, r.slot" + error_expr +
        "  FROM batch_canvas_card_results r"
        "  JOIN batch_canvas_cards c ON c.id = r.card_id"
        " WHERE c.canvas_id=?"
        " ORDER BY r.card_id ASC, r.slot ASC, r.id ASC",
        (canvas_id,)).fetchall()
    grouped = {}
    for card_id, task_id, image_id, status, slot, error in rows:
        grouped.setdefault(card_id, []).append({
            "taskId": task_id or "", "imageId": image_id,
            "status": status or "", "slot": slot or 0,
            "error": error or "",
        })
    return grouped


def record_card_result(db, card_id, task_id, image_id=None, status=None,
                       slot=None, error=None):
    """记一次结果 —— 按 ``task_id`` 幂等。

    幂等是必须的：前端的 ``syncFromQueue`` 每秒跑一次，同一个任务
    的状态会被报很多次。不幂等的话子表里会长出几十行重复记录。

    ``slot`` 是这张卡内部的第几张（1 起）。没给就接着现有的往下排。
    """
    task = str(task_id or "")
    if not task:
        return None
    row = db.conn.execute(
        "SELECT id, slot, image_id, status FROM batch_canvas_card_results"
        " WHERE card_id=? AND task_id=?",
        (card_id, task)).fetchone()
    has_error = "error" in _card_result_columns(db)
    error_text = str(error or "")
    if row:
        if slot is None:
            slot = row[1]
        # ── 状态机合并：迟到的上报不能把终态冲回去 ──
        # 前端每秒同步一次，双标签页 / 事件乱序时合法的重复上报会
        # 带着 generating + imageId=None 再来一遍。无条件覆盖会把
        # 已完成的结果抹成 NULL，卡片永久停在「生成中」。
        existing_image = row[2]
        existing_status = row[3] or ""
        merged_image = image_id if image_id is not None else existing_image
        merged_status = status or existing_status or STATUS_GENERATING
        if existing_status == STATUS_COMPLETED:
            # 完成是终态：状态保持 completed，已有图不被清空 / 换掉。
            merged_status = STATUS_COMPLETED
            if existing_image is not None:
                merged_image = existing_image
        elif existing_status == STATUS_FAILED and merged_status not in (
                STATUS_COMPLETED,):
            # 失败也是终态，除非迟到的是「完成」（已出图为准）。
            merged_status = STATUS_FAILED
            if existing_image is not None:
                merged_image = existing_image
        if has_error:
            # 空 error 不抹掉已落库的失败原因（前端每秒重复上报时
            # 任务.error 可能时有时无）。
            db.conn.execute(
                "UPDATE batch_canvas_card_results SET image_id=?, status=?,"
                " slot=?, error=COALESCE(NULLIF(?, ''), error)"
                " WHERE id=?",
                (merged_image, merged_status, slot, error_text, row[0]))
        else:
            db.conn.execute(
                "UPDATE batch_canvas_card_results SET image_id=?, status=?, slot=?"
                " WHERE id=?",
                (merged_image, merged_status, slot, row[0]))
    else:
        if slot is None:
            used = db.conn.execute(
                "SELECT COALESCE(MAX(slot), 0) FROM batch_canvas_card_results"
                " WHERE card_id=?", (card_id,)).fetchone()
            slot = int(used[0] or 0) + 1
        if has_error:
            db.conn.execute(
                "INSERT INTO batch_canvas_card_results"
                "(card_id, task_id, image_id, status, slot, error)"
                " VALUES(?,?,?,?,?,?)",
                (card_id, task, image_id, status or STATUS_GENERATING, slot,
                 error_text))
        else:
            db.conn.execute(
                "INSERT INTO batch_canvas_card_results"
                "(card_id, task_id, image_id, status, slot) VALUES(?,?,?,?,?)",
                (card_id, task, image_id, status or STATUS_GENERATING, slot))
    db.conn.commit()
    return list_card_results(db, card_id)


def clear_card_results(db, card_id):
    """清掉一张卡的全部结果 —— 重新生成之前调用。

    不清的话旧图会跟新图混在一起，用户分不清哪张是这次的。
    """
    db.conn.execute("DELETE FROM batch_canvas_card_results WHERE card_id=?",
                    (card_id,))
    db.conn.commit()


def summarize_card_results(results):
    """把一张卡的多个结果压成「卡片该显示成什么样」。

    返回 ``(status, image_ids, done, total)``：

      * ``status``   卡片状态 —— 任一还在跑就是「生成中」；全部完成
                      是「已出图」；全部失败是「失败」；混合算完成。
      * ``image_ids`` 出来了的图（按卡内序号）。
      * ``done``     完成了几个。
      * ``total``    一共几个。
    """
    items = list(results or [])
    total = len(items)
    if not total:
        return STATUS_READY, [], 0, 0
    running = [r for r in items
               if r.get("status") in ("generating", "pending",
                                      "processing")]
    failed = [r for r in items if r.get("status") == STATUS_FAILED]
    done = [r for r in items if r.get("status") == STATUS_COMPLETED]
    image_ids = []
    for item in items:
        image_id = item.get("imageId")
        if image_id and image_id not in image_ids:
            image_ids.append(image_id)
    if running:
        status = STATUS_GENERATING
    elif done:
        # 混合（有的成有的败）也算「已出图」—— 前端按 N/M 告诉用户
        # 少了几个，比笼统的「失败」有用。
        status = STATUS_COMPLETED
    elif failed:
        status = STATUS_FAILED
    else:
        status = STATUS_READY
    return status, image_ids, len(done), total


def _attach_card_results(db, canvas_id, cards):
    """把结果挂到卡片上（原地改）。

    每张卡多两个字段：

      * ``resultImageIds`` —— 这张卡的**全部**结果图（一张卡出多张时
        这里是好几张，前端横排显示）。
      * ``resultCount`` / ``resultTotal`` —— 「出了 3 张 / 一共 4 张」。

    卡片上的 ``resultImageId`` 仍然是**主结果**（第一个完成的）——
    那些只认单值的旧调用点不用改。

    **老卡片没有子表行** —— 那些卡是在结果子表存在之前生成的，
    它们的主结果只写在 ``result_image_id`` 里。所以子表为空时要把
    这个**兜**进来：不然老卡片会显示成「一张图都没出」，
    前端的「历史」按钮也就永远不出现。
    """
    if not cards:
        return
    grouped = list_canvas_card_results(db, canvas_id)
    for card in cards:
        results = grouped.get(card["id"]) or []
        status, image_ids, done, total = summarize_card_results(results)
        card["resultImageIds"] = image_ids
        card["resultCount"] = done
        card["resultTotal"] = total
        card["results"] = results
        if total:
            # 有结果记录时，卡片状态以结果为准 —— 子表是权威。
            card["status"] = status
            if image_ids and not card.get("resultImageId"):
                card["resultImageId"] = image_ids[0]
        elif card.get("resultImageId"):
            # **老卡片** —— 子表里没有它的行（那些卡是在子表存在之前
            # 生成的）。主结果写在了 ``result_image_id`` 里，把它当
            # 第一张结果收进来。
            #
            # 不收的话这类卡会显示成「一张图都没出」—— 前端的
            # 「历史」按钮也跟着永远不出现。
            legacy = card["resultImageId"]
            card["resultImageIds"] = [legacy]
            card["resultCount"] = 1
            card["resultTotal"] = 1


def add_card(db, canvas_id, prompt="", title="", model="", params=None,
             main_image_id=None, ref_image_id=None, overrides=None):
    card_id = "card-" + uuid.uuid4().hex[:12]
    row = db.conn.execute(
        "SELECT COALESCE(MAX(slot), 0) FROM batch_canvas_cards WHERE canvas_id=?",
        (canvas_id,)).fetchone()
    slot = int(row[0] or 0) + 1

    # 新卡片**自动带上**画布上已经套用的那一版全局提示词。
    #
    # 为什么：全局提示词是「全局」的 —— 用户写一次，下面**所有**
    # 卡片都该有。要是新卡片不带，用户得再点一次「应用到全部卡片」
    # 才一致，那就不叫全局了。
    #
    # 带的是 ``global_prompt_applied``（**已经套用过的那一版**），
    # 不是 ``global_prompt``（当前正在编辑的那版）—— 后者可能还
    # 没套用，或者已经被用户改过。
    applied = db.conn.execute(
        "SELECT global_prompt_applied FROM batch_canvases WHERE id=?",
        (canvas_id,)).fetchone()
    applied_prompt = str(applied[0] or "").strip() if applied else ""
    body = str(prompt or "")
    if applied_prompt:
        body = ((body + "\n\n" + applied_prompt).strip()
                if body else applied_prompt)

    db.conn.execute(
        "INSERT INTO batch_canvas_cards"
        "(id, canvas_id, slot, title, prompt, model, params_json,"
        " overrides_json, main_image_id, ref_image_id, status, global_prompt)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
        (card_id, canvas_id, slot, title or "", body, model or "",
         json.dumps(params or {}, ensure_ascii=False),
         json.dumps(overrides or {}, ensure_ascii=False),
         main_image_id, ref_image_id, STATUS_READY, applied_prompt))
    db.conn.commit()
    _touch(db, canvas_id)
    # 画布第一次拿到提示词 —— 按内容给它起个名字。
    auto_name_canvas(db, canvas_id)
    return get_card(db, card_id)


def get_card(db, card_id):
    row = db.conn.execute(
        "SELECT id, canvas_id, slot, title, prompt, model, params_json,"
        "       overrides_json, main_image_id, ref_image_id, task_id,"
        "       status, result_image_id, global_prompt, detached "
        "FROM batch_canvas_cards WHERE id=?", (card_id,)).fetchone()
    if not row:
        return None
    card = {"id": row[0], "canvasId": row[1], "slot": row[2],
            "title": row[3] or "", "prompt": row[4] or "",
            "model": row[5] or "", "params": _params(row[6]),
            "overrides": _params(row[7]),
            "mainImageId": row[8], "refImageId": row[9],
            "taskId": row[10] or "", "status": row[11] or STATUS_READY,
            "resultImageId": row[12],
            "globalPrompt": row[13] or "",
            # 用户在这张卡上**单独微调过** —— 这种卡不会被全局同步碰到。
            "detached": bool(row[14])}
    results = list_card_results(db, card_id)
    status, image_ids, done, total = summarize_card_results(results)
    card["results"] = results
    card["resultImageIds"] = image_ids
    card["resultCount"] = done
    card["resultTotal"] = total
    if total:
        card["status"] = status
        if image_ids and not card.get("resultImageId"):
            card["resultImageId"] = image_ids[0]
    elif card.get("resultImageId"):
        # **老卡片** —— 子表里没有它的行（那些卡是在子表存在之前生成
        # 的）。主结果写在 ``result_image_id`` 里，把它当第一张结果。
        #
        # 不收的话这类卡会显示成「一张图都没出」—— 前端的「历史」
        # 按钮也跟着永远不出现。
        card["resultImageIds"] = [card["resultImageId"]]
        card["resultCount"] = 1
        card["resultTotal"] = 1
    return card


def update_card(db, card_id, **fields):
    card = get_card(db, card_id)
    if not card:
        return None
    # ── 只更新调用方明确给的字段（增量更新）──
    # 以前读整行再回写全部 11 列：并发 PATCH（防抖保存 + 状态同步、
    # 双标签页）会互相覆盖无关字段，造成丢更新。
    sets = []
    values = []

    def _set_text(key, column):
        if key in fields and fields[key] is not None:
            if not isinstance(fields[key], str):
                raise ValueError("%s 必须是字符串" % key)
            sets.append(column + "=?")
            values.append(fields[key])

    _set_text("title", "title")
    _set_text("prompt", "prompt")
    _set_text("model", "model")
    _set_text("status", "status")
    for key, column in (("params", "params_json"),
                        ("overrides", "overrides_json")):
        if key in fields:
            if not isinstance(fields[key], dict):
                raise ValueError("%s 必须是对象" % key)
            sets.append(column + "=?")
            values.append(json.dumps(fields[key], ensure_ascii=False))
    if "mainImageId" in fields:
        value = fields["mainImageId"]
        if value is not None and not isinstance(value, int):
            try:
                value = int(value)
            except (TypeError, ValueError):
                raise ValueError("mainImageId 必须是整数")
        sets.append("main_image_id=?")
        values.append(value)
    if "refImageId" in fields:
        value = fields["refImageId"]
        if value is not None and not isinstance(value, int):
            try:
                value = int(value)
            except (TypeError, ValueError):
                raise ValueError("refImageId 必须是整数")
        sets.append("ref_image_id=?")
        values.append(value)
    if "taskId" in fields:
        sets.append("task_id=?")
        values.append(str(fields["taskId"] or ""))
    if "resultImageId" in fields:
        sets.append("result_image_id=?")
        values.append(fields["resultImageId"])
    # 「已独立微调」标记 —— 用户在这张卡上亲手改过的时候置 1。
    if "detached" in fields:
        sets.append("detached=?")
        values.append(1 if fields["detached"] else 0)

    if sets:
        db.conn.execute(
            "UPDATE batch_canvas_cards SET " + ", ".join(sets) + " WHERE id=?",
            tuple(values) + (card_id,))
        db.conn.commit()
    _touch(db, card["canvasId"])
    # 提示词改了 —— 画布的名字可能也该跟着变（第一次拿到提示词的
    # 时候往往就是用户在改这张卡的提示词）。
    auto_name_canvas(db, card["canvasId"])
    return get_card(db, card_id)


def delete_card(db, card_id):
    card = get_card(db, card_id)
    if not card:
        return False
    db.conn.execute("DELETE FROM batch_canvas_cards WHERE id=?", (card_id,))
    # 结果子表跟着走 —— 留着就是孤儿行，画布上已经没有这张卡了。
    db.conn.execute("DELETE FROM batch_canvas_card_results WHERE card_id=?",
                    (card_id,))
    db.conn.commit()
    _touch(db, card["canvasId"])
    return True


# ═══════════════════════════════════════════════════════════════
# 编排：排序与复制
# ═══════════════════════════════════════════════════════════════
#
# 卡片在画布上是一个**有序的列表** —— 用户排的顺序就是他想生成、
# 想审的顺序。``slot`` 就是那个顺序。
#
# 为什么单独说「编排」：生成链路（提交、进度、结果）跟顺序无关，
# 但**批量生产**离不开它 —— 二十张卡里挑三张出来重新生成、
# 把参考图循环的卡片按版式分组、失败的那几张挪到最后再试一遍，
# 全都要动顺序。

def reorder_cards(db, canvas_id, ordered_ids):
    """按给定的 id 顺序重写卡片的 ``slot``。

    ``ordered_ids`` 是**卡片 id 列表** —— 前端把当前画布上的卡片
    按新顺序排好，整份传上来。

    三条规则：

      1. **只认属于这张画布的 id** —— 别的画布的卡片、根本不存在的
         id，一律忽略。不能让人传一张别的画布的卡进来就把这张画布
         的顺序搅乱。
      2. **没被列出的卡片排在末尾** —— 保持它们**原来的相对顺序**。
         前端漏传一张卡（并发改动、页面刷新）不该让这张卡凭空
         消失 —— 它只是挪到了末尾。
      3. **slot 从 1 开始连续** —— 跟 ``add_card`` 的
         ``MAX(slot)+1`` 对齐，中间不留空洞。

    **两阶段写入** —— 先把每张卡写到 ``10000+i`` 这种肯定不撞的
    临时值，再写回最终的 ``1..n``。

    为什么不能一步到位：``slot`` 上有索引，如果先写第 1 张卡到
    slot=1，而 slot=1 上还坐着另一张卡（用户把它拖到了后面），
    中间那一瞬间就有两张卡占着同一个 slot。数据库不报错（索引
    不是唯一的），但那一刻读出来的顺序就是乱的。两阶段写入把
    「占位」和「落位」分成两步，任何时刻 slot 都是唯一的。
    """
    if not db.conn.execute(
            "SELECT id FROM batch_canvases WHERE id=?",
            (canvas_id,)).fetchone():
        return None

    existing = list_cards(db, canvas_id)
    by_id = {card["id"]: card for card in existing}

    wanted = []
    seen = set()
    for card_id in (ordered_ids or []):
        cid = str(card_id)
        # 不属于这张画布的 id —— 忽略。
        if cid not in by_id or cid in seen:
            continue
        seen.add(cid)
        wanted.append(cid)

    # 没被列出的卡片按**原来的相对顺序**追加到末尾。
    for card in existing:
        if card["id"] not in seen:
            wanted.append(card["id"])

    # 第一阶段 —— 挪到临时 slot。
    #
    # **一条** UPDATE 改所有卡，不是 N 条。
    #
    # 原来每张卡一条 UPDATE —— 四十张卡就是八十条语句（两个阶段各
    # 四十条）。SQLite 每条语句都要走一遍解析 + 计划 + 写事务，
    # 八十条语句的开销是「一条批量语句」的十几倍。
    #
    # ``CASE id WHEN ? THEN ? ...`` 让所有赋值在**同一条**语句里
    # 完成 —— SQLite 对同一行的多次赋值是从旧值算的，但这里每张卡
    # 只被赋值一次，不存在先后依赖。
    if wanted:
        db.conn.execute(
            "UPDATE batch_canvas_cards SET slot = CASE id"
            + "".join(" WHEN ? THEN ?" for _ in wanted)
            + " END WHERE id IN (" + ",".join("?" for _ in wanted) + ")",
            tuple(v for index, card_id in enumerate(wanted)
                  for v in (card_id, 10000 + index))
            + tuple(wanted))
        # 第二阶段 —— 落回最终的 1..n。
        db.conn.execute(
            "UPDATE batch_canvas_cards SET slot = CASE id"
            + "".join(" WHEN ? THEN ?" for _ in wanted)
            + " END WHERE id IN (" + ",".join("?" for _ in wanted) + ")",
            tuple(v for index, card_id in enumerate(wanted)
                  for v in (card_id, index + 1))
            + tuple(wanted))
    db.conn.commit()
    _touch(db, canvas_id)
    return list_cards(db, canvas_id)


def duplicate_card(db, card_id):
    """复制一张卡片 —— 新卡插在**原卡正后方**。
    复制的是「这张卡长什么样」：提示词、参数、模型、overrides、
    主图 / 参考图绑定、全局提示词版本、**独立微调标记**。

    为什么 ``detached`` 也要复制：原卡是「已独立微调」的时候，
    它带的是**用户亲手改过**的提示词 —— 这份内容跟着新卡一起
    复制过去才说得通。如果新卡默认「跟随全局」，下一次全局同步
    就把用户改的内容冲掉了 —— 那复制出来的就不是用户想要的东西。

    为什么插在原卡正后方：复制通常意味着「这张不错，再来一张
    变体」—— 变体就该挨着原版。

    **不复制** ``task_id`` / ``result_image_id`` / ``status`` ——
    新卡是待生成状态，没有任务，也没有结果。
    """
    card = get_card(db, card_id)
    if not card:
        return None
    canvas_id = card["canvasId"]

    # 先记下**原有**卡片的顺序 —— 新卡插进来之后要按它重排，
    # 而新卡此刻还没有 slot（``list_cards`` 按 slot 排序，它会
    # 排到最前面）。所以顺序得在插入**之前**取。
    before = list_cards(db, canvas_id)

    new_id = "card-" + uuid.uuid4().hex[:12]
    db.conn.execute(
        "INSERT INTO batch_canvas_cards"
        "(id, canvas_id, slot, title, prompt, model, params_json,"
        " overrides_json, main_image_id, ref_image_id, status,"
        " global_prompt, detached)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (new_id, canvas_id, 0, card.get("title") or "",
         card.get("prompt") or "", card.get("model") or "",
         json.dumps(card.get("params") or {}, ensure_ascii=False),
         json.dumps(card.get("overrides") or {}, ensure_ascii=False),
         card.get("mainImageId"), card.get("refImageId"), STATUS_READY,
         card.get("globalPrompt") or "",
         1 if card.get("detached") else 0))
    db.conn.commit()

    # 把新卡插到原卡后面 —— 其余卡片整体后移一位。
    ordered = []
    for item in before:
        ordered.append(item["id"])
        if item["id"] == card_id:
            ordered.append(new_id)
    if new_id not in ordered:
        ordered.append(new_id)
    reorder_cards(db, canvas_id, ordered)
    return get_card(db, new_id)


def restore_card(db, card_id, snapshot=None, slot=None):
    """把一张**删掉的**卡片原样恢复回来。

    这是删除的**后悔药** —— 用户在画布上删掉一张卡，5 秒之内
    发现删错了，点「撤销」。

    恢复的是**完整的一张卡** —— 包括 ``task_id`` /
    ``result_image_id`` / ``status``。

    为什么这几个字段也要带回来：那张卡可能**已经出图了**。
    删掉再恢复，如果只还原提示词，那张已出的图就找不回来了 ——
    用户白生成一次。带上 ``result_image_id``，撤销之后那张图
    原样躺在预览区里。

    ``snapshot`` 是前端在删除**之前**存下来的完整卡片对象。
    不给就按现有数据恢复（``card_id`` 还在库里时的路径）。

    ``slot`` 指定放回哪个位置 —— 撤销之后卡片不该跑到末尾去。
    """
    card = get_card(db, card_id)
    if card:
        # 快照画布若与原卡归属不一致 —— 不跨画布覆写。
        if isinstance(snapshot, dict) and snapshot.get("canvasId"):
            if str(snapshot["canvasId"]) != str(card["canvasId"]):
                return None
        # 卡片还在库里（没被删掉）—— 直接按请求更新它。
        fields = {}
        if isinstance(snapshot, dict):
            for key in ("title", "prompt", "model"):
                if snapshot.get(key) is not None:
                    fields[key] = snapshot[key]
            if isinstance(snapshot.get("params"), dict):
                fields["params"] = snapshot["params"]
            if isinstance(snapshot.get("overrides"), dict):
                fields["overrides"] = snapshot["overrides"]
            if "mainImageId" in snapshot:
                fields["mainImageId"] = snapshot.get("mainImageId")
            if "refImageId" in snapshot:
                fields["refImageId"] = snapshot.get("refImageId")
            if "taskId" in snapshot:
                fields["taskId"] = snapshot.get("taskId") or ""
            if "resultImageId" in snapshot:
                fields["resultImageId"] = snapshot.get("resultImageId")
            if snapshot.get("status"):
                fields["status"] = snapshot["status"]
            if "detached" in snapshot:
                fields["detached"] = bool(snapshot.get("detached"))
        if fields:
            update_card(db, card_id, **fields)
        else:
            _touch(db, card["canvasId"])
        if slot is not None:
            # 走 reorder_cards 归一化 —— 直接写 slot 会与现有卡撞位。
            try:
                position = max(1, int(slot))
            except (TypeError, ValueError):
                position = 1
            others = [item["id"] for item in list_cards(db, card["canvasId"])
                      if item["id"] != card_id]
            index = min(position - 1, len(others))
            others.insert(index, card_id)
            reorder_cards(db, card["canvasId"], others)
        # 全局提示词版本不在 ``update_card`` 的字段表里 —— 单独写。
        if isinstance(snapshot, dict) and snapshot.get("globalPrompt") is not None:
            db.conn.execute(
                "UPDATE batch_canvas_cards SET global_prompt=? WHERE id=?",
                (snapshot["globalPrompt"], card_id))
            db.conn.commit()
        _restore_card_results(db, card_id, snapshot)
        return get_card(db, card_id)

    # 卡片不在库里了 —— 从快照**重建**。
    if not isinstance(snapshot, dict):
        return None
    canvas_id = str(snapshot.get("canvasId") or "")
    if not db.conn.execute(
            "SELECT id FROM batch_canvases WHERE id=?",
            (canvas_id,)).fetchone():
        return None

    db.conn.execute(
        "INSERT INTO batch_canvas_cards"
        "(id, canvas_id, slot, title, prompt, model, params_json,"
        " overrides_json, main_image_id, ref_image_id, task_id, status,"
        " result_image_id, global_prompt, detached)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (card_id, canvas_id, 0,
         snapshot.get("title") or "", snapshot.get("prompt") or "",
         snapshot.get("model") or "",
         json.dumps(snapshot.get("params") or {}, ensure_ascii=False),
         json.dumps(snapshot.get("overrides") or {}, ensure_ascii=False),
         snapshot.get("mainImageId"), snapshot.get("refImageId"),
         snapshot.get("taskId") or "",
         snapshot.get("status") or STATUS_READY,
         snapshot.get("resultImageId"),
         snapshot.get("globalPrompt") or "",
         1 if snapshot.get("detached") else 0))
    db.conn.commit()

    # 放回**原来的位置** —— 不是末尾。
    #
    # 用 ``reorder_cards`` 而不是直接写 slot：直接写会让恢复的卡
    # 和别的卡**占同一个 slot**（它插到第 2 位，第 2 位原来那张
    # 还在）。``reorder_cards`` 会把整张画布的顺序重写成
    # 1..n，每张卡各占一个位置。
    if slot is not None:
        try:
            position = max(1, int(slot))
        except (TypeError, ValueError):
            position = 1
        # 先取画布上**其余**卡片的顺序，再把恢复的这张插进去。
        #
        # 插到第 ``position`` 位 —— 也就是下标 ``position - 1``。
        # 剩下的卡片依次后移。
        others = [item["id"] for item in list_cards(db, canvas_id)
                  if item["id"] != card_id]
        index = min(position - 1, len(others))
        others.insert(index, card_id)
        reorder_cards(db, canvas_id, others)
    else:
        _touch(db, canvas_id)
    _restore_card_results(db, card_id, snapshot)
    return get_card(db, card_id)


def _restore_card_results(db, card_id, snapshot):
    """把快照里的**结果列表**恢复回来。

    一张卡可能挂多张结果图 —— 快照里带着 ``results`` 数组
    （前端在删除之前存的）。恢复时按它重建子表里的行，
    撤销之后那几张图还在预览区里。
    """
    if not isinstance(snapshot, dict):
        return
    items = snapshot.get("results")
    if not isinstance(items, list) or not items:
        return
    clear_card_results(db, card_id)
    for index, item in enumerate(items):
        if not isinstance(item, dict):
            continue
        record_card_result(
            db, card_id, item.get("taskId") or "",
            item.get("imageId"), item.get("status") or "",
            slot=item.get("slot") or (index + 1),
            error=item.get("error") or "")


def replace_cards(db, canvas_id, cards):
    """整批替换卡片（助手「一键分发」/「裂变成卡片」用）。

    整批替换而不是逐条 upsert —— 分发是**全量覆盖**语义，
    用户点一次就该看到助手给的那一组，而不是跟旧卡片混在一起。

    新卡片**自动带上**画布上已经套用的那一版全局提示词 ——
    全局提示词是「全局」的，下面所有卡片都该有。
    """
    applied = db.conn.execute(
        "SELECT global_prompt_applied FROM batch_canvases WHERE id=?",
        (canvas_id,)).fetchone()
    applied_prompt = str(applied[0] or "").strip() if applied else ""

    # 先把入参全部校验完再删旧卡 —— 非 dict 元素 / 非 dict params
    # 直接抛 ValueError 由路由转 400，绝不能删了一半才报错。
    prepared = []
    for item in (cards or []):
        if not isinstance(item, dict):
            raise ValueError("卡片必须是对象")
        if item.get("params") is not None and not isinstance(item.get("params"), dict):
            raise ValueError("params 必须是对象")
        if item.get("overrides") is not None and not isinstance(item.get("overrides"), dict):
            raise ValueError("overrides 必须是对象")
        prepared.append(item)

    try:
        # 结果子表先删 —— 卡片没了，挂在它下面的结果就是孤儿。
        db.conn.execute(
            "DELETE FROM batch_canvas_card_results WHERE card_id IN"
            " (SELECT id FROM batch_canvas_cards WHERE canvas_id=?)",
            (canvas_id,))
        db.conn.execute("DELETE FROM batch_canvas_cards WHERE canvas_id=?",
                        (canvas_id,))
        for index, item in enumerate(prepared):
            card_id = "card-" + uuid.uuid4().hex[:12]
            body = str(item.get("prompt") or "")
            if applied_prompt:
                body = ((body + "\n\n" + applied_prompt).strip()
                        if body else applied_prompt)
            _raw_params = item.get("params")
            params = dict(_raw_params) if isinstance(_raw_params, dict) else {}
            # 卡片顶层可能带一份 ``refs`` —— 那是「这张卡绑定了哪些图」。
            #
            # 不合并的话这份引用表就**丢了** —— 助手分发那条路
            # （``/cards/replace``）正是把引用表放在顶层的，而
            # ``params.refs`` 才是生成时真正发给模型的东西。丢了它，
            # 生成的提示词里那些 [图3]、[图4] 标记就静默消失。
            top_refs = item.get("refs")
            if isinstance(top_refs, list) and top_refs:
                params.setdefault("refs", [dict(r) for r in top_refs
                                           if isinstance(r, dict)])
            db.conn.execute(
                "INSERT INTO batch_canvas_cards"
                "(id, canvas_id, slot, title, prompt, model, params_json,"
                " overrides_json, main_image_id, ref_image_id, status, global_prompt)"
                " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (card_id, canvas_id, index + 1, item.get("title") or "",
                 body, item.get("model") or "",
                 json.dumps(params, ensure_ascii=False),
                 json.dumps(item.get("overrides") or {}, ensure_ascii=False),
                 item.get("mainImageId"), item.get("refImageId"),
                 STATUS_READY, applied_prompt))
    except Exception:
        # 任一环失败整批回滚 —— 不能留删除一半的半成品在事务里。
        db.conn.rollback()
        raise
    db.conn.commit()
    _touch(db, canvas_id)
    # 整批卡片进来了 —— 画布该有个像样的名字。
    auto_name_canvas(db, canvas_id)
    return list_cards(db, canvas_id)


def _touch(db, canvas_id):
    db.conn.execute(
        "UPDATE batch_canvases SET updated_at=datetime('now','localtime') "
        "WHERE id=?", (canvas_id,))
    db.conn.commit()


# ═══════════════════════════════════════════════════════════════
# 自动命名
# ═══════════════════════════════════════════════════════════════
#
# 画布的名字原来是「批量画布 2026/12/2 14:49:34」这种时间戳 ——
# 历史列表里一排这样的名字，用户根本认不出哪张是哪张。他记得的
# 是**这批图是给什么做的**（「这组是给磨刀石做的」），不是「我
# 几点创建的」。
#
# 所以画布第一次拿到提示词时，用**提示词内容**给它起个名字。
#
# 什么时候自动命名：
#
#   * 画布的名字还是**自动生成**的那个（「批量画布 …」/「未命名
#     批量画布」）→ 覆盖它；
#   * 用户已经**自己起过名** → **一个字都不动**。
#
# 第二条是关键 —— 用户手动改过的名字是他的劳动成果，自动命名
# 把它冲掉就是添乱。


# 自动生成的画布名长这样 —— 只有这些名字会被自动命名覆盖。
_AUTO_NAME_PREFIXES = ("批量画布", "未命名批量画布")


def _is_auto_name(name):
    """这个名字是**自动生成**的、可以覆盖吗？"""
    text = str(name or "").strip()
    if not text:
        return True
    return any(text.startswith(prefix) for prefix in _AUTO_NAME_PREFIXES)


def _folder_name(db, folder_id):
    """项目（文件夹）名 —— 自动命名时它是重要的线索。"""
    if folder_id is None:
        return ""
    row = db.conn.execute(
        "SELECT name FROM folders WHERE id=?", (folder_id,)).fetchone()
    return str(row[0] or "").strip() if row else ""


def auto_name_canvas(db, canvas_id):
    """按提示词内容给画布起个名字。

    只在画布名字还是**自动生成**的时候才动手 —— 用户自己起过的
    名字保留。

    返回新名字（没改名就返回空串）。

    为什么只查**名字**那一列：这里要回答的问题只有一个 —— 「这个名字
    是自动生成的还是用户自己起的」。原来为了回答它调了一次
    ``get_canvas()`` —— 那会把整张画布（参数、提示词、时间戳）连同
    **文件夹名**一起查出来，而这里一个都用不上。

    而这条函数在**每次增删改卡**的时候都要跑一遍（改个标题也算），
    于是一次卡片操作要多付两次查询。改成只查一列之后，那两次就没了。
    """
    from . import canvas_naming

    row = db.conn.execute(
        "SELECT name, folder_id FROM batch_canvases WHERE id=?",
        (canvas_id,)).fetchone()
    if not row:
        return ""
    name_now = row[0] or ""
    if not _is_auto_name(name_now):
        return ""
    folder_id = row[1]

    # 只要**标题和提示词** —— 起名规则 (``canvas_naming``) 只看这两样。
    #
    # 原来调的是 ``list_cards()`` —— 那会把每张卡的完整参数、结果子表
    # 全查出来，而这里一个都用不上。一张画布几十张卡，就是几十次
    # **白跑**的 JSON 解析。
    name_rows = db.conn.execute(
        "SELECT title, prompt FROM batch_canvas_cards "
        "WHERE canvas_id=? ORDER BY slot ASC", (canvas_id,)).fetchall()
    if not name_rows:
        return ""
    cards = [{"title": r[0] or "", "prompt": r[1] or ""} for r in name_rows]

    name, _source = canvas_naming.derive_canvas_name(
        cards, _folder_name(db, folder_id))
    if not name:
        return ""

    db.conn.execute(
        "UPDATE batch_canvases SET name=? WHERE id=?", (name, canvas_id))
    db.conn.commit()
    return name


def append_cards(db, canvas_id, cards):
    """把一组卡片**追加**到画布末尾，原有卡片原封不动。

    和 ``replace_cards`` 的区别是**破坏性**：

      * ``replace_cards`` —— 整批删掉旧的、写新的。既有卡片的
        ``task_id`` / ``result_image_id`` 跟着一起没了。
      * ``append_cards`` —— 一张卡一张卡地加到末尾。原有的卡片
        还在，它们身上的任务、结果图、顺序都还在。

    为什么需要它：用户已经出了一批图，再点一次「裂变成卡片」，
    ``replace`` 会让那一批卡片在画布上消失（图还在图库里，但画布上
    看不到了）。加一条追加的路，让他能「再加一批」而不是「换一批」。

    新卡片**自动带上**画布上已经套用的那一版全局提示词 —— 跟
    ``add_card`` / ``replace_cards`` 同一套规则。
    """
    applied = db.conn.execute(
        "SELECT global_prompt_applied FROM batch_canvases WHERE id=?",
        (canvas_id,)).fetchone()
    applied_prompt = str(applied[0] or "").strip() if applied else ""

    row = db.conn.execute(
        "SELECT COALESCE(MAX(slot), 0) FROM batch_canvas_cards WHERE canvas_id=?",
        (canvas_id,)).fetchone()
    slot = int(row[0] or 0)

    for item in (cards or []):
        if not isinstance(item, dict):
            continue
        slot += 1
        card_id = "card-" + uuid.uuid4().hex[:12]
        body = str(item.get("prompt") or "")
        if applied_prompt:
            body = ((body + "\n\n" + applied_prompt).strip()
                    if body else applied_prompt)
        _raw_params = item.get("params")
        params = dict(_raw_params) if isinstance(_raw_params, dict) else {}
        top_refs = item.get("refs")
        if isinstance(top_refs, list) and top_refs:
            params.setdefault("refs", [dict(r) for r in top_refs
                                       if isinstance(r, dict)])
        db.conn.execute(
            "INSERT INTO batch_canvas_cards"
            "(id, canvas_id, slot, title, prompt, model, params_json,"
            " overrides_json, main_image_id, ref_image_id, status, global_prompt)"
            " VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
            (card_id, canvas_id, slot, item.get("title") or "", body,
             item.get("model") or "",
             json.dumps(params, ensure_ascii=False),
             json.dumps(item.get("overrides") or {}, ensure_ascii=False),
             item.get("mainImageId"), item.get("refImageId"),
             STATUS_READY, applied_prompt))
    db.conn.commit()
    _touch(db, canvas_id)
    # 追加进来的卡片也算 —— 画布可能还是第一次拿到提示词。
    auto_name_canvas(db, canvas_id)
    return list_cards(db, canvas_id)


# ═══════════════════════════════════════════════════════════════
# 参考图池
# ═══════════════════════════════════════════════════════════════
#
# 池子是「画布」和「图库助手」共用的同一份数据。
#
# 它必须落库 —— 池子只活在浏览器内存的话，用户刷新一次页面，
# 画布这边的池子和助手那边的绑定就对不上了，「自动绑定」也就
# 变成一句空话。


def get_pool(db, canvas_id):
    """画布的参考图池：主图 + 整池参考图。

    每条 ref 附带图片的 ``width`` / ``height``（从 images 表补齐，
    不落进 batch_canvas_refs）—— 前端缩略图要按原图比例显示、
    加载前用 ``aspect-ratio`` 预占位，尺寸记录缺失时给 None，
    前端自行回退默认比例。主图同理给 mainImageWidth/Height。
    """
    row = db.conn.execute(
        "SELECT c.main_image_id, i.width, i.height "
        "FROM batch_canvases c LEFT JOIN images i "
        "ON i.id = c.main_image_id WHERE c.id=?",
        (canvas_id,)).fetchone()
    rows = db.conn.execute(
        "SELECT r.image_id, r.code, r.category, r.slot_type, r.label,"
        "       r.group_index, r.is_last_in_group, r.selected,"
        "       i.width, i.height "
        "FROM batch_canvas_refs r LEFT JOIN images i "
        "ON i.id = r.image_id "
        "WHERE r.canvas_id=? ORDER BY r.slot ASC",
        (canvas_id,)).fetchall()
    refs = [{
        "id": r[0], "code": r[1] or "", "category": r[2] or "",
        "slotType": r[3] or "ref", "label": r[4] or "", "group": r[5] or 0,
        "isLastInGroup": bool(r[6]), "selected": bool(r[7]),
        "width": r[8], "height": r[9],
    } for r in rows]
    return {
        "mainImageId": row[0] if row else None,
        "mainImageWidth": row[1] if row else None,
        "mainImageHeight": row[2] if row else None,
        "refs": refs,
    }


def save_pool(db, canvas_id, main_image_id=None, refs=None):
    """整池覆盖写入。

    整池覆盖而不是增量 —— 两端（画布 / 助手）各自持有快照，
    增量合并迟早会把池子改乱。覆盖写让「最后一次写入为准」，
    冲突由前端最后一次操作决定，不靠服务端猜。

    **不动** ``updated_at`` —— 存参考图池不算「这张画布有了新
    内容」。切换画布时前端会先存一次池子，要是这里刷新了时间
    戳，用户每选中一张画布它就顶到历史列表第一位。
    """
    try:
        db.conn.execute("DELETE FROM batch_canvas_refs WHERE canvas_id=?",
                        (canvas_id,))
        for index, ref in enumerate(refs or []):
            if not isinstance(ref, dict):
                continue
            try:
                image_id = int(ref.get("id"))
            except (TypeError, ValueError):
                continue
            try:
                group_index = int(ref.get("group") or 0)
            except (TypeError, ValueError):
                group_index = 0
            db.conn.execute(
                "INSERT INTO batch_canvas_refs"
                "(canvas_id, slot, image_id, code, category, slot_type, label,"
                " group_index, is_last_in_group, selected)"
                " VALUES(?,?,?,?,?,?,?,?,?,?)",
                (canvas_id, index + 1, image_id,
                 str(ref.get("code") or ""), str(ref.get("category") or ""),
                 str(ref.get("slotType") or "ref"),
                 str(ref.get("label") or ""), group_index,
                 1 if ref.get("isLastInGroup") else 0,
                 0 if ref.get("selected") is False else 1))
        normalized_main = main_image_id
        if normalized_main is not None:
            try:
                normalized_main = int(normalized_main)
            except (TypeError, ValueError):
                normalized_main = None
        db.conn.execute(
            "UPDATE batch_canvases SET main_image_id=? WHERE id=?",
            (normalized_main, canvas_id))
    except Exception:
        db.conn.rollback()
        raise
    db.conn.commit()
    return get_pool(db, canvas_id)
