"""Magpie 的技能包。

一个技能就是一个目录：``<图库目录>/skills/<name>/``，里面有一个
``SKILL.md`` 写用法，其余是脚本与模板。技能名就是目录名。

参考 99AI 的 ``server/src/modules/agent/primitives/skill-library.ts`` 与
``skill-package.ts``，差别只有一处：99AI 在沙箱里跑技能脚本，Magpie
没有沙箱，所以脚本改为**本地受控执行**（用户显式启用 + 超时 +
环境变量白名单）。

这一层的部件：

* ``manifest`` —— 名称/路径白名单校验、SKILL.md frontmatter 解析
* ``store``    —— 技能目录的 CRUD（原子写入、绝不覆盖）
* ``runner``   —— 本地受控脚本执行
* ``prompt``   —— 技能索引与系统提示注入
* ``builder``  —— 用 LLM 生成技能草稿
* ``routes``   —— HTTP 端点
"""

from .manifest import (
    SkillError,
    parse_frontmatter,
    render_skill_md,
    skill_name,
    skill_source_path,
    summarize_skill,
    validate_files,
)
from .store import (
    delete_skill,
    list_skills,
    read_skill,
    read_skill_md,
    seed_builtin_skills,
    set_enabled,
    skill_dir,
    skills_root,
    write_skill,
)
from .templates import install_template, list_templates, read_template

__all__ = [
    "SkillError",
    "parse_frontmatter",
    "render_skill_md",
    "skill_name",
    "skill_source_path",
    "summarize_skill",
    "validate_files",
    "delete_skill",
    "list_skills",
    "read_skill",
    "read_skill_md",
    "seed_builtin_skills",
    "set_enabled",
    "skill_dir",
    "skills_root",
    "write_skill",
    "install_template",
    "list_templates",
    "read_template",
    "configure",
    "register_skill_routes",
]


def configure(get_db, get_lib_path=None):
    """注入图库的 db 与 library 路径。

    与 ``magpie.chat.routes.configure`` 同一套约定：收的是**闭包**而不是
    值 —— ``gallery.py`` 里的 ``_db`` 是在 ``main()`` 中赋值的全局变量。
    """
    from .routes import configure as _configure
    _configure(get_db, get_lib_path)


def register_skill_routes(app):
    """把技能相关的路由注册到 FastAPI 应用上。"""
    from .routes import register_skill_routes as _register
    _register(app)
