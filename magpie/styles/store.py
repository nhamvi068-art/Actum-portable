"""风格库的持久化层（只管读写，不碰 HTTP）。

与 ``magpie/prompts/store.py`` 同一套约定：裸 SQL、写锁、行 → dict、
写后广播。风格与提示词共用同一条事件总线（``prompts.events``），
只是 reason 不同，前端按需刷新。
"""

from __future__ import annotations

import json
import re
import threading
import uuid
from datetime import datetime


try:
    from ..prompts import events as _events
except ImportError:  # pragma: no cover
    from prompts import events as _events  # type: ignore

DEFAULT_CATEGORY = "商业棚拍"
DEFAULT_VERSION = "v1.0"
MAX_REFERENCES = 5

LOCK_STRENGTHS = ("STRICT", "BALANCED", "LIGHT")
LOCK_KEYS = ("composition", "lighting", "material", "adaptiveLayout", "colors", "typography",
             "fidelity", "furniture", "atmosphere", "background", "render")
GUIDELINE_KEYS = (
    "instruction",
    "sceneFidelity",
    "cameraAndComposition",
    "lightingAndTone",
    "materialAndTexture",
    "furnitureArchitecture",
    "atmosphereMood",
    "backgroundHandling",
    "renderSignature",
    "adaptiveLayoutAndRhythm",
    "colorGradingRules",
    "positiveGuardrails",
)
HEX_RE = re.compile(r"^#[0-9A-Fa-f]{6}$")

_WRITE_LOCK = threading.RLock()


class StyleNameError(ValueError):
    """风格名不合法或重名。"""


def _now() -> str:
    return datetime.now().strftime("%Y-%m-%d %H:%M:%S")


def _write_locked(func):
    def wrapper(*args, **kwargs):
        with _WRITE_LOCK:
            return func(*args, **kwargs)
    wrapper.__name__ = func.__name__
    wrapper.__doc__ = func.__doc__
    return wrapper


def _broadcast(reason: str, record=None) -> None:
    try:
        _events.publish_changed(reason=reason, record=record)
    except Exception:  # noqa: BLE001
        pass


def validate_name(name) -> str:
    text = str(name or "").strip()
    if not text:
        raise StyleNameError("风格名称不能为空")
    if "@" in text:
        raise StyleNameError("风格名称不能包含 @")
    if any(ch.isspace() for ch in text):
        raise StyleNameError("风格名称不能包含空白字符")
    return text


def _loads(raw, fallback):
    if raw is None or raw == "":
        return fallback() if callable(fallback) else fallback
    if isinstance(raw, (dict, list)):
        return raw
    try:
        value = json.loads(raw)
    except (ValueError, TypeError):
        return fallback() if callable(fallback) else fallback
    return value


def _dump(value) -> str:
    return json.dumps(value if value is not None else {}, ensure_ascii=False)


def _normalize_references(raw):
    refs = []
    for item in raw or []:
        if not isinstance(item, dict):
            continue
        image_id = item.get("imageId", item.get("id"))
        if image_id is None or image_id == "":
            continue
        try:
            image_id = int(image_id)
        except (TypeError, ValueError):
            continue
        refs.append({
            "imageId": image_id,
            "subjectType": str(item.get("subjectType") or "style_reference"),
        })
    return refs[:MAX_REFERENCES]


def _normalize_guidelines(raw):
    raw = raw if isinstance(raw, dict) else {}
    return {k: str(raw.get(k) or "") for k in GUIDELINE_KEYS}


# 旧风格卡的细分栏目顺序：简易卡（只有一段指令）读出时把它们拼回整段文字，
# 这样老卡不用迁移就能在新编辑器里以一段指令呈现。已是简易卡的原样返回。
_LEGACY_ORDER = (
    ("sceneFidelity", "主体保真与重绘边界"),
    ("cameraAndComposition", "镜头与构图"),
    ("lightingAndTone", "光影与影调"),
    ("materialAndTexture", "材质与微纹理"),
    ("furnitureArchitecture", "家具与建筑风格"),
    ("atmosphereMood", "氛围、情绪与整洁度"),
    ("backgroundHandling", "背景处理"),
    ("renderSignature", "整体渲染特征"),
    ("colorGradingRules", "色彩分级规则"),
    ("adaptiveLayoutAndRhythm", "自适应排版与节奏"),
    ("positiveGuardrails", "正向护栏"),
)


