"""提示词的持久化层（只管读写，不碰 HTTP）。

和 ``magpie/chat/store.py`` 同一套约定：裸 SQL，``db.conn.execute`` 之后
``db.conn.commit()``，行 → dict 的转换单独一个函数。

响应键用 camelCase（``createdAt`` / ``favorite`` / ``cover`` …），和 ``chat``
包一致。

提示词有两种：

* **历史提示词** —— 输入栏发出去的一句话，没有标题，也没有封面。
* **提示词方案** —— 用户在左侧「提示词」面板里新建的，有标题、有封面，
  并且默认加入收藏（``favorite``）。

封面是一张**图库图片**：``cover_image_id`` 指向 ``images`` 表的一行，
``cover`` 字段直接给出可以丢给 ``<img src>`` 的缩略图地址。
"""

from __future__ import annotations

import threading
import uuid
from datetime import datetime

from . import events as _events

CATEGORIES = ("image", "video", "audio", "text", "agent", "instruction")

DEFAULT_CATEGORY = "image"

#: 提示词表的写锁。
#:
#: 提示词有两个写入方：HTTP 端点（浏览器）和图库助手（后台线程里
#: 建卡片）。它们共用同一个 SQLite 连接 —— 两个线程同时写会交错，
#: 所以所有写操作都在这把锁里。
_WRITE_LOCK = threading.RLock()


class _Clear:
    """「把这个字段清空」。

    ``update_prompt`` 里 ``None`` 的意思是「保持原样」，所以清空一个
    图片字段需要另一个记号 —— 前端把 ``null`` 传上来，就是这个意思。
    """

    __slots__ = ()

    def __repr__(self) -> str:  # pragma: no cover - 调试用
        return "<CLEAR>"


#: 清空一个字段。
CLEAR = _Clear()


def _now() -> str:
    """本地时间戳，格式和 SQLite 的 ``datetime('now','localtime')`` 一致。

    对齐 ``db.py`` 里 ``created_at`` 的写法，两边排序时不会因为格式
    不同而错乱。
    """
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _normalize_category(category: str) -> str:
    return category if category in CATEGORIES else DEFAULT_CATEGORY


#: ``IN (...)`` 一次最多放多少个 id。
#:
#: 老版本 SQLite 的语句变量上限是 999，留点余量分批查。
_ID_BATCH = 500


def existing_image_ids(db, ids) -> set:
    """一次性查出 ``ids`` 里还在图库中的那些 id。

    列表页每条提示词最多要校验 4 个图片 id（封面 + 三张参考图），
    逐条 ``SELECT`` 就是 N+1；先批量查一遍，再让 ``_row_to_dict``
    用集合做成员判断。
    """
    wanted = []
    seen = set()
    for value in ids or ():
        try:
            ident = int(value)
        except (TypeError, ValueError):
            continue
        if ident in seen:
            continue
        seen.add(ident)
        wanted.append(ident)
    found: set = set()
    if not wanted:
        return found
    for start in range(0, len(wanted), _ID_BATCH):
        chunk = wanted[start:start + _ID_BATCH]
        placeholders = ",".join("?" * len(chunk))
        try:
            rows = db.conn.execute(
                "SELECT id FROM images WHERE id IN (%s)" % placeholders,
                chunk,
            ).fetchall()
        except Exception:
            # 查不出来就当作全都不存在，和原来单条查询的容错一致。
            continue
        for row in rows:
            if row and row[0] is not None:
                try:
                    found.add(int(row[0]))
                except (TypeError, ValueError):
                    continue
    return found


def _image_exists(db, image_id, present_ids=None) -> bool:
    """图片还在不在。给了 ``present_ids`` 就只查集合，不再访问数据库。"""
    if present_ids is not None:
        try:
            return int(image_id) in present_ids
        except (TypeError, ValueError):
            return False
    try:
        row = db.conn.execute(
            "SELECT id FROM images WHERE id=?", (image_id,)
        ).fetchone()
    except Exception:
        return False
    return bool(row)


