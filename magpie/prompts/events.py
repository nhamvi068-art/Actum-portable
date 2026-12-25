"""提示词变更的事件总线 —— 服务端推给浏览器的那条线。

提示词住在图库的 ``library.db`` 里，**写它的人不止一个**：

* 输入栏「我的提示词」浮层（浏览器），
* 「我的提示词」窗口（浏览器），
* 工作区「提示词」面板（浏览器），
* 图库助手在服务端建的卡片（``chat/tools.py``），
* 另一个浏览器窗口 / 另一台机器。

以前浏览器这边只有一个「变更广播」—— ``prompt-store.js`` 每次**自己**
写完就通知一下界面。可是服务端建的那张卡片走的是完全不同的路：
它落在服务器上，浏览器那份缓存根本不知道它存在。

这条总线补的就是这个缺口：**服务端每次写完提示词都广播一次**，
所有连着的浏览器收到后重新拉一次清单，界面当场重画。

和 ``magpie/task_events.py`` 同一个路子：订阅者就是一个可调用对象，
总线负责扇出，并且保证一个坏掉的订阅者不会带倒其他人。
"""

from __future__ import annotations

import threading
import time

#: 广播出去的变更类型。
EVENT_CHANGED = "prompts.changed"


class PromptEventBus:
    """提示词变更的扇出总线。

    订阅者是一个可调用对象 —— 收到 ``(event_type, payload)``。
    总线不碰数据库，只负责「有人改了」这件事的传递。
    """

    def __init__(self):
        self._lock = threading.Lock()
        self._subscribers = []
        self._sequence = 0

    # ── 订阅 ──────────────────────────────────────────────────────

    def subscribe(self, handler):
        """注册 ``handler``；返回退订的函数。"""
        with self._lock:
            self._subscribers.append(handler)

        def unsubscribe():
            self.unsubscribe(handler)

        return unsubscribe

    def unsubscribe(self, handler):
        with self._lock:
            try:
                self._subscribers.remove(handler)
            except ValueError:
                pass

    # ── 发布 ──────────────────────────────────────────────────────

    def publish(self, event_type=EVENT_CHANGED, payload=None):
        """把一次变更广播给所有订阅者。

        ``payload`` 带上变更的种类（``add`` / ``update`` / ``remove`` …）
        和那条提示词本身 —— 浏览器拿到之后可以直接把它并进自己的
        缓存，不用为了知道「多了一条」去重拉整个清单。

        返回广播出去的事件，方便调用方（比如测试）检查。
        """
        with self._lock:
            self._sequence += 1
            event = {
                "type": event_type,
                "payload": payload or {},
                "timestamp": time.time() * 1000,
                "sequence": self._sequence,
            }
            subscribers = list(self._subscribers)

        for handler in subscribers:
            try:
                handler(event)
            except Exception:  # noqa: BLE001 - 一个坏订阅者不能带倒其他人
                pass
        return event

    def publish_changed(self, reason="", record=None):
        """「提示词变了」—— 这是唯一真正用到的那种事件。"""
        payload = {"reason": reason or ""}
        if record is not None:
            payload["prompt"] = record
        return self.publish(EVENT_CHANGED, payload)

    def subscriber_count(self):
        with self._lock:
            return len(self._subscribers)


#: 全局那一条总线 —— 提示词是整个图库共用的东西，不需要每个库一条。
_BUS = PromptEventBus()


def bus() -> PromptEventBus:
    """全局总线。"""
    return _BUS


def publish_changed(reason="", record=None):
    """广播一次提示词变更（便捷入口）。"""
    return _BUS.publish_changed(reason=reason, record=record)
