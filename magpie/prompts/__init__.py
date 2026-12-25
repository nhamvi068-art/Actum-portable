"""Magpie 的提示词库。

「历史提示词」和「我的收藏」都存在图库的 ``library.db`` 里 —— 和图片、
对话记录一样，是图库的一部分，而不是浏览器的本地数据。

这一层的部件：

* ``store``  —— 提示词的 CRUD（只管读写，不碰 HTTP）
* ``routes`` —— HTTP 端点
"""

from .routes import configure, register_prompt_routes
from .store import (
    CATEGORIES,
    DEFAULT_CATEGORY,
    add_prompt,
    get_prompt,
    list_prompts,
    remove_prompt,
    set_cover,
    set_favorite,
    set_pinned,
    set_archived,
    update_prompt,
)

__all__ = [
    "CATEGORIES",
    "DEFAULT_CATEGORY",
    "add_prompt",
    "get_prompt",
    "list_prompts",
    "remove_prompt",
    "set_cover",
    "set_favorite",
    "set_pinned",
    "set_archived",
    "update_prompt",
    "configure",
    "register_prompt_routes",
]