def _cover_url(db, cover_image_id, present_ids=None) -> str:
    """封面缩略图的地址。

    封面是图库里的一张图片，所以它走的是和别的图片一样的缩略图接口。
    图片没了（用户删了它）就返回空串 —— 调用方渲染占位符。
    """
    if not cover_image_id:
        return ""
    if not _image_exists(db, cover_image_id, present_ids):
        return ""
    return "/api/thumb/%s?w=640" % cover_image_id


def _thumb_url(db, image_id, width=400, present_ids=None) -> str:
    """一张图库图片的缩略图地址（图片没了就是空串）。"""
    if not image_id:
        return ""
    if not _image_exists(db, image_id, present_ids):
        return ""
    return "/api/thumb/%d?w=%d" % (int(image_id), width)


def _row_to_dict(row, db=None, present_ids=None) -> dict:
    cover_image_id = row[6]
    ref1_image_id = row[9]
    ref2_image_id = row[10]
    gen_image_id = row[11]
    return {
        "id": row[0],
        "content": row[1] or "",
        "title": row[2] or "",
        "category": row[3] or DEFAULT_CATEGORY,
        "favorite": bool(row[4]),
        "pinned": bool(row[5]),
        "coverImageId": cover_image_id,
        "cover": _cover_url(db, cover_image_id, present_ids) if db is not None else "",
        # The three pictures, kept apart — the panel lays them out one
        # big + one or two small. The URLs are only filled in when a db
        # is around; the ids are always there.
        "ref1ImageId": ref1_image_id,
        "ref2ImageId": ref2_image_id,
        "genImageId": gen_image_id,
        "ref1": _thumb_url(db, ref1_image_id, present_ids=present_ids) if db is not None else "",
        "ref2": _thumb_url(db, ref2_image_id, present_ids=present_ids) if db is not None else "",
        "gen": _thumb_url(db, gen_image_id, present_ids=present_ids) if db is not None else "",
        "createdAt": row[7] or "",
        "updatedAt": row[8] or "",
        # 归档状态 —— 和项目文件夹的归档一样：归档只是把它从
        # 「进行中」列表里收起来，内容本身不动。
        "archived": bool(row[12]),
        "archivedAt": row[13] or "",
        # 这张卡自己拥有的图片 —— 删卡片时只删这些。
        "ownImages": _loads_own_images(row[14] if len(row) > 14 else None),
        # 指令的四模块池图 —— [{imageId, slotType}]，与批量画布参考图池
        # 的固定槽位一致（fourView/person/mood/sellingPoint）。
        "poolImages": _loads_pool_images(row[15] if len(row) > 15 else None),
    }


def _loads_own_images(raw):
    """读出「卡片自己拥有的图片」id 列表。"""
    if not raw:
        return []
    if isinstance(raw, (list, tuple)):
        return [int(i) for i in raw if str(i).strip().isdigit()]
    try:
        import json
        parsed = json.loads(raw)
    except (ValueError, TypeError):
        return []
    if not isinstance(parsed, list):
        return []
    return [int(i) for i in parsed if str(i).strip().isdigit()]


def _dump_own_images(ids):
    """把「卡片自己拥有的图片」id 列表存成 JSON。"""
    import json
    clean = []
    for value in ids or []:
        try:
            ident = int(value)
        except (TypeError, ValueError):
            continue
        if ident not in clean:
            clean.append(ident)
    return json.dumps(clean)


POOL_SLOT_TYPES = ("fourView", "person", "mood", "sellingPoint")


def _loads_pool_images(raw):
    """读出指令的四模块池图：[{imageId, slotType}]。坏数据回空列表。"""
    if not raw:
        return []
    parsed = raw
    if isinstance(raw, (list, tuple)):
        parsed = raw
    elif isinstance(raw, str):
        try:
            import json
            parsed = json.loads(raw)
        except (ValueError, TypeError):
            return []
    if not isinstance(parsed, list):
        return []
    out = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        slot_type = item.get("slotType")
        try:
            image_id = int(item.get("imageId"))
        except (TypeError, ValueError):
            continue
        if slot_type not in POOL_SLOT_TYPES or image_id <= 0:
            continue
        out.append({"imageId": image_id, "slotType": slot_type})
    return out


