/* 对话面板的 Vue3 应用入口。
 *
 * 挂在 ``#chat-app`` 上。它接管原来 ``gallery-chat.js`` 里的：
 * - 消息列表与渲染
 * - 输入框、附件、历史抽屉
 *
 * 面板骨架（浮卡外壳、开关按钮）仍然由 ``gallery-chat.js`` 管着 ——
 * 那一层要跟图库的选中态、画布联动，拆开反而更乱。
 *
 * 数据流：
 *   用户发消息 -> POST /messages（立刻返回 turnId）
 *              -> SSE /stream 推事件 -> chat-stream.js 归约
 *              -> Vue 响应式更新
 */
(function () {
    'use strict';

    if (!window.Vue) return;

    const { createApp, ref, reactive, computed, watch, nextTick, onMounted, onUnmounted } = window.Vue;
    const UI = window.MagpieChatUI || {};

    function api(path, options) {
        return fetch(path, options).then(async (response) => {
            let payload = null;
            try {
                payload = await response.json();
            } catch (err) {
                payload = null;
            }
            if (!response.ok) {
                const detail = (payload && (payload.error || payload.detail))
                    || ('request failed (' + response.status + ')');
                throw new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
            }
            return payload;
        });
    }

    function newSubmissionId() {
        // 幂等提交号。同一份提交重复到达时后端会挡住。
        return 'sub_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 10);
    }

    // 工具条目的展示字段。实时事件与历史回放给的数据形状不完全一样
    // （历史里带 display 嵌套对象，实时事件把 display 摊平在顶层），
    // 统一在这里归一化。
    function normalizeToolCall(call) {
        const display = call.display || {};
        return {
            id: call.id || '',
            name: call.name || '',
            displayName: call.displayName || display.title || call.name || '',
            status: call.status || 'success',
            inputSummary: call.inputSummary || '',
            outputSummary: call.outputSummary || display.summary || '',
            assets: call.assets || [],
            durationMs: call.durationMs || 0,
            error: call.error || (display.error && display.error.message) || '',
            // 「填入输入栏」这类 UI 指令。历史回放与实时事件都带它 ——
            // 实时事件把它摊平在顶层，落库的轨迹把它放在 uiAction 里。
            uiAction: call.uiAction || null,
            // 结构化的参数。批量生图的**卡片状态**就装在这儿 ——
            // 它不是一条真的工具调用（模型从没调过它），只是借用
            // 这个位置放结构化的附加信息。
            arguments: call.arguments || null,
        };
    }

    /**
     * 从一条落库的卡片消息还原出卡片状态。
     *
     * 卡片的结构化状态装在一条伪工具调用的 ``arguments`` 里（服务端
     * 把它写进 ``tool_calls_json``）。找不到就返回一个空的卡片 ——
     * 宁可显示一张空卡，也不要让整条时间线炸掉。
     */
    function batchCardFromMessage(message) {
        const trace = (message && message.toolCalls) || [];
        let state = null;
        for (const call of trace) {
            if (call && call.name === 'batch.card') {
                state = call.arguments || call.inputSummary || null;
                if (typeof state === 'string') {
                    try { state = JSON.parse(state); } catch (err) { state = null; }
                }
                break;
            }
        }
        state = state || {};
        return {
            localId: String((message && message.id) || ''),
            serverId: (message && message.id) || null,
            url: state.url || '',
            mode: state.mode || 'main',
            status: state.status || 'idle',
            error: state.error || '',
            total: Number(state.total || 0),
            processed: Number(state.processed || 0),
            images: Array.isArray(state.images) ? state.images : [],
            busy: false,
            sending: false,
            // 暂存区的图没有图库 id —— 存不进 ``images``。靠 jobId 找
            // 回来：卡片重新显示时再去问作业要一次暂存清单。
            jobId: state.jobId || null,
            staged: !!state.staged,
            committing: false,
        };
    }

    // 服务器与前端用两套词描述同一件事的状态，这里做一次翻译。
    //
    // 服务器：completed / failed / generating
    //         （外加 length / max_rounds / loop_detected / handoff
    //           这些「结束但不算失败」的状态）
    // 前端：  done / error / running
    //
    // 不翻译的话，服务器那条「failed」会被前端的模板当成正常完成 ——
    // 失败的回答既不显示错误文案，也不显示工具轨迹。
    function normalizeTurnStatus(status) {
        if (status === 'generating') return 'running';
        if (status === 'failed') return 'error';
        if (status === 'completed') return 'done';
        // 「结束但不是完成」的那几种：length（输出被截断）、
        // max_rounds（工具轮次超限）、loop_detected（工具打转）、
        // handoff（交回控制权）。它们不是错误，正文是好的 ——
        // 映射成 done，让界面正常显示内容，终止原因由 stopHint
        // 单独提示。
        if (status === 'length' || status === 'max_rounds'
            || status === 'loop_detected' || status === 'handoff') {
            return 'done';
        }
        return status || 'done';
    }

    // 已经结束的两种工具状态。它们不会退回 running。
    const FINAL_TOOL_STATUS = { success: 1, error: 1 };

    /**
     * 合并两份工具轨迹（历史的 + 实时的）。
     *
     * 事件总线的环形缓冲是有上限的（见 ``events.py`` 的 ``history_size``），
     * 一段长回答的文本增量就能把这一轮自己的工具事件挤出去。于是：
     *
     *   - 实时的那份：工具列表可能是**空的**（事件被挤掉了）
     *   - 历史的那份：工具轨迹是**完整的**（它来自数据库）
     *
     * 按 id 合并，两边都不丢：被挤掉的事件仍然出现在时间线里，正在
     * 运行的工具也保住实时的状态。
     */
    function mergeToolCalls(persisted, live) {
        const byKey = new Map();
        const order = [];

        const put = (key, call) => {
            if (!byKey.has(key)) order.push(key);
            byKey.set(key, call);
        };

        (persisted || []).forEach((call, index) => {
            if (!call) return;
            put(call.id || ('p' + index), Object.assign({}, call));
        });

        (live || []).forEach((call, index) => {
            if (!call) return;
            const key = call.id || ('l' + index);
            const base = byKey.get(key);
            if (!base) {
                put(key, Object.assign({}, call));
                return;
            }
            const merged = Object.assign({}, base, call);
            // 实时事件里没有的字段（空串 / undefined）不能把历史那份抹掉。
            Object.keys(base).forEach((field) => {
                const value = call[field];
                if (value === '' || value === null || value === undefined) {
                    merged[field] = base[field];
                }
            });
            // 状态只往前走：已经跑完的工具不会因为实时事件被挤掉就退回
            // running。
            if (base.status && FINAL_TOOL_STATUS[base.status]
                && merged.status === 'running') {
                merged.status = base.status;
            }
            if (!merged.durationMs) merged.durationMs = base.durationMs || 0;
            merged.assets = mergeAssets(base.assets, call.assets);
            put(key, merged);
        });

        return order.map((key) => byKey.get(key));
    }

    /** 合并成果文件清单：按 fileId 去重，实时的那份排在前面。 */
    function mergeAssets(persisted, live) {
        const result = [];
        const seen = new Set();
        (live || []).concat(persisted || []).forEach((asset) => {
            if (!asset) return;
            const key = asset.fileId || asset.url || JSON.stringify(asset);
            if (seen.has(key)) return;
            seen.add(key);
            result.push(asset);
        });
        return result;
    }

    /**
     * 把实时的这一轮与历史里的这一轮合成一份。
     *
     * 两个来源各缺一半：
     *
     *   - 实时的：只有事件总线**还留着**的那些事件。缓冲满了之后，
     *     这一轮的工具事件就没了 —— 工具列表是空的。
     *   - 历史的：来自数据库，工具轨迹完整；但它是在这一轮**结束前**
     *     写的，答案的尾巴可能还没有。
     *
     * 所以实时有值的地方用实时，实时没值的地方用历史。
     */
    function mergeTurn(live, persisted) {
        if (!live) return persisted || null;
        if (!persisted) return live;
        const merged = Object.assign({}, persisted, live);
        merged.toolCalls = mergeToolCalls(persisted.toolCalls, live.toolCalls);
        merged.assets = mergeAssets(persisted.assets, live.assets);
        if (!live.text) merged.text = persisted.text || '';
        if (!live.reasoning) merged.reasoning = persisted.reasoning || '';
        if (!live.error && persisted.error) merged.error = persisted.error;
        // 服务器已经落库的这一轮就是「结束了」的真相。实时的这一轮还停在
        // running，只说明它的 agent.end 事件被缓冲挤掉了 —— 别让这一轮
        // 永远显示「生成中」。
        if ((persisted.status === 'done' || persisted.status === 'error')
            && merged.status === 'running') {
            merged.status = persisted.status;
        }
        return merged;
    }

    const App = {
        components: {
            AssistantMessage: UI.AssistantMessage,
            UserMessage: UI.UserMessage,
            Composer: UI.Composer,
            HistoryDrawer: UI.HistoryDrawer,
            EmptyState: UI.EmptyState,
            BatchCard: UI.BatchCard,
        },
        setup() {
            const sessionId = ref('');
            const title = ref('新对话');
            const model = ref('');
            const modelName = ref('');
            const scope = ref('current');
            const sending = ref(false);
            const sessions = ref([]);
            // The history menu only lists conversations that actually
            // happened. A session with **no messages** is a leftover: the
            // user pressed 「新建」and then thought of something else (or
            // left the page). Showing it as 「新对话 / 0 条消息」 is pure
            // noise -- the empty conversation must disappear.
            //
            // A session that the user **renamed** while it was still empty
            // is kept -- the name is intent, not noise.
            const historySessions = computed(() => sessions.value.filter(
                (item) => (item.messageCount || 0) > 0
                    || (item.title || '').trim().length > 0));
            // 会话刚刚被建出来、还没进过列表的时候，本地就知道它是空的。
            //
            // 没有这个集合的话，「连点两下新建」会建出两个空会话 ——
            // 第二次点击时服务端列表还没回来，查不到第一个会话，自然就
            // 判定「当前不是空会话」，于是又建了一个。
            const knownEmptySessions = new Set();
            // 「用户还在这个会话里吗」的版本号。
            //
            // 卡片落库是**异步**的：点「提取亚马逊图片」之后 POST 还在
            // 飞，用户可能在这期间就点了「新建对话」。等 POST 回来时，
            // 当前会话早就换了 —— 这时候要是还往时间线上写，就会把旧
            // 会话的卡片写进新会话，或者写进一个已经被清空的时间线。
            //
            // 每次换会话（``newSession``）自增一次。异步回调回来后比对
            // 一下：不一样就说明用户已经走了，这次结果作废。
            let sessionEpoch = 0;
            // 有多少张卡片正在落库（POST 在飞）。
            //
            // 落库期间，时间线上**还没有**卡片 —— 那么按「本地时间线
            // 非空」判断的话，当前会话会被误判成空会话，用户点「新建
            // 对话」就会复用它。接着卡片的落库结果回来，会被 epoch
            // 挡掉（不显示了），但服务端那条消息已经建好 —— 刷新页面
            // 它又冒出来了。
            //
            // 所以落库期间也要把这个会话算成「非空」。
            let pendingBatchCards = 0;
            const historyOpen = ref(false);
            const inputText = ref('');
            const attachments = ref([]);
            // The gallery pictures the user pinned into the composer. This
            // is a LIST, not a single slot: 「引用到对话」can be used on
            // as many pictures as the user likes, and they all travel with
            // the next message (the backend already takes an array of
            // images -- see ``routes.py:_resolve_images``).
            const references = ref([]);
            // The skills the user pinned for this turn. Their SKILL.md is
            // injected into the system prompt, so the model does not have
            // to go looking for it.
            const skills = ref([]);
            const selectedSkills = ref([]);
            // The conversation is ONE alternating timeline -- a user message,
            // then the assistant's answer, then the next user message, and so
            // on. Rendering the two roles from two separate arrays (all user
            // messages first, then all assistant turns) is what made the
            // panel look like a wall of questions with the answers dumped
            // underneath. The timeline below is built in conversation order.
            const timeline = ref([]);
            const error = ref('');
            const listEl = ref(null);
            const stream = ref(null);
            const pinnedToBottom = ref(true);

            // ---- 工作区模式（普通图库 / 批量画布）----
            //
            // 「参考图池 ⇄ 助手」这种自动同步**只在批量画布模式下**成立。
            // 普通模式下用户随手钉几张图跟画布毫无关系，硬同步只会把
            // 用户的图搅乱 —— 所以模式是自动同步的总开关。
            const workspaceMode = ref('gallery');
            // 助手侧「自己绑的」那些引用 id —— 池子变了要拿它们跟
            // 当前会话的引用对齐，但**不能**动用户手动钉的图。
            const batchBoundIds = new Set();
            // 池子里**哪一张是基准主图**（图1）。
            //
            // 主图在池子里的地位跟其它参考图不一样 —— 它是「图1」，
            // 提示词里的 [图1] 指的是它。用户得一眼看出输入栏那颗
            // 缩略图哪张是主图，所以这个 id 单独记着，交给输入栏
            // 渲染成一个「图1」角标。
            const batchMainImageId = ref(null);
            // 池子变了就自增 —— 池子不在 Vue 的响应式系统里，
            // 上下文条要靠这个计数器才知道该重算。
            const batchPoolTick = ref(0);

            function isBatchMode() {
                const ctx = window.MagpieGalleryContext;
                // 以全局工作区模式为准，避免视图被别处切换后
                // Vue 内部的 workspaceMode 仍停在旧值。
                if (ctx && typeof ctx.getWorkspaceMode === 'function') {
                    const mode = ctx.getWorkspaceMode();
                    if (mode !== 'batch') return false;
                }
                return workspaceMode.value === 'batch';
            }

            /**
             * 切换「批量画布模式」。
             *
             * 它同时切**左侧视图**和**模式** —— 只切一个的话，两端
             * 会对不上：左边是画布，右边还是普通模式，自动同步不生效。
             */
            function toggleBatchMode() {
                const ctx = window.MagpieGalleryContext;
                if (!ctx) return;
                const on = ctx.getWorkspaceMode() === 'batch';
                if (on) {
                    ctx.setWorkspaceMode('gallery');
                    if (typeof window.setGalleryView === 'function') {
                        window.setGalleryView('grid');
                    }
                } else {
                    ctx.setWorkspaceMode('batch');
                    if (typeof window.setGalleryView === 'function') {
                        window.setGalleryView('batch');
                    }
                    if (typeof window.openChatPanel === 'function') {
                        window.openChatPanel();
                    }
                }
                workspaceMode.value = ctx.getWorkspaceMode();
                // 切进批量模式 —— 立刻把池子拉过来对齐一次。
                //
                // 只靠「池子变了就广播」是不够的：用户先切进批量模式、
                // 之后池子才变，那条广播能覆盖；但用户先进来、池子早就
                // 有图了（刷新页面回来就是这种），广播在订阅之前就发过
                // 了 —— 助手得自己来拉一次。
                if (workspaceMode.value === 'batch') {
                    pullBatchPool();
                    pullBatchChatSession();
                }
            }

            /**
             * 主动拉一次当前池子并对齐引用。
             *
             * 「广播」是画布 → 助手；但助手也得能**主动拉** —— 面板
             * 打开时池子早就存好了，广播已经发过了，助手只能自己来拿。
             */
            function pullBatchPool() {
                const canvas = window.MagpieBatchCanvas;
                if (!canvas || !canvas.state) return;
                batchPoolTick.value += 1;
                // 画布**还没加载完**（还没拿到 canvasId）—— 这时候池子
                // 是空的，等它拉回来自己会广播，不在这儿凑合。
                if (!canvas.state.canvasId) return;
                syncBatchPoolToSession(canvas.state.pool || {});
            }

            /**
             * 把池子里的图对齐到当前会话的引用。
             *
             * 只动**助手自己绑的**那些 id —— 用户手动钉的图不受影响。
             * 这就是「双向」里「画布 → 助手」的那半条。
             *
             * 基准主图**排第一位**。提示词里的「[图1]」指的是主图，
             * 而发给模型的图片是按引用的顺序排的 —— 主图不排第一，
             * 「[图1]」就对不上号，助手照着写出来的提示词也就废了。
             */
            // 池子同步串行化 + 最新令牌：连续广播只让最后一次
            // 生效，旧请求迟到不得把已移除的引用重新钉回去。
            let syncBatchChain = Promise.resolve();
            let syncBatchSeq = 0;
            async function syncBatchPoolToSession(pool) {
                if (!isBatchMode()) return;
                const seq = ++syncBatchSeq;
                const data = pool || {};
                syncBatchChain = syncBatchChain.then(async () => {
                    if (seq !== syncBatchSeq || !isBatchMode()) return;
                    const mainId = data.mainImageId
                        ? Number(data.mainImageId) : null;
                    const mainValid = mainId != null && Number.isFinite(mainId);

                    // 记住池子里的主图 —— 输入栏的引用胶囊靠它显示
                    // 「图1」角标，让用户一眼认出哪张是基准主图。
                    batchMainImageId.value = mainValid ? mainId : null;

                    const wanted = [];
                    if (mainValid) wanted.push(mainId);
                    (data.refs || [])
                        .filter((ref) => ref && ref.selected !== false)
                        .forEach((ref) => {
                            const id = Number(ref.id);
                            if (!Number.isFinite(id)) return;
                            // 主图可能也在池子里 —— 不重复钉。
                            if (mainValid && id === mainId) return;
                            wanted.push(id);
                        });

                    const next = new Set(wanted);
                    const toAdd = Array.from(next).filter(
                        (id) => !batchBoundIds.has(id));
                    const toDrop = Array.from(batchBoundIds).filter(
                        (id) => !next.has(id));

                    for (const id of toDrop) {
                        if (seq !== syncBatchSeq || !isBatchMode()) return;
                        batchBoundIds.delete(id);
                        await __removeReference(id).catch(() => {});
                    }
                    for (const id of toAdd) {
                        if (seq !== syncBatchSeq || !isBatchMode()) return;
                        batchBoundIds.add(id);
                        await __setReference({
                            id: id,
                            title: '参考图 #' + id,
                            url: '/api/thumb/' + id,
                            // 主图钉到第一位 —— 「[图1]」就是它。
                            position: (mainValid && id === mainId) ? 0 : null,
                        }).catch(() => { batchBoundIds.delete(id); });
                    }

                    // 主图可能**本来就钉着**（这次池子没变，只是换了主图）。
                    // 上面那圈只处理「新增」和「移除」，主图换人时得单独
                    // 把它挪到第一位 —— 否则顺序对不上「[图N]」。
                    if (mainValid && batchBoundIds.has(mainId)) {
                        await __setReference({
                            id: mainId,
                            title: '基准主图 #' + mainId,
                            url: '/api/thumb/' + mainId,
                            position: 0,
                        }).catch(() => {});
                    }
                });
                return syncBatchChain;
            }

            /**
             * 助手侧移除了一张绑定图 → 反向写回池子。
             *
             * 「双向」里「助手 → 画布」的那半条。
             */
            function removeBatchBinding(imageId) {
                if (!isBatchMode()) return;
                const id = Number(imageId);
                if (!Number.isFinite(id)) return;
                batchBoundIds.delete(id);
                const canvas = window.MagpieBatchCanvas;
                if (!canvas || !canvas.state) return;
                const pool = canvas.state.pool || { mainImageId: null, refs: [] };
                const wasMain = Number(pool.mainImageId) === id;
                const refs = (pool.refs || []).filter(
                    (ref) => Number(ref.id) !== id);
                const next = {
                    // 移除主图时把第一张剩余参考图顺延成新的主图，
                    // 否则 [图2] 会失去主图锚点、后续编号错位。
                    mainImageId: wasMain
                        ? (refs.length ? Number(refs[0].id) || null : null)
                        : pool.mainImageId,
                    refs: wasMain && refs.length ? refs.slice(1) : refs,
                };
                canvas.state.pool = next;
                if (typeof canvas.savePool === 'function') canvas.savePool();
                if (typeof canvas.render === 'function') canvas.render();
            }

            function clearReferences() {
                if (isBatchMode()) {
                    batchBoundIds.clear();
                    batchMainImageId.value = null;
                    const canvas = window.MagpieBatchCanvas;
                    if (canvas && canvas.state && canvas.state.pool) {
                        canvas.state.pool = { mainImageId: null, refs: [] };
                        if (typeof canvas.savePool === 'function') canvas.savePool();
                        if (typeof canvas.render === 'function') canvas.render();
                    }
                }
                __clearReferences();
            }

            // ---- 欢迎界面（空对话时的内容）----
            //
            // 面板以前打开就是一片空白 —— 头部写着「图库助手」，中间什么
            // 都没有，新对话也是空的。这几个 ref 撑起欢迎界面：
            //
            //   scopeCount    —— 当前检索范围里有多少张图
            //   scopeCovers   —— 当前项目的封面缩略图
            //   scopeName     —— 当前项目的名字
            //   scopeFolderId —— 当前项目的 id（发消息时要带给后端）
            const scopeCount = ref(0);
            const scopeCovers = ref([]);
            const scopeName = ref('');
            // The open project's id — needed to count the pictures of that
            // project (and to send the scope along with a message).
            const scopeFolderId = ref(null);
            // The scope line of the welcome screen: 「当前项目」 when the
            // assistant is searching the open project, 「全局主图库」 when
            // it is searching everything (or when no project is open).
            const scopeLabel = computed(() => {
                if (scope.value === 'current' && scopeName.value) return scopeName.value;
                return '全局主图库';
            });
            // True when a project is open — that is when the welcome screen
            // can show the project's cover pictures.
            const hasProject = computed(() => !!scopeName.value);

            // ---- 流式事件流 ----
            function ensureStream() {
                if (stream.value) return stream.value;
                stream.value = window.MagpieChatStream.createChatStream({
                    onUpdate: () => {
                        // The stream keeps plain objects in a Map -- mutating
                        // them does not trigger Vue's reactivity, so the
                        // snapshot has to be a *fresh* set of objects.
                        // Reusing the same references would leave the
                        // rendered text frozen at the first frame.
                        syncTimelineFromStream();
                        maybeBackfillRemoteUserTurns();
                        pickUpFinishedTurns();
                        nextTick(scrollToBottom);
                    },
                    // seq 跳号：服务端环形缓冲把中间的事件挤掉了。
                    // 增量补不齐就全量拉一次 —— 宁可多一次请求，也不要
                    // 让界面停在半截状态。
                    onGap: () => {
                        reloadTimeline();
                    },
                    // The task notifier wants to know when a turn of the
                    // conversation finished (or failed) so it can pop a
                    // bubble next to the assistant's icon in the toolbar.
                    onTurnFinished: (turn) => {
                        if (window.MagpieTaskNotifier
                            && typeof window.MagpieTaskNotifier.notifyTurn === 'function') {
                            window.MagpieTaskNotifier.notifyTurn(turn);
                        }
                    },
                });
                // Expose it so the shell (and devtools) can inspect the
                // live event state.
                if (window.MagpieChatBridge) window.MagpieChatBridge._stream = stream.value;
                return stream.value;
            }

            // A turn that just finished. Its complete tool trace only exists
            // in the database -- the event bus may have dropped the tool
            // events of a long answer -- so the finished turn is re-read from
            // the server once.
            const finishedTurns = new Set();
            let pickingUp = false;
            // 流里出现、但时间线里没有对应问题气泡的回答轮次(画布文本
            // 生成同一会话发来的)。交给 maybeBackfillRemoteUserTurns
            // 补拉历史把问题补齐。
            const remoteOrphanTurnIds = new Set();
            let remoteBackfillInFlight = false;
            let remoteBackfillRequested = false;
            // 增量 patch 的签名缓存：流式同步时没变的轮次直接复用时间线
            // 条目对象，不整表重建（对齐 99AI streamSession 的 patch 思路）。
            const streamTurnSigs = new Map();
            function streamTurnSig(turn, entry) {
                return [turn.turnId, turn.status, (turn.text || '').length,
                    (turn.reasoning || '').length, turn.error || '',
                    (turn.toolCalls || []).length,
                    entry ? (entry.turn.toolCalls || []).length : -1,
                    entry ? entry.turn.status : ''].join('|');
            }

            /**
             * 把刚跑完的那一轮从服务器重新读一遍。
             *
             * 事件总线的环形缓冲装不下整轮对话 —— 一段长回答的文本增量就能
             * 把这一轮自己的工具事件挤出去。实时的工具列表因此可能是空的，
             * 而数据库里那份是完整的。这一轮跑完之后补读一次，时间线上的
             * 「N 次工具调用」和工具明细就回来了。
             *
             * 服务端在落库后会发 ``turn.persisted``（带着权威的轨迹），
             * 那条事件到得比这个补读更早 —— 补读只是兜底（比如那条事件
             * 自己也被缓冲挤掉了）。
             */
            async function pickUpFinishedTurns() {
                if (pickingUp) return;
                const turns = stream.value ? Array.from(stream.value.state.turns.values()) : [];
                const fresh = turns.filter(
                    (t) => (t.status === 'done' || t.status === 'error')
                        && !t.persisted
                        && !finishedTurns.has(t.turnId));
                if (!fresh.length) return;
                fresh.forEach((t) => finishedTurns.add(t.turnId));
                pickingUp = true;
                try {
                    await refreshTurnsFromServer(fresh.map((t) => t.turnId));
                } catch (err) { /* keep what we have */ }
                finally {
                    pickingUp = false;
                }
                // The wizard writes the skill to disk **during** the turn --
                // the tool call happens before the turn finishes. So the
                // refresh has to happen once the turn is over, not when
                // the message is sent. Otherwise the skill list would be
                // reloaded before the skill exists.
                if (isWizardSession()) {
                    loadSkills();
                }
            }

            /**
             * 把轨迹里的「提示词卡片」指令交给提示词库。
             *
             * 助手在服务端建的卡片，浏览器这份缓存原本不知道 ——
             * 交给 store 之后，工作区「提示词」面板随即多出那张卡。
             */
            function applyPromptActions(toolCalls) {
                const store = window.MagpiePromptStore;
                if (!store || typeof store.applyAction !== 'function') return;
                (toolCalls || []).forEach((call) => {
                    const action = call && call.uiAction;
                    if (!action || action.type !== 'prompts.upsert') return;
                    try {
                        store.applyAction(action);
                    } catch (err) {
                        console.error('[magpie] 提示词卡片并入失败', err);
                    }
                });
            }

            /**
             * 把轨迹里的「批量画布」指令交给批量画布。
             *
             * 助手在服务端没法碰 DOM —— 它把要做的事作为 ui_action 交过来，
             * 面板把它转成按钮，用户点一下才真的落到画布上。
             */
            // 已经灌进画布的批量指令。同一轮里的同一条指令
            // 只能执行一次 —— ``batch.cards.fill`` 是整批替换，
            // 重复执行会把用户手改过的卡片冲掉。
            const appliedBatchActions = new Set();

            function applyBatchActions(toolCalls) {
                const canvas = window.MagpieBatchCanvas;
                if (!canvas) return;
                // 普通图库模式下绝不在背后改动批量画布（尤其
                // batch.cards.fill 会整批替换卡片）；等用户切进画布
                // 再执行，一次性回放键也只在真正执行时才记下。
                if (!isBatchMode()) return;
                (toolCalls || []).forEach((call) => {
                    const action = call && call.uiAction;
                    if (!action || !action.payload) return;
                    const key = (call.id || '') + '|' + action.type + '|' +
                        (action.payload.cards
                            ? action.payload.cards.length
                            : (action.payload.images || []).length);
                    if (appliedBatchActions.has(key)) return;
                    appliedBatchActions.add(key);
                    try {
                        if (action.type === 'batch.refs.receive') {
                            canvas.receiveRefs(action.payload.images || []);
                            showChatToast('已承接 '
                                + ((action.payload.images || []).length)
                                + ' 张参考图到批量画布');
                        } else if (action.type === 'batch.cards.fill') {
                            canvas.fillCards(action.payload);
                            showChatToast('已分发 '
                                + ((action.payload.cards || []).length)
                                + ' 组提示词到批量画布');
                        }
                    } catch (err) {
                        console.error('[magpie] 批量画布分发失败', err);
                    }
                });
            }

            /**
             * 提取完了 —— 把图送进批量画布的参考图池。
             *
             * 提取是从**图库助手**发起的，但图的归宿是批量画布：
             * 画布那边按「图1 = 基准主图，图2..图N = 池子」编号，
             * 提示词里的「[图N]」靠这个对应上。
             */
            function handleBatchExtracted(job) {
                const images = (job && job.images) || [];
                if (!images.length) return;
                // 这里**只**提示 —— 送进画布由 ``switchToBatchCanvas``
                // 负责（它顺带把左侧切到画布视图）。两处都调
                // ``receiveRefs`` 的话，图会被送两遍。
                showChatToast('已入库 ' + images.length + ' 张图，'
                    + '并送进批量画布');
            }

            // ---- 批量生图卡片 ----
            //
            // 卡片是搭在时间线上的一条气泡：贴 listing 链接 → 选方式
            // → 提取 → 看进度 → 看结果。
            //
            // 它的状态放在**卡片自己的 entry 上**（``entry.card``），不放
            // 一个单独的数组里 —— 因为卡片要留在时间线的**位置**上，
            // 跟旁边的问答混在一起。放��单独的数组，就得另外维护排序，
            // 迟早跟时间线对不上。
            //
            // 卡片的 ``id`` 有两个：``localId``（浏览器里的临时 id，落库
            // 之前用）和 ``serverId``（落库之后的消息 id）。落库前的
            // 卡片也照样能用 —— 万一落库失败，用户至少还能看见自己
            // 建了什么。

            /** 在时间线末尾插一张新卡片。 */
            async function openBatchCard() {
                const localId = 'batch_' + Date.now() + '_'
                    + Math.random().toString(36).slice(2, 8);
                const card = {
                    localId: localId,
                    serverId: null,
                    url: '',
                    mode: 'main',
                    status: 'idle',
                    error: '',
                    total: 0,
                    processed: 0,
                    images: [],
                    busy: false,
                    sending: false,
                    // 提取作业的 id —— 暂存区的增删查都要用它。
                    jobId: null,
                    // 图还在暂存区（没入库），等用户确认。
                    staged: false,
                    // 正在入库。
                    committing: false,
                    // 入池之后自动折叠成一行。
                    collapsed: false,
                };
                // 记住发起时的会话与版本号。
                //
                // 下面那次 POST 是异步的 —— 用户完全可能在它飞的时候
                // 就点了「新建对话」。等它回来，「当前会话」已经不是
                // 发起时那个了，这时候往时间线上插卡片就是插到别人
                // 的对话里去 —— 用户会看到一张自己从没建过的卡片，
                // 而且「新建对话」再也退不出欢迎界面。
                const epoch = sessionEpoch;
                const session = sessionId.value;

                // 先落库，拿到 ``cardId`` 再插卡片。
                //
                // 反过来（先插卡片再落库）会出一个真 bug：插卡片的
                // 那一刻时间线还不算「非空」，用户紧接着点「新建对话」，
                // 程序判断当前会话是空的 → 直接复用它 → 用户被卡在
                // 这张卡片上，退不回欢迎界面，只能刷新页面。
                //
                // 先落库的话，落库那一刻会话就有内容了（``batchCount``
                // 变成 1），「新建对话」一定会换一个新的会话。
                let serverId = null;
                pendingBatchCards += 1;
                try {
                    const payload = await api(
                        '/api/chat/sessions/' + encodeURIComponent(session)
                        + '/batch-cards',
                        {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ card: cardPayload(card) }),
                        });
                    if (payload && payload.cardId) serverId = payload.cardId;
                } catch (err) {
                    // 落库失败不影响使用 —— 只是刷新后这张卡会没了。
                    console.warn('[magpie] 批量生图卡片落库失败', err);
                } finally {
                    pendingBatchCards -= 1;
                }

                // 用户已经换会话了 —— 这次结果作废。
                //
                // 卡片已经落进旧会话（服务端那边是好的），只是**不往
                // 当前时间线上插**了。用户在新会话里不该看到一张自己
                // 早就退掉的卡片。
                if (epoch !== sessionEpoch || session !== sessionId.value) {
                    return;
                }

                card.serverId = serverId;
                timeline.value = timeline.value.concat([
                    { kind: 'batch', card: card },
                ]);
                nextTick(scrollToBottom);
                await loadSessions();
            }

            /** 按临时 id 找到时间线里那张卡。 */
            function findBatchEntry(localId) {
                return timeline.value.find(
                    (entry) => entry.kind === 'batch' && entry.card.localId === localId);
            }

            /**
             * 用户点卡片上的「✕」—— 把这张卡从时间线上收掉。
             *
             * 两件事：前端把这条 entry 摘掉，服务端把那条消息删掉。
             *
             * 为什么两边都要做：前端摘掉是给用户**立刻**的反馈（卡片
             * 当场消失）。服务端那条消息如果不删，刷新页面它又回来了
             * —— 用户会觉得「我明明删掉了」。卡片消息不参与模型上下文
             * （``get_history_for_llm`` 只回放 user/assistant），所以删
             * 掉它不影响已经说过的话。
             */
            async function dismissBatchCard(localId) {
                const entry = findBatchEntry(localId);
                if (!entry) return;
                const serverId = entry.card.serverId;
                const jobId = entry.card.jobId;
                const staged = entry.card.staged;
                // 先从时间线上摘掉 —— 用户马上就能看到卡片没了。
                timeline.value = timeline.value.filter(
                    (item) => !(item.kind === 'batch' && item.card.localId === localId));
                // 卡片还带着暂存的图 —— 收掉卡片就是把那些图**丢掉**。
                //
                // 不清理的话，临时文件会一直躺在磁盘上直到作业过期
                // （30 分钟）。用户已经不要这批图了 —— 删掉。
                if (staged && jobId) {
                    try {
                        await api('/api/batch/extract/' + encodeURIComponent(jobId)
                            + '/discard', { method: 'POST' });
                    } catch (err) {
                        console.warn('[magpie] 暂存区清理失败', err);
                    }
                }
                if (!serverId) return;
                try {
                    await api(
                        '/api/chat/sessions/' + encodeURIComponent(sessionId.value)
                        + '/batch-cards/' + encodeURIComponent(serverId),
                        { method: 'DELETE' });
                    // 会话现在可能一条内容都不剩了 —— 刷新列表，让
                    // 「新建对话」按钮的行为回到正常状态。
                    await loadSessions();
                } catch (err) {
                    console.warn('[magpie] 批量生图卡片删除失败', err);
                }
            }

            /** 卡片发给服务端的形状 —— 服务端只认这些字段。 */
            function cardPayload(card) {
                return {
                    id: card.localId,
                    url: card.url,
                    mode: card.mode,
                    status: card.status,
                    error: card.error,
                    total: card.total,
                    processed: card.processed,
                    images: card.images,
                    // 暂存区要靠 jobId 找回来（暂存的图没有图库 id）。
                    jobId: card.jobId,
                    staged: card.staged,
                };
            }

            /**
             * 点「提取」。
             *
             * 提取是**慢操作**（抓页面 + 下载十几张图），所以后端把它
             * 做成后台作业：这里开一个作业拿到 jobId，然后轮询进度。
             * 进度条就靠这个轮询走。
             */
            async function runBatchExtract(localId, payload) {
                const entry = findBatchEntry(localId);
                if (!entry || entry.card.busy) return;
                const card = entry.card;

                const url = (payload && payload.url || '').trim();
                if (!url) {
                    card.error = '先把 listing 链接贴进来';
                    return;
                }
                card.url = url;
                card.mode = (payload && payload.mode) || 'main';
                card.error = '';
                card.images = [];
                card.total = 0;
                card.processed = 0;
                card.busy = true;
                card.status = 'extracting';

                let started = false;
                try {
                    const response = await fetch('/api/batch/extract', {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({
                            url: url,
                            mode: card.mode,
                            // 落到当前检索范围的项目里 —— 提取出来的图
                            // 就近归位，用户在图库里能一眼找到。
                            folderId: scopeFolderId.value,
                        }),
                    });
                    const result = await response.json().catch(() => null);
                    if (!response.ok || !result || result.ok === false) {
                        card.error = (result && (result.error || result.detail))
                            || '提取失败';
                        card.status = 'error';
                        card.busy = false;
                        return;
                    }
                    const jobId = result.jobId;
                    if (!jobId) {
                        card.error = '提取没有启动';
                        card.status = 'error';
                        card.busy = false;
                        return;
                    }
                    started = true;
                    pollBatchExtract(localId, jobId);
                } catch (err) {
                    card.error = (err && err.message) || '提取失败';
                    card.status = 'error';
                    card.busy = false;
                } finally {
                    // 作业开起来了就**别**把 busy 撤掉 —— 进度条还要走
                    // 到作业跑完。撤早了用户会看到「提取中…」闪一下就没了，
                    // 而作业其实还在后台跑。
                    if (!started) card.busy = false;
                }
            }

            /** 轮询提取作业的进度。 */
            function pollBatchExtract(localId, jobId) {
                const tick = async () => {
                    const entry = findBatchEntry(localId);
                    // 卡片不见了（用户切了会话）—— 别再轮询了。
                    if (!entry) return;
                    const card = entry.card;
                    try {
                        const response = await fetch('/api/batch/extract/'
                            + encodeURIComponent(jobId));
                        const result = await response.json().catch(() => null);
                        if (!response.ok || !result || !result.job) {
                            card.error = '提取作业不见了';
                            card.status = 'error';
                            card.busy = false;
                            return;
                        }
                        const job = result.job;
                        card.processed = job.processed || 0;
                        card.total = job.total || 0;
                        if (job.status === 'error') {
                            card.error = job.error || '提取失败';
                            card.status = 'error';
                            card.busy = false;
                            await saveBatchCard(card);
                            return;
                        }
                        if (job.status === 'done') {
                            // 提取完的图先落在**暂存区** —— 还没入库。
                            //
                            // 用户得能看着它们挑，把不要的剔掉，确认了才
                            // 入库。入库之前它们没有图库 id，所以卡片里
                            // 显示的是预览地址，不是 ``/api/thumb/{id}``。
                            card.images = job.images || [];
                            card.busy = false;
                            card.staged = job.staged === true;
                            card.jobId = jobId;
                            card.status = card.images.length
                                ? (card.staged ? 'staged' : 'done')
                                : 'error';
                            if (!card.images.length) {
                                card.error = '没有提取到图片';
                            }
                            await saveBatchCard(card);
                            // 注意：**不**在这儿送进批量画布 —— 图还没
                            // 入库，没有图库 id，画布要不了。等用户确认
                            // 入库之后再送。
                            return;
                        }
                    } catch (err) {
                        card.error = (err && err.message) || '提取失败';
                        card.status = 'error';
                        card.busy = false;
                        return;
                    }
                    card._timer = setTimeout(tick, 600);
                };
                tick();
            }

            /** 把卡片的新状态写回服务端。 */
            async function saveBatchCard(card) {
                if (!card || !card.serverId) return;
                try {
                    await api(
                        '/api/chat/sessions/' + encodeURIComponent(sessionId.value)
                        + '/batch-cards/' + encodeURIComponent(card.serverId),
                        {
                            method: 'PUT',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ card: cardPayload(card) }),
                        });
                } catch (err) {
                    console.warn('[magpie] 批量生图卡片保存失败', err);
                }
            }

            /**
             * 把暂存区的图重新拉回来。
             *
             * 暂存的图**没有图库 id**（还没入库），所以卡片里存不下它们
             * —— 只有提取作业的 id 存下来了。刷新页面或者切回这个会话
             * 之后，拿着 jobId 去问作业要一次暂存清单，图就回来了。
             *
             * 拉不到就拉不到 —— 作业可能过期了（暂存区只活 30 分钟）。
             * 那时候卡片就显示成「没有待确认的图」，用户重新提取一次就行。
             */
            async function restoreStagedImages() {
                const entries = timeline.value.filter(
                    (entry) => entry.kind === 'batch'
                        && entry.card.staged && entry.card.jobId);
                for (const entry of entries) {
                    const card = entry.card;
                    try {
                        const response = await fetch('/api/batch/extract/'
                            + encodeURIComponent(card.jobId));
                        const result = await response.json().catch(() => null);
                        if (!response.ok || !result || !result.job) {
                            // 作业没了 —— 暂存区过期了。
                            card.staged = false;
                            card.images = [];
                            card.status = 'error';
                            card.error = '暂存的图已经过期了 —— 重新提取一次吧';
                            continue;
                        }
                        const job = result.job;
                        card.images = job.images || [];
                        card.total = job.total || 0;
                        card.staged = job.staged === true;
                        if (!card.images.length) {
                            card.status = 'error';
                            card.error = '没有待确认的图了';
                        }
                    } catch (err) {
                        card.staged = false;
                        card.images = [];
                    }
                }
            }

            /**
             * 用户在卡片里剔掉一张暂存的图。
             *
             * 还没入库，所以删了是**真删** —— 文件从磁盘上消失，图库里
             * 不会有残留。前端也要把这一项从列表里去掉（服务端的清单
             * 已经重排了，前端拿回来的是新的）。
             */
            async function removeStagedImage(localId, index) {
                const entry = findBatchEntry(localId);
                if (!entry) return;
                const card = entry.card;
                if (!card.jobId || !card.staged) return;
                // The **token** identifies the picture — the index only
                // says where it currently is in the list, and it moves
                // as soon as another picture is removed. Sending the
                // index meant a double click (or a stale list) deleted
                // the wrong picture.
                const token = (card.images || [])[index] && card.images[index].token;
                try {
                    const payload = await api(
                        '/api/batch/extract/' + encodeURIComponent(card.jobId)
                        + '/remove',
                        {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify(
                                token ? { token: token } : { index: index }),
                        });
                    // 服务端重排过清单 —— 用它回来的那份，序号才对得上。
                    if (payload && payload.job) {
                        card.images = payload.job.images || [];
                        card.total = payload.job.total || 0;
                    }
                    if (!card.images.length) {
                        card.status = 'error';
                        card.error = '没有待入库的图片了';
                    }
                    await saveBatchCard(card);
                } catch (err) {
                    card.error = (err && err.message) || '删除失败';
                }
            }

            /**
             * 用户点「确认入库」。
             *
             * 这时候才真的进图库 —— 图拿到图库 id，才能进批量画布的
             * 参考图池。然后**自动切到批量画布**，把图送进去。
             *
             * 自动切画布是用户明确要的：提取 → 入库 → 画布编排，
             * 这一串是一个连贯的动作，不该让用户自己再点一次导航。
             */
            async function commitStagedImages(localId) {
                const entry = findBatchEntry(localId);
                if (!entry) return;
                const card = entry.card;
                if (!card.jobId || !card.staged || card.committing) return;
                card.committing = true;
                card.error = '';
                try {
                    const payload = await api(
                        '/api/batch/extract/' + encodeURIComponent(card.jobId)
                        + '/commit',
                        {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                folderId: scopeFolderId.value,
                            }),
                        });
                    const images = (payload && payload.images) || [];
                    card.images = images;
                    card.staged = false;
                    card.committing = false;
                    card.status = images.length ? 'done' : 'error';
                    // 入池之后**自动折叠** —— 一行「✓ 已入池 N 张 · 展开查看」
                    // 就够了。长图列表留着只是占地方，用户想看再点开。
                    card.collapsed = images.length > 0;
                    if (!images.length) {
                        card.error = '没有图片入库';
                    }
                    await saveBatchCard(card);
                    if (!images.length) return;
                    // 入库了 —— 现在它们有图库 id了，送进批量画布。
                    handleBatchExtracted({ images: images });
                    // 自动切到批量画布 —— 提取 → 入库 → 画布是一条线。
                    switchToBatchCanvas(images);
                } catch (err) {
                    card.committing = false;
                    card.error = (err && err.message) || '入库失败';
                }
            }

            /**
             * 切到批量画布，并把图送进它的参考图池。
             *
             * ``setGalleryView`` 是 ``gallery.js`` 里的顶层函数 —— 那个
             * 文件不是 IIFE，所以它挂在 ``window`` 上。
             */
            function switchToBatchCanvas(images) {
                try {
                    if (typeof window.setGalleryView === 'function') {
                        window.setGalleryView('batch');
                    }
                    const ctx = window.MagpieGalleryContext;
                    if (ctx) ctx.setWorkspaceMode('batch');
                    workspaceMode.value = 'batch';
                } catch (err) {
                    console.warn('[magpie] 切到批量画布失败', err);
                    return;
                }
                const canvas = window.MagpieBatchCanvas;
                if (canvas && typeof canvas.receiveRefs === 'function') {
                    canvas.receiveRefs(images || []);
                }
            }

            /**
             * 用户点了气泡上的「一键分发」按钮。
             *
             * 这条路**立刻**生效 —— 不用等 SSE 回放，因为用户已经明确
             * 点了。回放那条路（applyBatchActions）负责的是刷新页面后
             * 补齐按钮。
             */
            function handleBatchAction(payload) {
                if (!payload) return;
                const canvas = window.MagpieBatchCanvas;
                if (!canvas) {
                    showChatToast('批量画布尚未就绪', 'error');
                    return;
                }
                // 用户从普通图库点「一键分发」：先切进画布再落卡片，
                // 保证画布可见、工作区模式一致，也不会被后面的自动同步冲掉。
                if (!isBatchMode()) {
                    switchToBatchCanvas([]);
                }
                try {
                    if (payload.type === 'batch.refs.receive') {
                        canvas.receiveRefs(payload.images || []);
                        showChatToast('已承接 '
                            + ((payload.images || []).length)
                            + ' 张参考图到批量画布');
                    } else if (payload.type === 'batch.cards.fill') {
                        canvas.fillCards(payload);
                        showChatToast('已分发 '
                            + ((payload.cards || []).length)
                            + ' 组提示词到批量画布');
                    }
                } catch (err) {
                    console.error('[magpie] 批量画布分发失败', err);
                }
            }

            /**
             * 从服务器重新拉取指定的轮次，合并进时间线。
             *
             * 只补齐工具轨迹和成果文件，不动已经流出来的正文 —— 正文以
             * 实时的那份为准（它可能比数据库里的更新）。
             */
            async function refreshTurnsFromServer(turnIds) {
                if (!turnIds || !turnIds.length || !sessionId.value) return;
                const payload = await api('/api/chat/sessions/' + encodeURIComponent(sessionId.value));
                const messages = payload.messages || [];
                rememberPersisted(messages);

                const wanted = new Set(turnIds);
                const byTurnId = new Map();
                messages.forEach((m) => {
                    if (m.role !== 'assistant') return;
                    if (!m.turnId || !wanted.has(m.turnId)) return;
                    const toolCalls = (m.toolCalls || []).map(normalizeToolCall);
                    // 补读的这一轮里可能带着「助手建了张提示词卡片」的
                    // 指令 —— 实时事件被环形缓冲挤掉时，卡片就靠这一条
                    // 进到面板里。
                    applyPromptActions(toolCalls);
                    // 同理 —— 这一轮里可能带着「承接参考图 / 分发提示词」
                    // 的指令。实时事件被环形缓冲挤掉时，画布就靠这一条
                    // 拿到素材。
                    applyBatchActions(toolCalls);
                    byTurnId.set(m.turnId, {
                        turnId: m.turnId,
                        messageId: String(m.id),
                        text: m.text || '',
                        reasoning: m.reasoning || '',
                        toolCalls: toolCalls,
                        assets: m.assets || [],
                        status: normalizeTurnStatus(m.status),
                        // 失败原因必须从服务器带过来。之前这里写死空串，
                        // 后端明明存了「上游负载已饱和」，前端却把它丢了 ——
                        // 于是失败的那一轮在界面上只剩一个「完成」。
                        error: m.error || '',
                        errorKind: m.errorKind || '',
                        errorRetryable: !!m.errorRetryable,
                        degraded: false,
                    });
                });
                if (!byTurnId.size) return;

                // 用服务器补齐后的这一轮替换时间线里对应的那一条。
                const next = timeline.value.map((entry) => {
                    if (entry.kind !== 'assistant') return entry;
                    const persisted = byTurnId.get(entry.turn.turnId);
                    if (!persisted) return entry;
                    const merged = mergeTurn(persisted, entry.turn);
                    return {
                        kind: 'assistant',
                        turn: Object.assign({}, merged, {
                            toolCalls: (merged.toolCalls || []).map(normalizeToolCall),
                        }),
                    };
                });
                timeline.value = next;
            }

            function scrollToBottom() {
                if (!pinnedToBottom.value) return;
                const el = listEl.value;
                if (el) el.scrollTop = el.scrollHeight;
            }

            // ---- 时间线（一问一答）────────────────────────────────────
            //
            // The panel shows a single alternating timeline, the way a chat
            // app does: my message, the assistant's answer, my next
            // message, ...
            //
            // The server stores both halves of a round with the SAME
            // ``turnId`` (see routes.py: the user row and the assistant
            // row are appended with one turn_id), so a turn is the natural
            // unit of the timeline: one user bubble followed by one
            // assistant bubble.
            //
            // Two sources feed it:
            //   - the persisted history loaded from the server, and
            //   - the live SSE stream -- the turn currently generating.
            //
            // Both are merged here on every update so the order can never
            // drift apart from the order the messages were actually sent.

            // The persisted messages of the open session, keyed by turnId.
            //
            // The live stream only knows about the turn it is currently
            // driving, and its view of that turn is filtered through the
            // event bus's ring buffer -- which drops the tool events of a
            // long answer. The persisted copy is the complete one, so it
            // is kept around to fill the gaps.
            const persistedTurns = new Map();

            function rememberPersisted(messages) {
                persistedTurns.clear();
                (messages || []).forEach((m) => {
                    if (m.role !== 'assistant') return;
                    const turnId = m.turnId || '';
                    if (!turnId) return;
                    persistedTurns.set(turnId, {
                        turnId: turnId,
                        messageId: String(m.id),
                        text: m.text || '',
                        reasoning: m.reasoning || '',
                        toolCalls: (m.toolCalls || []).map(normalizeToolCall),
                        assets: m.assets || [],
                        status: normalizeTurnStatus(m.status),
                        // 失败原因跟着消息一起存着 —— 刷新页面后错误提示
                        // 依然在（写死空串会让失败轮次刷新后变成「完成」）。
                        error: m.error || '',
                        errorKind: m.errorKind || '',
                        errorRetryable: !!m.errorRetryable,
                        degraded: false,
                    });
                });
            }

            function persistedTurnFor(turnId) {
                if (!turnId) return null;
                return persistedTurns.get(turnId) || null;
            }

            // Rebuild the timeline from the persisted history.
            // ``messages`` is the server's message list, already in order.
            function buildTimelineFromHistory(messages) {
                const ordered = [];
                messages.forEach((m) => {
                    const turnId = m.turnId || '';
                    if (m.role === 'assistant') {
                        ordered.push({
                            kind: 'assistant',
                            turn: {
                                turnId: turnId,
                                messageId: String(m.id),
                                text: m.text || '',
                                reasoning: m.reasoning || '',
                                toolCalls: (m.toolCalls || []).map(normalizeToolCall),
                                assets: m.assets || [],
                                status: normalizeTurnStatus(m.status),
                                error: m.error || '',
                                errorKind: m.errorKind || '',
                                errorRetryable: !!m.errorRetryable,
                                degraded: false,
                            },
                        });
                    } else if (m.role === 'user') {
                        ordered.push({
                            kind: 'user',
                            user: {
                                id: String(m.id),
                                role: 'user',
                                text: m.text || '',
                                images: m.images || [],
                                turnId: turnId,
                            },
                        });
                    } else if (m.role === 'batch') {
                        // 批量生图的卡片消息。
                        //
                        // 它的状态装在一条**伪工具调用**里（见
                        // ``store.append_batch_message``）—— 服务端
                        // 没有为卡片单开一列，那儿本来就是放结构化附加
                        // 信息的地方。
                        ordered.push({
                            kind: 'batch',
                            card: batchCardFromMessage(m),
                        });
                    }
                });

                // The server appends the user row and its assistant row as
                // one pair, so the list it hands back is ALREADY in
                // question/answer order. Walking it in order is what
                // produces the alternating timeline -- the assistant turn
                // sits right behind the question it answers.
                //
                // The only thing that has to be repaired is the pairing
                // key: a regenerated answer carries a NEW turnId while
                // its question may still carry the old one. When the
                // server has not repaired that (older rows), the answer
                // is pulled up behind the closest question that has no
                // answer yet.
                const result = [];
                const answered = new Set();
                ordered.forEach((entry) => {
                    if (entry.kind === 'user') {
                        result.push(entry);
                        if (entry.user.turnId) answered.add(entry.user.turnId);
                        return;
                    }
                    // An assistant turn. If its turnId already has a
                    // question in front of it, this is the answer to it.
                    // Otherwise it is an orphan (its question was deleted)
                    // and is shown on its own.
                    result.push(entry);
                });

                // Repair the pairing for rows whose question and answer do
                // not share a turnId. The answer is moved up behind the
                // question that is still waiting for one.
                const orphans = result.filter(
                    (entry) => entry.kind === 'assistant' && !answered.has(entry.turn.turnId));
                if (orphans.length) {
                    const questions = result.filter(
                        (entry) => entry.kind === 'user' && entry.user.turnId
                            && !result.some(
                                (other) => other.kind === 'assistant'
                                    && other.turn.turnId === entry.user.turnId));
                    orphans.forEach((orphan, index) => {
                        const question = questions[index];
                        if (!question) return;
                        const at = result.indexOf(question);
                        result.splice(at + 1, 0, orphan);
                        answered.add(orphan.turn.turnId);
                    });
                }
                return result;
            }

            // Merge the live stream into the timeline.
            //
            // The stream knows about the turn that is currently generating.
            // It has to be spliced in right after ITS user message, and the
            // persisted entry for that turn has to be replaced -- otherwise
            // the answer would show up twice.
            //
            // 「替换」不是「丢掉」：实时的这一轮和历史里的这一轮要**合
            // 起来**用。事件总线的环形缓冲装不下整轮对话（见
            // ``events.py`` 的 ``history_size``），一段长回答的文本增量就能
            // 把这一轮自己的工具事件挤出去。实时的工具列表因此可能是空
            // 的，而历史里那份（来自数据库）是完整的 —— 直接用实时的覆盖
            // 历史的，工具轨迹就在刷新后消失了。
            function syncTimelineFromStream() {
                const streamTurns = Array.from(stream.value.state.turns.values())
                    .map((turn) => ({
                        turnId: turn.turnId,
                        messageId: turn.messageId,
                        text: turn.text,
                        reasoning: turn.reasoning,
                        toolCalls: (turn.toolCalls || []).map(normalizeToolCall),
                        assets: turn.assets || [],
                        status: turn.status,
                        error: turn.error,
                        errorKind: turn.errorKind,
                        errorRetryable: turn.errorRetryable,
                        degraded: turn.degraded,
                    }));

                const next = [];
                const merged = new Set();
                // The user message that is still waiting for its turnId.
                // The stream's turn is matched to it by ORDER: the oldest
                // pending question belongs to the oldest incoming turn.
                let pendingUser = null;
                timeline.value.forEach((entry) => {
                    if (entry.kind === 'user' && entry.user.pending && !pendingUser) {
                        pendingUser = entry;
                    }
                });

                // 实时的那一轮和历史里的那一轮合成一份。
                const buildTurn = (live, persisted) => {
                    const mergedTurn = mergeTurn(live, persisted);
                    if (!mergedTurn) return null;
                    return Object.assign({}, mergedTurn, {
                        toolCalls: (mergedTurn.toolCalls || []).map(normalizeToolCall),
                    });
                };

                timeline.value.forEach((entry) => {
                    if (entry.kind === 'batch') {
                        // 卡片不是一轮对话 —— 流式事件跟它没关系。
                        //
                        // 原样保留就行。**别**把它当成 user 消息处理
                        // （下面的代码会去读 ``entry.user.turnId``，
                        // 卡片没有 ``user``，直接就崩了）。
                        next.push(entry);
                        return;
                    }
                    if (entry.kind === 'assistant') {
                        // Fold the persisted copy of a turn that the stream
                        // is now driving into the live one -- the live one is
                        // fresher, but it may be missing the tool events that
                        // fell out of the event buffer.
                        const live = streamTurns.find((t) => t.turnId === entry.turn.turnId);
                        if (live) {
                            if (!merged.has(live.turnId)) {
                                merged.add(live.turnId);
                                // 还在流式输出但内容没变（只有思考在涨等）时
                                // 复用原条目，避免每帧整表重建强制全量渲染。
                                const sig = streamTurnSig(live, entry);
                                if (streamTurnSigs.get(live.turnId) === sig
                                        && entry.turn.text === live.text
                                        && entry.turn.reasoning === live.reasoning
                                        && entry.turn.status === live.status) {
                                    next.push(entry);
                                } else {
                                    streamTurnSigs.set(live.turnId, sig);
                                    next.push({
                                        kind: 'assistant',
                                        turn: buildTurn(live, entry.turn) || live,
                                    });
                                }
                            }
                            return;
                        }
                        next.push(entry);
                        return;
                    }
                    // A user message: keep it, and pull its answer up
                    // right behind it if the stream has one.
                    next.push(entry);
                    const live = streamTurns.find((t) => t.turnId === entry.user.turnId);
                    if (live && !merged.has(live.turnId)) {
                        merged.add(live.turnId);
                        // 这条用户消息的历史版本（如果有）带着图片列表 ——
                        // 实时那一轮里没有它，得从历史里找回来。
                        const persisted = persistedTurnFor(entry.user.turnId);
                        next.push({ kind: 'assistant', turn: buildTurn(live, persisted) || live });
                        return;
                    }
                    // The user message has no turnId yet (the POST has not
                    // come back). The stream may already be delivering this
                    // round's answer -- claim the pending message for it so
                    // the answer lands right under the question.
                    if (entry.user.pending && !entry.user.turnId && pendingUser === entry) {
                        const claimed = streamTurns.find((t) => !merged.has(t.turnId));
                        if (claimed) {
                            entry.user.turnId = claimed.turnId;
                            entry.user.pending = false;
                            merged.add(claimed.turnId);
                            // The placeholder assistant message has to be
                            // claimed by the same turn. Otherwise it stays
                            // with an empty turnId, never matches a live
                            // turn, and ends up as a second bubble next to
                            // the real answer.
                            //
                            // The race is real: the server emits
                            // ``agent.start`` a few milliseconds after the
                            // POST, so the stream can beat the POST
                            // response back to the browser.
                            const placeholder = timeline.value.find(
                                (item) => item.kind === 'assistant' && item.turn.pending);
                            if (placeholder) {
                                placeholder.turn.turnId = claimed.turnId;
                                placeholder.turn.messageId = claimed.messageId || '';
                                placeholder.turn.pending = false;
                            }
                            next.push({ kind: 'assistant', turn: buildTurn(claimed, null) || claimed });
                            pendingUser = null;
                        }
                    }
                });

                // A turn the stream knows about but the timeline does not
                // (the very first message of a fresh session, before the
                // history has been reloaded) is appended at the end.
                streamTurns.forEach((turn) => {
                    if (!merged.has(turn.turnId)) {
                        merged.add(turn.turnId);
                        // 记下「孤儿回答」—— 流里有回答、时间线里却没有
                        // 对应的问题。它来自画布文本生成（同一会话的另一
                        // 个界面发的消息），SSE 只带回答增量。记下来交给
                        // maybeBackfillRemoteUserTurns 补拉历史，把问题
                        // 气泡补齐，两边显示就完全一致了。
                        remoteOrphanTurnIds.add(turn.turnId);
                        next.push({
                            kind: 'assistant',
                            turn: buildTurn(turn, persistedTurnFor(turn.turnId)) || turn,
                        });
                    }
                });

                timeline.value = next;

                // 这一轮里可能带着「承接参考图 / 分发提示词」的指令 ——
                // 助手备好的素材要落到批量画布上。
                next.forEach((entry) => {
                    if (entry.kind !== 'assistant') return;
                    applyBatchActions(entry.turn.toolCalls || []);
                });
            }

            function onScroll() {
                const el = listEl.value;
                if (!el) return;
                // 只有用户本来就在底部时才跟随滚动 —— 否则往回翻历史时
                // 会被强行拽回底部。
                pinnedToBottom.value = el.scrollHeight - el.scrollTop - el.clientHeight < 60;
            }

            // ---- 欢迎界面 ----

            /**
             * 欢迎界面的标题 —— 一句短问话。
             *
             * 只做标题，不堆信息：「我是谁」头部已经写了（副标题
             * 「图库助手」），「在看哪一片图库」下面那行已经写了。
             * 标题唯一要做的事是把光标指向输入框 —— 所以用问句，
             * 而不是「你好，我是……想找点什么？」那种绕口的自我介绍。
             */
            const greeting = computed(() => '想做些什么？');

            /**
             * 引导列表 —— 每一条都是图库助手真的能做的事。
             *
             * 措辞是用户视角的动词短语，不是工具名：工具名
             * （``image_search`` 这种）属于实现细节，摆在界面上只会
             * 让用户以为自己得照着后端的接口说话。
             *
             * ``paths`` 是内联 SVG 的 path 数据 —— 组件里直接渲染，
             * 不引入图标字体，也不为一个图标多发一次请求。
             */
            const CAPABILITIES = [
                {
                    label: '建立提示词卡片',
                    prompt: '帮我建立一张提示词卡片',
                    paths: [
                        'M5.5 3.5h9l4 4v13h-13z',
                        'M14.5 3.5v4h4',
                        'M8.5 12h7',
                        'M8.5 15.5h7',
                    ],
                },
                {
                    // 这个不是往输入框里填一句话 —— 它展开下面那块
                    // 「批量生图」面板（贴链接 → 选提取方式 → 进度）。
                    label: '提取亚马逊图片',
                    action: 'batch',
                    paths: [
                        'M4.5 19.5h15',
                        'M7.5 19.5v-6',
                        'M12 19.5V6',
                        'M16.5 19.5v-9',
                    ],
                },
                {
                    label: '按颜色找图',
                    prompt: '找出图库里偏蓝色的图片',
                    paths: [
                        'M12 3a9 9 0 1 0 0 18c.83 0 1.5-.67 1.5-1.5 0-.39-.15-.74-.39-1a1.49 1.49 0 0 1 1.09-2.5H16a5 5 0 0 0 5-5c0-4.42-4.03-8-9-8z',
                        'M7.5 11a1 1 0 1 1 0-2 1 1 0 0 1 0 2z',
                        'M10.5 7.5a1 1 0 1 1 0-2 1 1 0 0 1 0 2z',
                        'M15 7.5a1 1 0 1 1 0-2 1 1 0 0 1 0 2z',
                    ],
                },
                {
                    label: '给图片打标签',
                    prompt: '给图库里评分最高的 10 张图统一打上「精选」标签',
                    paths: [
                        'M20.59 13.41 12 22l-9-9V3h10l7.59 7.59a2 2 0 0 1 0 2.82z',
                        'M7.5 7.5h.01',
                    ],
                },
            ];

            const capabilities = computed(() => CAPABILITIES);

            /**
             * 读一下当前检索范围：有多少张图、项目叫什么、有没有封面。
             *
             * 数量要跟面板上的「当前项目 / 全局主图库」对得上 ——
             * 切到「全局主图库」就数全库，切到「当前项目」就数这个项目。
             * 任何一步失败都不该让欢迎界面消失 —— 拿不到就显示 0，图库
             * 助手照样能用。
             */
            async function loadScopeSummary() {
                const context = window.MagpieGalleryContext;
                const folderId = context && typeof context.getFolderId === 'function'
                    ? context.getFolderId()
                    : null;
                scopeName.value = context && typeof context.getFolderName === 'function'
                    ? (context.getFolderName() || '')
                    : '';
                scopeFolderId.value = folderId;

                // 「当前项目」但主图库里没有项目 —— 那就等于全局。
                const scopedToProject = scope.value === 'current' && folderId !== null
                    && folderId !== undefined;

                try {
                    if (scopedToProject) {
                        // /api/images 的 total 就是这个项目的图片数。
                        const payload = await api(
                            '/api/images?per_page=1&folder_id=' + encodeURIComponent(folderId));
                        scopeCount.value = (payload && payload.total) || 0;
                    } else {
                        const stats = await api('/api/stats');
                        scopeCount.value = (stats && stats.total) || 0;
                    }
                } catch (err) {
                    scopeCount.value = 0;
                }

                // 封面必须跟**实际检索范围**一致 ——
                //   「当前项目」→ 这个文件夹里的图
                //   「全局主图库」→ 全库里的图（不传 folder_id）
                // 范围是全局却摆着某个项目的图，卡片就在自相矛盾。
                if (!scopedToProject) {
                    try {
                        const payload = await api('/api/images?per_page=3&sort=newest');
                        scopeCovers.value = ((payload && payload.images) || []).map((img) => ({
                            id: img.id,
                            title: img.filename || '',
                            // w=160 是 /api/thumb 的合法下限（ge=160）。用更小的
                            // 值（比如 120）会被 Fastapi 的参数校验挡下来，返回
                            // 422 JSON 而不是图片 —— 浏览器就把它画成了一张碎图。
                            url: '/api/thumb/' + img.id + '?w=160',
                        }));
                    } catch (err) {
                        scopeCovers.value = [];
                    }
                    return;
                }
                try {
                    const payload = await api(
                        '/api/images?per_page=3&sort=newest&folder_id='
                        + encodeURIComponent(folderId));
                    scopeCovers.value = ((payload && payload.images) || []).map((img) => ({
                        id: img.id,
                        title: img.filename || '',
                        // w=160 是 /api/thumb 的合法下限（ge=160）。用更小的
                        // 值（比如 120）会被 Fastapi 的参数校验挡下来，返回
                        // 422 JSON 而不是图片 —— 浏览器就把它画成了一张碎图。
                        url: '/api/thumb/' + img.id + '?w=160',
                    }));
                } catch (err) {
                    scopeCovers.value = [];
                }
            }

            // 图库切换项目时，欢迎界面上的上下文也得跟着变。
            let scopeListenerBound = false;
            function bindScopeListener() {
                if (scopeListenerBound) return;
                scopeListenerBound = true;
                const context = window.MagpieGalleryContext;
                if (!context || typeof context.onChange !== 'function') return;
                context.onChange(() => {
                    loadScopeSummary();
                });
            }

            /**
             * 点了一条引导 —— 把这句话填进输入框，不直接发出去。
             *
             * 直接发送有两个问题：一是用户可能想改几个字，二是手抖
             * 一下就白花一次模型调用。填进输入框由用户自己按下发送。
             */
            function pickCapability(prompt) {
                if (!prompt) return;
                inputText.value = prompt;
                // The composer watches ``modelValue`` and resizes itself, so
                // the textarea only needs the focus — the user can carry on
                // typing right where the suggestion left off.
                nextTick(() => {
                    const el = document.querySelector('.chat-composer .chat-input');
                    if (el) el.focus();
                });
            }

            // ---- 会话 ----
            //
            // ``loadSessions`` 是**标题同步的唯一入口**。
            //
            // 顶部那个大标题（``.chat-title``）以前只在建会话 / 切会话时
            // 赋值，所以一轮对话发出去之后，它一直停在「新对话」——
            // 服务端其实早就把标题推导好了，前端只是没去拿。
            //
            // 现在每次拉列表都顺手把「当前会话的标题」同步到 ``title``，
            // 顶部大标题就跟着实时更新了。历史列表那份本来就是这个数组
            // 渲染的，所以也一起更新了。
            async function loadSessions() {
                try {
                    const payload = await api('/api/chat/sessions');
                    sessions.value = payload.sessions || [];
                    syncCurrentTitle();
                } catch (err) { /* ignore */ }
            }

            /**
             * 把列表里当前会话的标题同步到顶部大标题。
             *
             * 当前会话不在列表里（刚建、还没被列表接口收录）时不动 ——
             * 这时标题已经是本地刚设好的那个值了。
             */
            function syncCurrentTitle() {
                if (!sessionId.value) return;
                const current = sessions.value.find(
                    (item) => item.id === sessionId.value);
                if (!current) return;
                const next = current.title || '';
                // 空标题保持原样 —— 列表里显示「未命名对话」，
                // 但顶部不该因此闪成空。
                if (!next) return;
                if (next !== title.value) title.value = next;
            }

            async function loadModel() {
                try {
                    const payload = await api('/api/chat/models');
                    model.value = payload.defaultModel || '';
                    modelName.value = payload.defaultModelName || '';
                } catch (err) { /* ignore */ }
            }

            // ---- 技能 ----
            async function loadSkills() {
                const store = window.MagpieSkillStore;
                if (!store) return;
                try {
                    skills.value = await store.list();
                } catch (err) {
                    skills.value = [];
                }
                // A pinned skill may have been deleted in the manager window.
                // Drop the dangling ones so the server never receives a name
                // it cannot resolve.
                const names = new Set(skills.value.map((item) => item.name));
                selectedSkills.value = selectedSkills.value.filter((name) => names.has(name));
            }

            /**
             * 技能库变了 —— 别的界面改了技能。
             *
             * 技能管理窗口里改名、启停、收藏或者删除技能之后，输入栏的
             * 技能上拉菜单必须**立刻**跟着变。之前这个面板只在打开的
             * 时候拉一次列表，所以它一直显示的是旧数据：技能管理窗口
             * 里改的名字，上拉菜单里还是旧的那个。
             *
             * ``skill-store.js`` 是唯一跟服务端说话的地方，也是唯一知道
             * 什么时候变的地方 —— 每次写入它都会广播。面板订阅这个广播，
             * 三个界面（管理窗口 / 技能面板 / 输入栏菜单）就显示同一份
             * 技能库，而不是各看各的。
             */
            let unsubscribeSkills = null;
            // 工作区模式的订阅退订函数 —— 面板重建时必须退订。
            let unsubscribeWorkspace = null;
            // 池子事件的监听只挂一次。
            let poolListenerBound = false;
            function onSkillsChanged() {
                loadSkills();
            }

            function toggleSkill(name) {
                const index = selectedSkills.value.indexOf(name);
                if (index >= 0) {
                    selectedSkills.value = selectedSkills.value.filter((item) => item !== name);
                } else {
                    selectedSkills.value = selectedSkills.value.concat([name]);
                }
            }

            // 「创作与管理」：打开参考图样式的技能面板。面板里既有
            // 「创建技能」，也有「管理技能」—— 原来的两个按钮合并成了一个。
            function openSkillStudio() {
                const picker = window.MagpieSkillPicker;
                if (!picker || typeof picker.open !== 'function') return;
                // The panel shows the picked skills as ticked cards, so it
                // has to know which ones the composer already holds.
                picker.onSelect = (names) => {
                    selectedSkills.value = names.slice();
                };
                picker.open({ selected: selectedSkills.value });
            }

            function openSkillManager(options) {
                const manager = window.MagpieSkillManager;
                if (!manager || typeof manager.open !== 'function') return;
                manager.open(options || {});
            }

            // 「收藏我的」：星标把技能移进或移出收藏分组。这个标记存在
            // 服务端，所以改完要重新拉一次列表，面板上的分组才对得上。
            async function toggleFavorite(name) {
                const store = window.MagpieSkillStore;
                if (!store) return;
                const current = skills.value.find((item) => item.name === name);
                const next = !current?.favorite;
                try {
                    await store.setFavorite(name, next);
                } catch (err) {
                    window.MagpieSkillManager?.toast?.(err.message || '收藏失败', 'error');
                    return;
                }
                await loadSkills();
            }

            // 「改成中文名」：给技能设一个中文显示名。
            //
            // 目录名（``name``）是路径，必须是英文的安全标识 —— 这里改的
            // 是**显示名**，只影响界面上那一行字，不动磁盘上的目录。
            async function renameSkill(name, displayName) {
                const store = window.MagpieSkillStore;
                if (!store) return;
                try {
                    await store.setDisplayName(name, displayName);
                } catch (err) {
                    window.MagpieSkillManager?.toast?.(err.message || '改名失败', 'error');
                    return;
                }
                await loadSkills();
                if (displayName) {
                    window.MagpieSkillManager?.toast?.('已改成中文名：' + displayName);
                }
            }

            // 「创建」：在「创建」按钮下方弹出一个下拉菜单（AI 对话创建 /
            // 手动新建 / 导入已有 Skill）。
            //
            // 这里走的是对话栏技能上拉菜单里的「+创建」，与技能面板
            // 「创作与管理」里的「创建技能」是**两个不同的按钮** —— 两条
            // 路径都必须开同一个选择器，否则一个给两张卡、另一个直接开
            // 导入页，用户会觉得两个按钮行为不一致。
            //
            // ``anchor`` 是被点的那个按钮 —— 下拉菜单要贴着它长，所以
            // 位置全靠它。没给锚点（比如从别处调用）时退回居中弹窗。
            function openSkillCreator(anchor) {
                const entry = window.MagpieSkillCreateEntry;
                if (entry && typeof entry.open === 'function') {
                    // The hook must be set **before** opening: the skill is
                    // written to disk by the wizard (or imported from a
                    // file), and the list has to be refreshed once that
                    // happens.
                    entry.onCreated = () => { loadSkills(); };
                    if (anchor) {
                        entry.open({ anchor: anchor });
                        return;
                    }
                    entry.open();
                    return;
                }
                // The chooser is not on the page -- fall back to the 技能管理
                // window, which is the only editor now: 「手动新建」 opens
                // its blank form, and 「导入已有 Skill」 opens the import
                // dialog. Both are reachable from there.
                const manager = window.MagpieSkillManager;
                if (manager && typeof manager.open === 'function') {
                    manager.onCreated = () => { loadSkills(); };
                    manager.open({ new: true });
                    return;
                }
                const creator = window.MagpieSkillCreator;
                if (!creator || typeof creator.open !== 'function') return;
                creator.onCreated = () => { loadSkills(); };
                creator.open({ import: true });
            }

            /**
             * 这个会话是不是「空的」。
             *
             * 空的 = 一条消息都没有，标题也是空的。
             *
             * 判定以**服务端**的会话列表为准（那里有 ``messageCount``），
             * 而不是本地的时间线 —— 本地时间线只反映当前这一条会话，
             * 而列表是全局的。
             */
            function isEmptySession(id) {
                if (!id) return false;
                // 本地时间线里还有东西 → 这个会话**不是**空的。
                //
                // 只看服务端列表会看漏：用户刚点完「提取亚马逊图片」，
                // 那张卡片还在落库的 POST 途中，服务端列表里
                // ``batchCount`` 还是 0。这时候点「新建对话」，程序以为
                // 当前会话是空的，就直接复用它 —— 而时间线里那张卡片还
                // 在。用户被卡在卡片上，退不回欢迎界面，只能刷新。
                //
                // 本地时间线是**当下**的真实状态，服务端列表是过去的状态。
                // 判断「用户眼前有没有东西」要用当下这个。
                if (id === sessionId.value && timeline.value.length > 0) {
                    return false;
                }
                // 有卡片正在落库 —— 这个会话**不是**空的。
                //
                // 落库这段时间里时间线上还没有卡片，但服务端那边马上
                // 就会有了。不算的话，用户点「新建对话」会复用这个会话，
                // 接着落库结果被 epoch 挡掉（卡片不显示），但服务端那条
                // 消息已经建好 —— 刷新页面它又冒出来，变成一张用户从
                // 没见过的「幽灵卡片」。
                if (id === sessionId.value && pendingBatchCards > 0) {
                    return false;
                }
                const item = sessions.value.find((entry) => entry.id === id);
                if (item) {
                    // 列表里有它 —— 以列表为准（列表是服务端的权威）。
                    if ((item.messageCount || 0) > 0) return false;
                    // 有卡片的会话**不是**空会话。
                    //
                    // 卡片是一条实打实的内容 —— 用户建了它、贴了链接、
                    // 提取了图。哪怕一个字都没说，它也不能被当成垃圾
                    // 删掉：删了卡片就跟着没了。
                    if ((item.batchCount || 0) > 0) return false;
                    return !(item.title || '').trim();
                }
                // 列表里还没有它 —— 那它就是刚建出来的那个空会话。
                return knownEmptySessions.has(id);
            }

            /**
             * 丢掉一个空会话。
             *
             * 用户建了个空对话就走了 —— 这种会话留着只是垃圾（服务端
             * 会一直攒着）。切到别的会话时顺手删掉它。
             *
             * 只有**正在看的那个**会话不能在这里删 —— 删了它，用户随后
             * 发的消息就发不出去了（404）。所以删之前先把 ``sessionId``
             * 挪开。
             */
            async function discardEmptySession(id) {
                if (!id || !isEmptySession(id)) return;
                knownEmptySessions.delete(id);
                try {
                    await api('/api/chat/sessions/' + encodeURIComponent(id), {
                        method: 'DELETE',
                    });
                } catch (err) { /* 删不掉就算了 —— 顶多列表里多一行噪音 */ }
            }

            /**
             * 清掉服务端所有**空会话**。
             *
             * 空会话（一条消息都没有、标题也是空的）不是资产 —— 它们
             * 只是用户「建了但没说话」的残留。以前这些会话会一直堆在
             * 历史列表里，占位置还让人以为漏了消息。
             *
             * 删掉它们是安全的：一个空会话没有任何内容可以丢。
             */
            async function purgeEmptySessions() {
                const empties = sessions.value.filter(
                    (item) => (item.messageCount || 0) === 0
                        // 有卡片的会话不算空 —— 卡片里可能有刚提取出来的
                        // 一批图，删掉会话就是删掉那批图。
                        && (item.batchCount || 0) === 0
                        && !(item.title || '').trim()
                        && item.agentName !== 'skill-creator');
                if (!empties.length) return;
                for (const item of empties) {
                    knownEmptySessions.delete(item.id);
                    try {
                        await api('/api/chat/sessions/' + encodeURIComponent(item.id), {
                            method: 'DELETE',
                        });
                    } catch (err) { /* 忽略 */ }
                }
                await loadSessions();
            }

            async function newSession() {
                // 已经有了一个空对话 —— 不再新建。
                //
                // 连着点「新建」不该攒出一串空会话：用户连点三下，得到的
                // 应该是**同一个**空对话，而不是三个。这跟「刷新页面不要
                // 冒出空对话」是同一个诉求：空对话不是资产。
                if (isEmptySession(sessionId.value)) {
                    historyOpen.value = false;
                    // 即便复用当前会话，也要作废任何在飞的异步写入。
                    //
                    // 「当前会话是空的」意味着时间线是空的 —— 但也可能是
                    // 刚刚清空过的（下面 ``newSession`` 的中途状态）。总之：
                    // 用户看到的是欢迎界面，那么任何还在飞的异步回调都
                    // 不许再往时间线上写东西。
                    sessionEpoch += 1;
                    return;
                }
                // 先把界面上看到的东西清掉，**再**去建新会话。
                //
                // 顺序反了会出事：建会话是个网络请求，等它回来之前用户
                // 还盯着旧的时间线（旧卡片还在屏幕上）。用户在这中间
                // 再点一下「新建对话」，就会看到界面毫无反应，然后
                // 一切又乱套。
                //
                // 先清空 = 用户点了「新建对话」的**那一刻**就回到欢迎
                // 界面，不用等网络。
                timeline.value = [];
                error.value = '';
                // 作废在飞的异步写入（卡片落库、提取轮询…）。
                sessionEpoch += 1;

                const payload = await api('/api/chat/sessions', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ agentName: 'chat' }),
                });
                const session = payload.session || {};
                sessionId.value = session.id || '';
                title.value = session.title || '新对话';
                // 刚建出来的会话一定是空的 —— 记下来，这样连点「新建」
                // 不会攒出一串空会话。
                knownEmptySessions.add(sessionId.value);
                // The caches belong to the previous session -- drop them, or
                // the next turn could merge with a turn of another session.
                persistedTurns.clear();
                finishedTurns.clear();
                ensureStream().reset();
                ensureStream().connect(sessionId.value);
                historyOpen.value = false;
                // 新会话没有引用 —— 引用是跟着会话走的。
                references.value = [];
                // 新会话 —— 助手绑的那套 id 也要清掉，然后重新把池子
                // （含基准主图）钉进来。
                batchBoundIds.clear();
                if (isBatchMode()) pullBatchPool();
                await loadSessions();
            }

            /**
             * 载入某个会话钉住的引用。
             *
             * 引用以前只活在浏览器内存里，刷新就没了、切会话还会串
             * （引用列表不属于任何会话）。现在它存在服务端，按会话取。
             */
            async function loadReferences(id) {
                if (!id) {
                    references.value = [];
                    return;
                }
                const payload = await api(
                    '/api/chat/sessions/' + encodeURIComponent(id) + '/references');
                references.value = (payload && payload.references) || [];
            }

            /**
             * 清掉服务端存着的引用（消息已经把它们发出去了）。
             *
             * 失败无所谓 —— 顶多下次打开会话时那些图还在，用户再删一次。
             * 所以这里吞掉错误，不打断发送流程。
             */
            async function clearServerReferences() {
                if (!sessionId.value) return;
                try {
                    await api(
                        '/api/chat/sessions/' + encodeURIComponent(sessionId.value)
                        + '/references',
                        { method: 'DELETE' });
                } catch (err) {
                    /* 忽略 */
                }
            }

            async function openSession(id) {
                // 切走之前，先把「当前这个空会话」扔掉。
                //
                // 用户建了个空对话、什么也没干就去看历史 —— 这个空会话
                // 就是纯粹的垃圾，不该留在列表里。切走的那一刻正是它该
                // 消失的时刻。
                //
                // （顺序很重要：先记下旧 id，再把 ``sessionId`` 挪到新会话
                // 上，最后才删 —— 删的时候当前会话已经不是它了。）
                const previous = sessionId.value;
                // 换会话了 —— 作废在飞的异步写入（卡片落库、提取轮询…）。
                // 它们的回调回来时会发现自己已经不属于这个会话了。
                sessionEpoch += 1;
                sessionId.value = id;
                if (previous && previous !== id) {
                    await discardEmptySession(previous);
                }
                const payload = await api('/api/chat/sessions/' + encodeURIComponent(id));
                const session = payload.session || {};
                title.value = session.title || '新对话';
                const messages = payload.messages || [];

                // The server's message list is already in send order --
                // the user row and its assistant row share one turnId, so
                // walking the list in order gives the alternating
                // question/answer timeline directly.
                rememberPersisted(messages);
                timeline.value = buildTimelineFromHistory(messages);
                // 暂存区的图要**重新拉一次**。
                //
                // 暂存的图没有图库 id，所以存不进卡片的 ``images`` ——
                // 只有 jobId 存下来了。刷新页面 / 切回这个会话时，
                // 拿着 jobId 去问作业要一次暂存清单，图就回来了。
                restoreStagedImages();

                // Same as in ``newSession`` -- the pickup cache belongs to
                // the session that was open before.
                finishedTurns.clear();

                // 每个会话有自己的一串引用。
                await loadReferences(id);

                // 换了会话 —— 助手「自己绑的」那套 id 是**上一个会话**
                // 的。不清掉的话，新会话的引用就永远对不上池子
                // （``batchBoundIds`` 里那些 id 以为已经绑过了）。
                batchBoundIds.clear();
                // 然后把池子里的图（含基准主图）重新钉到这个会话。
                if (isBatchMode()) pullBatchPool();

                ensureStream().reset();
                ensureStream().connect(id);
                historyOpen.value = false;
                await nextTick();
                scrollToBottom();
            }

            /**
             * 重命名对话。
             *
             * 这里**不能**用原生 ``window.prompt`` —— 这个应用跑在
             * webview 里，Chromium 的模态弹窗被禁用，``prompt()`` 直接
             * 返回空串，点「重命名」会**什么都不会发生**（静默失败）。
             * 项目自己的 ``skill-prompt.js`` 就是为这件事准备的：用真实
             * 的 DOM 对话框，接口和 ``window.prompt`` 一样。
             */
            async function renameSession(session) {
                const dialog = window.MagpiePrompt;
                if (!dialog) return;
                const next = await dialog.ask('重命名对话', session.title || '');
                if (next == null) return;
                const name = String(next).trim();
                if (!name) return;
                await api('/api/chat/sessions/' + encodeURIComponent(session.id), {
                    method: 'PATCH',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ title: name }),
                });
                // 改过名字的会话不再是「空会话」—— 即便它一条消息都没有。
                knownEmptySessions.delete(session.id);
                await loadSessions();
            }

            /**
             * 删除对话。
             *
             * 确认已经在**行内**做完了 —— 点删除按钮时那个按钮会变成
             * 「✓ 确认 / ✕ 取消」，所以这里直接删，不再弹对话框。
             *
             * （以前这里弹 ``MagpiePrompt.confirm``，但弹窗盖住了整个
             * 菜单 —— 用户看不清自己要删的是哪一个对话。）
             */
            async function deleteSession(session) {
                await api('/api/chat/sessions/' + encodeURIComponent(session.id), {
                    method: 'DELETE',
                });
                knownEmptySessions.delete(session.id);
                const wasCurrent = session.id === sessionId.value;
                if (wasCurrent) {
                    // 当前会话没了 —— 先把指针清掉，不然 ``newSession``
                    // 会觉得「当前已经有一个空对话」而什么也不做。
                    sessionId.value = '';
                }
                await loadSessions();
                if (wasCurrent) await newSession();
            }

            // ---- 附件 ----
            async function uploadFiles(files) {
                const list = Array.from(files || []).filter(
                    (f) => f && f.type && f.type.indexOf('image/') === 0);
                if (!list.length) return;
                for (const file of list) {
                    const entry = reactive({
                        token: '', filename: file.name, mime: file.type,
                        url: '', previewUrl: URL.createObjectURL(file),
                        uploading: true, failed: false, file: file,
                    });
                    attachments.value.push(entry);
                }
                await Promise.all(attachments.value
                    .filter((a) => a.uploading)
                    .map((a) => uploadOne(a)));
            }

            async function uploadOne(entry) {
                const form = new FormData();
                form.append('files', entry.file, entry.filename);
                try {
                    const payload = await api('/api/chat/upload', {
                        method: 'POST', body: form,
                    });
                    const item = (payload.uploads || [])[0];
                    if (!item) throw new Error('upload failed');
                    entry.token = item.token;
                    entry.url = item.url;
                    entry.filename = item.filename;
                    entry.uploading = false;
                } catch (err) {
                    entry.uploading = false;
                    entry.failed = true;
                }
            }

            function removeAttachment(entry) {
                if (entry.previewUrl) URL.revokeObjectURL(entry.previewUrl);
                attachments.value = attachments.value.filter((a) => a !== entry);
            }

            function retryAttachment(entry) {
                entry.failed = false;
                entry.uploading = true;
                uploadOne(entry);
            }

            // ---- 发消息 ----

            // 撤掉还没认领到轮次的占位助手消息。
            //
            // 发送失败时（网络错误、重复提交）这一轮根本不会开始，
            // 没有 SSE 轮次会来接管它 —— 它会一直显示「生成中」，
            // 看着像还在跑，其实已经死了。
            function dropPlaceholder() {
                const idx = timeline.value.findIndex(
                    (item) => item.kind === 'assistant' && item.turn.pending);
                if (idx < 0) return;
                timeline.value = timeline.value.slice(0, idx).concat(timeline.value.slice(idx + 1));
            }

            /**
             * 发一条消息。
             *
             * ``extraLibraryIds`` / ``forcedText`` 是**一次性覆盖**：
             * 批量 Skill 那一轮要用它自己的措辞（而不是输入栏里
             * 可能还写着的别的什么），所以文字单独传进来，发送通道
             * 还是同一条。卡片不再有自己的输入框了 —— 说话统一走这里。
             *
             * ``extraSkills`` 也是一次性覆盖：这个 Skill 只在这一轮
             * 生效，不写进「常驻技能」。
             *
             * 走的是同一条通道：卡片里说的话和输入栏里说的话，模型看到
             * 的东西是一样的。用户不该知道这两处的区别。
             */
            async function send(extraLibraryIds, forcedText, extraSkills) {
                if (sending.value) return;
                const ready = attachments.value.filter((a) => !a.uploading && !a.failed && a.token);
                // 还在上传的附件不能被悄悄丢掉 —— 少了它，这条消息就少了
                // 一张图，模型也看不到用户明明附上的东西。
                //
                // 注意条件里不能只看文字：只发图片不发文字时同样要拦下来。
                if (attachments.value.some((a) => a.uploading)) {
                    error.value = '参考图还在上传中，请稍候…';
                    return;
                }
                if (attachments.value.some((a) => a.failed)) {
                    error.value = '有参考图上传失败，请重试或移除后再发送';
                    return;
                }
                error.value = '';

                const text = (forcedText != null
                    ? String(forcedText || '')
                    : inputText.value).trim();
                const images = ready.map((a) => ({ kind: 'upload', token: a.token }));
                // Every pinned gallery picture travels with the message --
                // one image entry per reference, in the order the user
                // pinned them.
                const refs = references.value || [];
                for (const ref of refs) {
                    images.push({ kind: 'library', id: ref.id });
                }
                // 额外带上的那批图。排在引用的后面 —— 用户先钉的图在
                // 前，额外带的在后，顺序跟用户看到的界面一致。
                const extraIds = Array.isArray(extraLibraryIds) ? extraLibraryIds : [];
                for (const id of extraIds) {
                    const numeric = Number(id);
                    if (!Number.isFinite(numeric)) continue;
                    // 同一张图不重复带 —— 引用里已经有的话再加一次，
                    // 模型会看到两张一样的图。
                    if (images.some((item) => item.kind === 'library'
                        && Number(item.id) === numeric)) continue;
                    images.push({ kind: 'library', id: numeric });
                }
                // 本地先把用户消息画出来 —— 不等后端回来。
                //
                // ``pending`` 标记它还没有 turnId（后端返回后才知道）。
                // 在那之前，流式回来的助手轮次会先认领这条待定消息，
                // 这样「我提问 → 它回答」的顺序不会因为网络快慢而错位。
                //
                // 缩略图要**在这条本地消息上就画出来**。它带的图片列表
                // 必须和发给后端的 ``images`` 一一对应 —— 少了引用图，
                // 用户就会看到「发了图却没缩略图，刷新一下才冒出来」。
                const localImages = ready.map((a) => ({
                    url: a.url, name: a.filename,
                }));
                for (const ref of refs) {
                    localImages.push({
                        url: ref.url || '/api/thumb/' + ref.id,
                        name: ref.title || '',
                        id: ref.id,
                    });
                }
                // 卡片带来的那批图也要**立刻**画出来 —— 跟引用的图
                // 一样，少了它们用户就会看到「发了图却没缩略图」。
                for (const id of extraIds) {
                    const numeric = Number(id);
                    if (!Number.isFinite(numeric)) continue;
                    if (localImages.some((item) => Number(item.id) === numeric)) continue;
                    localImages.push({
                        url: '/api/thumb/' + numeric,
                        name: '',
                        id: numeric,
                    });
                }
                const localUser = {
                    id: 'local_' + Date.now(),
                    role: 'user',
                    text: text,
                    images: localImages,
                    turnId: '',
                    pending: true,
                };
                timeline.value = timeline.value.concat([{ kind: 'user', user: localUser }]);

                // ── 立即反馈 ──────────────────────────────────────────
                //
                // 助手消息必须**现在就**出现在界面上，不能等上游吐出第一个
                // token —— 那可能要好几秒。这段时间里界面要是纹丝不动，
                // 用户会以为没点上发送。
                //
                // 参考 99AI ``useChatTurnController.ts:1085``：发送后立刻
                // 插入一条 ``loading: true`` 的助手消息，等 ``agent.start``
                // 到了再由它补齐。
                //
                // 占位消息在 POST 返回后用真 turnId 认领；SSE 的
                // ``agent.start`` 也会把同一条占位消息转成运行态。
                const localAssistant = {
                    turnId: '',
                    messageId: '',
                    text: '',
                    reasoning: '',
                    toolCalls: [],
                    assets: [],
                    status: 'running',
                    error: '',
                    errorKind: '',
                    errorRetryable: false,
                    degraded: false,
                    // 本地占位标记：还没和服务器对上号。
                    pending: true,
                };
                timeline.value = timeline.value.concat([
                    { kind: 'assistant', turn: localAssistant },
                ]);
                nextTick(scrollToBottom);

                const submissionId = newSubmissionId();
                // 只有**这条消息用掉了输入栏**才清空它。一次性覆盖
                // （``forcedText`` 不为 null）用的是别的措辞 —— 用户
                // 可能正在输入栏里写着别的什么，替他清掉就是把他写
                // 的东西弄丢了。
                if (forcedText == null) {
                    inputText.value = '';
                    attachments.value = [];
                    references.value = [];
                }
                // The pinned skills stay pinned -- they are a user
                // preference, not part of one message.
                sending.value = true;

                try {
                    const payload = await api(
                        '/api/chat/sessions/' + encodeURIComponent(sessionId.value) + '/messages',
                        {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({
                                text: text,
                                images: images,
                                model: model.value,
                                // The scope carries the open project, so the
                                // assistant's tools really do search that
                                // project (and not the whole library) when
                                // 「当前项目」 is selected.
                                scope: {
                                    scope: scope.value,
                                    folderId: scopeFolderId.value,
                                    folderName: scopeName.value,
                                },
                                skills: (extraSkills && extraSkills.length)
                                    ? extraSkills.slice()
                                    : selectedSkills.value,
                                submissionId: submissionId,
                            }),
                        });

                    if (payload.duplicate) {
                        // 重复提交 —— 后端挡住了，刷新一下历史即可。
                        // 占位助手消息也要撤掉：这一轮并没有真的发出去，
                        // 留着它就会一直卡在「生成中」。
                        dropPlaceholder();
                        await loadSessions();
                        await reloadTimeline();
                        return;
                    }

                    // 标题**立刻**更新，不等历史列表。
                    //
                    // 后端在落库用户消息的那一刻就把标题推导好了（见
                    // ``routes.py`` 里的 ``store.sync_title``），并且
                    // 随这个响应一起带回来。所以顶部大标题在按下发送
                    // 之后就变了，而不是等到这一轮生成结束。
                    const sentSession = payload.session || {};
                    if (sentSession.title) {
                        title.value = sentSession.title;
                    }
                    // 这个会话现在有内容了 —— 它不再是「空会话」。
                    knownEmptySessions.delete(sessionId.value);

                    // 引用随这条消息发出去了，服务端那份也要清掉 ——
                    // 否则下次打开这个会话，那些图会重新冒出来（它们
                    // 已经用过了）。
                    clearServerReferences();

                    // 后端把这一轮的用户消息和助手消息写在同一个 turnId
                    // 下，所以现在可以把它和本地那条待定消息对上号。
                    const entry = timeline.value.find(
                        (item) => item.kind === 'user' && item.user.id === localUser.id);
                    if (entry) {
                        entry.user.turnId = payload.turnId || '';
                        entry.user.pending = false;
                        if (payload.userMessageId) {
                            entry.user.id = String(payload.userMessageId);
                        }
                    }

                    // 把刚才那条占位助手消息认领给真正的 turnId ——
                    // 这样 SSE 回来的这一轮就能和它对上，而不是多出一条。
                    const placeholder = timeline.value.find(
                        (item) => item.kind === 'assistant' && item.turn.pending);
                    if (placeholder) {
                        placeholder.turn.turnId = payload.turnId || '';
                        placeholder.turn.messageId = String(payload.messageId || '');
                        placeholder.turn.pending = false;
                    }

                    const s = ensureStream();
                    s.setActiveTurn(payload.turnId);
                    await loadSessions();
                } catch (err) {
                    error.value = err.message;
                    // 发送失败：占位助手消息不能留在「生成中」——
                    // 没有轮次会来接管它，它会永远转下去，看着像还在跑。
                    // 撤掉它，把失败交给上面那条错误提示。
                    dropPlaceholder();
                } finally {
                    sending.value = false;
                    nextTick(scrollToBottom);
                }
            }

            // Reload the whole timeline from the server.
            // Used after a regenerate, where the message rows changed.
            async function reloadTimeline() {
                try {
                    const payload = await api('/api/chat/sessions/' + encodeURIComponent(sessionId.value));
                    const messages = payload.messages || [];
                    rememberPersisted(messages);
                    timeline.value = buildTimelineFromHistory(messages);
                } catch (err) { /* keep what we have */ }
            }

            async function stop() {
                if (!sessionId.value) return;
                try {
                    await api('/api/chat/sessions/' + encodeURIComponent(sessionId.value) + '/stop', {
                        method: 'POST',
                    });
                } catch (err) { /* ignore */ }
            }

            /**
             * 重新生成 / 重试 —— 把这一轮再跑一遍。
             *
             * 调用方（消息组件）已经做过了行内确认：用户点下图标后，
             * 按钮会原地变成「确定重新生成」和「取消」，只有点了确定
             * 才会 emit 到这里。所以这里直接开跑，不再弹窗 ——
             * 弹窗会把用户从刚读到的回复上拽走。
             */
            async function regenerate(turn) {
                if (sending.value) return;
                sending.value = true;
                try {
                    const payload = await api(
                        '/api/chat/sessions/' + encodeURIComponent(sessionId.value) + '/regenerate',
                        {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ messageId: Number(turn.messageId) }),
                        });
                    if (payload.turnId) {
                        // The regenerated answer is a NEW turn with a new
                        // turnId. The old turn's answer was deleted on the
                        // server, so it has to be dropped from the timeline
                        // too -- otherwise the panel would show the old
                        // answer AND the new one, side by side.
                        const oldTurnId = turn.turnId;
                        timeline.value = timeline.value.filter(
                            (item) => !(item.kind === 'assistant'
                                && item.turn.turnId === oldTurnId));
                        // The stream still holds the old turn -- drop it so
                        // the next update does not merge it back in.
                        if (stream.value && oldTurnId) {
                            stream.value.state.turns.delete(oldTurnId);
                        }
                        ensureStream().setActiveTurn(payload.turnId);
                    }
                } catch (err) {
                    error.value = err.message;
                } finally {
                    sending.value = false;
                }
            }

            /**
             * 只有真正落库的消息才能编辑/分支。
             *
             * 发送中那条乐观消息用的是 ``local_<时间戳>`` 临时 id，
             * 服务端还不认识它 —— 拿它去调接口只会 404。
             */
            function isPersisted(user) {
                if (!user || !user.id) return false;
                return /^\d+$/.test(String(user.id));
            }

            /**
             * 编辑重发：改掉某条用户消息，重新跑一遍。
             *
             * 服务端会删掉这条消息**及之后**的所有问答，然后按新内容
             * 建一个新轮次。旧轮次被替换掉的时间线上会留一条「已失效」
             * 的记录，而不是无声消失。
             */
            async function editMessage(entry, nextText) {
                if (sending.value || !entry) return;
                const text = String(nextText || '').trim();
                if (!text) return;
                // 消息 id 在 ``entry.user.id`` 上，不在 ``entry`` 上 ——
                // timeline 的每一项是 ``{kind, user}`` / ``{kind, turn}``。
                const messageId = Number(entry.user && entry.user.id);
                if (!messageId) return;
                sending.value = true;
                try {
                    const payload = await api(
                        '/api/chat/sessions/' + encodeURIComponent(sessionId.value)
                        + '/messages/' + messageId + '/edit',
                        {
                            method: 'POST',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ text: text }),
                        });
                    await reloadTimeline();
                    // 编辑首条消息会改掉标题的推导依据 —— 刷新一次，
                    // 顶部大标题和历史列表都跟着更新。
                    await loadSessions();
                    if (payload && payload.turnId) {
                        ensureStream().setActiveTurn(payload.turnId);
                    }
                } catch (err) {
                    error.value = err.message;
                } finally {
                    sending.value = false;
                }
            }

            /**
             * Open a picture in the gallery's full-size lightbox.
             *
             * Two kinds of picture reach this:
             *
             *   - one that lives in the library. The backend builds the
             *     thumbnail url as ``/api/thumb/{fileId}``, so the asset's
             *     ``fileId`` IS the gallery image id and the lightbox can
             *     be opened with it directly.
             *   - an attachment the user uploaded. It is not in the
             *     library at all, so it is served by
             *     ``/api/chat/image/{token}`` and there is nothing to
             *     locate -- it opens full-size in a new tab.
             *
             * The fallback matters too: an asset's ``url`` points at the
             * THUMBNAIL, so opening it in a new tab would show a small
             * picture. ``/api/file/{id}`` serves the original file, which is
             * what a reader expects to see when they click a thumbnail.
             */
            function previewAsset(asset) {
                if (!asset) return;
                const id = Number(asset.fileId || asset.id);
                if (Number.isFinite(id) && id > 0) {
                    if (typeof window.openLightbox === 'function') {
                        window.openLightbox(id);
                        return;
                    }
                    // The gallery is not on the page (or still loading) --
                    // fall back to the full-size file.
                    window.open('/api/file/' + id, '_blank', 'noopener noreferrer');
                    return;
                }
                if (asset.url) {
                    window.open(asset.url, '_blank', 'noopener noreferrer');
                }
            }

            /**
             * Put the assistant's prompt into the AI input bar.
             *
             * This is the ONLY path from the chat panel to the composer.
             * The assistant (a server-side agent) cannot touch the DOM, so
             * it hands the prompt over as a ``composer.prefill`` UI
             * instruction on the tool result; the panel turns that into a
             * button, and the button calls the composer's own
             * ``prefill()``.
             *
             * The user presses the button -- the assistant never fills the
             * composer on its own, because it cannot see what the user has
             * already typed there.
             */
            function fillComposer(payload) {
                if (!payload) return;
                const bar = window.MagpieInputBar;
                if (!bar || typeof bar.prefill !== 'function') {
                    showChatToast('输入栏尚未就绪', 'error');
                    return;
                }
                bar.prefill(payload);
                showChatToast('已填入输入栏，按发送即可生成');
            }

            /**
             * 助手侧自动引用的图 —— 批量模式下它跟池子保持一致。
             *
             * 这里只算**数量**（状态条上要写「主图1 + N 张参考图」），
             * 不再渲染缩略图 —— 缩略图在输入栏的引用里，那儿才是看图的
             * 地方。同样的图显示两遍只会占地方。
             *
             * 读的是池子本身，而不是「当前会话的引用」—— 引用的数量会
             * 因为用户手动钉图而变化，用户不该看到这个上下文条跟着抖。
             */
            const batchPoolImages = computed(() => {
                // 池子住在 ``window.MagpieBatchCanvas.state`` 里 —— 那不是
                // 响应式的。读一下这个计数器，让 Vue 知道「池子变了，
                // 重算」。它在池子事件里自增。
                batchPoolTick.value;
                const canvas = window.MagpieBatchCanvas;
                if (!canvas || !canvas.state) return [];
                const pool = canvas.state.pool || {};
                const out = [];
                if (pool.mainImageId) {
                    out.push({
                        id: Number(pool.mainImageId),
                        url: '/api/thumb/' + pool.mainImageId + '?w=120',
                    });
                }
                (pool.refs || [])
                    .filter((ref) => ref && ref.selected !== false)
                    .forEach((ref) => {
                        out.push({
                            id: Number(ref.id),
                            url: '/api/thumb/' + ref.id + '?w=120',
                        });
                    });
                return out;
            });

            // 上下文条上的文案。
            //
            // 前面那个回形针图标**不再用 emoji** —— emoji 依赖系统
            // 字体，Windows / Linux / macOS 各渲染各的，有的机器上
            // 还会掉进豆腐块（乱码）。改成内联 SVG，字形由我们
            // 自己画，任何机器上都一样。
            //
            // 所以这里的文案**不带图标**，图标由模板里的
            // ``.chat-batch-context-icon`` 单独渲染。
            const batchContextLabel = computed(() => {
                const pool = batchPoolImages.value;
                if (!pool.length) {
                    return '等待参考图池入图 · 实时同步';
                }
                const hasMain = !!batchMainImageId.value;
                const refs = pool.length - (hasMain ? 1 : 0);
                return '自动引用：' + (hasMain ? '主图1 + ' : '') +
                    refs + ' 张参考图 · 实时同步';
            });

            function showChatToast(message, kind) {
                if (window.MagpieApiConfig && typeof window.MagpieApiConfig.showToast === 'function') {
                    window.MagpieApiConfig.showToast(message, kind);
                    return;
                }
                if (typeof window.showToast === 'function') window.showToast(message);
            }

            function setScope(value) {
                scope.value = value;
                // 范围变了，欢迎界面上的「多少张图」也得跟着变。
                loadScopeSummary();
            }

            // The panel shell calls these through window.MagpieChatBridge.
            //
            // ``__setReference`` APPENDS a picture to the pinned list -- a
            // second 「引用到对话」 must not throw the first one away.
            // The same picture twice is a no-op (it would send the same
            // image twice for no reason).
            //
            // 引用存在**服务端**（按会话），所以每次改完都以服务端的
            // 返回为准 —— 本地数组只是乐观更新，失败时会被回滚。
            const __setReference = async (asset) => {
                if (!asset || !asset.id) return;
                const id = Number(asset.id);
                if (!Number.isFinite(id)) return;
                // 已经钉着的图：**没指定位置**就直接跳过（去重）。
                //
                // 但指定了位置就要**重新提交** —— 那是在**挪位置**，不是
                // 在追加。批量画布换基准主图时靠这个把它挪到第一位。
                const already = references.value.some(
                    (ref) => Number(ref.id) === id);
                if (already && asset.position == null) return;
                if (!sessionId.value) return;
                // ``asset.position`` 指定它排在第几位 —— 批量画布的
                // 基准主图用它排到第一位（提示词里的「[图1]」就是它）。
                const body = { imageId: id };
                if (asset.position != null) body.position = asset.position;
                // 钉到第一位的那个 —— 就是**基准主图**。
                //
                // 记住它，输入栏的引用胶囊才能给主图标一个「图1」角标。
                // 池子同步（``syncBatchPoolToSession``）也会设这个值，
                // 但「一键引用到图库助手」这条路不经过池子同步 ——
                // 它直接调 ``setReference``。两条路都得能设上。
                if (asset.position === 0) {
                    batchMainImageId.value = id;
                }
                const payload = await api(
                    '/api/chat/sessions/' + encodeURIComponent(sessionId.value)
                    + '/references',
                    {
                        method: 'POST',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify(body),
                    });
                if (payload && payload.references) {
                    references.value = payload.references;
                }
            };
            // Drop one pinned picture (the composer's × button).
            const __removeReference = async (id) => {
                const target = Number(id);
                if (!sessionId.value) {
                    references.value = references.value.filter(
                        (ref) => Number(ref.id) !== target);
                    return;
                }
                const payload = await api(
                    '/api/chat/sessions/' + encodeURIComponent(sessionId.value)
                    + '/references/' + encodeURIComponent(target),
                    { method: 'DELETE' });
                references.value = (payload && payload.references)
                    || references.value.filter((ref) => Number(ref.id) !== target);
            };            const __clearReferences = async () => {
                if (!sessionId.value) {
                    references.value = [];
                    return;
                }
                const payload = await api(
                    '/api/chat/sessions/' + encodeURIComponent(sessionId.value)
                    + '/references',
                    { method: 'DELETE' });
                references.value = (payload && payload.references) || [];
            };
            // 模板里用的公开名字。
            //
            // 注意：这里**不能**用 ``__removeReference`` 这样的名字。
            // Vue 的全局构建用 ``with(_ctx)`` 编译模板，渲染代理的
            // ``has`` 陷阱会把带下划线开头的标识符判成「不是 setup
            // 绑定」，于是模板表达式直接抛 ReferenceError，整个面板
            // 渲染成 ``<!---->``（一片空白）。
            //
            // 下面这几个 ``__xxx`` 只通过 JS（bridge）调用，不进模板，
            // 所以不受影响。
            function removeReference(id) {
                // 批量模式下的批量绑定 —— 移除引用要**同时**把它从池子里
                // 拿掉，否则池子和助手又对不上了。
                if (isBatchMode() && batchBoundIds.has(Number(id))) {
                    removeBatchBinding(id);
                }
                __removeReference(id);
            }
            // 注：这里不要再定义 clearReferences —— 它在 setup 前段已定义
            // （批量模式下还要清画布图池）。同名函数声明后者会覆盖前者，
            // 会让「全部清空」只清服务端引用、图池残留。

            /**
             * 挑图面板里选了一张图 —— 钉进输入框。
             *
             * 走的是和「@ 引用到对话」同一条路（服务端持久化），
             * 所以两条入口的引用是一份东西。
             */
            function pickImage(image) {
                if (!image || !image.id) return;
                // 引用存服务端，失败时得告诉用户 —— 否则面板里的图看着
                // 「选中了」，实际根本没钉进去。
                Promise.resolve(__setReference(image)).catch(() => {
                    if (typeof window.showToast === 'function') {
                        window.showToast('引用失败：无法保存到对话');
                    }
                });
            }

            // 模板里用的公开名字。
            //
            // 注意：这里**不能**用 ``__removeReference`` 这样的名字。
            // Vue 的全局构建用 ``with(_ctx)`` 编译模板，渲染代理的
            // ``has`` 陷阱会把带下划线开头的标识符判成「不是 setup
            // 绑定」，于是模板表达式直接抛 ReferenceError，整个面板
            // 渲染成 ``<!---->``（一片空白）。
            //
            // 下面这几个 ``__xxx`` 只通过 JS（bridge）调用，不进模板，
            // 所以不受影响。
            const __setScope = (value) => {
                scope.value = value;
                loadScopeSummary();
            };
            const __refreshScopeLabels = () => {
                // The shell owns the scope labels (it reads the gallery
                // context) — ask it to refresh them.
                if (window.MagpieChat && typeof window.MagpieChat.refreshScopeLabels === 'function') {
                    window.MagpieChat.refreshScopeLabels();
                }
            };
            const __reloadModel = () => loadModel();

            /**
             * 引导式创建技能：新建一个 ``skill-creator`` 会话。
             *
             * 用**新会话**而不是当前会话 —— 引导过程有十来轮问答，
             * 混进用户正在聊的对话里会两头不自在。
             *
             * 服务端不靠请求体里的 ``agentName`` 决定用哪个 Agent ——
             * 它读的是会话上存的 ``agent_name``（``chat/routes.py`` 的
             * ``body.get("agentName") or session.get("agentName")``）。
             * 所以建会话时带上 ``agentName`` 就够了。
             */
            async function __startSkillWizard() {
                const payload = await api('/api/chat/sessions', {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                        agentName: 'skill-creator',
                        title: '创建技能',
                    }),
                });
                const session = payload.session || {};
                sessionId.value = session.id || '';
                title.value = session.title || '创建技能';
                timeline.value = [];
                error.value = '';
                persistedTurns.clear();
                finishedTurns.clear();
                ensureStream().reset();
                ensureStream().connect(sessionId.value);
                historyOpen.value = false;
                references.value = [];
                await loadSessions();

                // The opening message goes into the **input box**, not out
                // to the model. It is a USER message on purpose: the
                // assistant answers with its own first question. Sending it
                // as the assistant's own message would mean the model never
                // gets to speak first.
                //
                // 填进去而不是直接发出去：用户多半想先改几个字（技能叫什
                // 么、做什么用），而且手抖一下就白花一次模型调用。
                // 由用户自己按下发送。
                inputText.value = '我想创建一个新技能，请一步步问我。';
                // The composer watches ``modelValue`` and resizes itself, so
                // the textarea only needs the focus -- the user can carry on
                // typing right where the sentence left off.
                await nextTick();
                const input = document.querySelector('.chat-composer .chat-input');
                if (input) input.focus();
                showChatToast('已填入输入栏，按发送开始创建技能');
            }

            /**
             * Is the open session the skill-creation one?
             *
             * The wizard writes a skill to disk; the skill list has to
             * be refreshed so the new skill can be picked immediately.
             */
            function isWizardSession() {
                const session = sessions.value.find(
                    (item) => item.id === sessionId.value);
                return !!session && session.agentName === 'skill-creator';
            }

            /**
             * 面板打开时的启动流程。
             *
             * 单独抽成一个函数，是为了能**单独测它** —— ``onMounted``
             * 里注册的回调在测试里不会自动触发。
             */
            async function startup() {
                await loadModel();
                await loadSkills();
                // 订阅技能库的变更广播 —— 技能管理窗口里改了技能，
                // 输入栏的上拉菜单要立刻跟着变。
                const store = window.MagpieSkillStore;
                if (store && typeof store.subscribe === 'function') {
                    unsubscribeSkills = store.subscribe(onSkillsChanged);
                }
                // 订阅工作区模式 —— 助手要知道自己处在「批量画布模式」
                // 还是「普通模式」，自动同步只在前者生效。
                bindWorkspaceListener();
                // 订阅池子变更 —— 画布那边改了池子，助手跟着对齐引用。
                bindPoolListener();
                // 订阅画布文本会话变更 —— 画布切会话/新建时助手跟随同一条。
                bindBatchChatSessionListener();
                // 欢迎界面要知道当前检索范围里有多少张图 —— 先拿它，
                // 面板打开时就不是空白了。
                bindScopeListener();
                await loadScopeSummary();
                await loadSessions();
                // 上一轮留下的空会话（建了但没说话）清掉 —— 刷新页面
                // 不该看到一堆「新对话 / 0 条消息」。
                await purgeEmptySessions();
                // 刷新之后一律停在**新对话**界面。
                //
                // 以前这里会打开最近一个会话（``sessions[0]``），于是刷新
                // 一次就跳回上一段对话 —— 用户明明只想「重新开始」，却
                // 被塞进了旧上下文里，继续说话容易串到别的题材上。
                //
                // 历史还在（历史菜单里能翻回去），但**当前**窗口永远是
                // 干净的空对话 —— 欢迎界面、光球、引导列表，都指向「从
                // 这里开始」。
                await newSession();
                // 批量模式下刷新回来要跟随画布的文本会话 —— 上面的
                // newSession 落在了空会话上，画布的广播可能已发过，
                // 主动拉一次对齐（不在批量模式时 pullBatchChatSession
                // 自己会跳过，不影响普通模式「停在新对话」的规矩）。
                pullBatchChatSession();
            }

            /**
             * 订阅工作区模式。
             *
             * 模式一变，助手立刻知道自己该不该自动绑定 —— 退出批量
             * 模式的那一刻，自动同步就停了。
             */
            function bindWorkspaceListener() {
                const ctx = window.MagpieGalleryContext;
                if (!ctx || typeof ctx.onWorkspaceChange !== 'function') return;
                workspaceMode.value = ctx.getWorkspaceMode
                    ? ctx.getWorkspaceMode() : 'gallery';
                unsubscribeWorkspace = ctx.onWorkspaceChange((mode) => {
                    workspaceMode.value = mode;
                    batchPoolTick.value += 1;
                    // 退出批量模式 —— 助手绑的那些引用还给用户。
                    if (mode !== 'batch') {
                        batchBoundIds.clear();
                        return;
                    }
                    // 进入批量模式 —— 把池子（含基准主图）拉过来对齐。
                    //
                    // 面板可能是**开着**才切进批量模式的（订阅时
                    // 回调已经跑过一次，那时候还不是批量模式）。
                    // 这里再拉一次，用户不用切来切去。
                    pullBatchPool();
                    pullBatchChatSession();
                });
            }

            /**
             * 订阅池子变更（画布 → 助手那半条链路）。
             *
             * 只有在批量模式下才真的去对齐 —— 普通模式下池子跟助手
             * 没关系，硬同步会把用户随手钉的图搅乱。
             */
            function onPoolEvent(event) {
                const detail = (event && event.detail) || {};
                batchPoolTick.value += 1;
                if (!isBatchMode()) return;
                syncBatchPoolToSession(detail.pool);
            }

            function bindPoolListener() {
                if (poolListenerBound) return;
                poolListenerBound = true;
                window.addEventListener('magpie:batch-pool', onPoolEvent);
            }

            /**
             * 画布文本生成的轮次在助手时间线里是「孤儿回答」时补拉历史。
             *
             * SSE 只带 agent.start 之后的回答增量，问题文本不在流里，
             * 所以画布里发的消息在助手这边只能先看到回答、看不到问题。
             * 检测到孤儿轮次就整会话重拉一次（reloadTimeline），问题
             * 气泡随历史一起回来，和画布侧显示完全一致。本画布自己
             * 发的消息先在时间线里有 pending 用户气泡，不会记孤儿，
             * 不会误触发。
             */
            async function maybeBackfillRemoteUserTurns() {
                if (!remoteOrphanTurnIds.size) return;
                // 流式进行中的轮次不能补拉：这一轮还没落库，历史里只有
                // 问题行、没有回答的 reasoning。全量替换会把正在实时
                // 累加的思考/正文冲掉（看起来就是「思考不流式」）。
                // 先记着，等这轮结束（turn.persisted 到达）再补拉。
                const turnsNow = stream.value
                    ? stream.value.state.turns : null;
                const finishedIds = Array.from(remoteOrphanTurnIds).filter((id) => {
                    const live = turnsNow ? turnsNow.get(id) : null;
                    return !live || live.status !== 'running';
                });
                if (!finishedIds.length) {
                    remoteBackfillRequested = true;
                    return;
                }
                finishedIds.forEach((id) => remoteOrphanTurnIds.delete(id));
                if (remoteBackfillInFlight) {
                    remoteBackfillRequested = true;
                    return;
                }
                remoteBackfillInFlight = true;
                const sidAtStart = sessionId.value;
                try {
                    await reloadTimelinePreservingLive();
                } catch (err) { /* 忽略，下次 onUpdate 还会再触发 */ }
                finally {
                    remoteBackfillInFlight = false;
                }
                if (remoteBackfillRequested
                        && String(sessionId.value || '') === String(sidAtStart || '')) {
                    remoteBackfillRequested = false;
                    maybeBackfillRemoteUserTurns();
                } else {
                    remoteBackfillRequested = false;
                }
            }

            /**
             * 全量拉历史但保住实时轮次：reloadTimeline 的整表替换只适合
             * 「重新生成/编辑」这类行已经变了的场景；远程补拉时实时流里
             * 可能还有更新的正文/思考，替换完立刻用 syncTimelineFromStream
             * 把实时轮次合并回去（mergeTurn 以实时为准）。
             */
            async function reloadTimelinePreservingLive() {
                await reloadTimeline();
                if (stream.value && sessionId.value) {
                    syncTimelineFromStream();
                }
            }

            let batchChatSessionListenerBound = false;

            /**
             * 画布绑定的文本会话变了 → 图库助手跟随同一条会话。
             *
             * 只在批量画布模式下跟随：普通模式下助手有自己的会话，
             * 不该被画布拽走。跟随时走 openSession（历史+流+引用全套
             * 都切对），已在同一会话则不动 —— 画布每次发送前的
             * ensure 也会广播同一 sid，靠画布侧去重 + 这里的守卫双保险。
             * 注意：用户在助手侧手动新建对话后 sessionId 会变，
             * 下次画布会话变化（切画布/新建/切历史）会重新跟随回来。
             */
            function onBatchChatSessionEvent(event) {
                const detail = (event && event.detail) || {};
                const targetSid = String(detail.sessionId || '');
                if (!targetSid) return;
                if (!isBatchMode()) return;
                if (String(sessionId.value || '') === targetSid) return;
                openSession(targetSid).catch(() => {});
                // 顺手刷新标题/历史列表（含这条画布会话）。
                loadSessions();
            }

            function bindBatchChatSessionListener() {
                if (batchChatSessionListenerBound) return;
                batchChatSessionListenerBound = true;
                window.addEventListener('magpie:batch-chat-session',
                    onBatchChatSessionEvent);
            }

            /**
             * 主动拉一次画布当前会话并跟随（广播错过时的兜底）。
             *
             * 广播是画布 → 助手的单向通知：助手晚挂监听、或刚刷新完
             * 被 startup 的 newSession() 带到空会话上时，广播已经发过
             * 了，只能自己来拉。画布还没加载完（没有 skillSessionId）
             * 时不动 —— 它绑定完成会自己广播。
             */
            function pullBatchChatSession() {
                if (!isBatchMode()) return;
                const canvas = window.MagpieBatchCanvas;
                if (!canvas || !canvas.state) return;
                const targetSid = String(canvas.state.skillSessionId || '');
                if (!targetSid) return;
                if (String(sessionId.value || '') === targetSid) return;
                openSession(targetSid).catch(() => {});
                loadSessions();
            }

            onMounted(startup);

            // 面板被拆掉重建时（对话抽屉关掉再打开）Vue 会卸载这个
            // 应用。订阅必须跟着卸载 —— 否则每次重开面板都多一个
            // 监听器，技能库变一次就多刷一次列表。
            onUnmounted(() => {
                // 面板重建时退订全部监听，避免重复同步与内存泄漏。
                if (poolListenerBound) {
                    window.removeEventListener('magpie:batch-pool', onPoolEvent);
                    poolListenerBound = false;
                }
                if (batchChatSessionListenerBound) {
                    window.removeEventListener('magpie:batch-chat-session',
                        onBatchChatSessionEvent);
                    batchChatSessionListenerBound = false;
                }
                if (typeof unsubscribeSkills === 'function') {
                    unsubscribeSkills();
                    unsubscribeSkills = null;
                }
                if (typeof unsubscribeWorkspace === 'function') {
                    unsubscribeWorkspace();
                    unsubscribeWorkspace = null;
                }
            });

            return {
                sessionId, title, model, modelName, scope, sending, sessions,
                historySessions, historyOpen, inputText, attachments, references,
                timeline, error, listEl, skills, selectedSkills,
                scopeCount, scopeCovers, scopeName, scopeFolderId, scopeLabel,
                hasProject, greeting, capabilities,
                workspaceMode, batchPoolImages, batchContextLabel,
                batchMainImageId,
                toggleBatchMode,
                removeBatchBinding, syncBatchPoolToSession, pullBatchPool,
                loadSessions, newSession, openSession, renameSession, deleteSession,
                isEmptySession, discardEmptySession,
                syncCurrentTitle,
                uploadFiles, removeAttachment, retryAttachment,
                send, stop, regenerate, editMessage, isPersisted,
                previewAsset, setScope, onScroll,
                fillComposer, showChatToast,
                handleBatchAction,
                reloadTimeline, loadSkills, toggleSkill, openSkillManager,
                toggleFavorite, renameSkill, openSkillCreator, openSkillStudio,
                pickCapability, loadScopeSummary, startup,
                handleBatchExtracted,
                openBatchCard, runBatchExtract, saveBatchCard,
                dismissBatchCard, removeStagedImage, commitStagedImages,
                switchToBatchCanvas, restoreStagedImages,
                __setReference, __removeReference, __clearReferences,
                removeReference, clearReferences, pickImage, loadReferences,
                clearServerReferences,
                __setScope, __refreshScopeLabels, __reloadModel,
                __startSkillWizard,
            };
        },
        template: `
            <div class="chat-app">
                <div class="chat-head">
                    <div class="chat-head-main">
                        <div class="chat-title">{{ title }}</div>
                        <div class="chat-subtitle">图库助手</div>
                    </div>
                    <div class="chat-head-actions">
                        <!-- New session -- an ICON button (a pencil), not a
                             text pill: the header only has room for a
                             row of small square buttons. -->
                        <button class="chat-icon-btn" title="新建对话"
                                aria-label="新建对话" @click="newSession">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                 stroke-width="1.9" stroke-linecap="round"
                                 stroke-linejoin="round" aria-hidden="true">
                                <path d="M12 20h9"/>
                                <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/>
                            </svg>
                        </button>
                        <!-- The history button anchors a DROPDOWN menu
                             (not a panel that pushes the message list
                             down): the anchor is the positioning context
                             for the menu, so the menu grows out of the
                             button the user clicked. -->
                        <div class="chat-history-anchor">
                            <button class="chat-icon-btn" :class="{ 'is-active': historyOpen }"
                                    title="历史对话" @click="historyOpen = !historyOpen">&#9776;</button>
                            <HistoryDrawer :sessions="historySessions" :active-id="sessionId"
                                           :open="historyOpen"
                                           @new="newSession" @select="openSession"
                                           @rename="renameSession" @delete="deleteSession"
                                           @close="historyOpen = false" />
                        </div>
                    </div>
                </div>

                <div class="chat-scope" id="chat-panel-scope">
                    <button class="chat-scope-btn" :class="{ 'is-active': scope === 'current' }"
                            @click="setScope('current')">
                        <span class="chat-scope-dot"></span><span id="chat-scope-current">当前项目</span>
                    </button>
                    <button class="chat-scope-btn" :class="{ 'is-active': scope === 'all' }"
                            @click="setScope('all')">
                        <span id="chat-scope-all">全局主图库</span>
                    </button>
                    <!-- 「批量画布模式」胶囊 —— 自动同步的总开关。
                         点一下同时切左侧视图和工作区模式：只切一个的话，
                         两端会对不上（左边是画布，右边还是普通模式）。 -->
                    <button class="chat-mode-pill"
                            :class="{ 'is-on': workspaceMode === 'batch' }"
                            title="切到批量画布模式：参考图池与助手自动双向绑定"
                            @click="toggleBatchMode">
                        <span class="chat-mode-dot"></span>批量画布模式
                    </button>
                </div>

                <div class="chat-messages" ref="listEl" @scroll="onScroll">
                    <div class="chat-error-banner" v-if="error">{{ error }}</div>

                    <!-- 欢迎界面：对话是空的时候显示。光球表示引擎就绪，
                         下面一行标题把用户推向输入框，再下面是助手能做的
                         几件事 —— 点一条只是填进输入框，由用户自己发送。 -->
                    <EmptyState v-if="!timeline.length && !sending"
                                :greeting="greeting"
                                :scope-label="scopeLabel"
                                :count="scopeCount"
                                :has-project="hasProject"
                                :covers="scopeCovers"
                                :capabilities="capabilities"
                                @pick="pickCapability"
                                @batch="openBatchCard" />

                    <!-- One alternating timeline: my message, the answer,
                         my next message, ... The order comes from the
                         server's message list, so the panel reads exactly
                         like the conversation was had. -->
                    <template v-for="(entry, index) in timeline" :key="entry.kind + '-' + index">
                        <!-- 批量生图的卡片。
                             它是一条**独立**的 entry —— 不是用户消息，也
                             不是助手消息，所以不能落进下面的 else-if
                             链里（那两条分支各要一种 entry 形状）。 -->
                        <div class="chat-batch-entry" v-if="entry.kind === 'batch'">
                            <BatchCard :card="entry.card"
                                       :busy="entry.card.busy"
                                       :staged="entry.card.staged"
                                       :committing="entry.card.committing"
                                       @extract="(payload) => runBatchExtract(entry.card.localId, payload)"
                                       @dismiss="dismissBatchCard(entry.card.localId)"
                                       @remove="(index) => removeStagedImage(entry.card.localId, index)"
                                       @commit="commitStagedImages(entry.card.localId)" />
                        </div>
                        <UserMessage v-else-if="entry.kind === 'user'" :message="entry.user"
                                     :editable="isPersisted(entry.user)"
                                     @preview-image="previewAsset"
                                     @edit="(text) => editMessage(entry, text)" />
                        <AssistantMessage v-else
                                          :turn="entry.turn"
                                          @preview="previewAsset"
                                          @stop="stop"
                                          @regenerate="regenerate(entry.turn)"
                                          @reference="pickImage"
                                          @fill-composer="fillComposer"
                                          @batch-action="handleBatchAction" />
                    </template>
                </div>

                <!-- 再开一张批量生图卡片的入口。
                     欢迎界面里那条引导只在**空会话**时可见 —— 聊了几轮
                     之后就找不到了。但提取这件事恰恰是聊着聊着才想干的
                     （看到某个 listing，想照着它的版式裂变一批）。所以
                     这里留一个常驻的入口。 -->
                <div class="chat-batch-launch" v-if="timeline.length">
                    <button class="chat-batch-launch-btn" type="button"
                            @click="openBatchCard">
                        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                             stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"
                             aria-hidden="true">
                            <path d="M4.5 19.5h15"/>
                            <path d="M7.5 19.5v-6"/>
                            <path d="M12 19.5V6"/>
                            <path d="M16.5 19.5v-9"/>
                        </svg>
                        <span>批量生图</span>
                    </button>
                </div>

                <!-- 批量画布模式专属：
                     上下文状态条 —— 助手现在自动引用的是哪一批图。

                     这里**只留一行文字**。以前底下还跟着一排缩略图，
                     但那排缩略图跟输入栏里的「引用」是**同一批图** ——
                     同一件事显示两遍，占地方不说，还让人以为点的是两
                     个不同的东西。引用本身在输入栏里有（带图库 id 和
                     文件名），要看图去那儿看。

                     这里**不再有**批量 Skill 的快捷胶囊。以前有
                     「✨ 批量生词」/「🎨 仅参考光影场景」两个按钮，但
                     它们跟输入栏的技能菜单是同一件事，摆两处只会让人
                     不知道该点哪个 —— 而且按钮是写死的两个，用户没法
                     选自己别的批量技能。要用批量技能，从输入栏的技能
                     菜单里挑（常驻技能，跟着每条消息走）。 -->
                <div class="chat-batch-context" v-if="workspaceMode === 'batch'">
                    <div class="chat-batch-context-bar">
                        <!-- 回形针图标用**内联 SVG**，不用 emoji。
                             emoji 靠系统字体渲染 —— Windows / Linux / macOS
                             各画各的，有的机器上还会掉成豆腐块（乱码）。
                             SVG 的字形是我们自己画的，任何机器上都一样。 -->
                        <span class="chat-batch-context-icon" aria-hidden="true">
                            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor"
                                 stroke-width="1.9" stroke-linecap="round"
                                 stroke-linejoin="round">
                                <path d="M21.44 11.05 12.25 20.24a6 6 0 0 1-8.49-8.49l9.19-9.19a4 4 0 0 1 5.66 5.66l-9.2 9.19a2 2 0 0 1-2.83-2.83l8.49-8.48"/>
                            </svg>
                        </span>
                        <span class="chat-batch-context-text">{{ batchContextLabel }}</span>
                    </div>
                </div>

                <Composer v-model="inputText"
                          :model-name="modelName"
                          :sending="sending"
                          :attachments="attachments"
                          :references="references"
                          :main-image-id="batchMainImageId"
                          :skills="skills"
                          :selected-skills="selectedSkills"
                          :folder-id="scopeFolderId"
                          @send="send" @stop="stop"
                          @pick-file="uploadFiles" @paste-files="uploadFiles"
                          @drop-files="uploadFiles"
                          @remove-attachment="removeAttachment"
                          @retry-attachment="retryAttachment"
                          @remove-reference="removeReference"
                          @clear-references="clearReferences"
                          @pick-image="pickImage"
                          @toggle-skill="toggleSkill"
                          @toggle-favorite="toggleFavorite"
                          @rename-skill="renameSkill"
                          @create-skill="openSkillCreator"
                          @open-skills="openSkillManager"
                          @open-studio="openSkillStudio"
                          @preview-reference="previewAsset" />
            </div>
        `,
    };

    function mount() {
        const host = document.getElementById('chat-app');
        if (!host) return;
        const app = createApp(App);
        const instance = app.mount(host);
        window.MagpieChatApp = instance;
        // The bridge talks to the mounted instance.
        bridge._app = instance;
        bindConfigChanged();
    }

    // The model badge in the composer reads the ACTIVE preset's text route
    // (``/api/chat/models``). That value only changes when the user edits a
    // preset in the API-config panel, which fires ``magpie:config-changed``.
    // Without this listener the badge kept showing the model from the moment
    // the panel was mounted — the user had to reload the page to see the
    // preset they had just changed.
    //
    // The event is dispatched on ``document`` by api-config.js and on
    // ``window`` by api-config-discovery.js, so both are observed.
    let configListenerBound = false;
    function bindConfigChanged() {
        if (configListenerBound) return;
        configListenerBound = true;
        const reload = () => {
            if (typeof bridge.reloadModel === 'function') bridge.reloadModel();
        };
        document.addEventListener('magpie:config-changed', reload);
        window.addEventListener('magpie:config-changed', reload);
        // 设置窗关掉/切回来时再同步一次：有些保存路径在设置窗内完成，
        // 用户看不到面板有没有跟上，回来聚焦时拉一次最稳（一个 GET）。
        window.addEventListener('focus', reload);
        document.addEventListener('visibilitychange', () => {
            if (!document.hidden) reload();
        });
    }

    // The panel shell (gallery-chat.js) needs to push state into the Vue
    // app: referencing a gallery image, switching the search scope, and
    // refreshing the scope labels. This bridge is how they talk.
    const bridge = {
        _app: null,
        _stream: null,
        setReference(asset) {
            if (bridge._app) return bridge._app.__setReference(asset);
            return Promise.resolve();
        },
        removeReference(id) {
            if (bridge._app) return bridge._app.__removeReference(id);
            return Promise.resolve();
        },
        clearReferences() {
            if (bridge._app) return bridge._app.__clearReferences();
            return Promise.resolve();
        },
        setScope(value) {
            if (bridge._app) bridge._app.__setScope(value);
        },
        refreshScopeLabels() {
            if (bridge._app) bridge._app.__refreshScopeLabels();
        },
        reloadModel() {
            if (!bridge._app) return;
            try {
                bridge._app.__reloadModel();
            } catch (err) {
                // The Vue app was unmounted (the panel was torn down and
                // rebuilt). The next mount runs `loadModel()` again, so the
                // badge is still correct — there is nothing to recover here.
            }
        },
        /**
         * Start the guided skill creation.
         *
         * It opens a NEW session with the ``skill-creator`` agent, so
         * the walkthrough does not pollute whatever the user was talking
         * about. The opening question is **filled into the input box** —
         * the user reads it, maybe edits it, and presses send. Everything
         * after that is a normal conversation.
         */
        startSkillWizard() {
            if (bridge._app) return bridge._app.__startSkillWizard();
            return Promise.resolve();
        },
        getStream() {
            return bridge._stream;
        },
    };

    window.MagpieChatMount = mount;
    window.MagpieChatBridge = bridge;
})();