def derive_instruction(guidelines, avoid_rules="", colors=None):
    guidelines = guidelines if isinstance(guidelines, dict) else {}
    own = str(guidelines.get("instruction") or "").strip()
    if own:
        return own
    # 旧服务进程存的卡只有 sceneFidelity 一份全文（前端双写兼容落点）且无色板/禁忌时，直接当整段指令读。
    _only = str(guidelines.get("sceneFidelity") or "").strip()
    _rest = ("cameraAndComposition", "lightingAndTone", "materialAndTexture",
             "furnitureArchitecture", "atmosphereMood", "backgroundHandling",
             "renderSignature", "colorGradingRules", "adaptiveLayoutAndRhythm",
             "positiveGuardrails")
    if _only and not any(str(guidelines.get(k) or "").strip() for k in _rest) \
            and not [c for c in (colors or []) if str(c).strip()] \
            and not str(avoid_rules or "").strip():
        return _only
    parts = []
    for key, label in _LEGACY_ORDER:
        text = str(guidelines.get(key) or "").strip()
        if text:
            parts.append("%s：%s" % (label, text))
    cols = [str(c).strip() for c in (colors or []) if str(c).strip()]
    if cols:
        parts.append("HEX 色板：%s" % " ".join(cols))
    avoid = str(avoid_rules or "").strip()
    if avoid:
        parts.append("Negative：%s" % avoid)
    return "\n".join(parts)


def _normalize_colors(raw):
    out = []
    for c in raw or []:
        t = str(c or "").strip()
        if HEX_RE.match(t):
            out.append(t.upper())
        elif t:
            out.append(t)
    return out


def _normalize_lock_profile(raw):
    raw = raw if isinstance(raw, dict) else {}
    locks_in = raw.get("locks") if isinstance(raw.get("locks"), dict) else {}
    locks = {k: bool(locks_in.get(k, True)) for k in LOCK_KEYS}
    strength = str(raw.get("strength") or "BALANCED").upper()
    if strength not in LOCK_STRENGTHS:
        strength = "BALANCED"
    return {"strength": strength, "locks": locks}


def _normalize_adaptive_layout(raw):
    raw = raw if isinstance(raw, dict) else {}
    mode = str(raw.get("mode") or "adaptive_from_refs")
    if mode not in ("adaptive_from_refs", "pure_visual_no_text"):
        mode = "adaptive_from_refs"
    return {
        "mode": mode,
        "inheritFromRefs": bool(raw.get("inheritFromRefs", True)),
        "antiOverlap": bool(raw.get("antiOverlap", True)),
    }


def _normalize_typography(raw):
    raw = raw if isinstance(raw, dict) else {}
    return {
        "enabled": bool(raw.get("enabled", False)),
        "fontFamily": str(raw.get("fontFamily") or ""),
        "titleWeight": str(raw.get("titleWeight") or ""),
        "rules": str(raw.get("rules") or ""),
    }


def _normalize_api_defaults(raw):
    raw = raw if isinstance(raw, dict) else {}
    thinking = str(raw.get("thinkingLevel") or "MEDIUM").upper()
    if thinking not in ("MEDIUM", "HIGH"):
        thinking = "MEDIUM"
    size = str(raw.get("imageSize") or "2K").upper()
    if size not in ("1K", "2K", "4K"):
        size = "2K"
    return {
        "thinkingLevel": thinking,
        "imageSize": size,
        "aspectRatio": str(raw.get("aspectRatio") or ""),
    }


#: ``IN (...)`` 一次最多放多少个 id（老版本 SQLite 的变量上限是 999）。
_ID_BATCH = 500


