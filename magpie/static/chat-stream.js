/* 对话事件流客户端与归约器。
 *
 * 参考 99AI 的 ``web/src/views/chat/agent-stream/streamSession.ts``：
 * - 按 seq 去重（断线重连后服务端会补发事件）
 * - delta 事件进队列，每帧（requestAnimationFrame）最多提交一次 DOM 更新
 *   —— 这是流式不卡的关键。逐条重渲染会让主线程被布局拖垮，
 *   尤其是一段回答有几百个 delta 的时候。
 *
 * 与 99AI 的差别在续传策略：99AI 断线重连时带 ``seq`` 精确续传，
 * 发现 seq 跳号就触发增量 resync。Magpie 之前固定 ``since=0``，
 * 每次重连都把整个缓冲重放一遍 —— 长会话里既慢又会重复应用
 * 已经处理过的事件。这里改成精确续传 + 跳号检测。
 */
(function () {
    'use strict';

    // 与后端 magpie/chat/events.py 的 DELTA_FLUSH_INTERVAL_MS 对齐。
    // 服务端现在自己做合流（CoalescingEmitter），前端这层只是兜底 ——
    // 25ms 一帧的节流对渲染仍然有用。
    const DELTA_FLUSH_MS = 25;

    // 重连退避（毫秒）。EventSource 自带重连，但它会沿用旧 URL
    // （旧的 since），补不齐断线期间的事件 —— 所以改成手动重连。
    const RECONNECT_DELAY_MS = 1000;

    function createChatStream(options) {
        const opts = options || {};
        const state = {
            lastSeq: 0,
            turns: new Map(),       // turnId -> TurnState
            activeTurnId: null,
            source: null,
            sessionId: null,
            connected: false,
            // 跳号检测：发现事件序列有缺口时置位，提示调用方做一次
            // 全量刷新。对齐 99AI 的 ``onSeqGap``。
            gapDetected: false,
        };

        let reconnectTimer = null;

        // ── 轮次状态 ──────────────────────────────────────────────
        function ensureTurn(turnId) {
            if (!turnId) return null;
            let turn = state.turns.get(turnId);
            if (!turn) {
                turn = {
                    turnId: turnId,
                    messageId: '',
                    text: '',
                    reasoning: '',
                    toolCalls: [],
                    status: 'running',
                    error: '',
                    // 失败原因分类与「是否可重试」。「上游负载已饱和」和
                    // 「API Key 填错了」要给用户看不同的提示。
                    errorKind: '',
                    errorRetryable: false,
                    degraded: false,
                    // 终止原因（normal_stop / length / max_rounds /
                    // loop_detected / stopped）。「正常完成」与
                    // 「回复可能没写完」不是一回事，要分开提示。
                    stopReason: '',
                    stopMessage: '',
                    // 本轮的 token 用量。
                    usage: null,
                    // Set once the server has written this turn to the
                    // database and sent the authoritative trace
                    // (``turn.persisted``). Until then, the live tool
                    // events may be missing -- they can fall out of the
                    // event bus's ring buffer.
                    persisted: false,
                    startedAt: Date.now(),
                    // True when at least one **live** event arrived for
                    // this turn. A turn that only ever shows up in the
                    // replayed history is an old one -- the user has seen
                    // it already, so it must not raise a notification.
                    live: false,
                };
                state.turns.set(turnId, turn);
            }
            return turn;
        }

        // ── 工具事件 ──────────────────────────────────────────────
        function applyToolEvent(turn, event) {
            const data = event.data || {};
            const id = event.toolCallId || ('tool_' + turn.toolCalls.length);
            let call = turn.toolCalls.find((c) => c.id === id);
            if (!call) {
                call = {
                    id: id,
                    name: data.name || '',
                    displayName: data.displayName || data.name || '',
                    status: 'running',
                    inputSummary: data.inputSummary || '',
                    outputSummary: '',
                    assets: [],
                    durationMs: 0,
                    error: '',
                    uiAction: null,
                };
                turn.toolCalls.push(call);
            }
            if (event.type === 'tool.start') {
                call.status = 'running';
                call.name = data.name || call.name;
                call.displayName = data.displayName || call.displayName;
                call.inputSummary = data.inputSummary || call.inputSummary;
            } else if (event.type === 'tool.end') {
                call.status = data.status || 'success';
                call.durationMs = data.durationMs || 0;
                call.assets = data.assets || [];
                // The UI instruction -- "put this prompt into the AI input
                // bar". The chat panel turns it into a button, so the
                // assistant's suggestion never overwrites what the user has
                // already typed without them asking for it.
                call.uiAction = data.uiAction || null;
                // 后端把 display 摊平在 payload 顶层（title / summary），
                // 但历史记录里也可能带一层嵌套的 display —— 两种都认。
                const display = data.display || data;
                call.outputSummary = display.summary || display.title || call.outputSummary;
                if (data.error && data.error.message) {
                    call.error = data.error.message;
                }
                applyPromptAction(call.uiAction, event);
            }
        }

        /**
         * 「助手建了张提示词卡片」—— 并进浏览器的提示词缓存。
         *
         * 卡片是助手在**服务端**建的（提示词库和图片住在同一个
         * ``library.db`` 里）。浏览器这份缓存不知道它，所以工作区
         * 「提示词」面板会少一张卡片 —— 这里把服务端那条记录并进来，
         * 面板随即重绘。
         *
         * 只处理**实时**事件：回放历史时这条指令也会带着，但那时卡片
         * 早就���库里了（可能还被用户改过），再并一次会用旧数据盖掉
         * 用户的后续修改。
         */
        function applyPromptAction(uiAction, event) {
            if (!uiAction || uiAction.type !== 'prompts.upsert') return;
            if (event && event.replay) return;
            const store = window.MagpiePromptStore;
            if (!store) return;
            try {
                if (typeof store.applyAction === 'function') {
                    store.applyAction(uiAction);
                } else if (typeof store.applyRemote === 'function') {
                    const record = uiAction.payload && uiAction.payload.prompt;
                    if (record) store.applyRemote(record);
                }
            } catch (err) {
                console.error('[magpie] 提示词卡片并入失败', err);
            }
        }

        /**
         * 一条轨迹里的所有「建卡片」指令 —— 逐条并进缓存。
         *
         * 轨迹里的指令是**落库时**记下的那一刻的样子。它可能比缓存里
         * 的旧（用户后来改过卡片），但 ``applyRemote`` 会比对更新时间，
         * 旧记录不会盖掉新记录。
         */
        function applyPromptActions(toolCalls, event) {
            (toolCalls || []).forEach((call) => {
                applyPromptAction(call && call.uiAction, event);
            });
        }

        /**
         * 破坏性工具需要用户**逐次确认**。
         *
         * 后端 ``tools.run_tool`` 对 ``DANGEROUS_TOOLS`` 校验一次性
         * token；这里把模型请求的参数摊开给用户看，用户点「确认」
         * 后才 POST ``/api/chat/tools/confirm`` 签发 token，模型的
         * 下一次调用才会真正执行。参数不完全一致时 token 不匹配，
         * 自动拒绝。
         */
        function confirmDangerousTool(call) {
            const name = call.name || call.displayName || '删除';
            const display = call.display || call;
            const detail = display.summary || call.outputSummary || call.error || '';
            const summary = [display.title || toolsName(name), detail]
                .filter(Boolean).join('：');
            const dialog = (window.MagpieDialog && window.MagpieDialog.confirm)
                ? window.MagpieDialog
                : (window.MagpiePrompt && window.MagpiePrompt.confirm
                    ? window.MagpiePrompt : null);
            return Promise.resolve(dialog
                ? dialog.confirm(
                    '图库助手请求执行破坏性操作',
                    { body: summary || name, okText: '确认执行', danger: true }
                ) : false).then((ok) => {
                if (!ok) return false;
                return fetch('/api/chat/tools/confirm', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        tool: name,
                        arguments: call.arguments || {},
                        sessionId: state.sessionId || '',
                        decision: ok ? 'approve' : 'reject',
                    }),
                }).then((res) => res.ok && res.json().then((d) => !!d.ok))
                  .catch(() => false);
            });
        }

        function toolsName(name) {
            return (window.MagpieChatTools
                && window.MagpieChatTools.DISPLAY_NAMES
                && window.MagpieChatTools.DISPLAY_NAMES[name]) || name;
        }

        // ── 发布节流 ──────────────────────────────────────────────
        let pending = false;
        let frame = null;
        // 思考增量独立节流（对齐 99AI streamSession 的 reasoningDirty）：
        // reasoning.delta 到得比正文更碎，不跟正文挤同一个 rAF 合并点，
        // 到点由定时器立即发布一次，避免思考看起来「攒完才一次性出现」。
        const REASONING_PUBLISH_INTERVAL_MS = 100;
        let reasoningDirty = false;
        let reasoningTimer = null;

        function clearReasoningTimer() {
            if (reasoningTimer) {
                clearTimeout(reasoningTimer);
                reasoningTimer = null;
            }
        }

        function publishNow() {
            pending = false;
            reasoningDirty = false;
            clearReasoningTimer();
            reportFinishedTurns();
            if (opts.onUpdate) opts.onUpdate();
        }

        function scheduleReasoningPublish() {
            reasoningDirty = true;
            if (reasoningTimer) return;
            reasoningTimer = setTimeout(() => {
                reasoningTimer = null;
                if (reasoningDirty) schedulePublish(true);
            }, REASONING_PUBLISH_INTERVAL_MS);
        }

        /**
         * Hand the turns that just reached a terminal state to the caller.
         *
         * The caller (the task notifier) wants to tell the user that the
         * assistant finished — or failed. It needs to hear about it
         * **once** per turn, so the turns are marked as reported here.
         *
         * ``turn.persisted`` is not required: a turn that failed before it
         * was written to the database still has to be reported.
         *
         * Only turns that saw a **live** event are reported. Opening the
         * panel replays the whole session history, and every old turn in
         * it ends up in a terminal state — reporting those would pop a
         * bubble for every message the user has already read.
         */
        function reportFinishedTurns() {
            if (typeof opts.onTurnFinished !== 'function') return;
            state.turns.forEach((turn) => {
                if (turn.reported) return;
                if (turn.status !== 'done' && turn.status !== 'error') return;
                // An old turn from the replayed history: mark it as
                // reported so it is never considered again.
                turn.reported = true;
                if (!turn.live) return;
                try {
                    opts.onTurnFinished(turn);
                } catch (err) {
                    console.error('[magpie] 任务提示回调失败', err);
                }
            });
        }

        function schedulePublish(immediate) {
            if (immediate) {
                if (frame) {
                    cancelAnimationFrame(frame);
                    frame = null;
                }
                publishNow();
                return;
            }
            if (pending) return;
            pending = true;
            if (frame) return;
            frame = requestAnimationFrame(() => {
                frame = null;
                publishNow();
            });
        }

        // ── 事件归约 ──────────────────────────────────────────────
        function applyEvent(event) {
            if (!event || !event.type) return;

            // seq 去重：重连补发的事件不重复应用。
            if (event.seq && event.seq <= state.lastSeq) return;
            // seq 跳号检测：服务端缓冲里可能已经把这个事件挤掉了
            // （环形缓冲装不下整轮对话）。出现缺口时通知调用方做一次
            // 全量刷新，避免界面停在半截状态。
            if (event.seq && state.lastSeq && event.seq > state.lastSeq + 1) {
                state.gapDetected = true;
                if (opts.onGap) opts.onGap(state.lastSeq);
            }
            if (event.seq) state.lastSeq = event.seq;

            // 非轮次事件（如 canvas.cards）：没有 turn 状态要归约，但调用方
            // 可能等着它刷新画布。以往这里直接走 switch 落空、onEvent 从未
            // 被调用，画布只能靠 turn.persisted 间接刷新——慢且不可靠。
            // 现在统一从这里分发：先推进 seq（已做），再交给 onEvent。
            if (event.type === 'canvas.cards') {
                if (!event.replay) {
                    const turn = ensureTurn(event.turnId);
                    if (turn) turn.live = true;
                    if (typeof opts.onEvent === 'function') {
                        try { opts.onEvent(event); } catch (err) {
                            console.error('[magpie] canvas.cards 回调失败', err);
                        }
                    }
                }
                schedulePublish(true);
                return;
            }

            const turn = ensureTurn(event.turnId || state.activeTurnId);
            if (!turn) return;
            if (event.messageId) turn.messageId = event.messageId;
            // A live event (one that was not replayed from the history)
            // means the turn is happening RIGHT NOW. A turn that only ever
            // shows up in the replay is an old one -- the user has already
            // read it, so it must not raise a notification.
            if (!event.replay) turn.live = true;

            switch (event.type) {
                case 'agent.start':
                    turn.status = 'running';
                    state.activeTurnId = turn.turnId;
                    // 这一步以前是漏的：状态改了却没有 publish，于是
                    // Vue 永远收不到通知，「生成中」的提示也就不会出现在
                    // 界面上 —— 从按发送到第一个 token 之间的那几秒，
                    // 界面是完全静止的。
                    //
                    // ``agent.start`` 在后端是**立刻**发的（实测 3ms），
                    // 把它 publish 出去，用户就能马上看到反馈。
                    schedulePublish(true);
                    break;
                case 'turn.start':
                    // 轮次开始。同样要 publish —— 它带着 turnId，
                    // 是这一轮的第一个信号。
                    schedulePublish(true);
                    break;
                case 'message.delta':
                    turn.text += (event.data && event.data.delta) || '';
                    schedulePublish();
                    break;
                case 'reasoning.delta':
                    turn.reasoning += (event.data && event.data.delta) || '';
                    scheduleReasoningPublish();
                    break;
                case 'tool.start':
                    applyToolEvent(turn, event);
                    if (!event.replay) {
                        const startData = event.data || {};
                        const startName = startData.name || '';
                        if ((startName === 'image_delete'
                                || startName === 'folder_delete'
                                || startName === 'skill_delete')
                                && !confirmDangerousTool({
                                    name: startName,
                                    displayName: startData.displayName || '',
                                    arguments: startData.arguments || {},
                                    display: startData,
                                })) {
                            // 用户没批准 —— 别把「等确认」留在界面上。
                            turn.status = 'done';
                        }
                    }
                    schedulePublish();
                    break;
                case 'tool.end':
                    applyToolEvent(turn, event);
                    schedulePublish();
                    break;
                case 'message.phase':
                    // 进度事件：上下文压缩、上游重试。
                    // 对齐 99AI 的 ``message.phase`` —— 它给的是「正在
                    // 做什么」而不是「做完了什么」。
                    if (event.data && event.data.description) {
                        turn.phase = event.data.description;
                    }
                    schedulePublish(true);
                    break;
                case 'message.end':
                    if (event.data && event.data.content) {
                        turn.text = event.data.content;
                    }
                    break;
                case 'turn.persisted':
                    // This turn has been written to the database. The event
                    // carries the authoritative tool trace and assets -- the
                    // live tool events may have been dropped by the event
                    // bus's ring buffer, so these replace them.
                    //
                    // See ``magpie/chat/events.py`` (TURN_PERSISTED).
                    if (event.data && Array.isArray(event.data.toolCalls)) {
                        turn.toolCalls = event.data.toolCalls;
                        // 轨迹是权威的 —— 里面可能带着一条实时事件被挤掉的
                        // 「助手建了张提示词卡片」指令。这里补上，否则
                        // 长回答里那张卡片不会出现在面板上。
                        applyPromptActions(turn.toolCalls, event);
                    }
                    if (event.data && Array.isArray(event.data.assets)) {
                        turn.assets = event.data.assets;
                    }
                    if (event.data && event.data.content) {
                        turn.text = event.data.content;
                    }
                    if (event.data && event.data.reasoning) {
                        turn.reasoning = event.data.reasoning;
                    }
                    turn.status = (event.data && event.data.status) === 'failed'
                        ? 'error' : 'done';
                    if (event.status === 'error') {
                        // 失败原因在独立的 ``error`` 字段里。
                        //
                        // 之前这里读的是 ``content`` —— 而失败时后端把
                        // content 留空（正文必须是干净的，错误不是正文），
                        // 于是错误文案永远取不到，界面退回一句「完成」。
                        turn.error = (event.data && event.data.error)
                            || '生成失败';
                        turn.errorKind = (event.data && event.data.errorKind) || '';
                        turn.errorRetryable = !!(event.data && event.data.retryable);
                    }
                    // 终止原因与 token 用量。
                    turn.stopReason = (event.data && event.data.stopReason) || '';
                    if (event.data && event.data.usage) {
                        turn.usage = event.data.usage;
                    }
                    // The turn is authoritative now -- no need to go back to
                    // the server for it.
                    turn.persisted = true;
                    schedulePublish(true);
                    break;
                case 'agent.end':
                    turn.status = 'done';
                    turn.degraded = !!(event.data && event.data.degraded);
                    if (event.data && event.data.content) {
                        turn.text = event.data.content;
                    }
                    // 终止原因。「正常完成」与「回复被截断」要分开提示。
                    turn.stopReason = (event.data && event.data.stopReason) || '';
                    turn.stopMessage = (event.data && event.data.stopMessage) || '';
                    schedulePublish(true);
                    break;
                case 'agent.error':
                    turn.status = 'error';
                    turn.error = (event.data && event.data.message) || '生成失败';
                    // 失败原因与「能不能重试」一起带过来，前端据此提示用户
                    // 「上游繁忙，稍后重试」而不是笼统的「生成失败」。
                    turn.errorKind = (event.data && event.data.code) || '';
                    turn.errorRetryable = !!(event.data && event.data.retryable);
                    schedulePublish(true);
                    break;
            }
        }

        // ── SSE 连接 ──────────────────────────────────────────────
        function connect(sessionId) {
            disconnect();
            state.sessionId = sessionId;
            // 精确续传：只补 lastSeq 之后的事件。
            //
            // 之前固定 since=0，每次连接都把缓冲里的历史事件全放一遍。
            // 长会话里那可能是几百个事件（文本增量尤其多），既慢又
            // 会重复触发 DOM 更新。
            const url = `/api/chat/sessions/${encodeURIComponent(sessionId)}/stream?since=${state.lastSeq || 0}`;
            const source = new EventSource(url);
            state.source = source;

            source.addEventListener('chat', (evt) => {
                let payload;
                try {
                    payload = JSON.parse(evt.data);
                } catch (err) {
                    return;
                }
                state.connected = true;
                applyEvent(payload);
            });

            source.onopen = () => {
                state.connected = true;
                if (opts.onStatus) opts.onStatus('connected');
            };

            source.onerror = () => {
                state.connected = false;
                if (opts.onStatus) opts.onStatus('disconnected');
                // EventSource 自带重连，但它会沿用旧 URL（旧的 since），
                // 补不齐断线期间的事件。所以关掉它，自己按新的
                // lastSeq 重连。
                try { source.close(); } catch (err) { /* 已经关了 */ }
                if (state.source === source) state.source = null;
                scheduleReconnect();
            };
        }

        function scheduleReconnect() {
            if (reconnectTimer) return;
            if (!state.sessionId) return;
            reconnectTimer = setTimeout(() => {
                reconnectTimer = null;
                if (!state.source && state.sessionId) {
                    connect(state.sessionId);
                }
            }, RECONNECT_DELAY_MS);
        }

        function disconnect() {
            clearReasoningTimer();
            reasoningDirty = false;
            if (reconnectTimer) {
                clearTimeout(reconnectTimer);
                reconnectTimer = null;
            }
            if (state.source) {
                state.source.close();
                state.source = null;
            }
            state.connected = false;
        }

        function reset() {
            clearReasoningTimer();
            reasoningDirty = false;
            pending = false;
            state.turns.clear();
            state.activeTurnId = null;
            state.lastSeq = 0;
            state.gapDetected = false;
        }

        return {
            state: state,
            connect: connect,
            disconnect: disconnect,
            reset: reset,
            applyEvent: applyEvent,
            getTurn: (turnId) => state.turns.get(turnId),
            getActiveTurn: () => state.turns.get(state.activeTurnId),
            setActiveTurn: (turnId) => { state.activeTurnId = turnId; },
        };
    }

    window.MagpieChatStream = { createChatStream: createChatStream };
})();
