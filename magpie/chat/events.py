"""对话事件协议与事件总线。

事件类型与 99AI 的 ``packages/contracts/src/agent-events.ts:111-147``
对齐 —— 那份表是「流式对话该有哪些事件」的成熟答案，直接照抄类型名
可以省掉一轮设计。

总线本身参照 ``magpie/task_events.py`` 的 ``TaskEventBus``：订阅 /
发布 / 重放 / 环形缓冲 / 单调序号。区别是这里按 session 分频道，
对话的事件不会污染任务队列的事件流。
"""

from __future__ import annotations

import json
import threading
import time
from collections import defaultdict, deque


# ── 事件类型（参考 agent-events.ts:111-147）────────────────────────────

AGENT_START = "agent.start"
AGENT_END = "agent.end"
AGENT_ERROR = "agent.error"
TURN_START = "turn.start"
TURN_END = "turn.end"
MESSAGE_START = "message.start"
MESSAGE_DELTA = "message.delta"
MESSAGE_END = "message.end"
MESSAGE_PHASE = "message.phase"
REASONING_DELTA = "reasoning.delta"
TOOL_START = "tool.start"
# ``tool.update`` 没有生产者 —— 之前声明了事件常量，前端也守着这个
# 类型，但后端从来没发过。留着只会让人以为「工具进度」这套机制是通的。
# 99AI 那边有真正的进度上报（工具执行期的中间态），Magpie 这边
# 没有对应的实现，所以从事件表里去掉；等真有进度源了再加回来。
TOOL_END = "tool.end"

# 这一轮已经**落库**了。
#
# ``agent.end`` 是在生成结束时发的，但工具轨迹是生成结束后才写进数据库
# 的（见 ``routes.py`` 的 ``_run_turn_background``）。事件总线的环形缓冲
# 又装不下整轮对话 —— 一段长回答的文本增量就能把这一轮自己的工具事件挤
# 出去。于是前端光靠 ``agent.end`` 拿不到完整的工具轨迹。
#
# 这个事件在落库之后发，带着权威的工具轨迹和成果文件，前端据此补齐。
TURN_PERSISTED = "turn.persisted"

EVENT_TYPES = [
    AGENT_START,
    AGENT_END,
    AGENT_ERROR,
    TURN_START,
    TURN_END,
    TURN_PERSISTED,
    MESSAGE_START,
    MESSAGE_DELTA,
    MESSAGE_END,
    MESSAGE_PHASE,
    REASONING_DELTA,
    TOOL_START,
    TOOL_END,
]


# ── 成果文件角色（参考 agent-events.ts:49-56）──────────────────────────

ROLE_FINAL = "final"                # 成果：给用户看
ROLE_INTERMEDIATE = "intermediate"  # 中间产物：收起来
ROLE_PREVIEW = "preview"            # 预览

# 文本增量的合并窗口。与 99AI 的 sequenced-emitter.ts:7-10 同值。
DELTA_FLUSH_INTERVAL_MS = 25
DELTA_FLUSH_MAX_CHARS = 2048


def make_asset(file_id, role=ROLE_FINAL, display_name="", mime_type="",
               size=0, url="", meta=None):
    """构造一个成果文件条目。

    形状对齐 99AI 的 ``ToolAssetEventData``（agent-events.ts:49-56），
    额外带一个 ``url`` —— Magpie 的文件都在本机，前端直接用图库缩略图
    地址就行，不需要走 99AI 那套 FileAsset 签名 URL。

    ``meta`` 挂额外的展示信息（检索结果的标签等）。它不是 99AI 的字段，
    但前端要能直接看到「这张图带了哪些标签」，否则还得回图库查。
    """
    asset = {
        "fileId": str(file_id),
        "role": role,
        "displayName": display_name or "",
        "mimeType": mime_type or "",
        "size": int(size or 0),
        "url": url or "",
    }
    if meta:
        asset["meta"] = meta
    return asset


class ChatEventBus:
    """按 session 分频道的事件总线。

    与 ``magpie/task_events.py`` 的 ``TaskEventBus`` 结构一致，但多了一层
    session 维度：``subscribe(session_id, handler)`` 只收该会话的事件。
    """

    def __init__(self, history_size=2000):
        # The buffer has to hold a whole turn, not just a few events.
        #
        # A turn can emit thousands of events -- one ``message.delta`` per
        # token and one ``reasoning.delta`` per thinking chunk. With a small
        # buffer the text deltas push the turn's OWN tool events out, and
        # the frontend never learns that the assistant called any tool: the
        # "N tool calls" line disappears as soon as the page is reloaded.
        #
        # The authoritative tool trace still comes from the database (see
        # ``TURN_PERSISTED``); a bigger buffer just keeps the live view
        # usable while the answer is still streaming.
        self._lock = threading.Lock()
        self._subscribers = defaultdict(list)   # session_id -> [handler]
        self._history = defaultdict(lambda: deque(maxlen=history_size))
        self._sequence = 0

    # ── subscription ────────────────────────────────────────────────

    def subscribe(self, session_id, handler):
        """注册处理器，返回退订函数。"""
        with self._lock:
            self._subscribers[session_id].append(handler)

        def unsubscribe():
            self.unsubscribe(session_id, handler)

        return unsubscribe

    def unsubscribe(self, session_id, handler):
        with self._lock:
            try:
                self._subscribers[session_id].remove(handler)
            except ValueError:
                pass
            if not self._subscribers.get(session_id):
                self._subscribers.pop(session_id, None)

    # ── publishing ──────────────────────────────────────────────────

    def publish(self, session_id, event_type, data=None, **envelope):
        """发布一条事件。

        ``envelope`` 里可以带 ``messageId`` / ``turnId`` / ``toolCallId``，
        前端据此把事件归到正确的消息或工具条目上。
        """
        with self._lock:
            self._sequence += 1
            sequence = self._sequence

        event = {
            "type": event_type,
            "sessionId": session_id,
            "seq": sequence,
            "timestamp": time.time() * 1000,
            "data": data or {},
        }
        event.update(envelope)

        with self._lock:
            self._history[session_id].append(event)
            handlers = list(self._subscribers.get(session_id, ()))

        for handler in handlers:
            try:
                handler(event)
            except Exception:  # noqa: BLE001 - 一个订阅者炸了不能影响其他人
                pass
        return event

    # ── replay ──────────────────────────────────────────────────────

    def replay(self, session_id, since_sequence=0):
        """补发断线期间漏掉的事件。"""
        with self._lock:
            buffered = list(self._history.get(session_id, ()))
        if not since_sequence:
            return buffered
        return [e for e in buffered if e.get("seq", 0) > since_sequence]

    def current_sequence(self):
        with self._lock:
            return self._sequence

    def clear(self, session_id=None):
        """清空历史（可指定单个会话）。"""
        with self._lock:
            if session_id is None:
                self._history.clear()
                self._subscribers.clear()
            else:
                self._history.pop(session_id, None)