def existing_image_ids(db, ids) -> set:
    """一次性查出 ``ids`` 里还在图库中的那些 id。

    每个风格最多 5 张引用图，逐条 ``SELECT`` 就是 N+1；先批量查一遍，
    再让 ``_row_to_dict`` 用集合做成员判断。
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
            continue
        for row in rows:
            if row and row[0] is not None:
                try:
                    found.add(int(row[0]))
                except (TypeError, ValueError):
                    continue
    return found


def _thumb_url(db, image_id, width=400, present_ids=None):
    if not image_id:
        return ""
    if present_ids is not None:
        try:
            if int(image_id) not in present_ids:
                return ""
        except (TypeError, ValueError):
            return ""
    else:
        try:
            row = db.conn.execute("SELECT id FROM images WHERE id=?", (image_id,)).fetchone()
        except Exception:
            return ""
        if not row:
            return ""
    return "/api/thumb/%s?w=%d" % (image_id, width)


# Column order must match _row_to_dict indexes.
_COLUMNS = (
    "id, slug, name, category, version, description, references_json, "
    "adaptive_layout_json, guidelines_json, colors_json, typography_json, "
    "avoid_rules, lock_profile_json, output_options_json, api_defaults_json, "
    "own_images, favorite, pinned, archived, archived_at, usage_count, "
    "created_at, updated_at"
)
_SELECT = "SELECT " + _COLUMNS + " FROM style_kits"


def _row_to_dict(row, db=None, present_ids=None):
    refs_raw = _loads(row[6], list)
    refs = []
    for r in _normalize_references(refs_raw if isinstance(refs_raw, list) else []):
        item = dict(r)
        item["url"] = _thumb_url(db, r["imageId"], present_ids=present_ids) if db is not None else ""
        refs.append(item)
    guidelines = _normalize_guidelines(_loads(row[8], dict))
    colors = _normalize_colors(_loads(row[9], list))
    return {
        "id": row[0],
        "slug": row[1] or "",
        "name": row[2] or "",
        "category": row[3] or DEFAULT_CATEGORY,
        "version": row[4] or DEFAULT_VERSION,
        "description": row[5] or "",
        "instruction": derive_instruction(guidelines, row[11] or "", colors),
        "references": refs,
        "adaptiveLayout": _normalize_adaptive_layout(_loads(row[7], dict)),
        "guidelines": guidelines,
        "colors": colors,
        "typography": _normalize_typography(_loads(row[10], dict)),
        "avoidRules": row[11] or "",
        "lockProfile": _normalize_lock_profile(_loads(row[12], dict)),
        "outputOptions": _loads(row[13], dict) if isinstance(_loads(row[13], dict), dict) else {},
        "apiDefaults": _normalize_api_defaults(_loads(row[14], dict)),
        "ownImages": [int(i) for i in (_loads(row[15], list) or []) if str(i).strip().lstrip("-").isdigit()],
        "favorite": bool(row[16]),
        "pinned": bool(row[17]),
        "archived": bool(row[18]),
        "archivedAt": row[19] or "",
        "usageCount": int(row[20] or 0),
        "createdAt": row[21] or "",
        "updatedAt": row[22] or "",
    }


def _payload_fields(body):
    body = body if isinstance(body, dict) else {}
    guidelines = _normalize_guidelines(body.get("guidelines"))
    # 简易卡：顶部可能直接带 instruction（一段指令），兼容两种传法。
    top_instruction = str(body.get("instruction") or "").strip()
    if top_instruction:
        guidelines["instruction"] = top_instruction
    return {
        "name": validate_name(body.get("name")),
        "slug": str(body.get("slug") or "").strip(),
        "category": str(body.get("category") or DEFAULT_CATEGORY).strip() or DEFAULT_CATEGORY,
        "version": str(body.get("version") or DEFAULT_VERSION).strip() or DEFAULT_VERSION,
        "description": str(body.get("description") or ""),
        "references": _normalize_references(body.get("references")),
        "adaptiveLayout": _normalize_adaptive_layout(body.get("adaptiveLayout")),
        "guidelines": guidelines,
        "colors": _normalize_colors(body.get("colors")),
        "typography": _normalize_typography(body.get("typography")),
        "avoidRules": str(body.get("avoidRules") or ""),
        "lockProfile": _normalize_lock_profile(body.get("lockProfile")),
        "outputOptions": body.get("outputOptions") if isinstance(body.get("outputOptions"), dict) else {},
        "apiDefaults": _normalize_api_defaults(body.get("apiDefaults")),
        "favorite": bool(body.get("favorite")),
        "pinned": bool(body.get("pinned")),
        "ownImages": [int(i) for i in (body.get("ownImages") or [])] if isinstance(body.get("ownImages"), list) else [],
    }


def list_styles(db, favorite=None, category=None, archived=None, limit=200):
    sql = _SELECT + " WHERE 1=1"
    params = []
    if favorite is not None:
        sql += " AND favorite=?"
        params.append(1 if favorite else 0)
    if category:
        sql += " AND category=?"
        params.append(category)
    if archived is not None:
        sql += " AND archived=?"
        params.append(1 if archived else 0)
    sql += " ORDER BY pinned DESC, usage_count DESC, created_at DESC, id DESC LIMIT ?"
    params.append(int(limit or 200))
    rows = db.conn.execute(sql, params).fetchall()
    # 一次查出所有还存在的引用图 id，避免每个风格 5 次 SELECT。
    wanted = []
    for r in rows:
        refs_raw = _loads(r[6], list)
        if isinstance(refs_raw, list):
            for ref in _normalize_references(refs_raw):
                wanted.append(ref.get("imageId"))
    present = existing_image_ids(db, wanted)
    return [_row_to_dict(r, db, present) for r in rows]


def get_style(db, style_id: str):
    row = db.conn.execute(_SELECT + " WHERE id=?", (style_id,)).fetchone()
    return _row_to_dict(row, db) if row else None


def get_style_by_name(db, name: str):
    row = db.conn.execute(_SELECT + " WHERE name=?", (str(name or "").strip(),)).fetchone()
    return _row_to_dict(row, db) if row else None


def list_all_names(db):
    try:
        rows = db.conn.execute("SELECT name FROM style_kits").fetchall()
    except Exception:
        return []
    return [r[0] for r in rows if r and r[0]]


@_write_locked
def bump_usage(db, style_id: str) -> None:
    try:
        db.conn.execute(
            "UPDATE style_kits SET usage_count=usage_count+1 WHERE id=?", (style_id,))
        db.conn.commit()
    except Exception:  # noqa: BLE001
        pass


@_write_locked
def add_style(db, body: dict):
    f = _payload_fields(body)
    existing = db.conn.execute(
        "SELECT id FROM style_kits WHERE name=?", (f["name"],)).fetchone()
    if existing:
        raise StyleNameError("风格名称 @%s 已存在" % f["name"])
    style_id = "style-" + uuid.uuid4().hex[:12]
    now = _now()
    db.conn.execute(
        "INSERT INTO style_kits(id, slug, name, category, version, description,"
        " references_json, adaptive_layout_json, guidelines_json, colors_json,"
        " typography_json, avoid_rules, lock_profile_json, output_options_json,"
        " api_defaults_json, own_images, favorite, pinned, archived, usage_count,"
        " created_at, updated_at)"
        " VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,0,?,?)",
        (style_id, f["slug"], f["name"], f["category"], f["version"], f["description"],
         _dump(f["references"]), _dump(f["adaptiveLayout"]), _dump(f["guidelines"]),
         _dump(f["colors"]), _dump(f["typography"]), f["avoidRules"],
         _dump(f["lockProfile"]), _dump(f["outputOptions"]), _dump(f["apiDefaults"]),
         _dump(f["ownImages"]), 1 if f["favorite"] else 0, 1 if f["pinned"] else 0,
         now, now),
    )
    db.conn.commit()
    record = get_style(db, style_id)
    _broadcast("style-add", record)
    return record


@_write_locked
def update_style(db, style_id: str, body: dict):
    record = get_style(db, style_id)
    if not record:
        return None
    body = dict(body or {})
    # PATCH semantics: fields not present keep old values.
    merged = {
        "name": record["name"], "slug": record.get("slug") or "",
        "category": record["category"], "version": record["version"],
        "description": record["description"], "instruction": record.get("instruction") or "", "references": record["references"],
        "adaptiveLayout": record["adaptiveLayout"], "guidelines": record["guidelines"],
        "colors": record["colors"], "typography": record["typography"],
        "avoidRules": record["avoidRules"], "lockProfile": record["lockProfile"],
        "outputOptions": record["outputOptions"], "apiDefaults": record["apiDefaults"],
        "favorite": record["favorite"], "pinned": record["pinned"],
        "ownImages": record.get("ownImages") or [],
    }
    for key in list(body.keys()):
        merged[key] = body[key]
    f = _payload_fields(merged)
    # ownImages: newly uploaded union still-referenced old ones
    still = {r["imageId"] for r in f["references"]}
    own = [i for i in (merged.get("ownImages") or []) if i in still]
    for i in f["ownImages"]:
        if i not in own:
            own.append(i)
    dup = db.conn.execute(
        "SELECT id FROM style_kits WHERE name=? AND id<>?", (f["name"], style_id)).fetchone()
    if dup:
        raise StyleNameError("风格名称 @%s 已存在" % f["name"])
    db.conn.execute(
        "UPDATE style_kits SET slug=?, name=?, category=?, version=?, description=?,"
        " references_json=?, adaptive_layout_json=?, guidelines_json=?, colors_json=?,"
        " typography_json=?, avoid_rules=?, lock_profile_json=?, output_options_json=?,"
        " api_defaults_json=?, own_images=?, favorite=?, pinned=?, updated_at=? WHERE id=?",
        (f["slug"], f["name"], f["category"], f["version"], f["description"],
         _dump(f["references"]), _dump(f["adaptiveLayout"]), _dump(f["guidelines"]),
         _dump(f["colors"]), _dump(f["typography"]), f["avoidRules"],
         _dump(f["lockProfile"]), _dump(f["outputOptions"]), _dump(f["apiDefaults"]),
         _dump(own), 1 if f["favorite"] else 0, 1 if f["pinned"] else 0,
         _now(), style_id),
    )
    db.conn.commit()
    updated = get_style(db, style_id)
    _broadcast("style-update", updated)
    return updated


def _set_flag(db, style_id, column, value, extra=""):
    with _WRITE_LOCK:
        record = get_style(db, style_id)
        if not record:
            return None
        db.conn.execute(
            "UPDATE style_kits SET %s=?%s, updated_at=? WHERE id=?" % (column, extra),
            (1 if value else 0, _now(), style_id))
        db.conn.commit()
        updated = get_style(db, style_id)
        _broadcast("style-" + column, updated)
        return updated


def set_favorite(db, style_id, favorite: bool):
    return _set_flag(db, style_id, "favorite", favorite)


def set_pinned(db, style_id, pinned: bool):
    return _set_flag(db, style_id, "pinned", pinned)


def set_archived(db, style_id, archived: bool):
    with _WRITE_LOCK:
        record = get_style(db, style_id)
        if not record:
            return None
        db.conn.execute(
            "UPDATE style_kits SET archived=?, archived_at=?, updated_at=? WHERE id=?",
            (1 if archived else 0, _now() if archived else None, _now(), style_id))
        db.conn.commit()
        updated = get_style(db, style_id)
        _broadcast("style-archive", updated)
        return updated


def _delete_owned_images(db, record):
    if not record:
        return
    own = set(record.get("ownImages") or [])
    if not own:
        return
    used_ids = set()
    try:
        for row in db.conn.execute("SELECT references_json FROM style_kits").fetchall():
            for r in _normalize_references(_loads(row[0], list) or []):
                used_ids.add(r["imageId"])
    except Exception:  # noqa: BLE001
        pass
    for image_id in own:
        if image_id in used_ids:
            continue
        try:
            db.delete_image(image_id, delete_file=True)
        except Exception:  # noqa: BLE001
            pass


@_write_locked
def remove_style(db, style_id: str):
    record = get_style(db, style_id)
    db.conn.execute("DELETE FROM style_kits WHERE id=?", (style_id,))
    db.conn.commit()
    if record:
        _delete_owned_images(db, record)
        _broadcast("style-remove", record)


def evaluate_readiness(draft) -> dict:
    """简易风格卡完整度：风格名 + 一段指令 + 描述 + 参考图，满分 100。"""
    draft = draft if isinstance(draft, dict) else {}
    refs = draft.get("references") or []
    guidelines = draft.get("guidelines") if isinstance(draft.get("guidelines"), dict) else {}
    instruction = str(draft.get("instruction") or guidelines.get("instruction") or "").strip()
    if not instruction:
        instruction = derive_instruction(guidelines, draft.get("avoidRules") or "", draft.get("colors") or [])
    description = str(draft.get("description") or "").strip()
    score = 0
    tips = []
    if 3 <= len(refs) <= 5:
        score += 25
    else:
        score += min(len(refs) * 7, 18)
        tips.append("放 3~5 张同风格参考图")
    if len(instruction) >= 100:
        score += 60
    elif len(instruction) > 30:
        score += 40; tips.append("指令再具体一点：把光影、材质、色彩、禁止项都写进同一段")
    elif len(instruction) > 8:
        score += 20; tips.append("指令太短：把整套风格要求写成一段完整指令粘贴进来")
    else:
        tips.append("填写一段完整风格指令（光影/材质/色彩/禁忌都可以写在同一段里）")
    if description:
        score += 15
    else:
        tips.append("补一句描述，方便在列表里认出这张卡")
    return {"score": min(score, 100), "tips": tips}
