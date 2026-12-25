"""技能包的打包与解包。

技能在磁盘上是一个目录：``<lib>/skills/<name>/``，里面是
``SKILL.md`` 加上若干脚本与参考文件。**导入**已经支持了「选整个文件夹」
和「选一个 SKILL.md」两种形态（前端 ``skill-creator.js``），所以导出
也做成对称的：把技能目录打成一个 **zip 技能包**。

为什么是 zip 而不是「一堆散文件」：

* 一次下载就是**一个**文件，用户不用自己拼目录；
* 导出的包可以**原样导回来** —— 导入端多认一个 zip 入口，这一包就能
  拿去别的机器上装；
* 服务端已经把路径白名单（``manifest.skill_source_path``）写死了，
  打包与解包共用同一套规则，两边不会各说各话。

**安全**：解包时每一项都过一遍 ``skill_source_path`` —— 它会挡掉
绝对路径、``..``、以 ``.`` 开头的片段、缓存目录和凭据文件名。压缩包
里的条目名是不可信的，所以这一层不能省。
"""

from __future__ import annotations

import io
import os
import zipfile

from .manifest import (
    SKILL_FILE_MAX_BYTES,
    SKILL_PACKAGE_MAX_BYTES,
    SKILL_PACKAGE_MAX_FILES,
    SkillError,
    skill_name,
    skill_source_path,
)


# 压缩包里允许有的条目类型 —— 只要文件和目录。
_ZIP_OK = (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED)


def _safe_name(name: str) -> str:
    """压缩包里的文件名（相对路径）过一遍白名单。

    ``skill_source_path`` 会把不合规的路径变成 :class:`SkillError`。
    目录条目（以 ``/`` 结尾）会被去掉尾斜杠再校验。
    """
    cleaned = str(name or "").replace("\\", "/").strip()
    if cleaned.endswith("/"):
        cleaned = cleaned[:-1]
    if not cleaned:
        raise SkillError("技能包里有空路径")
    return skill_source_path(cleaned)


def export_skill(lib_path: str, name: str) -> tuple:
    """把一个技能目录打成 zip。

    返回 ``(数据, 文件名)``。文件名是 ``<目录名>.zip``。

    只收技能目录里**白名单允许**的文件 —— 跟 ``store.read_skill``
    用的是同一套规则，所以导出的包一定能被导回来。
    """
    from . import store  # 局部导入：store 也要用本模块的规则

    name = skill_name(name)
    skill = store.read_skill(lib_path, name)
    files = skill.get("files") or []
    if not files:
        raise SkillError(f"技能 {name} 是空的，没有可导出的文件")

    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for item in files:
            path = _safe_name(item.get("path", ""))
            content = item.get("content") or ""
            if not isinstance(content, str):
                content = str(content)
            archive.writestr(path, content.encode("utf-8"))
    return buffer.getvalue(), f"{name}.zip"


def read_package(data: bytes) -> list:
    """解开一个技能包，返回 ``[{"path", "content"}]``。

    这是导入端在**用户确认之前**用来预览包内容的 —— 所以它只读不写，
    也不会碰技能库。

    体积与文件数的上限跟 ``manifest.validate_files`` 一致：超出就报错，
    而不是先收下再让人等。
    """
    if not data:
        raise SkillError("技能包是空的")
    if len(data) > SKILL_PACKAGE_MAX_BYTES:
        raise SkillError("技能包超过大小限制")

    try:
        archive = zipfile.ZipFile(io.BytesIO(data))
    except (zipfile.BadZipFile, OSError) as exc:
        raise SkillError("这不是一个有效的 zip 文件") from exc

    with archive:
        entries = archive.infolist()
        if len(entries) > SKILL_PACKAGE_MAX_FILES:
            raise SkillError("技能包里的文件数量超限")

        seen = set()
        files = []
        total = 0
        for entry in entries:
            # 目录条目没有内容，直接跳过。
            if entry.is_dir():
                continue
            path = _safe_name(entry.filename)
            if path in seen:
                raise SkillError("技能包里有重复的文件")
            seen.add(path)
            if entry.file_size > SKILL_FILE_MAX_BYTES:
                raise SkillError("技能包里的文件超过大小限制")
            total += entry.file_size
            if total > SKILL_PACKAGE_MAX_BYTES:
                raise SkillError("技能包超过大小限制")
            try:
                raw = archive.read(entry)
            except (zipfile.BadZipFile, OSError, RuntimeError) as exc:
                raise SkillError("技能包解压失败") from exc
            files.append({
                "path": path,
                "content": raw.decode("utf-8", errors="replace"),
            })

    if not files:
        raise SkillError("技能包里没有文件")
    if "SKILL.md" not in seen:
        raise SkillError("技能包必须包含 SKILL.md")
    files.sort(key=lambda item: item["path"])
    return files


def package_name_from_files(files, filename: str = "") -> str:
    """从包里猜一个技能名（**目录名**）。

    目录名必须是英文的安全标识，所以候选按这个顺序挑：

    1. SKILL.md 的 frontmatter 里的 ``name`` —— 那是作者写的、最准的，
       但它常常是中文（「批量重命名」），中文不能当目录名；
    2. **包名** —— 导出时包就叫「<目录名>.zip」，所以包名就是原作者
       给技能起的目录名，比任何猜测都准；
    3. 都拿不到就用时间戳。
    """
    from .manifest import parse_frontmatter

    skill_md = next((item for item in files if item.get("path") == "SKILL.md"), None)
    if skill_md:
        front = parse_frontmatter(skill_md.get("content") or "")
        candidate = (front.get("name") or "").strip()
        # frontmatter 里的名字可能是中文 —— 那不能直接当目录名用。
        if candidate:
            try:
                skill_name(candidate)
                return candidate
            except SkillError:
                pass
    # 包名：``reverse-json-prompt.zip`` -> ``reverse-json-prompt``。
    stem = os.path.splitext(str(filename or "").strip())[0]
    if stem:
        try:
            skill_name(stem)
            return stem
        except SkillError:
            pass
    return _fallback_name(files)


def _fallback_name(files) -> str:
    """没有可用的名字时，用一个不会撞车的目录名。"""
    import time

    return "skill-" + time.strftime("%Y%m%d-%H%M%S")
