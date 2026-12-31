/* 对话面板的 Vue3 组件 —— 工具过程与消息渲染。
 *
 * 参考位置：
 * - 活动事件构造：99AI ``web/src/views/chat/components/Message/Text/
 *   activityTimeline.ts:695-763``（``buildActivityEvents``）
 * - 活动摘要行：99AI ``Message/Text/ActivitySummaryRow.vue:64-97``
 * - 活动时间线：99AI ``UnifiedSidePanel/ActivityPanel.vue:28-73``
 * - 消息分发：99AI ``Message/index.vue:120-168``
 */
(function () {
    'use strict';

    if (!window.Vue) return;

    const { computed, ref, watch, nextTick, onUnmounted } = window.Vue;
    const UI = window.MagpieChatUI || {};

    // ---- 图标 ----
    //
    // 消息下方的动作按钮一律用图标，而不是文字。
    //
    // 文字按钮（「复制」「重新生成」）会把整行撑开，而且这几个动作
    // 的含义都是通用的 —— 用户不需要读完四个字才知道按下去会发生
    // 什么，图标 + tooltip 就够了，还省下一行横向空间。
    const ICON_PATHS = {
        copy: '<rect x="9" y="9" width="12" height="12" rx="2.5"/>' +
            '<path d="M6 15H5a2 2 0 01-2-2V5a2 2 0 012-2h8a2 2 0 012 2v1"/>',
        check: '<path d="M20 6L9 17l-5-5"/>',
        // 「重新生成」和「重试」是同一个动作 —— 把这一轮再跑一遍。
        //
        // 图标用的是队列里「再次生成」按钮那一个（task-queue.js 的
        // ``refresh``，实心）：两个面板是同一个产品，用两套画法画同一
        // 个动作，用户会以为是两回事。实心的画法放在 ICON_FILLED 里。
        edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 013 3L7 19l-4 1 1-4z"/>',
        stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
    };

    /**
     * 实心图标（描边的那一套放不下的时候用）。
     *
     * 「重新生成」借的是 TDesign 的 ``refresh`` —— 队列里的「再次
     * 生成」用的就是它。那是实心的，跟面板里其它描边图标不是一个
     * 画风，但既然是同一个动作，就该长得一样。
     */
    const ICON_FILLED = {
        refresh: 'M20.5 5.83A10.49 10.49 0 001.56 10.9l-.1.99 1.98.2.1-.99a8.5 8.5 0 0115.67-3.6H15.5v2h7v-7h-2v3.33zm.06 6.07l-.1 1a8.5 8.5 0 01-15.67 3.6H8.5v-2h-7v7h2v-3.33a10.48 10.48 0 0018.94-5.07l.1-.99-1.98-.2z',
    };

    /**
     * 一个图标按钮的 SVG 标记。
     *
     * 返回的是内联 SVG 而不是字体图标 —— 面板已经 vendored 了 Vue，
     * 再引一套图标字体不值当，而且内联 SVG 可以直接用 CSS 调色。
     */
    function iconSvg(name) {
        const filled = ICON_FILLED[name];
        if (filled) {
            return '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true" ' +
                'class="chat-msg-action-icon chat-msg-action-icon--filled">' +
                '<path d="' + filled + '"/></svg>';
        }
        return '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" ' +
            'stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" ' +
            'class="chat-msg-action-icon">' + (ICON_PATHS[name] || '') + '</svg>';
    }

    // 模板里要用的图标表（v-html 渲染）。
    //
    // 描边和实心两套都要收进来 —— 少了哪一套，那个图标就会静悄悄地
    // 渲染成空按钮。
    const ICONS = {};
    Object.keys(ICON_PATHS).forEach((key) => { ICONS[key] = iconSvg(key); });
    Object.keys(ICON_FILLED).forEach((key) => { ICONS[key] = iconSvg(key); });

    // 终止原因 -> 给用户看的一句话。
    //
    // 与后端 ``magpie/chat/loop_detector.py`` 的 ``STOP_MESSAGES``
    // 对齐。这里放一份是因为刷新页面后只有 ``stopReason`` 落库，
    // ``stopMessage`` 没有 —— 前端要自己把原因翻成人话。
    const STOP_HINTS = {
        output_limit: '回复达到模型输出上限，可能没有写完。',
        max_rounds: '工具调用轮次已达上限，先给出当前结论。',
        ping_pong: '检测到工具调用在原地打转，已停止本轮。',
        loop_detected: '检测到工具调用在原地打转，已停止本轮。',
        malformed: '模型返回的工具调用无法解析，已停止本轮。',
        handoff: '已交回控制权，等你继续。',
        queued_turn: '已交回控制权，等你继续。',
        abort: '已停止生成。',
        stopped: '已停止生成。',
    };

    // 画布裂变回复的结构化解析：模型最终回答是 {"cards":[...]} JSON，
    // 这是给落卡用的机器格式，不能当正文直接渲染（满屏引号大括号）。
    // 解析成功就渲染成卡片清单；流式中途的半截 JSON 也识别出来先藏起。
    function parseCardEntries(text) {
        if (!text) return null;
        let raw = String(text).trim();
        if (raw.startsWith('```')) {
            raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
        }
        if (!raw.startsWith('{') && !raw.startsWith('[')) return null;
        let obj;
        try { obj = JSON.parse(raw); } catch (err) { return null; }
        const arr = Array.isArray(obj) ? obj : obj && obj.cards;
        if (!Array.isArray(arr) || !arr.length) return null;
        const entries = arr.filter((e) => e && (e.prompt || e.title)).map((e) => {
            const prompt = String(e.prompt || '');
            return {
                title: String(e.title || ''),
                prompt: prompt,
                preview: prompt.length > 180 ? prompt.slice(0, 180) + '…' : prompt,
                refCode: String(e.refCode || e.ref || e.code || ''),
            };
        });
        return entries.length ? entries : null;
    }
    function looksLikeCardJson(text) {
        if (!text) return false;
        const raw = String(text).trim().replace(/^```(?:json)?\s*/i, '');
        return (raw.startsWith('{') || raw.startsWith('[')) && raw.includes('"cards"');
    }

    // ---- 单个工具条目 ----
    // Reference: 99AI ``UnifiedSidePanel/ToolExecutionDetail.vue``.
    const ToolCall = {
        props: {
            call: { type: Object, required: true },
        },
        emits: ['preview', 'fill-composer', 'reference', 'batch-action'],
        template: `
            <div class="chat-tool" :class="'chat-tool-' + (call.status || 'running')">
                <div class="chat-tool-head" @click="expanded = !expanded">
                    <span class="chat-tool-dot"></span>
                    <span class="chat-tool-name">{{ call.displayName || call.name }}</span>
                    <span class="chat-tool-status" v-if="call.status === 'error'">失败</span>
                    <span class="chat-tool-time" v-if="call.durationMs">{{ duration }}</span>
                    <span class="chat-tool-caret" :class="{ 'is-open': expanded }"></span>
                </div>
                <div class="chat-tool-summary" v-if="summary">{{ summary }}</div>
                <!-- 检索结果直接铺成图卡，不藏在折叠区里 ——
                     助手找出来的图就是给用户挑的，藏起来等于没有。 -->
                <SearchResults v-if="searchAssets.length"
                               :assets="searchAssets"
                               @preview="$emit('preview', $event)"
                               @reference="$emit('reference', $event)" />
                <!-- 「填入输入栏」是主动作，不藏在展开区里 ——
                     助手写好的提示词就在这儿等着用户拿走。 -->
                <div class="chat-tool-fill" v-if="fillAction">
                    <button class="chat-msg-action chat-msg-action--primary"
                            @click.stop="$emit('fill-composer', fillAction)">
                        填入输入栏
                    </button>
                    <span class="chat-tool-fill-hint">填好后仍需你按下发送</span>
                </div>
                <!-- 批量画布动作：把参考图/提示词交给画布，不自动生成。 -->
                <div class="chat-tool-fill" v-if="batchAction">
                    <button class="chat-msg-action chat-msg-action--primary"
                            @click.stop="$emit('batch-action', batchAction)">
                        {{ batchActionLabel }}
                    </button>
                    <span class="chat-tool-fill-hint">只准备素材，仍需你在批量画布点「批量生成全部」</span>
                </div>
                <div class="chat-tool-detail" v-if="expanded">
                    <div class="chat-tool-args" v-if="call.inputSummary">
                        <span class="chat-tool-label">参数</span>
                        <code>{{ call.inputSummary }}</code>
                    </div>
                    <div class="chat-tool-error" v-if="call.error">{{ call.error }}</div>
                    <div class="chat-tool-assets" v-if="call.assets && call.assets.length">
                        <div class="chat-tool-label">文件</div>
                        <MediaOutput :assets="call.assets" @preview="$emit('preview', $event)" />
                    </div>
                </div>
            </div>
        `,
        components: { MediaOutput: UI.MediaOutput, SearchResults: UI.SearchResults },
        setup(props) {
            const expanded = ref(false);
            return { expanded };
        },
        computed: {
            duration() {
                return UI.formatDuration(this.call.durationMs);
            },
            // 检索工具的结果是「给人挑的图」，其余工具的产物照旧
            // （写操作的产物已经在别处渲染了）。
            searchAssets() {
                if (this.call.name !== 'image_search') return [];
                return (this.call.assets || []).filter((asset) =>
                    asset && asset.url
                    && (asset.mimeType || '').startsWith('image/'));
            },
            summary() {
                if (this.call.status === 'running') {
                    return this.call.outputSummary || this.call.inputSummary || 'working...';
                }
                return this.call.outputSummary || this.call.error || '';
            },
            // 只有「填进输入栏」这一类指令才有按钮。别的 uiAction 类型
            // 将来可能加别的动作，到时候在这里分流。
            fillAction() {
                const action = this.call.uiAction;
                if (!action || action.type !== 'composer.prefill') return null;
                return action.payload || null;
            },
            // 批量画布的两条指令（提取参考图 / 分发提示词）。
            // 它们不是「填进输入栏」，而是「交给批量画布」。
            batchAction() {
                const action = this.call.uiAction;
                if (!action) return null;
                if (action.type !== 'batch.refs.receive'
                    && action.type !== 'batch.cards.fill') return null;
                return Object.assign({ type: action.type }, action.payload || {});
            },
            // 按钮上写什么。
            //
            // 服务端可以给一个自定义文案（``buttonLabel``）—— 比如助手
            // 自己写的提示词被切成卡片时，那个动作在用户眼里就是
            // 「裂变成卡片」，不是「一键分发」。
            //
            // 这里**不**用 ``this.batchAction`` —— 自己从 ``this.call``
            // 里把指令读出来，逻辑就自洽了（不管谁调用它都对）。
            batchActionLabel() {
                const action = this.call && this.call.uiAction;
                if (!action) return '';
                const payload = action.payload || {};
                if (payload.buttonLabel) return payload.buttonLabel;
                return action.type === 'batch.refs.receive'
                    ? '承接参考图到批量画布'
                    : '一键分发到批量画布';
            },
        },
    };

    // ---- 活动摘要行（气泡内）----
    // Reference: 99AI ``Message/Text/ActivitySummaryRow.vue``.
    const ActivityRow = {
        props: {
            turn: { type: Object, required: true },
        },
        emits: ['toggle'],
        template: `
            <button class="chat-activity-row" :class="{ 'is-open': open, 'is-live': isLive }" @click="$emit('toggle')">
                <span class="chat-activity-icon" :class="statusClass">{{ statusIcon }}</span>
                <span class="chat-activity-text">{{ summary }}</span>
                <span class="chat-activity-elapsed" v-if="isLive && elapsed">{{ elapsed }}</span>
                <span class="chat-activity-caret" :class="{ 'is-open': open }"></span>
            </button>
        `,
        setup(props, { emit }) {
            const open = ref(false);
            // The elapsed counter. It tells the user the turn is still
            // alive -- a frozen "生成中…" looks like a hang, a ticking
            // one looks like work in progress.
            const startedAt = ref(Date.now());
            const now = ref(Date.now());
            let timer = null;

            const isLive = computed(() => props.turn.status === 'running');

            watch(() => props.turn.status, (status) => {
                if (status === 'running') {
                    // A new turn starts the clock over.
                    startedAt.value = Date.now();
                    now.value = Date.now();
                    if (!timer) {
                        timer = setInterval(() => { now.value = Date.now(); }, 500);
                    }
                } else if (timer) {
                    clearInterval(timer);
                    timer = null;
                }
            }, { immediate: true });

            onUnmounted(() => {
                if (timer) clearInterval(timer);
            });

            const elapsed = computed(() => {
                const seconds = Math.floor((now.value - startedAt.value) / 1000);
                if (seconds < 1) return '';
                return seconds + 's';
            });

            return { open, isLive, elapsed };
        },
        computed: {
            toolCount() {
                return (this.turn.toolCalls || []).length;
            },
            hasThinking() {
                return !!(this.turn.reasoning && this.turn.reasoning.trim());
            },
            statusClass() {
                if (this.turn.status === 'error') return 'is-error';
                if (this.turn.status === 'running') return 'is-running';
                return 'is-done';
            },
            statusIcon() {
                if (this.turn.status === 'error') return '!';
                if (this.turn.status === 'running') return '';
                return 'v';
            },
            summary() {
                if (this.turn.status === 'error') return this.turn.error || '执行失败';
                if (this.turn.status === 'running') {
                    const running = (this.turn.toolCalls || []).find((c) => c.status === 'running');
                    if (running) return running.displayName || running.name || '执行中…';
                    if (this.hasThinking) return '思考中…';
                    return '生成中…';
                }
                const bits = [];
                if (this.toolCount) bits.push(this.toolCount + ' 次工具调用');
                if (this.hasThinking) bits.push('已思考');
                // A finished turn that produced nothing is NOT a success.
                //
                // It used to fall through to 「完成」 here, which is how an
                // upstream failure (402 「负载已饱和」) turned into a
                // cheerful "done" with no clue what went wrong. Say what
                // actually happened instead.
                if (!bits.length && !(this.turn.text || '').trim()) {
                    return this.turn.error || '未产生回复';
                }
                return bits.length ? bits.join(' / ') : '完成';
            },
        },
    };

    // ---- 活动面板（展开的工具时间线）----
    // Reference: 99AI ``UnifiedSidePanel/ActivityPanel.vue``.
    const ActivityPanel = {
        components: { ToolCall: ToolCall },
        props: {
            turn: { type: Object, required: true },
        },
        emits: ['preview', 'fill-composer', 'reference', 'batch-action'],
        template: `
            <div class="chat-activity-panel">
                <div class="chat-thinking" v-if="turn.reasoning && turn.reasoning.trim()">
                    <div class="chat-thinking-head" @click="toggleThinking">
                        <span class="chat-tool-dot is-thinking"></span>
                        <span class="chat-tool-name">思考过程</span>
                        <span class="chat-tool-caret" :class="{ 'is-open': thinkingOpen }"></span>
                    </div>
                    <div class="chat-thinking-body" v-if="thinkingOpen">{{ turn.reasoning }}</div>
                </div>
                <ToolCall v-for="call in (turn.toolCalls || [])" :key="call.id"
                          :call="call" @preview="$emit('preview', $event)"
                          @reference="$emit('reference', $event)"
                          @fill-composer="$emit('fill-composer', $event)"
                          @batch-action="$emit('batch-action', $event)" />
            </div>
        `,
        setup(props) {
            // 进行中的轮次默认展开思考区：模型一开始思考就该看得见
            // 实时 reasoning，而不是等回复完才发现能展开。用户手动
            // 点过一次之后就不再自动展开/收起。
            let userToggled = false;
            const thinkingOpen = ref(props.turn.status === 'running');
            watch(() => props.turn.status, (status) => {
                if (status === 'running' && !userToggled) {
                    thinkingOpen.value = true;
                }
            });
            function toggleThinking() {
                userToggled = true;
                thinkingOpen.value = !thinkingOpen.value;
            }
            return { thinkingOpen, toggleThinking };
        },
    };

    // ---- 助手消息 ----
    const AssistantMessage = {
        components: {
            ActivityRow: ActivityRow,
            ActivityPanel: ActivityPanel,
            MediaOutput: UI.MediaOutput,
        },
        props: {
            turn: { type: Object, required: true },
        },
        emits: ['preview', 'stop', 'regenerate', 'fill-composer', 'reference',
                'batch-action'],
        template: `
            <div class="chat-msg chat-msg-assistant" :class="{ 'is-running': turn.status === 'running' }"
                 :data-turn-id="turn.turnId">
                <ActivityRow :turn="turn" @toggle="panelOpen = !panelOpen" />
                <ActivityPanel v-if="panelOpen" :turn="turn" @preview="$emit('preview', $event)"
                              @reference="$emit('reference', $event)"
                              @fill-composer="$emit('fill-composer', $event)"
                              @batch-action="$emit('batch-action', $event)" />

                <div class="chat-bubble" v-if="turn.text && !cardEntries && !(turn.status === 'running' && looksLikeJson)" v-html="html"></div>

                <div class="chat-cards" v-if="cardEntries">
                    <div class="chat-cards-head">
                        <span class="chat-cards-title">已拆分为 {{ cardEntries.length }} 张卡片</span>
                        <span class="chat-cards-hint">已落到批量画布，点卡片可查看完整提示词</span>
                    </div>
                    <div class="chat-card-item" v-for="(entry, idx) in cardEntries" :key="idx">
                        <div class="chat-card-item__head">
                            <span class="chat-card-item__no">{{ idx + 1 }}</span>
                            <span class="chat-card-item__title" :title="entry.title || ('卡片 ' + (idx + 1))">{{ entry.title || ('卡片 ' + (idx + 1)) }}</span>
                            <span class="chat-card-item__ref" v-if="entry.refCode">{{ entry.refCode }}</span>
                        </div>
                        <div class="chat-card-item__prompt">{{ entry.preview }}</div>
                    </div>
                </div>
                <div class="chat-cards-pending" v-else-if="turn.text && turn.status === 'running' && looksLikeJson">
                    正在生成卡片…
                </div>

                <MediaOutput :assets="turn.assets || []" @preview="$emit('preview', $event)" />

                <!-- 助手写好的提示词：正文下方直接给一个「填入输入栏」。
                     工具时间线是折叠的（「N 次工具调用」那一行），把
                     按钮藏在里面的话，用户根本看不到助手写了什么 ——
                     所以这里在气泡下面再露一个。 -->
                <div class="chat-msg-fill" v-if="composerAction">
                    <button class="chat-msg-action chat-msg-action--primary"
                            @click="$emit('fill-composer', composerAction)">
                        填入输入栏
                    </button>
                    <span class="chat-tool-fill-hint">填好后仍需你按下发送</span>
                </div>

                <!-- 批量画布：同样在气泡下面露一个按钮 ——
                     助手备好的参考图 / 提示词就在这儿等着用户接走。 -->
                <div class="chat-msg-fill" v-if="batchAction">
                    <button class="chat-msg-action chat-msg-action--primary"
                            @click="$emit('batch-action', batchAction)">
                        {{ batchActionLabel }}
                    </button>
                    <span class="chat-tool-fill-hint">只准备素材，仍需你在批量画布点「批量生成全部」</span>
                </div>

                <div class="chat-msg-error" v-if="turn.status === 'error'">
                    <div class="chat-msg-error-text">{{ turn.error }}</div>
                    <div class="chat-msg-error-actions">
                        <!-- 未确认：还是那个图标按钮。确认后原地变成
                             「确定重试」+「取消」。 -->
                        <button v-if="!confirming" class="chat-msg-action chat-msg-action--icon"
                                title="重试" aria-label="重试"
                                @click="askRegenerate" v-html="icons.refresh"></button>
                        <template v-else>
                            <div class="chat-msg-confirm">
                                <button class="chat-msg-action chat-msg-action--primary"
                                        @click="doRegenerate">确定重试</button>
                                <button class="chat-msg-action" @click="cancelRegenerate">取消</button>
                            </div>
                        </template>
                        <span class="chat-msg-error-hint" v-if="turn.errorRetryable">上游繁忙，稍后再试即可</span>
                    </div>
                </div>

                <!-- 动作一律是图标按钮：复制 / 重新生成 / 停止。
                     文字按钮会把这一行撑得很宽，而且这几个动作的含义
                     都是通用的 —— 图标 + tooltip 就够了。

                     「重新生成」和错误块里的「重试」是同一个动作，所以
                     两者只出现一个：出过错的那一轮，重试按钮已经在错误
                     块里了，这里不再重复画一个。

                     重新生成不是能顺手就做的动作 —— 它会把读过的回复换掉。
                     所以按下去先不重跑，原地变成「确定重新生成」和「取消」
                     两个按钮，等用户明确点了确定才动手。 -->
                <div class="chat-msg-actions" v-if="turn.status !== 'running' && turn.text">
                    <button class="chat-msg-action chat-msg-action--icon"
                            :title="copied ? '已复制' : '复制'" :aria-label="copied ? '已复制' : '复制'"
                            @click="copy" v-html="copied ? icons.check : icons.copy"></button>
                    <template v-if="turn.status !== 'error'">
                        <button v-if="!confirming" class="chat-msg-action chat-msg-action--icon"
                                title="重新生成" aria-label="重新生成"
                                @click="askRegenerate" v-html="icons.refresh"></button>
                        <template v-else>
                            <div class="chat-msg-confirm">
                                <button class="chat-msg-action chat-msg-action--primary"
                                        @click="doRegenerate">确定重新生成</button>
                                <button class="chat-msg-action" @click="cancelRegenerate">取消</button>
                            </div>
                        </template>
                    </template>
                </div>
                <div class="chat-msg-actions" v-if="turn.status === 'running'">
                    <button class="chat-msg-action chat-msg-action--icon is-danger" title="停止" aria-label="停止"
                            @click="$emit('stop')" v-html="icons.stop"></button>
                </div>

                <!-- 这一轮是怎么结束的。
                     「正常完成」和「回复被截断 / 轮次超限 / 工具打转」
                     不是一回事 —— 后者要明确告诉用户「内容可能不完整」，
                     否则用户会把半截答案当成完整答案。 -->
                <div class="chat-msg-stop" v-if="stopHint">
                    <span class="chat-msg-stop-text">{{ stopHint }}</span>
                    <span class="chat-msg-usage" v-if="usageText">{{ usageText }}</span>
                </div>
            </div>
        `,
        setup(props, { emit }) {
            const panelOpen = ref(false);
            const copied = ref(false);
            // 「重新生成」待确认的状态。
            //
            // 按下图标并不直接重跑 —— 重跑会把用户读过的回复换掉，这
            // 一步不该顺手就发生。所以按钮原地变成「确定重新生成」和
            // 「取消」，等用户明确表态。
            const confirming = ref(false);

            function copy() {
                const text = props.turn.text || '';
                if (navigator.clipboard) {
                    navigator.clipboard.writeText(text).then(() => {
                        copied.value = true;
                        setTimeout(() => { copied.value = false; }, 1500);
                    });
                }
            }

            function askRegenerate() {
                confirming.value = true;
            }

            function cancelRegenerate() {
                confirming.value = false;
            }

            function doRegenerate() {
                confirming.value = false;
                emit('regenerate');
            }

            // 这一轮变成「运行中」时，确认态没有意义了 —— 新的回复已经
            // 开始跑，用户没机会再取消。
            watch(() => props.turn.status, (status) => {
                if (status === 'running') confirming.value = false;
            });

            return {
                panelOpen, copied, copy, confirming,
                askRegenerate, cancelRegenerate, doRegenerate,
                icons: ICONS,
            };
        },
        computed: {
            cardEntries() {
                return parseCardEntries(this.turn.text || '');
            },
            looksLikeJson() {
                return looksLikeCardJson(this.turn.text || '');
            },
            html() {
                return this.cardEntries ? '' : UI.renderMarkdown(this.turn.text || '');
            },
            // 这一轮里最后一个「填进输入栏」的指令。
            //
            // 一轮里可能调了好几次 fill_composer（模型改了几版提示词），
            // 只有最后一次是当前有效的 —— 前面的已经被取代了。
            composerAction() {
                const calls = this.turn.toolCalls || [];
                for (let i = calls.length - 1; i >= 0; i -= 1) {
                    const action = calls[i] && calls[i].uiAction;
                    if (action && action.type === 'composer.prefill' && action.payload) {
                        return action.payload;
                    }
                }
                return null;
            },
            // 这一轮里最后一个「交给批量画布」的指令。
            //
            // 和 composerAction 一样只认最后一个：助手先承接了参考图、
            // 又分发了一组提示词时，用户要的是后者。
            batchAction() {
                const calls = this.turn.toolCalls || [];
                for (let i = calls.length - 1; i >= 0; i -= 1) {
                    const action = calls[i] && calls[i].uiAction;
                    if (!action || !action.payload) continue;
                    if (action.type === 'batch.refs.receive'
                        || action.type === 'batch.cards.fill') {
                        return Object.assign(
                            { type: action.type }, action.payload);
                    }
                }
                return null;
            },
            // 按钮上写什么 —— 服务端可以给自定义文案（见
            // ``ToolCall.batchActionLabel``）。
            //
            // 这里自己从 ``this.turn`` 里把指令读出来 —— 不依赖
            // ``this.batchAction``，这样单独求值也对。
            batchActionLabel() {
                const calls = (this.turn && this.turn.toolCalls) || [];
                for (let i = calls.length - 1; i >= 0; i -= 1) {
                    const action = calls[i] && calls[i].uiAction;
                    if (!action || !action.payload) continue;
                    if (action.type !== 'batch.refs.receive'
                        && action.type !== 'batch.cards.fill') continue;
                    if (action.payload.buttonLabel) {
                        return action.payload.buttonLabel;
                    }
                    return action.type === 'batch.refs.receive'
                        ? '承接参考图到批量画布'
                        : '一键分发到批量画布';
                }
                return '';
            },
            // 这一轮是怎么结束的。只有「不是正常完成」时才提示 ——
            // 正常结束还挂一行「已完成」纯属噪音。
            stopHint() {
                const reason = this.turn.stopReason || '';
                if (!reason || reason === 'normal_stop') return '';
                const message = this.turn.stopMessage || '';
                return message || STOP_HINTS[reason] || '';
            },
            usageText() {
                const usage = this.turn.usage || {};
                const total = Number(usage.totalTokens || 0);
                if (!total) return '';
                const input = Number(usage.inputTokens || 0);
                const output = Number(usage.outputTokens || 0);
                return `tokens ${total}` + (input || output
                    ? `（输入 ${input} / 输出 ${output}）` : '');
            },
        },
    };

    // ---- 用户消息 ----
    //
    // The thumbnails sit ABOVE the text: the picture is what the question
    // is about, so it reads first -- the text is the caption for it. (The
    // composer's pending attachments already stack above the input, so the
    // panel keeps one reading order: picture first, then words.)
    //
    // A thumbnail is also the way back to the full-size picture, so it
    // opens a preview on click.
    //
    // The images reach this component in two different shapes:
    //
    //   - just after sending, the panel draws the message optimistically
    //     and passes ``{url, name}`` -- the URL comes straight from the
    //     upload response.
    //   - when a session is reopened, the server hands back the raw
    //     reference that was persisted with the message:
    //     ``{kind: 'upload', token}`` for a picture the user attached, or
    //     ``{kind: 'library', id}`` for one picked out of the library.
    //     Those carry NO url, so the thumbnail needs one built for it --
    //     otherwise a reloaded conversation shows broken pictures.
    const UserMessage = {
        props: {
            message: { type: Object, required: true },
            // 只有已经落库的消息才能编辑 —— 本地刚画出来的那条
            // 还没拿到 id，点了也无处可改。
            editable: { type: Boolean, default: false },
        },
        emits: ['preview-image', 'edit'],
        template: `
            <div class="chat-msg chat-msg-user" :class="{ 'is-editing': editing }">
                <div class="chat-msg-images" v-if="!editing && pictures.length">
                    <img v-for="(img, index) in pictures" :key="index"
                         :src="img.url" :alt="img.name || ''" loading="lazy"
                         title="点击放大" @click="$emit('preview-image', img)" />
                </div>

                <!-- 编辑态：原文换成输入框，正文可直接改写后重发。 -->
                <div class="chat-msg-edit" v-if="editing">
                    <textarea class="chat-msg-edit-input" ref="editInput" v-model="draft"
                              rows="3" @keydown.enter.exact.prevent="submit"
                              @keydown.esc="cancel"></textarea>
                    <div class="chat-msg-edit-actions">
                        <button class="chat-msg-action" @click="submit"
                                :disabled="!draft.trim()">重新发送</button>
                        <button class="chat-msg-action" @click="cancel">取消</button>
                    </div>
                </div>

                <div class="chat-bubble" v-if="!editing && message.text">{{ message.text }}</div>

                <!-- 用户消息下面也给动作：复制（把自己刚说的话拿走）
                     和编辑（改写后重发）。和助手消息一样用图标按钮。 -->
                <div class="chat-msg-actions" v-if="!editing && (message.text || editable)">
                    <button v-if="message.text" class="chat-msg-action chat-msg-action--icon"
                            :title="copied ? '已复制' : '复制'" :aria-label="copied ? '已复制' : '复制'"
                            @click="copy" v-html="copied ? icons.check : icons.copy"></button>
                    <button v-if="editable" class="chat-msg-action chat-msg-action--icon"
                            title="编辑" aria-label="编辑"
                            @click="startEdit" v-html="icons.edit"></button>
                </div>
            </div>
        `,
        setup(props, { emit }) {
            const editing = ref(false);
            const draft = ref('');
            const editInput = ref(null);
            const copied = ref(false);

            // 复制用户自己刚发出去的那句话。
            function copy() {
                const text = props.message.text || '';
                if (!text || !navigator.clipboard) return;
                navigator.clipboard.writeText(text).then(() => {
                    copied.value = true;
                    setTimeout(() => { copied.value = false; }, 1500);
                });
            }

            function startEdit() {
                draft.value = props.message.text || '';
                editing.value = true;
                // 光标落到末尾 —— 用户多半是在改最后一句。
                nextTick(() => {
                    const el = editInput.value;
                    if (!el) return;
                    el.focus();
                    el.setSelectionRange(el.value.length, el.value.length);
                });
            }

            function cancel() {
                editing.value = false;
                draft.value = '';
            }

            function submit() {
                const text = draft.value.trim();
                if (!text) return;
                editing.value = false;
                emit('edit', text);
            }

            return { editing, draft, editInput, copied, copy, startEdit, cancel, submit, icons: ICONS };
        },
        computed: {
            pictures() {
                const list = this.message.images || [];
                return list.map((img) => normalizePicture(img)).filter(Boolean);
            },
        },
    };

    /**
     * Turn one stored image reference into something the panel can draw.
     *
     * Returns ``null`` for a reference that has no way of being shown, so
     * the row is skipped instead of rendering a broken image.
     */
    function normalizePicture(img) {
        if (!img) return null;

        // Already a full picture (the optimistic local render).
        if (img.url) {
            return { url: img.url, name: img.name || '', fileId: img.id || null };
        }

        // An uploaded attachment: the server serves it back by token.
        if (img.kind === 'upload' && img.token) {
            return {
                url: '/api/chat/image/' + encodeURIComponent(img.token),
                name: img.name || '',
                fileId: null,
            };
        }

        // A picture picked out of the library: the thumbnail endpoint is
        // the same one the gallery itself uses.
        if (img.kind === 'library' && img.id) {
            return {
                url: '/api/thumb/' + Number(img.id),
                name: img.name || '',
                fileId: Number(img.id),
            };
        }

        // A bare id (an older row that stored only the library id).
        if (img.id) {
            return {
                url: '/api/thumb/' + Number(img.id),
                name: img.name || '',
                fileId: Number(img.id),
            };
        }

        return null;
    }

    window.MagpieChatUI.ToolCall = ToolCall;
    window.MagpieChatUI.ActivityRow = ActivityRow;
    window.MagpieChatUI.ActivityPanel = ActivityPanel;
    window.MagpieChatUI.AssistantMessage = AssistantMessage;
    window.MagpieChatUI.UserMessage = UserMessage;
})();
