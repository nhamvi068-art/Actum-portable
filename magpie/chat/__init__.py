"""Magpie 图库对话面板的后端包。

这一层把「对话」拆成几个可替换的部件：

* ``llm``      —— 真实 LLM 调用（复用 task_queue 的认证与 URL 规则）
* ``tools``    —— 图库工具面（复用 db.py 的查询方法）
* ``agent``    —— Agent 抽象层与注册表（为多 agent 预留）
* ``store``    —— 会话与消息的持久化
* ``uploads``  —— 会话附件（不进图库）
* ``routes``   —— FastAPI 路由

本轮只注册一个 ``ChatAgent``；后期接入 Director / Worker 时，只需要往
``agent.AGENT_REGISTRY`` 里注册新的 Agent，路由层与前端都不用改。
"""

from .routes import configure, register_chat_routes

__all__ = ["register_chat_routes", "configure"]
