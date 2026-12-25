"""技能目录的 CRUD。

技能目录是唯一真相：``<lib>/skills/<name>/``。数据库只存元信息
（enabled / description / source / 时间戳），所以用户手工放进来的技能
一样能被识别。

写入语义对应 99AI ``skill-library.ts`` 的 ``installSkill``：

* **绝不覆盖** —— 目标目录已存在时默认拒绝写入（``overwrite=False``）。
* **只改列出的文件** —— 覆盖模式下逐文件原子替换，目录里其它文件
  原样保留。

99AI 用「mkdir 占位 + 写临时名 + link(2) 挂载」是因为多个对话共享同一
个沙箱；Magpie 是本地单用户，用 ``os.replace`` 原子替换就够，但对外
的「不覆盖」语义保持一致。
"""

from __future__ import annotations

import os
import shutil
import tempfile

from .manifest import (
    EXECUTABLE_SUFFIXES,
    SkillError,
    parse_frontmatter,
    skill_name,
    skill_source_path,
    validate_files,
)


def skills_root(lib_path: str) -> str:
    """技能目录的根：``<lib>/skills``。"""
    return os.path.join(lib_path or "", "skills")


# 随包发布的内置技能目录（``magpie/skills/builtin/``）。
#
# 这些技能是「批量画布」那条链路的零件 —— 助手面板上的批量 Skill
# 快捷胶囊按名字找它们。名字对不上，后端会把技能名静默丢掉，
# 胶囊就退化成一次普通对话。
BUILTIN_SKILLS_ROOT = os.path.join(os.path.dirname(__file__), "builtin")


def seed_builtin_skills(lib_path: str) -> list:
    """把随包发布的内置技能装进用户的技能库。

    **绝不覆盖** —— 目标目录已存在就跳过，用户改过的内置技能不该被
    新版本冲掉（跟 ``install_template`` 的语义一致）。
    """
    installed = []
    if not lib_path or not os.path.isdir(BUILTIN_SKILLS_ROOT):
        return installed
    root = skills_root(lib_path)
    try:
        os.makedirs(root, exist_ok=True)
    except OSError:
        return installed
    for entry in sorted(os.listdir(BUILTIN_SKILLS_ROOT)):
        if entry.startswith("."):
            continue
        source = os.path.join(BUILTIN_SKILLS_ROOT, entry)
        if not os.path.isdir(source):
            continue
        if not os.path.isfile(os.path.join(source, "SKILL.md")):
            continue
        target = skill_dir(lib_path, entry)
        if os.path.exists(target):
            continue
        try:
            shutil.copytree(source, target)
        except OSError:
            continue
        installed.append(entry)
    if installed:
        try:
            from . import prompt
            prompt.invalidate_cache()
        except Exception:
            pass
    return installed


def skill_dir(lib_path: str, name: str) -> str:
    """一个技能自己的目录。"""
    return os.path.join(skills_root(lib_path), skill_name(name))


def list_skills(lib_path: str, db=None) -> list:
    """扫描技能目录，返回技能清单。

    没有 ``SKILL.md`` 的目录不算技能 —— 那是半成品，用户可能正在写。
    """
    root = skills_root(lib_path)
    if not os.path.isdir(root):
        return []
    meta = _skill_meta(db)
    result = []
    for entry in sorted(os.listdir(root)):
        if entry.startswith("."):
            continue
        path = os.path.join(root, entry)
        if not os.path.isdir(path):
            continue
        markdown = _read_text(os.path.join(path, "SKILL.md"))
        if not markdown:
            continue
        front = parse_frontmatter(markdown)
        info = meta.get(entry, {})
        result.append({
            "name": entry,
            # ``title`` 是 SKILL.md frontmatter 里的展示名（「皮克斯动画广告」），
            # ``name`` 是目录名（「pixar-animated-ad-creator」）。frontmatter
            # 没写就退回目录名。
            "title": front.get("name") or entry,
            # ``displayName`` 是用户在界面上设的中文名。它优先于
            # frontmatter 的 title —— 用户显式改过的名字最权威。
            "displayName": info.get("display_name") or "",
            "description": front.get("description") or info.get("description") or "",
            "entry": front.get("entry") or "",
            "enabled": bool(info.get("enabled")),
            # 这个技能含不含可执行脚本。只有含脚本的技能才需要用户
            # 显式启用 —— 纯提示词技能没有代码可跑，那道闸自动放行。
            # 前端靠它决定要不要显示那个开关。
            "hasScripts": _has_script(path),
            "source": info.get("source") or "manual",
            "fileCount": len(_walk_files(path)),
            "updatedAt": info.get("updated_at") or "",
            # 「创建 Skill」表单里的展示元数据。目录里读不到 —— 它们只
            # 存在数据库里，所以缺失时给空串而不是 None。
            "scenario": info.get("scenario") or "",
            "usage": info.get("usage") or "",
            "output": info.get("output") or "",
            "kind": info.get("kind") or "",
            "cover": info.get("cover") or "",
            "favorite": bool(info.get("favorite")),
        })
    return result


