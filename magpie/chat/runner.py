"""对话轮次编排。

参考 99AI 的两条链路：

* 事件投影：``server/src/modules/agent/events/agent-loop-event-projector.ts:37``
  把内部循环事件（start / text / tool_call / tool_result / done）映射成
  公开事件（agent.start / message.delta / tool.start / tool.end / agent.end）。
* 工具执行：``server/src/modules/agent/core/agent-tool-executor.adapter.ts:130``
  的 ``executeToolCalls``。

Magpie 的内部循环事件更少（没有多 agent、没有 effect 账本），但
「工具调用结果分三层投影」这件事必须照做 —— 它是成果文件能出现在
对话里的前提。

本模块还移植了 99AI 内核的另外几件事：

* ``packages/runtime-core/src/stop-policy.ts`` —— 终止原因归一
* ``packages/runtime-core/src/loop-detector.ts`` —— 工具循环检测
* ``packages/runtime-core/src/runtime-core.ts`` —— 上下文溢出后压缩重试、
  上游限流的有限重试
* ``server/src/modules/chat/emitters/sequenced-emitter.ts`` —— 文本增量的
  服务端合流
"""

from __future__ import annotations

import json
import threading
import time

from . import compact
from . import context as ctx
from . import events
from . import llm
from . import loop_detector
from . import results
from . import text_lint
from . import tools


class StopFlag:
    """一个线程安全的取消标志。

    停止生成的请求会置位它；runner 在每个轮次边界检查它。
    """

    def __init__(self):
        self._event = threading.Event()

    def stop(self):
        self._event.set()

    def stopped(self):
        return self._event.is_set()


def summarize_args(arguments):
    """把工具参数压成一行摘要，给前端的时间线用。

    参数可能很长（关键词、路径、备注），全量塞进摘要会让时间线没法看。
    """
    return results.summarize_arguments(arguments)


def _resolve_max_tool_rounds(db):
    """工具轮次上限：配置优先，默认 12。

    配置项是 ``chat_max_tool_rounds``。上限由
    ``loop_detector.normalize_max_rounds`` 把关（不超过 50）。
    """
    try:
        raw = db.get_setting("chat_max_tool_rounds", "")
    except Exception:
        raw = ""
    if raw in (None, ""):
        return loop_detector.DEFAULT_MAX_TOOL_ROUNDS
    return loop_detector.normalize_max_rounds(raw)


def _resolve_context_window(db):
    """模型上下文窗口（token 数）。

    配置项是 ``chat_context_window``。读不到就用默认值 64000。
    """
    try:
        raw = db.get_setting("chat_context_window", "")
    except Exception:
        raw = ""
    try:
        window = int(raw)
    except (TypeError, ValueError):
        window = 0
    if window <= 0:
        window = ctx.DEFAULT_TOTAL_CONTEXT_TOKENS
    return window