def _dump_pool_images(items):
    """把四模块池图存成 JSON；只留合法槽位与正整数 id。"""
    import json
    clean = _loads_pool_images(items or [])
    return json.dumps(clean)


def _pool_image_ids(items):
    return [item["imageId"] for item in _loads_pool_images(items or [])]


# The columns every read shares. The order has to match ``_row_to_dict``.
_COLUMNS = (
    "id, content, title, category, favorite, pinned, cover_image_id, "
    "created_at, updated_at, ref1_image_id, ref2_image_id, gen_image_id, "
    "archived, archived_at, own_images, pool_images"
)

# The SELECT behind every read. Same order as ``_COLUMNS``.
_SELECT = (
    "SELECT id, content, title, category, favorite, pinned, cover_image_id, "
    "created_at, updated_at, ref1_image_id, ref2_image_id, gen_image_id, "
    "archived, archived_at, own_images, pool_images "
    "FROM prompts"
)


def list_prompts(db, favorite=None, category=None, limit=200,
                 archived=None) -> list:
    """提示词清单。

    ``favorite=True`` 只取收藏，``False`` 只取未收藏，``None`` 全取。

    ``archived=True`` 只取已归档的，``False`` 只取进行中的，``None`` 全取
    —— 和项目文件夹的归档筛选是同一套语义。

    置顶的排在前面 —— 和浏览器端旧版的 ``prompt-store.js`` 排序一致，
    这样迁移过来的提示词不会在列表里换位置。
    """
    sql = _SELECT + " WHERE 1=1"
    params: list = []
    if favorite is not None:
        sql += " AND favorite=?"
        params.append(1 if favorite else 0)
    if category:
        sql += " AND category=?"
        params.append(category)
    if archived is not None:
        sql += " AND archived=?"
        params.append(1 if archived else 0)
    sql += " ORDER BY pinned DESC, created_at DESC, id DESC LIMIT ?"
    params.append(int(limit or 200))
    rows = db.conn.execute(sql, params).fetchall()
    # 一次查出所有还存在的图片 id，避免每行 4 次 SELECT。
    pool_ids = []
    for row in rows:
        pool_ids.extend(_pool_image_ids(row[15] if len(row) > 15 else None))
    present = existing_image_ids(
        db,
        [row[i] for row in rows for i in (6, 9, 10, 11) if len(row) > i] + pool_ids,
    )
    return [_row_to_dict(row, db, present) for row in rows]


def get_prompt(db, prompt_id: str):
    """取一条提示词，不存在时返回 ``None``。"""
    row = db.conn.execute(
        _SELECT + " WHERE id=?",
        (prompt_id,),
    ).fetchone()
    return _row_to_dict(row, db) if row else None


def _write_locked(func):
    """给写操作套上提示词表的锁。

    提示词有两个写入方：HTTP 端点（浏览器）和图库助手（后台线程里
    建卡片）。它们共用同一个 SQLite 连接 —— 两个线程同时写会交错，
    所以所有写操作都在这把锁里。
    """

    def wrapper(*args, **kwargs):
        with _WRITE_LOCK:
            return func(*args, **kwargs)

    wrapper.__name__ = func.__name__
    wrapper.__doc__ = func.__doc__
    return wrapper


def _broadcast(reason: str, record=None) -> None:
    """告诉所有浏览器「提示词变了」。

    浏览器那边的 ``prompt-store.js`` 收到之后立刻重画界面 ——
    不必刷新页面，也不必等下一次轮询。

    这条广播是**服务端**发起的，所以它覆盖的不只是浏览器自己的写入：
    图库助手在服务端建的卡片、另一个浏览器窗口改的提示词，
    都会原样出现在这边已经打开的输入栏里。
    """
    try:
        _events.publish_changed(reason=reason, record=record)
    except Exception:  # noqa: BLE001 - 广播失败不该让写入失败
        pass