def read_skill(lib_path: str, name: str) -> dict:
    """读一个技能的完整内容（所有文件）。"""
    name = skill_name(name)
    path = skill_dir(lib_path, name)
    if not os.path.isdir(path):
        raise SkillError(f"技能 {name} 不存在")
    files = []
    for rel in _walk_files(path):
        files.append({
            "path": rel,
            "content": _read_text(os.path.join(path, rel)),
        })
    return {"name": name, "files": files}


def write_skill(lib_path: str, name: str, files, description: str = "",
                enabled=None, db=None, overwrite=False, meta=None,
                source: str = "manual") -> dict:
    """写入一个技能。

    ``overwrite=False``（默认）时目标目录已存在就拒绝 —— 对应 99AI
    ``installSkill`` 的「绝不覆盖」。``overwrite=True`` 时只覆盖
    ``files`` 里列出的文件，目录里其它文件原样保留。

    ``meta`` 是「创建 Skill」表单带过来的展示元数据（场景 / 用法 /
    类型 / 封面 / 收藏）。它只写数据库，不进技能目录。

    ``source`` 记这个技能从哪来：``manual``（手动表单）、``ai``
    （对话式创建）、``template``（模板安装）。技能面板的「我的」
    分组按它过滤。
    """
    name = skill_name(name)
    validated = validate_files(files)
    target = skill_dir(lib_path, name)
    if os.path.exists(target) and not overwrite:
        raise SkillError(f"技能 {name} 已存在")

    root = skills_root(lib_path)
    os.makedirs(root, exist_ok=True)

    if not os.path.isdir(target):
        # 新建：先在临时目录里写好，再原子 rename 过去。
        # 中途失败不会留下半个技能。
        staging = tempfile.mkdtemp(prefix=".skill-", dir=root)
        try:
            _write_tree(staging, validated)
            os.replace(staging, target)
            staging = None
        finally:
            if staging and os.path.isdir(staging):
                shutil.rmtree(staging, ignore_errors=True)
    else:
        # 覆盖：逐文件原子替换，未列出的文件保留。
        for item in validated:
            dest = os.path.join(target, item["path"].replace("/", os.sep))
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            fd, tmp = tempfile.mkstemp(dir=os.path.dirname(dest))
            try:
                with os.fdopen(fd, "w", encoding="utf-8", newline="") as fh:
                    fh.write(item["content"])
                os.replace(tmp, dest)
            except BaseException:
                if os.path.exists(tmp):
                    os.remove(tmp)
                raise

    if db is not None:
        _save_meta(db, name, description, enabled, source=source, meta=meta)
    return {"name": name, "fileCount": len(validated)}


def delete_skill(lib_path: str, name: str, db=None) -> bool:
    """删除一个技能目录与它的元信息。"""
    name = skill_name(name)
    target = skill_dir(lib_path, name)
    if not os.path.isdir(target):
        return False
    shutil.rmtree(target, ignore_errors=True)
    if db is not None:
        db.conn.execute("DELETE FROM skills WHERE name=?", (name,))
        db.conn.commit()
    return True