def format_sse(event, event_name="chat"):
    """渲染成 SSE 帧。

    与 ``magpie/task_events.py:180-184`` 的 ``format_sse`` 同构，
    保证浏览器端用同一套 ``EventSource`` 解析逻辑。
    """
    payload = json.dumps(event, ensure_ascii=False, default=str)
    return f"event: {event_name}\ndata: {payload}\n\n"


# ── 服务端合流 ─────────────────────────────────────────────────────────
#
# 移植自 99AI ``server/src/modules/chat/emitters/sequenced-emitter.ts``：
# 同一来源的文本增量先在服务端攒起来，攒够 2048 字或过了 25ms 再出站。
#
# 之前只有前端做节流（``chat-stream.js`` 里的 ``requestAnimationFrame``），
# 于是每个 token 都会变成一个 SSE 帧过一遍网络。几百个 token 的回答
# 就是几百个帧 —— 带宽、序列化、前端渲染全都在为高频小包买单。

# 可以合流的事件类型。只有带 ``delta`` 的才合。
COALESCABLE_EVENTS = frozenset({MESSAGE_DELTA, REASONING_DELTA})


class CoalescingEmitter:
    """把高频的文本增量合并后再发到事件总线。

    用法与 ``ChatEventBus.publish`` 一致（``emit(type, data=..., **envelope)``），
    调用方不用关心合流这件事。

    三条规则（与 99AI 一致）：

    1. 只有**同一来源**（type + messageId + turnId）的增量才合并 ——
       不同消息的增量不能串在一起。
    2. 任何**非 delta 事件**出站前，先把攒着的 delta 刷出去 ——
       否则「工具开始」会跑到前面的文字前面，顺序乱了。
    3. 攒够 2048 字立刻出站，不等 25ms —— 长回答时降延迟。
    """

    def __init__(self, bus, session_id, flush_interval_ms=DELTA_FLUSH_INTERVAL_MS,
                 max_chars=DELTA_FLUSH_MAX_CHARS):
        self._bus = bus
        self._session_id = session_id
        self._interval = max(0.001, flush_interval_ms / 1000.0)
        self._max_chars = max(1, int(max_chars))
        self._lock = threading.Lock()
        # 待发的增量：{"key", "event_type", "data", "delta", "envelope"}
        self._pending = None
        self._timer = None

    def _key(self, event_type, envelope):
        return (event_type, envelope.get("messageId"), envelope.get("turnId"))

    def emit(self, event_type, data=None, **envelope):
        """发一条事件。delta 会被攒起来，其它事件立即出站。"""
        data = data if isinstance(data, dict) else {}

        delta = data.get("delta")
        if event_type not in COALESCABLE_EVENTS or not isinstance(delta, str):
            # 非 delta 事件 —— 先把攒着的刷出去，保证顺序。
            self.flush()
            return self._bus.publish(self._session_id, event_type,
                                      data=data, **envelope)

        key = self._key(event_type, envelope)
        with self._lock:
            if self._pending and self._pending["key"] != key:
                # 换来源了 —— 先把上一段刷出去。
                self._flush_locked()
            if self._pending:
                self._pending["delta"] += delta
                self._pending["data"] = dict(data, delta=self._pending["delta"])
            else:
                self._pending = {
                    "key": key,
                    "event_type": event_type,
                    "data": dict(data),
                    "delta": delta,
                    "envelope": dict(envelope),
                }
            if len(self._pending["delta"]) >= self._max_chars:
                self._flush_locked()
                return None
            if self._timer is None:
                timer = threading.Timer(self._interval, self.flush)
                # daemon 化 —— 进程退出时不能被这个定时器卡住。
                timer.daemon = True
                self._timer = timer
                timer.start()
        return None

    def _flush_locked(self):
        """在持锁状态下把待发增量刷出去。"""
        if self._timer is not None:
            try:
                self._timer.cancel()
            except Exception:  # noqa: BLE001 - 定时器已经跑完了
                pass
            self._timer = None
        pending = self._pending
        self._pending = None
        if not pending:
            return
        self._bus.publish(self._session_id, pending["event_type"],
                          data=pending["data"], **pending["envelope"])

    def flush(self):
        """把待发增量立刻刷出去。"""
        with self._lock:
            self._flush_locked()