@_write_locked
def add_prompt(db, content: str, category: str = DEFAULT_CATEGORY,
               favorite: bool = False, pinned: bool = False,
               title: str = "", cover_image_id=None,
               ref1_image_id=None, ref2_image_id=None, gen_image_id=None,
               own_images=None, force_create: bool = False, pool_images=None):
    """新增一条提示词。

    同一条内容不会重复入库 —— 再次提交只是把它挪到最前面（这与
    浏览器端旧版的 ``add()`` 语义一致：历史里同一句话只占一行）。

    「提示词方案」例外：它带着标题，而标题就是它的身份 —— 同一个标题
    更新（标题 + 文案 + 封面一起改），换个标题就是另一条方案。

    ``ref1_image_id`` / ``ref2_image_id`` / ``gen_image_id`` 是那三张图
    本身 —— 封面只是它们拼起来的结果，卡片要按用户摆的方式排版，
    所以原图也得记住。

    ``own_images`` 是这张卡**自己拥有**的图片 id。删卡片时只删这些
    —— 用户从项目图库里挑来的参考图不该跟着卡片一起消失。
    """
    text = (content or "").strip()
    if not text:
        return None
    name = (title or "").strip()
    force_create = bool(force_create)

    existing = None
    if not force_create:
        if name:
            # A scheme is identified by its **title** — re-saving it updates
            # it. The old query matched on the title **and** the content, so
            # editing the text of a scheme created a *second* scheme instead
            # of updating the one the user was editing — the panel then
            # showed two cards with the same title.
            existing = db.conn.execute(
                "SELECT id FROM prompts WHERE title=? "
                "ORDER BY created_at DESC LIMIT 1",
                (name,),
            ).fetchone()
        else:
            existing = db.conn.execute(
                "SELECT id FROM prompts WHERE content=? AND (title IS NULL OR title='') "
                "ORDER BY created_at DESC LIMIT 1",
                (text,),
            ).fetchone()

    if existing:
        # 已经有的那张：自己拥有的图累加上去（换掉的那些图留在库里，
        # 但那不是这张卡的了 —— 它没拥有过它们）。
        previous = get_prompt(db, existing[0]) or {}
        merged_own = list(previous.get("ownImages") or [])
        for image_id in own_images or []:
            if image_id not in merged_own:
                merged_own.append(image_id)
        # 池图：传了才覆盖（None=保持原样），新建/同标题更新时整表替换。
        pool_value = (previous.get("poolImages") if pool_images is None
                      else _loads_pool_images(pool_images))
        db.conn.execute(
            "UPDATE prompts SET content=?, category=?, favorite=?, pinned=?, "
            "cover_image_id=?, ref1_image_id=?, ref2_image_id=?, gen_image_id=?, "
            "own_images=?, pool_images=?, updated_at=? WHERE id=?",
            (text, _normalize_category(category), 1 if favorite else 0,
             1 if pinned else 0, cover_image_id,
             ref1_image_id, ref2_image_id, gen_image_id,
             _dump_own_images(merged_own),
             _dump_pool_images(pool_value),
             _now(), existing[0]),
        )
        db.conn.commit()
        updated = get_prompt(db, existing[0])
        _broadcast("add", updated)
        return updated

    prompt_id = "prompt-" + uuid.uuid4().hex[:12]
    db.conn.execute(
        "INSERT INTO prompts(id, content, title, category, favorite, pinned, "
        "cover_image_id, ref1_image_id, ref2_image_id, gen_image_id, "
        "own_images, pool_images, created_at, updated_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (prompt_id, text, name, _normalize_category(category),
         1 if favorite else 0, 1 if pinned else 0, cover_image_id,
         ref1_image_id, ref2_image_id, gen_image_id,
         _dump_own_images(own_images or []),
         _dump_pool_images(pool_images),
         _now(), _now()),
    )
    db.conn.commit()
    created = get_prompt(db, prompt_id)
    _broadcast("add", created)
    return created


