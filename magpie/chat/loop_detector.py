"""工具循环检测与终止判定。

移植自 99AI 的两处实现：

* ``packages/runtime-core/src/loop-detector.ts`` —— 记录最近的工具
  调用，从「最近 8 条构成 4 对，工具名模式全同」判定 ping-pong
  （模型在两个工具之间来回横跳）。
* ``packages/runtime-core/src/stop-policy.ts`` —— 把「为什么结束」
  归一成几个明确的原因：正常停 / 输出被截断 / 轮次超限 / 循环 /
  用户中止 / 工具要求终止 / 交接。

Magpie 之前只有 ``llm.MAX_TOOL_ROUNDS`` 一个硬上限。模型在两个
工具之间反复横跳时，那个上限要等 12 轮才触发 —— 白烧 12 轮的
token。这里提前判定。
"""

from __future__ import annotations

import json


# 各厂商表示「输出达到上限被截断」的结束原因。与 99AI
# ``stop-policy.ts`` 的 ``OUTPUT_LIMIT_FINISH_REASONS`` 同表。
OUTPUT_LIMIT_FINISH_REASONS = {
    "length",
    "max_tokens",
    "max_output_tokens",
    "token_limit",
}

# 历史窗口：只记最近这么多次工具调用。
HISTORY_WINDOW = 30

# ping-pong 判定：取最近这么多条，按两两配对。
PING_PONG_WINDOW = 8

# 工具轮次上限的默认值与上限。实际值优先读配置。
DEFAULT_MAX_TOOL_ROUNDS = 12
HARD_MAX_TOOL_ROUNDS = 50


def _stable(value):
    """稳定的 JSON 序列化（键排序），用来比较两次调用参数是否相同。"""
    try:
        return json.dumps(value, ensure_ascii=False, sort_keys=True, default=str)
    except (TypeError, ValueError):
        return str(value)


def normalize_max_rounds(value):
    """把配置里的轮次上限归一到合理范围。"""
    try:
        rounds = int(value)
    except (TypeError, ValueError):
        rounds = DEFAULT_MAX_TOOL_ROUNDS
    if rounds <= 0:
        rounds = DEFAULT_MAX_TOOL_ROUNDS
    return min(rounds, HARD_MAX_TOOL_ROUNDS)


class LoopDetector:
    """工具调用循环检测器。

    与 99AI ``LoopDetector`` 同构：记轮次、记最近的工具调用
    ``(name, args)``，判定 ping-pong。
    """

    def __init__(self, max_rounds=DEFAULT_MAX_TOOL_ROUNDS):
        self.max_rounds = normalize_max_rounds(max_rounds)
        self.round_count = 0
        self.history = []

    def begin_round(self):
        self.round_count += 1

    def get_round_count(self):
        return self.round_count

    def check(self, tool_calls):
        """登记本轮的工具调用，判定是否该停。

        返回 ``{"should_break": bool, "reason": str}``。
        """
        if self.round_count > self.max_rounds:
            return {"should_break": True, "reason": "max_rounds"}

        for call in tool_calls or []:
            self.history.append({
                "tool_name": call.get("name") or "",
                "args_key": _stable(call.get("arguments") or {}),
            })
        if len(self.history) > HISTORY_WINDOW:
            del self.history[:-HISTORY_WINDOW]

        if len(self.history) >= PING_PONG_WINDOW:
            recent = self.history[-PING_PONG_WINDOW:]
            pairs = [
                f"{recent[i]['tool_name']}->{recent[i + 1]['tool_name']}"
                for i in range(0, PING_PONG_WINDOW, 2)
            ]
            if len(set(pairs)) == 1:
                return {"should_break": True, "reason": "ping_pong"}

        return {"should_break": False, "reason": ""}

    def record_outcome(self, tool_name, args, result):
        """记录一次工具调用的结果（供审计与更细的判定使用）。"""
        args_key = _stable(args)
        for index in range(len(self.history) - 1, -1, -1):
            entry = self.history[index]
            if (entry["tool_name"] == tool_name
                    and entry["args_key"] == args_key
                    and not entry.get("result_key")):
                entry["result_key"] = _stable(result)
                return


# ── 终止判定 ───────────────────────────────────────────────────────────

def decide_after_turn(aborted=False, malformed=False, tool_calls=None,
                      finish_reason=None):
    """模型这一轮跑完之后，决定要不要继续。

    对齐 99AI ``StopPolicy.decideAfterTurn``。

    * ``aborted`` —— 用户点了停止
    * ``malformed`` —— 工具调用解析不出来（参数被截断等），继续也是乱
    * 没有工具调用 —— 正常结束；但 ``finish_reason`` 属「输出上限」
      时不是正常结束，而是「回复可能没写完」
    """
    if aborted:
        return {"should_stop": True, "reason": "abort", "finish_reason": "abort"}
    if malformed:
        return {
            "should_stop": True,
            "reason": "malformed",
            "finish_reason": "error",
            "error": "Malformed model tool call",
        }
    if not tool_calls:
        if str(finish_reason or "").lower() in OUTPUT_LIMIT_FINISH_REASONS:
            return {
                "should_stop": True,
                "reason": "output_limit",
                "finish_reason": "length",
                "stop_reason": "length",
            }
        return {"should_stop": True, "reason": "normal_stop", "finish_reason": "stop"}
    return {"should_stop": False, "reason": "continue"}


def decide_after_capabilities(results, should_handoff=False):
    """工具都跑完之后，决定要不要继续下一轮。

    对齐 99AI ``StopPolicy.decideAfterCapabilities``：

    * ``control.handoff`` / ``control.queueNextTurn`` —— 交回控制权
    * ``control.terminate`` —— 本轮到此为止，不再调模型
    """
    controls = []
    for result in results or []:
        if isinstance(result, dict):
            controls.append(result.get("control") or {})
        else:
            controls.append(getattr(result, "control", None) or {})

    if any(c.get("handoff") or c.get("queueNextTurn") for c in controls):
        return {
            "should_stop": True, "reason": "handoff", "finish_reason": "handoff"}
    if should_handoff:
        return {
            "should_stop": True, "reason": "queued_turn", "finish_reason": "handoff"}
    if any(c.get("terminate") for c in controls):
        return {"should_stop": True, "reason": "terminate", "finish_reason": "stop"}
    return {"should_stop": False, "reason": "continue"}


# 终止原因 → 落库的轮次状态。前端据此给不同的提示。
TURN_STATUS_BY_REASON = {
    "abort": "stopped",
    "stopped": "stopped",
    "normal_stop": "completed",
    "terminate": "completed",
    "output_limit": "length",
    "max_rounds": "max_rounds",
    "ping_pong": "loop_detected",
    "malformed": "failed",
    "handoff": "handoff",
    "queued_turn": "handoff",
    "error": "failed",
}


def status_for_reason(reason):
    """终止原因 → ``chat_turns.status``。"""
    return TURN_STATUS_BY_REASON.get(reason, "completed")


# 终止原因 → 给用户看的一句话。
STOP_MESSAGES = {
    "output_limit": "回复达到模型输出上限，可能没有写完。",
    "max_rounds": "工具调用轮次已达上限，先给出当前结论。",
    "ping_pong": "检测到工具调用在原地打转，已停止本轮。",
    "malformed": "模型返回的工具调用无法解析，已停止本轮。",
    "handoff": "已交回控制权，等你继续。",
    "abort": "已停止生成。",
    "stopped": "已停止生成。",
}
