/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 数据加载

和后端说话：加载画布、加载参考图池、落库参考图池、建画布。

   这一段是**分段脚本** —— 它不是一个自足的模块，而是一段会被
   拼进同一个闭包执行的代码。拼接之后，顶层的 ``const`` /
   ``function`` 在所有分段之间**互相可见**（和拆分之前一样）。

   怎么加新的一段：在 ``magpie/static/batch-canvas/`` 下建一个
   ``.js`` 文件，照这个形状写，然后在 ``gallery.html`` 里加一个
   ``<script>`` —— 顺序按依赖排（底层在前）。
   ═══════════════════════════════════════════════════════════════════ */

// 分段登记表 —— 第一个加载的分段把它建出来。
window.MagpieBatchCanvasParts = window.MagpieBatchCanvasParts || [];

window.MagpieBatchCanvasParts.push(
    function (window) {

    /* ── 数据加载 ─────────────────────────────── */
    /* ── 数据加载 ──────────────────────────────────────────────── */

    function loadCanvases() {
        return api('/api/batch/canvases').then((data) => data.canvases || []);
    }

    // 异步加载的递增序号 —— 切画布 / 快速连续重载时，迟到的旧响应
    // 绝不能覆盖新画布的数据（cards / params / globalPrompt / pool）。
    let canvasScrollInitialized = false;
    let loadCanvasSeq = 0;

    /**
     * 加载一张画布。
     *
     * ``replaceParams`` 为真时，画布级的参数是**整体替换**而不是
     * 合并。
     *
     * 为什么需要这个开关：切到**另一张**画布时，那张画布自己的参数
     * 才是权威 —— 如果把上一张的参数合并进来，用户在上一张设的
     * 「1:1 / 2 张」会跟着渗到新画布上，而新画布明明存的是
     * 「3:4 / 1 张」。
     *
     * 但**刷新**同一张画布时要合并 —— 那样才不会丢掉「加载期间
     * 用户刚改的参数」。
     */
    function loadCanvas(canvasId, replaceParams) {
        if (!canvasId) return Promise.resolve(null);
        const seq = ++loadCanvasSeq;
        const requestedId = String(canvasId);
        const isStale = () => seq !== loadCanvasSeq
            || String(State.canvasId || '') !== requestedId;
        // 同一张画布里的重载（加卡、生成完成、分发卡片……）要保留滚动；
        // 只有换画布 / 首次加载才回到顶部。回顶要在拿到数据、确认
        // 这次响应仍然有效之后登记，避免被别的异步重画提前消费掉。
        return api('/api/batch/canvases/' + encodeURIComponent(canvasId))
            .then((data) => {
                if (isStale()) return null;
                State.canvas = data.canvas || null;
                State.cards = (State.canvas && State.canvas.cards) || [];
                reindexCards();
                // 卡片是**整份换掉**的 —— 所以「哪几张卡正展开着」得
                // 自己记一下。
                //
                // 为什么要在意：全局提示词实时同步之后会重画整个画布，
                // 如果用户正在某张卡的提示词框里打字，那张卡的展开
                // 状态一丢，光标就没了、刚打的字也不见了。
                const expandedIds = {};
                State.cards.forEach((card) => {
                    if (card.expanded) expandedIds[card.id] = true;
                });
                State.cards.forEach((card) => {
                    card.expanded = !!expandedIds[card.id];
                });
                // 「每张卡翻到第几张」是按卡片 id 记的 —— 换画布 / 卡片
                // 被整批替换之后，旧 id 的记录就是垃圾。留着不仅白占
                // 内存，万一 id 被复用还会把预览指到一张不相干的图上。
                if (State.previewImageByCard) {
                    const alive = {};
                    State.cards.forEach((card) => { alive[card.id] = true; });
                    Object.keys(State.previewImageByCard).forEach((id) => {
                        if (!alive[id]) delete State.previewImageByCard[id];
                    });
                }
                // 画布级的参数是持久化的 —— 刷新页面还在。
                if (State.canvas && State.canvas.params) {
                    if (replaceParams) {
                        // 换画布 —— 这张画布存什么就是什么。
                        // 「型号」和「数量」兜个底：空画布上也得有个
                        // 能用的默认值。
                        const stored = State.canvas.params || {};
                        State.params = {
                            model: stored.model || defaultModel(),
                            count: stored.count || 1,
                        };
                        Object.keys(stored).forEach((key) => {
                            if (key === 'model' || key === 'count') return;
                            State.params[key] = stored[key];
                        });
                    } else {
                        State.params = Object.assign({}, State.params,
                            State.canvas.params);
                    }
                }
                // 全局提示词也持久化 —— 它和「已经套用到卡片上的那
                // 一版」一起读回来，界面才知道是不是「改了还没套用」。
                if (State.canvas) {
                    State.globalPrompt = State.canvas.globalPrompt || '';
                    State.globalPromptApplied =
                        State.canvas.globalPromptApplied || '';
                }
                // 加载这张画布绑定的文本对话会话 —— 刷新 / 切回来对话都在。
                bindSkillSession(State.canvas);
                // 参数是**型号专属**的 —— 存的型号换了，参数也要跟着
                // 换成那个型号支持的那一套。画布自己存下来的值优先
                // （那是用户在这块画布上定的默认值）。
                applyModelParams(currentModel(), false);
                if (replaceParams || !canvasScrollInitialized) {
                    resetCanvasScroll(canvasId);
                    canvasScrollInitialized = true;
                }
                // 同一帧里排着的全量重画在这里兑现，避免它带着旧
                // 滚动位置（或换画布回顶标记）晚到一步把位置写乱。
                flushRender();
                render();
                // 卡片的状态跟着队列走 —— 刷新页面后正在跑的那张卡
                // 还是要显示进度卡，而不是退回「待生成」。
                syncFromQueue();
                return State.canvas;
            })
            // 目标项目跟着用户当前所在的项目走 —— 画布是持久的，
            // 但用户在哪个项目里工作，图就该落在那里。
            .then((data) => {
                if (isStale() || !data) return null;
                return syncCanvasFolder()
                    .then(() => loadPool(requestedId))
                    .then(() => State.canvas);
            });
    }

    /**
     * 广播当前池子给助手侧。
     *
     * 助手订阅了这个事件 —— 收到就把自己绑的引用对齐到池子。
     *
     * **加载完也要广播**：助手面板可能已经开着（或者用户之后才
     * 打开），池子是从库里拉回来的，不广播的话助手根本不知道
     * 池子里有图 —— 基准主图也就永远同步不过去。
     */
    function broadcastPool() {
        window.dispatchEvent(new CustomEvent('magpie:batch-pool', {
            detail: { canvasId: State.canvasId, pool: State.pool },
        }));
    }

    /**
     * 把参考图池拉回来。
     *
     * 池子落库，所以刷新页面 / 换会话回来它都还在 —— 不然「自动绑定」
     * 每次刷新都要用户重来一遍。
     */
    function loadPool(expectedCanvasId) {
        const target = expectedCanvasId === undefined
            ? State.canvasId : expectedCanvasId;
        if (!target) return Promise.resolve(null);
        return api('/api/batch/canvases/' + encodeURIComponent(target)
            + '/pool')
            .then((data) => {
                if (String(State.canvasId || '') !== String(target)) return null;
                if (data && data.pool) State.pool = data.pool;
                scheduleRender();
                // 拉回来的池子也要广播 —— 助手那边要照着它对齐引用
                // （尤其是基准主图）。
                broadcastPool();
                return State.pool;
            })
            .catch((err) => {
                // 拉不到池子**不能白屏** —— 画布照常渲染，只是池子是空的。
                console.warn('[magpie] 参考图池加载失败', err);
                return null;
            });
    }

    /**
     * 整池存回服务端，并向助手侧广播。
     *
     * 覆盖写而不是增量 —— 两端（画布 / 助手）各自持有快照，增量合并
     * 迟早会把池子改乱。覆盖写让「最后一次写入为准」。
     *
     * 去抖策略是**首发 + 尾随合并**：第一次调用立刻发出去（用户看到
     * 的操作马上落库），400ms 窗口里后续的调用只在窗口末尾补发一次。
     * 连续切换选中 / 连续删图时，N 次操作最多变成 2 次请求，而不是 N 次。
     */
    let _poolSaveTimer = null;
    let _poolSavePending = [];
    let _poolSaveSeq = 0;
    let _poolSaveInFlight = false;
    let _poolSaveTrailingNeeded = false;
    let _poolSaveTrailingResolvers = [];

    function savePoolNow() {
        if (!State.canvasId) {
            return ensureCanvas()
                .then(() => savePoolNow())
                .catch((err) => {
                    console.warn('[magpie] 池子保存失败', err);
                });
        }
        const target = String(State.canvasId);
        if (_poolSaveInFlight) {
            // 上一次 PUT 还在飞 —— 排队等它落地再存当前快照，
            // 避免两次 PUT 在服务端乱序、旧池子盖掉新池子。
            _poolSaveTrailingNeeded = true;
            return new Promise((resolve) => {
                _poolSaveTrailingResolvers.push(resolve);
            });
        }
        _poolSaveInFlight = true;
        const seq = ++_poolSaveSeq;
        return api('/api/batch/canvases/' + encodeURIComponent(target)
            + '/pool', {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                mainImageId: mainImageId(),
                refs: poolRefs().map((ref) => ({
                    id: ref.id, code: ref.code, category: ref.category,
                    slotType: ref.slotType || 'ref',
                    label: ref.label, selected: ref.selected !== false,
                    group: ref.group || 0,
                    isLastInGroup: !!ref.isLastInGroup,
                    width: ref.width || null,
                    height: ref.height || null,
                })),
            }),
        }).then((data) => {
            // 切走画布后迟到的回包不得写回当前画布的池子 / 广播。
            if (String(State.canvasId || '') !== target
                || seq !== _poolSaveSeq) return;
            if (data && data.pool) State.pool = data.pool;
            // 广播给助手侧 —— 它在批量模式下会跟着更新绑定。
            broadcastPool();
            scheduleRender();
        }).catch((err) => {
            console.warn('[magpie] 池子保存失败', err);
            if (String(State.canvasId || '') === target) {
                toast('参考图池没能存住', 'error');
            }
        }).then(() => {
            _poolSaveInFlight = false;
            if (_poolSaveTrailingNeeded) {
                _poolSaveTrailingNeeded = false;
                const resolvers = _poolSaveTrailingResolvers;
                _poolSaveTrailingResolvers = [];
                savePoolNow().then(() => resolvers.forEach((done) => done()));
            }
        });
    }

    /** 放弃旧画布尚未发出的去抖保存（切画布 / 新建画布前调用）。 */
    function cancelPendingPoolSave() {
        if (_poolSaveTimer) {
            window.clearTimeout(_poolSaveTimer);
            _poolSaveTimer = null;
        }
        _poolSaveSeq += 1;
        _poolSavePending.forEach((done) => done());
        _poolSavePending = [];
    }

    function flushPoolSave() {
        _poolSaveTimer = null;
        const resolvers = _poolSavePending;
        _poolSavePending = [];
        return savePoolNow().then(() => {
            resolvers.forEach((done) => done());
        });
    }

    function savePool() {
        if (!State.canvasId) {
            return savePoolNow();
        }
        const target = String(State.canvasId);
        const flush = () => {
            if (String(State.canvasId || '') !== target) {
                cancelPendingPoolSave();
                return Promise.resolve();
            }
            return flushPoolSave();
        };
        if (_poolSaveTimer) {
            // 窗内再次调用 —— 只合并，不立刻发。
            window.clearTimeout(_poolSaveTimer);
            _poolSaveTimer = window.setTimeout(flush, 400);
            return new Promise((resolve) => {
                _poolSavePending.push(resolve);
            });
        }
        // 第一次：立刻发，并开一个窗口合并后面的。
        const promise = savePoolNow();
        _poolSaveTimer = window.setTimeout(() => {
            _poolSaveTimer = null;
            if (_poolSavePending.length) flush();
        }, 400);
        return promise;
    }

    /**
     * 图库当前所在的**项目**（folder id）。
     *
     * 批量画布生成的图要落进这个项目 —— 跟输入栏生成的图是同一条
     * 链路，**去哪儿必须一致**。用户在图库里选中了项目 A，
     * 画布上生成的图就该落在 A 里，而不是散在「所有图片」里。
     *
     * 没有项目（用户停在「所有图片」）时是 ``null`` —— 图落进未分类库。
     */
    function currentFolderId() {
        const context = window.MagpieGalleryContext;
        if (!context || typeof context.getFolderId !== 'function') return null;
        const id = context.getFolderId();
        if (id === null || id === undefined || id === '') return null;
        const value = Number(id);
        return Number.isFinite(value) ? value : null;
    }

    function ensureCanvas() {
        if (State.canvasId) return Promise.resolve(State.canvasId);
        // 建画布时就把**当前项目**记在画布上 —— 它是持久的，
        // 明天再打开这张画布，图还该落进同一个项目。
        const folderId = currentFolderId();
        return api('/api/batch/canvases', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: '批量画布 ' + new Date().toLocaleString(),
                folderId: folderId,
            }),
        }).then((data) => {
            State.canvasId = data.canvas.id;
            State.canvas = data.canvas;
            // 新建的画布是空的 —— 界面该从顶部开始。
            resetCanvasScroll(State.canvasId);
            if (window.MagpieUiState) {
                window.MagpieUiState.write('batch.canvasId', State.canvasId);
            }
            scheduleRender();
            return State.canvasId;
        });
    }

    /* ── syncCanvasFolder ─────────────────────────────── */
    /**
     * 把画布的**目标项目**同步成用户当前所在的项目。
     *
     * 画布记着的项目是**持久的**（明天再打开还是它），但用户
     * 今天可能在一个别的项目里工作 —— 这时该以**用户现在在哪**
     * 为准：他在项目 B 里，生成的图就该落在 B。
     *
     * 所以每次画布加载完都同步一次。同步的是「用户当前所在」，
     * 不是「画布原来记着的」—— 反过来会把用户的当前选择冲掉。
     */
    function syncCanvasFolder() {
        if (!State.canvasId) return Promise.resolve(null);
        const folderId = currentFolderId();
        const canvas = State.canvas || {};
        // 已经一致了 —— 不用发请求。
        if ((canvas.folderId || null) === (folderId || null)) {
            return Promise.resolve(canvas);
        }
        return api('/api/batch/canvases/' + encodeURIComponent(State.canvasId)
            + '/folder', {
                method: 'PATCH',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ folderId: folderId }),
            }).then((data) => {
                if (data && data.canvas) State.canvas = data.canvas;
                return State.canvas;
            }).catch((err) => {
                // 同步失败不该挡住画布 —— 生成时还会再带一次 folderId。
                console.warn('[magpie] 画布目标项目同步失败', err);
                return State.canvas;
            });
    }

    });