@_write_locked
def update_prompt(db, prompt_id: str, content=None, category=None,
                  title=None, favorite=None, cover_image_id=None,
                  ref1_image_id=None, ref2_image_id=None, gen_image_id=None,
                  own_images=None, pool_images=None):
    """改内容 / 改分类 / 改标题 / 改收藏 / 换封面 / 换图。

    传 ``None`` 的字段保持原样；传 ``CLEAR`` 的字段被清空（图片字段
    用得上 —— 用户把一张图从卡片的某个格子里拿掉时）。

    ``own_images`` 是这张卡**自己拥有**的图片 id。删卡片时只删这些
    —— 用户从项目图库里挑来的参考图不该跟着卡片一起消失。
    """
    record = get_prompt(db, prompt_id)
    if not record:
        return None
    text = record["content"] if content is None else str(content).strip()
    if not text:
        return record
    cat = record["category"] if category is None else _normalize_category(category)
    name = record["title"] if title is None else str(title).strip()
    fav = record["favorite"] if favorite is None else bool(favorite)

    def pick(new, old):
        """新值、还是旧值 —— ``CLEAR`` 是「清空」。"""
        if new is None:
            return old
        if new is CLEAR:
            return None
        return new

    cover = pick(cover_image_id, record["coverImageId"])
    ref1 = pick(ref1_image_id, record["ref1ImageId"])
    ref2 = pick(ref2_image_id, record["ref2ImageId"])
    gen = pick(gen_image_id, record["genImageId"])
    if pool_images is None:
        pool = record.get("poolImages") or []
    elif pool_images is CLEAR:
        pool = []
    else:
        pool = _loads_pool_images(pool_images)
    own = record.get("ownImages") or []
    still_used = {cover, ref1, ref2, gen}
    still_used.update(_pool_image_ids(pool))
    if own_images is not None:
        # 新的所有权 = 这次新上传的 + 旧的里**还挂在卡片上**的那些。
        # 被换掉的旧图不再挂在卡片上了 —— 它不该再算这张卡的（下次删
        # 卡片时它也该留下，而不是跟着卡片一起消失）。
        own = [image_id for image_id in own if image_id in still_used]
        for image_id in own_images:
            if image_id not in own:
                own.append(image_id)
    else:
        # The caller did not say anything about the ownership — but the
        # slots may have changed (a picture was replaced), so the old
        # pruning has to happen anyway. Without it a picture that was
        # taken out of the card stayed in its ownership list and was
        # deleted together with the card.
        own = [image_id for image_id in own if image_id in still_used]
    db.conn.execute(
        "UPDATE prompts SET content=?, title=?, category=?, favorite=?, "
        "cover_image_id=?, ref1_image_id=?, ref2_image_id=?, gen_image_id=?, "
        "own_images=?, pool_images=?, updated_at=? WHERE id=?",
        (text, name, cat, 1 if fav else 0, cover, ref1, ref2, gen,
         _dump_own_images(own), _dump_pool_images(pool), _now(), prompt_id),
    )
    db.conn.commit()
    updated = get_prompt(db, prompt_id)
    _broadcast("update", updated)
    return updated


@_write_locked
def set_favorite(db, prompt_id: str, favorite: bool):
    """收藏 / 取消收藏。

    「我的收藏」分组只看这个标记 —— 虚影补全也只读这一组。
    """
    record = get_prompt(db, prompt_id)
    if not record:
        return None
    db.conn.execute(
        "UPDATE prompts SET favorite=?, updated_at=? WHERE id=?",
        (1 if favorite else 0, _now(), prompt_id),
    )
    db.conn.commit()
    updated = get_prompt(db, prompt_id)
    _broadcast("favorite", updated)
    return updated