def rename_skill(lib_path: str, name: str, new_name: str, db=None) -> str:
    """给技能目录改名。

    目录名同时是技能在磁盘上的路径和数据库里的主键，所以改名要两处
    一起动：先把目录 ``os.replace`` 过去，再把数据库那一行的主键改
    掉。顺序很关键 —— 先改库再改盘的话，中途失败会留下一个元信息指
    向不存在目录的「孤儿」技能。

    新名字走 ``skill_name`` 校验（英文安全标识）。想用中文名请走
    :func:`set_display_name` —— 显示名和目录名是两件事。
    """
    name = skill_name(name)
    new_name = skill_name(new_name)
    if new_name == name:
        return name

    source = skill_dir(lib_path, name)
    if not os.path.isdir(source):
        raise SkillError(f"找不到技能 {name}")
    target = skill_dir(lib_path, new_name)
    if os.path.exists(target):
        raise SkillError(f"技能 {new_name} 已存在")

    # 磁盘先动。``os.replace`` 在同一卷上是原子的，所以不会出现「目录
    # 改名到一半」的中间状态。
    os.replace(source, target)

    if db is not None:
        # 数据库里的主键要跟着改。``skills`` 表只被技能自己引用（对话
        # 会话存的是技能名文本，不是外键），所以改主键不会留下断链。
        row = db.conn.execute(
            "SELECT name FROM skills WHERE name=?", (name,)).fetchone()
        if row is not None:
            db.conn.execute(
                "UPDATE skills SET name=? WHERE name=?", (new_name, name))
            db.conn.commit()
    return new_name


def set_enabled(db, name: str, enabled: bool) -> None:
    """启用或停用一个技能。"""
    name = skill_name(name)
    _save_meta(db, name, None, bool(enabled))


def set_favorite(db, name: str, favorite: bool) -> None:
    """收藏 / 取消收藏一个技能。

    「收藏我的」分组只看这个标记 —— 技能目录是真相，元信息是索引。
    """
    name = skill_name(name)
    _save_meta(db, name, meta={"favorite": 1 if favorite else 0})


# 中文显示名的长度上限。
DISPLAY_NAME_MAX_CHARS = 64


def set_display_name(db, name: str, display_name: str) -> str:
    """给技能设一个中文显示名。

    显示名只是界面上的一行字，不参与任何路径拼接，所以这里不套用
    ``skill_name`` 的英文目录名规则 —— 中文、emoji、空格都允许。

    返回存下来的显示名。传空串表示「清除中文名」，界面退回
    SKILL.md frontmatter 里的 title。
    """
    name = skill_name(name)
    text = str(display_name or "").strip()
    if len(text) > DISPLAY_NAME_MAX_CHARS:
        raise SkillError(f"技能显示名最长 {DISPLAY_NAME_MAX_CHARS} 个字符")
    if "\n" in text or "\r" in text:
        raise SkillError("技能显示名不能换行")
    _save_meta(db, name, meta={"display_name": text})
    return text


def read_skill_md(lib_path: str, name: str) -> str:
    """读 SKILL.md 全文（给「固定引用」的技能注入系统提示）。"""
    try:
        path = os.path.join(skill_dir(lib_path, skill_name(name)), "SKILL.md")
    except SkillError:
        return ""
    return _read_text(path)


def _read_text(path: str) -> str:
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def _has_script(path: str) -> bool:
    """技能目录里有没有可执行的脚本。

    后缀白名单跟 ``runner.EXECUTABLE_SUFFIXES`` 一致 —— 这里定义一份
    是为了让 ``store`` 不必 import ``runner``（那会绕成循环依赖：
    ``runner`` 要 ``store`` 的 ``skill_dir``）。
    """
    for directory, dirs, names in os.walk(path):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for name in names:
            if name.startswith("."):
                continue
            if os.path.splitext(name)[1].lower() in EXECUTABLE_SUFFIXES:
                return True
    return False


def _walk_files(root: str) -> list:
    """技能目录下的可接受文件（相对路径，排序）。"""
    result = []
    for directory, dirs, names in os.walk(root):
        dirs[:] = [d for d in dirs if not d.startswith(".")]
        for name in names:
            if name.startswith("."):
                continue
            full = os.path.join(directory, name)
            rel = os.path.relpath(full, root).replace("\\", "/")
            try:
                skill_source_path(rel)
            except SkillError:
                continue
            result.append(rel)
    return sorted(result)


