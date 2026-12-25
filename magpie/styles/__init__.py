"""Magpie 风格库（StyleKit）：全维度风格限制 + @风格名 编译注入。"""

try:
    from .compiler import compile_style_request, find_style_names, strip_style_mentions
except ImportError:  # pragma: no cover
    from compiler import compile_style_request, find_style_names, strip_style_mentions  # type: ignore

try:
    from .routes import configure, register_style_routes
    from .store import (
        StyleNameError, add_style, evaluate_readiness, get_style, get_style_by_name,
        list_all_names, list_styles, remove_style, set_archived, set_favorite,
        set_pinned, update_style,
    )
except ImportError:  # pragma: no cover
    from routes import configure, register_style_routes  # type: ignore
    from store import (  # type: ignore
        StyleNameError, add_style, evaluate_readiness, get_style, get_style_by_name,
        list_all_names, list_styles, remove_style, set_archived, set_favorite,
        set_pinned, update_style,
    )

__all__ = [
    "compile_style_request", "find_style_names", "strip_style_mentions",
    "configure", "register_style_routes", "StyleNameError", "add_style",
    "evaluate_readiness", "get_style", "get_style_by_name", "list_all_names",
    "list_styles", "remove_style", "set_archived", "set_favorite", "set_pinned",
    "update_style",
]