@_write_locked
def set_archived(db, prompt_id: str, archived: bool):
    """归档 / 取消归档。

    归档只是把这条提示词从「进行中」列表里收起来 —— 文案、封面、
    那几张原图都还在库里，取消归档后原样回来。

    归档时会记下时间（「已归档」列表里要显示「归档于 …」）。
    """
    record = get_prompt(db, prompt_id)
    if not record:
        return None
    db.conn.execute(
        "UPDATE prompts SET archived=?, archived_at=?, updated_at=? WHERE id=?",
        (1 if archived else 0, _now() if archived else None, _now(), prompt_id),
    )
    db.conn.commit()
    updated = get_prompt(db, prompt_id)
    _broadcast("archive", updated)
    return updated


@_write_locked
def set_pinned(db, prompt_id: str, pinned: bool):
    """置顶 / 取消置顶。"""
    record = get_prompt(db, prompt_id)
    if not record:
        return None
    db.conn.execute(
        "UPDATE prompts SET pinned=?, updated_at=? WHERE id=?",
        (1 if pinned else 0, _now(), prompt_id),
    )
    db.conn.commit()
    updated = get_prompt(db, prompt_id)
    _broadcast("pin", updated)
    return updated


@_write_locked
def set_cover(db, prompt_id: str, cover_image_id):
    """换封面。

    旧封面不再被任何提示词引用时顺手删掉 —— 否则图库里会攒下一堆
    没人要的缩略图。

    只删这张卡**自己拥有**的封面 —— 用户从项目图库里挑来的图挂在
    卡片上只是「引用」，换封面不该把它从图库里带走。
    """
    record = get_prompt(db, prompt_id)
    if not record:
        return None
    previous = record["coverImageId"]
    db.conn.execute(
        "UPDATE prompts SET cover_image_id=?, updated_at=? WHERE id=?",
        (cover_image_id, _now(), prompt_id),
    )
    db.conn.commit()
    if previous and previous != cover_image_id:
        if previous in (record.get("ownImages") or []):
            _delete_orphan_cover(db, previous)
    updated = get_prompt(db, prompt_id)
    _broadcast("update", updated)
    return updated


def _delete_orphan_cover(db, image_id) -> None:
    """删掉一张没有提示词再引用的图片。

    封面和那三张原图都走这里 —— 它们是图库里的普通图片，没人引用了
    就该跟着提示词一起消失，不然图库里会攒下一堆没人要的缩略图。
    """
    try:
        used = db.conn.execute(
            "SELECT COUNT(*) FROM prompts WHERE cover_image_id=? "
            "OR ref1_image_id=? OR ref2_image_id=? OR gen_image_id=?",
            (image_id, image_id, image_id, image_id),
        ).fetchone()
        if used and used[0]:
            return
        # 四模块池图是 JSON 列 —— 还有指令引用它时也不能删。
        try:
            rows = db.conn.execute(
                "SELECT pool_images FROM prompts WHERE pool_images IS NOT NULL AND pool_images != '[]'"
            ).fetchall()
        except Exception:
            rows = []
        for row in rows:
            if image_id in _pool_image_ids(row[0] if row else None):
                return
        db.delete_image(image_id, delete_file=True)
    except Exception:
        pass


@_write_locked
def remove_prompt(db, prompt_id: str) -> None:
    """删除一条提示词。

    **这张卡自己拥有的**封面和那三张原图跟着走 —— 提示词没了，这些图
    也就没人看了。

    但用户从项目图库里挑来的图**留着** —— 那不是这张卡造的，删卡片
    不该把它从用户的图库里带走。助手建的卡片尤其要分清：它挂上去的
    常常是用户项目里已有的图。
    """
    record = get_prompt(db, prompt_id)
    db.conn.execute("DELETE FROM prompts WHERE id=?", (prompt_id,))
    db.conn.commit()
    if not record:
        return
    own = set(record.get("ownImages") or [])
    for key in ("coverImageId", "ref1ImageId", "ref2ImageId", "genImageId"):
        image_id = record.get(key)
        if image_id and image_id in own:
            _delete_orphan_cover(db, image_id)
    for image_id in _pool_image_ids(record.get("poolImages")):
        if image_id in own:
            _delete_orphan_cover(db, image_id)
    # 删掉的这条也要广播 —— 浏览器那份缓存里还留着它。
    _broadcast("remove", record)