def _write_tree(root: str, files) -> None:
    for item in files:
        dest = os.path.join(root, item["path"].replace("/", os.sep))
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "w", encoding="utf-8", newline="") as fh:
            fh.write(item["content"])


def _skill_meta(db):
    if db is None:
        return {}
    try:
        rows = db.conn.execute(
            "SELECT name, description, enabled, source, updated_at, "
            "scenario, usage, output, kind, cover, favorite, display_name "
            "FROM skills"
        ).fetchall()
    except Exception:
        return {}
    return {
        row[0]: {
            "description": row[1],
            "enabled": row[2],
            "source": row[3],
            "updated_at": row[4],
            "scenario": row[5],
            "usage": row[6],
            "output": row[7],
            "kind": row[8],
            "cover": row[9],
            "favorite": row[10],
            "display_name": row[11],
        }
        for row in rows
    }


def _save_meta(db, name, description=None, enabled=None, source="manual",
               meta=None) -> None:
    """写技能的元信息。

    ``description`` 与 ``enabled`` 传 ``None`` 表示「不改动」—— 否则
    一次只更新 enabled 的请求会把 description 抹掉。``meta`` 里的展示
    字段同理：键缺失表示「不改动」。

    这里用「先读再写」而不是 ``ON CONFLICT ... COALESCE``：后者在
    INSERT 侧拿不到 NULL（列有 DEFAULT），语义绕。显式读一次更直白，
    也更容易读懂。
    """
    row = db.conn.execute(
        "SELECT datetime('now','localtime')").fetchone()
    now = row[0] if row else ""

    # The column list has to match the indexes below (``existing[0]`` ..
    # ``existing[9]``): description, enabled, source, scenario, usage,
    # output, kind, cover, favorite, display_name. The SELECT used to
    # leave ``output`` out, so ``existing[8]`` (favorite) ran off the end
    # of the tuple and every "update an existing skill" call died with
    # "tuple index out of range".
    existing = db.conn.execute(
        "SELECT description, enabled, source, scenario, usage, output, kind, "
        "cover, favorite, display_name FROM skills WHERE name=?",
        (name,),
    ).fetchone()

    meta = meta or {}
    scenario = meta.get("scenario")
    usage = meta.get("usage")
    output = meta.get("output")
    kind = meta.get("kind")
    cover = meta.get("cover")
    favorite = meta.get("favorite")
    display_name = meta.get("display_name")

    if existing is None:
        db.conn.execute(
            "INSERT INTO skills(name, description, enabled, source, created_at, "
            "updated_at, scenario, usage, output, kind, cover, favorite, "
            "display_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (
                name,
                description if description is not None else "",
                1 if enabled else 0,
                source,
                now,
                now,
                scenario if scenario is not None else "",
                usage if usage is not None else "",
                output if output is not None else "",
                kind if kind is not None else "",
                cover if cover is not None else "",
                1 if favorite else 0,
                display_name if display_name is not None else "",
            ),
        )
    else:
        final_description = existing[0] if description is None else description
        final_enabled = existing[1] if enabled is None else (1 if enabled else 0)
        final_source = existing[2] or source
        final_scenario = existing[3] if scenario is None else scenario
        final_usage = existing[4] if usage is None else usage
        final_output = existing[5] if output is None else output
        final_kind = existing[6] if kind is None else kind
        final_cover = existing[7] if cover is None else cover
        final_favorite = existing[8] if favorite is None else (1 if favorite else 0)
        final_display_name = existing[9] if display_name is None else display_name
        db.conn.execute(
            "UPDATE skills SET description=?, enabled=?, source=?, updated_at=?, "
            "scenario=?, usage=?, output=?, kind=?, cover=?, favorite=?, "
            "display_name=? WHERE name=?",
            (
                final_description, final_enabled, final_source, now,
                final_scenario, final_usage, final_output, final_kind,
                final_cover, final_favorite, final_display_name, name,
            ),
        )
    db.conn.commit()