def run_turn(db, bus, session_id, turn_id, message_id, messages,
             tools_list, model, scope=None, should_stop=None, lib_path="",
             attached_images=None):
    """跑一个对话轮次，把事件实时推给 bus。

    ``messages`` 是 OpenAI 形状的消息列表（会被就地追加工具轮次）。
    ``scope`` 是助手面板的检索范围（``{"scope": "current"|"all", ...}``）。
    ``lib_path`` 是图库目录 —— 技能住在 ``<lib>/skills/``，技能工具要靠它。

    ``attached_images`` 是本轮随消息附上的图。有了它就能识别「模型在
    重复检索本轮已经附上的那张图」，并回一句「图就在消息里，直接看」
    —— 模型就会改口直接干活，而不是先去找图库。

    返回 ``(final_text, reasoning_text, tool_trace, degraded, meta)``。

    ``meta`` 是 ``{"stopReason", "status", "stopMessage", "usage"}`` ——
    终止原因、轮次状态、给用户看的提示、token 用量。

    失败时**抛异常**，而不是返回一个空的成功结果。

    这里以前是「捕获 ChatError → 发个事件 → return 空值」—— 调用方
    拿到一个空文本，却分不出「模型什么都没说」和「调用失败了」。结果
    失败被落库成 status=completed 的空消息，前端再渲染成一句「完成」。
    上游 402（负载饱和）、401（Key 失效）这类错误本来是最该让用户看见
    的，吞掉之后用户只会以为「助手没理我」。

    事件仍然照发（``agent.error``），已经连着的浏览器能立刻看到失败；
    抛异常则让 ``routes.py`` 把它落成 status=failed 并把文案带给前端。
    """
    scope = scope or {}
    scope_folder_id = None
    if scope.get("scope") == "current":
        folder_id = scope.get("folderId")
        if folder_id is not None:
            try:
                scope_folder_id = int(folder_id)
            except (TypeError, ValueError):
                scope_folder_id = None

    # 服务端合流层：文本增量在服务端合并后再出站。
    # 对齐 99AI ``sequenced-emitter.ts`` 的 25ms / 2048 字窗口。
    emitter = events.CoalescingEmitter(bus, session_id)

    def emit(event_type, data=None, **envelope):
        return emitter.emit(event_type, data=data, **envelope)

    emit(events.AGENT_START, {"model": model})
    emit(events.TURN_START, {"turnId": turn_id})

    final_text = ""
    reasoning_text = ""
    tool_trace = []
    degraded = False
    stopped = False

    # 终止原因。正常是 ``normal_stop``，其它值见 ``loop_detector``。
    stop_reason = "normal_stop"

    def _stopped():
        return bool(should_stop and should_stop())

    max_rounds = _resolve_max_tool_rounds(db)
    context_window = _resolve_context_window(db)
    # 让静默截断判断知道真实的窗口大小。
    llm.streaming.set_context_window(context_window)

    detector = loop_detector.LoopDetector(max_rounds)
    # 本轮所有模型调用的 token 用量累计。
    usage_total = {"inputTokens": 0, "outputTokens": 0, "totalTokens": 0}
    # 上下文溢出后压缩重试 —— 只做一次（对齐 99AI 的 overflowRecoveryUsed）。
    overflow_recovered = False
    # 上游限流/瞬时故障的重试次数。
    provider_retry_index = 0

    # 每轮开头的序列修复：补齐缺失的 tool 结果、删掉孤儿 tool 消息。
    # 对齐 99AI ``runtime-core.ts`` 每轮调 ``sanitizeMessageSequence``。
    ctx.sanitize_message_sequence(messages)
    ctx.sanitize_api_message_names(messages)

    try:
        round_index = 0
        while round_index < max_rounds + 1:
            if _stopped():
                stopped = True
                stop_reason = "stopped"
                break

            detector.begin_round()

            # ── 拉流 ────────────────────────────────────────────────
            round_reasoning = []
            finish_reason = ""
            usage = {}
            malformed = False

            def _on_event(event_type, data, **envelope):
                # delta 必须带 turnId/messageId 信封：前端靠它把增量归到
                # 正确的轮次，而不是猜 activeTurn（远程轮次会归错位）。
                env = dict(envelope)
                env.setdefault("turnId", turn_id)
                env.setdefault("messageId", message_id)
                if event_type == events.REASONING_DELTA:
                    delta = data.get("delta") or ""
                    round_reasoning.append(delta)
                    emit(events.REASONING_DELTA, data, **env)
                elif event_type == events.MESSAGE_DELTA:
                    emit(events.MESSAGE_DELTA, data, **env)

            # 有限重试（移植自 99AI provider-retry-policy.ts）：
            # 只对「上游明确拒绝」的限流/瞬时故障重试，最多 2 次。
            # 已经开始返回之后才断的不重试 —— 重试会重复扣费。
            while True:
                try:
                    (text, tool_calls, used_model, _provider, degraded,
                     finish_reason) = llm.chat_stream(
                        db, messages,
                        model_value=model,
                        tools=tools_list,
                        on_event=_on_event,
                    )
                    break
                except llm.ChatError as exc:
                    # 上下文溢出 —— 压缩历史后重试一次。
                    if (getattr(exc, "kind", "") == llm.ChatError.KIND_CONTEXT
                            and not overflow_recovered):
                        overflow_recovered = True
                        compacted = compact.compact_messages(
                            db, messages, model_value=model)
                        if compacted:
                            messages[:] = compacted
                            emit(events.MESSAGE_PHASE, {
                                "phase": "context_compacted",
                                "description": "上下文超出模型窗口，正在压缩后重试",
                            }, messageId=message_id, turnId=turn_id)
                            continue
                        # 压缩失败（摘要也调不通）—— 只能把错误抛出去。
                        emit(events.AGENT_ERROR, {
                            "code": getattr(exc, "kind", "llm_error"),
                            "message": str(exc),
                            "retryable": False,
                            "status": getattr(exc, "status", None),
                        })
                        raise

                    retryable = bool(getattr(exc, "retryable", False))
                    outcome = getattr(exc, "request_outcome", "rejected")
                    if (retryable and outcome == "rejected"
                            and provider_retry_index
                            < llm.PROVIDER_RETRY_MAX_RETRIES):
                        delay_ms = llm.plan_provider_retry(
                            getattr(exc, "kind", ""),
                            provider_retry_index,
                            getattr(exc, "retry_after_ms", None) or 0,
                        )
                        if delay_ms:
                            provider_retry_index += 1
                            emit(events.MESSAGE_PHASE, {
                                "phase": "provider_retry",
                                "description": "模型服务暂时繁忙，正在进行有限重试",
                                "delayMs": delay_ms,
                                "retryIndex": provider_retry_index,
                            }, messageId=message_id, turnId=turn_id)
                            # 等待期间要能响应用户的「停止」。
                            waited = 0.0
                            step = 0.05
                            while waited < delay_ms / 1000.0:
                                if _stopped():
                                    stopped = True
                                    stop_reason = "stopped"
                                    break
                                time.sleep(step)
                                waited += step
                            if stopped:
                                break
                            continue

                    # 不可重试 —— 把错误重新抛出去。
                    #
                    # 这里以前是「发个事件就 return 空值」—— 调用方拿到一个空的
                    # 文本，却分不出「模型什么都没说」和「调用失败了」。结果失败
                    # 被落库成 status=completed 的空消息，前端再渲染成「完成」。
                    #
                    # 现在把错误**重新抛出去**：``routes.py`` 会把它落成
                    # status=failed 并把文案带给前端。事件仍然照发，SSE 的
                    # 订阅者（已经连着的浏览器）也能立刻看到失败。
                    emit(events.AGENT_ERROR, {
                        "code": getattr(exc, "kind", "llm_error"),
                        "message": str(exc),
                        "retryable": retryable,
                        "status": getattr(exc, "status", None),
                    })
                    raise

            if stopped:
                break

            reasoning_text += "".join(round_reasoning)
            final_text = text
            usage = llm.streaming.last_usage() or {}
            for _key in ("inputTokens", "outputTokens", "totalTokens"):
                usage_total[_key] += int(usage.get(_key) or 0)

            # 静默溢出：上游没报错但一字未出，且输入接近窗口上限。
            # 对齐 99AI ``classifySilentProviderCompletion``。
            if llm.streaming.last_silent_overflow() and not overflow_recovered:
                overflow_recovered = True
                compacted = compact.compact_messages(
                    db, messages, model_value=model)
                if compacted:
                    messages[:] = compacted
                    emit(events.MESSAGE_PHASE, {
                        "phase": "context_compacted",
                        "description": "上下文超出模型窗口，正在压缩后重试",
                    }, messageId=message_id, turnId=turn_id)
                    continue

            # ── 终止判定 ────────────────────────────────────────────
            decision = loop_detector.decide_after_turn(
                aborted=False,
                malformed=malformed,
                tool_calls=tool_calls,
                finish_reason=finish_reason,
            )
            if decision["should_stop"]:
                stop_reason = decision["reason"]
                if stop_reason == "normal_stop":
                    emit(events.MESSAGE_END, {"content": final_text})
                break

            # 循环检测：轮次超限或 ping-pong。
            loop_check = detector.check(tool_calls)
            if loop_check["should_break"]:
                stop_reason = loop_check["reason"]
                break

            round_index += 1

            # ── 工具轮 ──────────────────────────────────────────────
            # 模型要求调工具 —— 把这一轮的 tool_calls 原样写回历史，
            # 模型需要看到自己的请求。参考 llm.py:333-342 的现有做法。
            messages.append({
                "role": "assistant",
                "content": text or "",
                "tool_calls": [{
                    "id": call.get("id") or "",
                    "type": "function",
                    "function": {
                        "name": call.get("name") or "",
                        "arguments": json.dumps(call.get("arguments") or {},
                                               ensure_ascii=False),
                    },
                } for call in tool_calls],
            })

            round_results = []
            for index, call in enumerate(tool_calls):
                if _stopped():
                    stopped = True
                    stop_reason = "stopped"
                    break

                name = call.get("name") or ""
                arguments = call.get("arguments") or {}
                call_id = call.get("id") or f"call_{turn_id}_{len(tool_trace)}"

                # 参数解析失败（移植自 99AI
                # ``agent-tool-executor.adapter.ts:157-180``）：不执行这个
                # 工具，把它变成一条失败结果回灌给模型，并结束本轮 ——
                # 参数被截断的调用继续下去只会连环出错。
                # 计时必须在**执行之前**取起点。
                #
                # 之前这里把 ``started`` 放在 ``run_tool`` 后面 —— 起点就
                # 落在终点上，``durationMs`` 恒等于 0。工具耗时是用户
                # 判断「哪个工具最慢」的唯一依据，一直显示 0 等于没有。
                started = time.monotonic()

                # 「工具开始执行」的事件。
                #
                # 它以前从来没被发出去过 —— 前端（``chat-stream.js``）却
                # 在等它（``tool.start`` 会把工具卡片置成「运行中」并
                # 显示参数摘要）。后端不发，前端就只能在工具**跑完**之后
                # 才看到卡片 —— 一个跑 10 秒的工具，那 10 秒里界面上什么
                # 都没有。
                #
                # 所以这里在执行之前先播报一次：名字、显示名、参数摘要。
                emit(events.TOOL_START, {
                    "name": name,
                    "displayName": tools.DISPLAY_NAMES.get(name, name),
                    "inputSummary": results.summarize_arguments(arguments),
                    "arguments": arguments,
                    "title": tools.DISPLAY_NAMES.get(name, name),
                    "summary": results.summarize_arguments(arguments),
                }, toolCallId=call_id)

                if call.get("parseError"):
                    result = results.error_result(
                        "工具参数解析失败，可能因输出长度限制被截断。"
                        "请尝试缩短参数内容后重试。",
                        display={
                            "title": tools.DISPLAY_NAMES.get(name, name),
                            "summary": "参数解析失败",
                        })
                    malformed = True
                else:
                    result = tools.run_tool(db, name, arguments,
                                            scope_folder_id=scope_folder_id,
                                            lib_path=lib_path or "",
                                            attached_images=attached_images,
                                            available_tools=tools_list,
                                            session_id=session_id,
                                            should_stop=should_stop)
                duration_ms = int((time.monotonic() - started) * 1000)

                payload = result.to_display_payload()
                payload["name"] = name
                payload["displayName"] = tools.DISPLAY_NAMES.get(name, name)
                payload["durationMs"] = duration_ms
                emit(events.TOOL_END, payload, toolCallId=call_id)

                tool_trace.append(result.to_trace(
                    call_id=call_id, name=name, arguments=arguments,
                    display_name=tools.DISPLAY_NAMES.get(name, name),
                    duration_ms=duration_ms,
                ))
                round_results.append({
                    "control": getattr(result, "control", None) or {},
                })

                messages.append({
                    "role": "tool",
                    "tool_call_id": call_id,
                    "content": result.to_model_message(),
                })

            if stopped:
                break

            # 参数解析失败 —— 本轮到此为止。
            #
            # 失败的结果已经回灌给模型了（上面的 tool 消息），但继续下一轮
            # 只会连环出错：模型看到失败结果后往往会再调一次同样的工具，
            # 参数还是坏的。这里对齐 99AI 的 ``malformed`` 终止原因 ——
            # 轮次结束，用户能看到失败的原因。
            if malformed:
                stop_reason = "malformed"
                break

            # 工具要求终止 / 交接（移植自 99AI stop-policy 的
            # ``decideAfterCapabilities``）。
            capability = loop_detector.decide_after_capabilities(round_results)
            if capability["should_stop"]:
                stop_reason = capability["reason"]
                if capability["finish_reason"] == "handoff":
                    final_text = final_text or ""
                break
    finally:
        # 收尾：把还没出站的增量刷出去，不能丢。
        emitter.flush()

    # 「我去找一找」式开场白 —— 服务端去掉。
    #
    # 这条规则以前只写在系统提示里（「不要先说『我去找一找』」），靠模型
    # 自觉。它偶尔不听，于是用户看到的是：明明图就在眼前，助手却先说
    # 「我去找一找」，多绕一圈。开场白是可以机械检测的形状，所以放在
    # 服务端：提示词里那句话就可以删了。
    #
    # 只在**正文开头**去掉 —— 正文里提到「我找一找」可能是复述用户的话。
    if final_text:
        cleaned = text_lint.strip_forbidden_openers(final_text)
        if cleaned != final_text:
            final_text = cleaned

    # 终止状态落到轮次上（``chat_turns.status``）。前端据此给不同的提示：
    # 「正常完成」与「回复可能没写完」不是一回事。
    turn_status = loop_detector.status_for_reason(stop_reason)
    stop_message = loop_detector.STOP_MESSAGES.get(stop_reason, "")

    if stopped:
        emit(events.AGENT_ERROR, {"code": "stopped", "message": "已停止生成"})
    elif stop_reason == "normal_stop":
        emit(events.MESSAGE_END, {"content": final_text})
        emit(events.AGENT_END, {
            "content": final_text,
            "degraded": degraded,
        })
    else:
        # 非正常结束 —— 正文照发，但要带上终止原因，用户才知道
        # 「没写完」和「写完了」的区别。
        emit(events.MESSAGE_END, {"content": final_text})
        emit(events.AGENT_END, {
            "content": final_text,
            "degraded": degraded,
            "stopReason": stop_reason,
            "stopMessage": stop_message,
        })
    emit(events.TURN_END, {
        "turnId": turn_id,
        "stopped": stopped,
        "stopReason": stop_reason,
        "status": turn_status,
    })

    return (final_text, reasoning_text, tool_trace, degraded,
            {"stopReason": stop_reason, "status": turn_status,
             "stopMessage": stop_message, "usage": usage_total})
