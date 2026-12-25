/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 渲染

把状态画成 DOM：区域级渲染（``renderRegions``）、rAF 合并重绘
（``scheduleRender``）、工具栏、提示词面板、参数条、参考图池。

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

    /* ── 渲染 ─────────────────────────────── */
    /* ── 渲染 ──────────────────────────────────────────────────── */

    /**
     * **待重画的区域** —— 帧内合并的账本。
     *
     * 为什么要有这个：一帧里可能有好几处代码都想重画画布
     * （比如「上传完成」→ ``render()``、「保存池子完成」→
     * ``render()``、「生成失败」→ ``render()``）。以前每一次都是
     * 一次**同步的全量重画** —— 同一个帧里重画三次，界面就闪三次，
     * DOM 也被拆了三次。
     *
     * 现在：所有请求都记在这张账上，等**下一帧**统一重画一次。
     * 一个帧里重画 3 次 → 只重画 1 次。
     */
    let pendingRegions = [];

    /**
     * 「**全部**重画」这个请求有没有挂上。
     *
     * 为什么不能拿 ``pendingRegions === null`` 表示「全部」：
     * ``null`` 同时也是「**没有**待办」的意思 —— 一帧跑完之后
     * 账本清空，也是 ``null``。于是「先请求全部、再请求某个区域」
     * 会被误判成「只有那个区域」，全量重画**丢了**。
     *
     * 单独一个布尔量，两种状态就不会打架。
     */
    let pendingAll = false;

    /** 已经排好的帧 —— 同一帧里只排一次。 */
    let frameHandle = null;

    /**
     * 排一次重画 —— 同一帧里的多次请求会**合并**成一次。
     *
     * @param {string[]|null} names 要重画的区域；``null`` = 全部。
     */
    function scheduleRender(names) {
        if (!names) {
            pendingAll = true;
        } else {
            names.forEach((name) => {
                if (pendingRegions.indexOf(name) < 0) {
                    pendingRegions.push(name);
                }
            });
        }
        if (frameHandle !== null) return;
        frameHandle = raf(function () {
            frameHandle = null;
            const todo = pendingAll ? null : pendingRegions.slice();
            pendingAll = false;
            pendingRegions = [];
            if (todo === null) {
                render();
            } else {
                renderRegions(todo);
            }
        });
    }

    /**
     * 立刻兑现**待处理**的重画请求。
     *
     * 什么时候需要：有一处代码在重画之后要**马上**读 DOM
     * （量尺寸、把焦点还给某个输入框）。这时候不能等下一帧 ——
     * 得先把排队的重画**做掉**。
     *
     * 没有待处理的重画时它什么也不做 —— 只是一次廉价的检查。
     */
    function flushRender() {
        if (!pendingAll && !pendingRegions.length) return;
        const todo = pendingAll ? null : pendingRegions.slice();
        pendingAll = false;
        pendingRegions = [];
        if (frameHandle !== null) {
            cancelFrame(frameHandle);
            frameHandle = null;
        }
        if (todo === null) {
            render();
        } else {
            renderRegions(todo);
        }
    }

    /**
     * ``requestAnimationFrame`` —— 没有就退回 ``setTimeout``。
     *
     * 为什么要有这层兜底：``requestAnimationFrame`` 在**后台标签页**
     * 里不会触发（浏览器会把它挂起）。画布可能正好在后台等着
     * 队列跑完 —— 那时候用户切回来看到的应该是**最新的**界面，
     * 而不是一帧之前的。
     *
     * 所以兜底不是可有可无的：``setTimeout`` 保证最终会画出来。
     */
    function raf(callback) {
        if (typeof window !== 'undefined'
            && typeof window.requestAnimationFrame === 'function') {
            return window.requestAnimationFrame(callback);
        }
        return setTimeout(callback, 16);
    }

    /**
     * 取消一个排好的帧 —— ``cancelAnimationFrame`` 的兜底版。
     *
     * 没有它的话，``flushRender()`` 之后那个帧还是会跑一遍 ——
     * 白重画一次。
     */
    function cancelFrame(handle) {
        if (handle === null || handle === undefined) return;
        if (typeof window !== 'undefined'
            && typeof window.cancelAnimationFrame === 'function') {
            window.cancelAnimationFrame(handle);
            return;
        }
        clearTimeout(handle);
    }

    /**
     * 画布的**区域**。
     *
     * 每个区域有一对「渲染函数」和「绑定函数」：
     *
     * | 区域     | 渲染           | 绑定           |
     * |----------|----------------|----------------|
     * | error    | renderErrorBanner | bindErrorBanner |
     * | toolbar  | renderToolbar  | bindToolbar    |
     * | prompt   | renderPromptPanel | bindPromptPanels |
     * | refpool  | renderRefPool  | bindRefPool    |
     * | cards    | renderCards    | bindCardActions / bindCardSelections / bindCardDrag |
     * | undo     | renderUndoBar  | bindUndoBar    |
     *
     * 为什么分区域：整块 ``innerHTML`` 重画会把**所有**节点的 DOM
     * 状态抹掉 —— 用户正在打的字、展开的折叠区、滚动位置。而各区域
     * 之间**互不相干**（改工具栏不影响提示词面板），所以能分开
     * 重画的地方就分开。
     *
     * 区域标记是 ``data-bc-region`` —— 一份**DOM 契约**：
     * 区域级渲染靠它定位自己的根节点。
     */
    const REGION_RENDERERS = {
        error: { render: renderErrorBanner, bind: bindErrorBanner },
        toolbar: { render: renderToolbar, bind: bindToolbar },
        prompt: { render: renderPromptPanel, bind: bindPromptPanels },
        refpool: { render: renderRefPool, bind: bindRefPool },
        cards: { render: renderCards, bind: bindCardsRegion },
        undo: { render: renderUndoBar, bind: bindUndoBar },
    };

    /** 区域的**渲染顺序** —— 决定 DOM 里的先后。 */
    const REGION_ORDER = ['error', 'toolbar', 'prompt', 'refpool', 'cards',
        'undo'];

    /**
     * 立刻重画整块画布。
     *
     * ⚠️ 这是**同步**的 —— 调用之后 DOM 立刻就更新了。绝大多数
     * 地方应该用 ``scheduleRender()``（排到下一帧）；只有那些
     * 「画完之后马上要读 DOM」的地方才用这个。
     *
     * 哪些地方必须同步：
     *   * ``open()`` —— 打开画布时要立刻看到内容。
    /**
     * 重画前后会保存/恢复滚动位置（``innerHTML`` 整体替换会把
     * ``scrollTop`` 钳回 0，不恢复的话点任意按钮都会跳回顶部）。
     * 但**换画布**、首次打开这类「内容整个换了」的路径恰恰应该回顶
     * —— 它们把这里置为 ``true``，``render()`` 看到它就不恢复，
     * 画完清掉。
     */
    let scrollResetPending = false;

    /** 下一次重画之后回到顶部（换画布 / 首次打开时用）。 */
    function resetCanvasScroll() {
        scrollResetPending = true;
    }

    /**
     * 记下画布当前的滚动位置。
     *
     * 画布自己有高度上限，通常是它在滚；但布局变化时也可能由外层
     * ``#appMain`` 承接一部分。所以沿祖先链把每个非零的 ``scrollTop``
     * 都记一份。
     *
     * @returns {Array<{el: Element, top: number}>|null} 位置；
     *     画布不存在、不可见或者已经滚到顶时是 ``null``。
     */
    function captureCanvasScroll(host) {
        if (!host || scrollResetPending) return null;
        const saved = [];
        let node = host;
        while (node) {
            const top = Number(node.scrollTop) || 0;
            if (top > 0) saved.push({ el: node, top: top });
            node = node.parentElement || null;
        }
        return saved.length ? saved : null;
    }

    /**
     * 把滚动位置写回去。
     *
     * 同步写，不用 ``requestAnimationFrame``：后台标签页里 rAF 不跑，
     * 而画布恰恰可能在后台等队列跑完。写回之后浏览器自己会把它钳到
     * 新内容的合法范围里。
     */
    function restoreCanvasScroll(host, saved) {
        if (scrollResetPending) {
            scrollResetPending = false;
            resetScrollToTop(host);
            return;
        }
        if (!saved) return;
        saved.forEach((entry) => {
            entry.el.scrollTop = entry.top;
        });
    }

    /** 画布和它所有可滚动祖先都回到顶部（换画布 / 首次打开时用）。 */
    function resetScrollToTop(host) {
        let node = host;
        while (node) {
            node.scrollTop = 0;
            node = node.parentElement || null;
        }
    }

    function render() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const top = captureCanvasScroll(host);
        host.innerHTML = REGION_ORDER.map((name) => {
            const region = REGION_RENDERERS[name];
            return region ? region.render() : '';
        }).join('');
        bind(host);
        restoreCanvasScroll(host, top);
    }

    /**
     * **只**重画某几个区域 —— 其余部分不动。
     *
     * 这是「区域级渲染」的核心：改一块只重画那一块。
     *
     * ``names`` 是区域名数组（``'cards'`` / ``'prompt'`` …）。
     * 传空 = 全部重画（等价于 ``render()``，但**复用已有节点**）。
     *
     * ⚠️ 复用是**按区域**做的：一个区域整体换掉（``innerHTML``），
     * 区域内���元素不换。卡片区内部另有 keyed 复用（``renderCardsKeyed``）。
     *
     * @param {string[]} [names] 要重画的区域名；省略 = 全部。
     */
    function renderRegions(names) {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const top = captureCanvasScroll(host);
        const list = names && names.length
            ? names
            : REGION_ORDER;

        list.forEach((name) => {
            const region = REGION_RENDERERS[name];
            if (!region) return;
            const html = region.render();
            const existing = host.querySelector(
                '[data-bc-region="' + name + '"]');
            if (!existing) {
                // 这个区域**还没有**根节点 —— 插进去。
                //
                // 插到哪儿？按 ``REGION_ORDER`` 找它后面的第一个
                // 已存在区域，插在它前面；没有就追加到末尾。
                insertRegion(host, name, html);
            } else {
                // 区域根节点**已经在** —— 只换里面的内容。
                //
                // ⚠️ 换 ``innerHTML`` 会把该区域里节点的 DOM 状态
                // 抹掉（textarea 里正在打的字）。所以调用方要**自己**
                // 判断能不能整块换 —— 正在打字的区域要走「就地更新」
                // 那条路（见 ``markCardDetached`` / ``renderParamsBar``）。
                if (existing.innerHTML !== html) existing.innerHTML = html;
            }
            // 重画之后要把监听器**挂回去** —— 节点是新的。
            if (region.bind) region.bind(host);
        });
        restoreCanvasScroll(host, top);
    }

    /** 把一个新区域插到它在 ``REGION_ORDER`` 里该在的位置。 */
    function insertRegion(host, name, html) {
        const wrap = document.createElement('div');
        wrap.innerHTML = html;
        const node = wrap.firstElementChild;
        if (!node) return;

        const order = REGION_ORDER;
        const myIndex = order.indexOf(name);
        for (let i = myIndex + 1; i < order.length; i += 1) {
            const next = host.querySelector(
                '[data-bc-region="' + order[i] + '"]');
            if (next) {
                host.insertBefore(node, next);
                return;
            }
        }
        host.appendChild(node);
    }

    /**
     * **只**重画卡片区 —— 其余部分不动。
     *
     * 什么时候需要：用户正在某个输入框里打字（搜索框、卡片提示词
     * 框），这时候整块 ``render()`` 会把那个框换掉，光标就没了。
     *
     * 所以筛选 / 搜索这类**只影响列表**的操作走这条路 —— 只换
     * 卡片网格和筛选条，不碰输入框。
     */
    function renderCardsOnly() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const grid = host.querySelector('.bc-cards');
        if (!grid) {
            render();
            return;
        }
        const top = captureCanvasScroll(host);
        const cols = State.gridCols === 3 ? 3
            : State.gridCols === 4 ? 4
            : State.gridCols === 6 ? 6 : 5;
        grid.className = 'bc-cards bc-cards--cols' + cols;
        renderCardsKeyed(grid, visibleCards());
        renderSelectionTools(host);
        bindCardActions(host);
        bindCardDrag(host);
        observeLazyImagesIn(host);
        bindUndoBar(host);
        restoreCanvasScroll(host, top);
    }

    /** 勾选不重建卡片：展开或编辑过的卡片签名已变，keyed 重画也会换掉输入框。 */
    function renderCardSelection() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        host.querySelectorAll('[data-select-card]').forEach((box) => {
            const selected = State.selected.has(box.dataset.selectCard);
            box.checked = selected;
            box.closest('.bc-card').classList.toggle('bc-card--selected', selected);
        });
        renderSelectionTools(host);
    }

    function renderSelectionTools(host) {
        // 小结行 —— 「清除 (N)」那个数字得跟着选中数走。
        //
        // **不换筛选条** —— 搜索框就在小结行里，用户可能正在里面
        // 打字，整块换掉光标就没了。所以只换「选择工具」那一小块。
        const head = host.querySelector('.bc-queue-head');
        if (head) {
            const tools = head.querySelector('.bc-select-tools');
            if (tools && tools.parentNode) {
                const wrap = document.createElement('span');
                wrap.innerHTML = renderSelectTools();
                tools.parentNode.replaceChild(wrap.firstChild, tools);
            }
        }
        // 批量操作条 —— 有选中才出现。
        const oldBar = host.querySelector('.bc-batch-bar');
        const barHtml = renderBatchBar();
        if (oldBar) {
            if (barHtml) {
                const wrap = document.createElement('div');
                wrap.innerHTML = barHtml;
                if (oldBar.parentNode) {
                    oldBar.parentNode.replaceChild(wrap.firstChild, oldBar);
                }
            } else if (oldBar.parentNode) {
                oldBar.parentNode.removeChild(oldBar);
            }
        } else if (barHtml) {
            const grid2 = host.querySelector('.bc-cards');
            if (grid2 && grid2.parentNode) {
                const wrap = document.createElement('div');
                wrap.innerHTML = barHtml;
                grid2.parentNode.insertBefore(wrap.firstChild, grid2);
            }
        }
        bindCardSelections(host);
    }

    /** 选择工具（全选 / 反选 / 清除）的 HTML。 */
    function renderSelectTools() {
        return '<span class="bc-select-tools">' +
            '<button class="bc-btn bc-btn--mini" data-select-all="1" ' +
                'title="选中当前显示的全部卡片">全选</button>' +
            '<button class="bc-btn bc-btn--mini" data-select-invert="1" ' +
                'title="反选当前显示的卡片">反选</button>' +
            (State.selected && State.selected.size
                ? '<button class="bc-btn bc-btn--mini" data-select-none="1" ' +
                  'title="清除选择">清除 (' + State.selected.size + ')</button>'
                : '') +
            '</span>';
    }

    /**
     * 后端连不上时的横幅。
     *
     * 没有它的话，用户看到的就是一片**能看不能用的**界面 —— 按钮在，
     * 点了全报错，但没人告诉他为什么。宁可吵一点，也要说清楚。
     */
    function renderErrorBanner() {
        if (!State.error) return '';
        return '<div class="bc-error-banner" data-bc-region="error">' +
            '<span class="bc-error-icon">⚠</span>' +
            '<div><b>批量画布暂时连不上后端</b>' +
            '<div class="bc-error-detail">' + esc(State.error) + '</div>' +
            '<div class="bc-error-hint">如果你刚改过代码或刚重启过服务，' +
            '需要<b>重启 Magpie 服务</b>才能生效 —— 前端资源是新的，' +
            '但后端路由还是旧的。</div></div>' +
            '<button class="bc-btn" id="bcRetry">重试</button>' +
            '</div>';
    }

    /* ── 全局生成参数 ─────────────────────────────── */
    /* ── 全局生成参数 ──────────────────────────────────────────── */

    /**
     * 画布级的生成参数（模型 / 宽高比 / 分辨率 / 数量）。
     *
     * **它现在住在提示词面板里** —— 跟参考版一样，「生成参数」和
     * 「全局提示词」合成**一块**「全局提示词与默认参数」。
     *
     * 为什么合并：之前是两个独立的大白框，一上一下占掉半屏。
     * 但它们其实是**一件事的两半** —— 参数决定「怎么生成」，
     * 提示词决定「生成什么」，用户是**一起**定的。摆成两块，
     * 用户改一个参数就得在两块之间来回扫。
     *
     * 画布上**不再有「生图需求」**了 —— 提示词从图库助手那边来：
     * 画布「一键引用」把主图和参考图钉到助手的输入框，助手照着它们
     * 写出提示词，再用「裂变成卡片」把提示词送回画布。画布这边只管
     * **参数**和**参考图**。
     *
     * 「全局参数 + 单卡可改」：这里改的是**默认值**。每张卡片还有
     * 自己的参数控件，改卡片只影响那一张。
     *
     * 改动立刻落库（``PATCH /api/batch/canvases/{cid}/params``）——
     * 刷新页面还在。
     */
    function renderParams() {
        return '<div class="bc-params-panel" id="bcParamsPanel">' +
            paramsPanelInner() +
            '</div>';
    }

    /**
     * 参数条的内容。
     *
     * 现在是**内联**在提示词面板那一行里的 —— 所以这里**不再有**
     * 自己的标题行（标题由面板统一给：「全局提示词与默认参数」），
     * 只留「默认参数：」这个前缀 + 控件。
     *
     * ``isInline`` 只控制那行前缀的措辞：内联时叫「默认参数：」，
     * 独立成块时叫「生成参数」。
     */
    function paramsPanelInner(isInline) {
        const picker = window.MagpieGenerationPicker;
        const model = currentModel();

        // 没有共享模块时的兜底（后端没更新 / 浏览器缓存了旧页面）。
        if (!picker) {
            const models = modelOptions();
            return (
                (isInline
                    ? '<span class="bc-params-inline-label">默认参数：</span>'
                    : '<div class="bc-params-panel-head">' +
                      '<span class="bc-params-panel-title">生成参数</span>' +
                      '<span class="bc-params-panel-hint">' +
                        '这里的设置是默认值 —— 每张卡片可以单独改。' +
                      '</span>' +
                    '</div>') +
                '<div class="bc-params-panel-body">' +
                  '<label class="bc-params-field">' +
                    '<span class="bc-params-field-label">模型</span>' +
                    '<select class="bc-select" id="bcParamModel">' +
                      models.map((m) => '<option value="' + esc(m.value) + '"' +
                        (m.value === model ? ' selected' : '') + '>' +
                        esc(m.label) + '</option>').join('') +
                    '</select>' +
                  '</label>' +
                '</div>');
        }

        // 触发器和输入栏**逐字同款**（同一段代码渲染的）——
        // 模型最小触发器 + 参数触发器 + 数量触发器。
        // 先把缺省值补齐 —— 触发器上的摘要才有东西显示（"1:1, 2K"）。
        ensureParamDefaults();
        const ctx = pickerCtx();
        const hasParams = modelParams(model).length > 0;

        return (
            (isInline
                ? '<span class="bc-params-inline-label">默认参数：</span>'
                : '<div class="bc-params-panel-head">' +
                  '<span class="bc-params-panel-title">生成参数</span>' +
                  '<span class="bc-params-panel-hint">' +
                    '与图库输入栏共用同一套模型与参数 · 这里是默认值，' +
                    '每张卡片可以单独改。' +
                  '</span>' +
                '</div>') +
            '<div class="bc-params-panel-body bc-params-panel-body--controls">' +
              picker.modelTriggerHtml(ctx, 'bcParamModel') +
              (hasParams ? picker.paramTriggerHtml(ctx, 'bcParamSize') : '') +
              picker.countTriggerHtml(ctx, 'bcParamCount') +
            '</div>');
    }

    /* ── 提示词面板（全局提示词 / 裂变成卡片） ─────────────────────────────── */
    /* ── 提示词面板（全局提示词 / 裂变成卡片）───────────────────── */

    /**
     * 提示词面板 —— **一个**输入框，两种模式。
     *
     * 两种模式：
     *
     *   * ``global`` —— **全局提示词**：写一次，点「应用到全部卡片」，
     *     下面每张卡片的提示词都带上它。
     *   * ``fission`` —— **裂变成卡片**：粘一段提示词，切成一张张
     *     独立的卡片（**不调 LLM**）。
     *
     * 为什么合成一块：它们是**同一个位置上的两种用途** —— 用户
     * 站在画布顶上写东西，有时候是想「给所有卡片加一句」，有时候
     * 是想「把一大段切成卡片」。摆两个框，用户得先想「我该用上面
     * 还是下面那个」。合成一个 + 一个切换按钮，意图就明确了。
     *
     * **两种模式的草稿各自保留** —— 切走了再切回来，刚写的东西
     * 还在。切掉就没了的话，用户得多打一遍。
     */
    function renderPromptPanel() {
        const mode = promptMode();
        const isGlobal = mode === 'global';
        const text = isGlobal ? (State.globalPrompt || '')
            : (State.fissionDraft || '');
        const dirty = globalPromptDirty();
        const applied = !!(State.globalPromptApplied || '').trim();
        const auto = State.autoSyncGlobal !== false;

        // 卡片区在「跟随 / 独立」两种状态上的分布 ——
        // 面板上的状态胶囊要靠它说话（「已自动同步到 3 张跟随卡片」）。
        const followCount = State.cards.filter((c) => !c.detached).length;
        const detachedCount = State.cards.length - followCount;

        return (
            '<div class="bc-prompt-panel" id="bcPromptPanel" ' +
              'data-bc-region="prompt">' +
              '<div class="bc-prompt-panel-head">' +
                // 标题说清这一块管**两件事** —— 提示词 + 默认参数。
                '<span class="bc-prompt-panel-title">全局提示词与默认参数</span>' +
                // 两个模式之间的切换 —— 它们是同一个位置上的两种用途。
                '<span class="bc-prompt-modes" role="tablist">' +
                  '<button class="bc-prompt-mode' +
                    (isGlobal ? ' bc-prompt-mode--on' : '') +
                    '" id="bcPromptModeGlobal" data-prompt-mode="global"' +
                    ' role="tab" aria-selected="' + (isGlobal ? 'true' : 'false') +
                    '">全局提示词</button>' +
                  '<button class="bc-prompt-mode' +
                    (!isGlobal ? ' bc-prompt-mode--on' : '') +
                    '" id="bcPromptModeFission" data-prompt-mode="fission"' +
                    ' role="tab" aria-selected="' + (!isGlobal ? 'true' : 'false') +
                    '">裂变成卡片</button>' +
                '</span>' +
                (isGlobal
                    // 这两个标签**常驻**在 DOM 里（用 CSS 控制显隐）——
                    // 「就地更新」要能改到它们。要是条件渲染，用户
                    // 一打字它才出现，一重画又没了 —— 那还叫什么提示。
                    ? '<span class="bc-prompt-dirty"' +
                        (dirty && !auto ? '' : ' style="display:none"') +
                        '>已修改 · 还没套用</span>' +
                      '<span class="bc-prompt-done"' +
                        (!dirty && applied ? '' : ' style="display:none"') +
                        '>已套用到全部卡片</span>'
                    : '') +
                // **同步状态胶囊** —— 绿色 = 一切正常，橙色 = 有卡片被保护。
                //
                // 参考版把这条信息做成一个显眼的绿色胶囊挂在面板头上，
                // 一眼就能看出「我改全局会波及几张卡」。我们之前只有
                // 底部一行灰色小字，扫视时基本会被忽略 —— 于是用户
                // 不知道全局改动到底会不会覆盖自己手改的卡片。
                //
                // 状态分三档：
                //   绿 —— 实时同步开着，全部卡片都跟随；
                //   橙 —— 有卡片被单独改过，同步不会动它们；
                //   灰 —— 实时同步关着，什么都不会自动走。
                (isGlobal
                    ? '<span class="bc-sync-pill' +
                        (auto
                            ? (detachedCount
                                ? ' bc-sync-pill--warn'
                                : ' bc-sync-pill--on')
                            : ' bc-sync-pill--off') +
                        '" id="bcSyncPill" title="' +
                        (auto
                            ? (detachedCount
                                ? '实时同步已开启 · 有 ' + detachedCount +
                                  ' 张卡片被单独微调，同步不会动它们'
                                : '实时同步已开启 · 改这里会实时同步给 ' +
                                  followCount + ' 张跟随全局的卡片')
                            : '实时同步已关闭 · 改这里不会自动同步给卡片') +
                        '">' +
                        (auto
                            ? (detachedCount
                                ? '⚠ 实时同步 · ' + detachedCount + ' 张已独立微调'
                                : '● 实时同步 · ' + followCount + ' 张卡片跟随')
                            : '○ 实时同步已关闭') +
                      '</span>'
                    : '') +
                // 生成参数 —— **内联**在这一行的右边。
                //
                // 为什么不再单独占一块：参数决定「怎么生成」，提示词
                // 决定「生成什么」，用户是**一起**定的。摆成两块，
                // 改个比例就得在两块之间来回扫，还白占半屏。
                //
                // 它仍然有独立的 ``#bcParamsPanel`` —— 换型号时只重画
                // 这一小块（``renderParamsBar``），不会把用户正在输入
                // 的提示词冲掉。
                '<div class="bc-prompt-panel-params" id="bcParamsPanel">' +
                  paramsPanelInner(true) +
                '</div>' +
              '</div>' +
              '<textarea class="bc-prompt-textarea" id="bcPromptTextarea" ' +
                'rows="3" placeholder="' +
                (isGlobal
                    ? '例：把 @图2 场景中的产品替换成 @图1 的白色剃须刀，' +
                      '保持原有场景光影与透视一致'
                    : '粘一段提示词 —— 每组之间空一行，或者用 1. 2. 3. 编号，' +
                      '也可以直接粘助手给的 JSON。') +
                '">' + esc(text) + '</textarea>' +
              // 提示词库入口 ──────────────────────────────
              //
              // 这一行只剩**一个**入口。变量按钮（``@图N``）和两句模板
              // 曾经也在这里，三种语义挤在一排同样重的按钮里，用户得
              // 先想「这几个有什么区别」。变量现在由提示词库里的写法
              // 和池子上的编号承担，模板则属于「写内容」而不是「管入口」。
              //
              // 这是图库输入栏那个「⋯ → 我的提示词」的同一个窗口
              // （``MagpiePromptManager``）—— 全局提示词是最需要复用
              // 旧提示词的地方，用户多半已经在别处写过一遍。
              (isGlobal
                ? '<div class="bc-var-row">' +
                    '<button class="bc-var-btn bc-var-btn--lib" ' +
                      'data-open-prompt-library ' +
                      'title="打开提示词库，挑一条插到光标处">' +
                      '+ 提示词库</button>' +
                  '</div>'
                : '') +
              '<div class="bc-prompt-panel-foot">' +
                '<span class="bc-prompt-panel-note" id="bcPromptSyncNote">' +
                  (isGlobal
                    ? (auto
                        // 「实时同步」开着的时候，说清楚**同步给谁** ——
                          // 用户一眼就知道「我改的这句会影响几张卡」。
                        ? '改完自动同步给 ' + followCount + ' 张「跟随全局」的卡片' +
                          (detachedCount
                            ? ' · ' + detachedCount + ' 张已独立微调（受保护）'
                            : '')
                        : '不调模型 —— 点一下就把这段拼进每张卡片的提示词。')
                    : '本地拆分不调用模型，AI 裂变根据图池和要求写提示词。' +
                      (State.cards.length ? '可追加或替换现有卡片。' : '')) +
                '</span>' +
                '<span class="bc-prompt-panel-actions">' +
                  (isGlobal
                    ? '<label class="bc-switch" title="改完自动同步给「跟随全局」的卡片">' +
                        '<input type="checkbox" id="bcAutoSyncGlobal"' +
                          (auto ? ' checked' : '') + ' />' +
                        '<span class="bc-switch__track" aria-hidden="true">' +
                          '<span class="bc-switch__thumb"></span></span>' +
                        '<span class="bc-switch__label">实时同步</span>' +
                      '</label>' +
                      '<select class="bc-select bc-select--mini" ' +
                        'id="bcGlobalPromptMode">' +
                        '<option value="append"' +
                          (globalPromptMode() === 'prepend' ? '' : ' selected') +
                          '>追加到后面</option>' +
                        '<option value="prepend"' +
                          (globalPromptMode() === 'prepend' ? ' selected' : '') +
                          '>拼到前面</option>' +
                      '</select>' +
                      '<button class="bc-btn bc-btn--primary" ' +
                        'id="bcApplyGlobalPrompt"' +
                        (text.trim() ? '' : ' disabled') + '>' +
                        (auto ? '立即同步' : '应用到全部卡片') +
                      '</button>'
                    : '<button class="bc-btn" id="bcFissure"' +
                      (text.trim() ? '' : ' disabled') + '>裂变成卡片</button>' +
                      // 「AI 裂变」—— 跟上面的「裂变成卡片」是**两件事**：
                      //
                      //   * 裂变成卡片 = **纯本地拆分**，把已经写好的提示词
                      //     切成卡片，不调模型；
                      //   * AI 裂变 = **调模型**，让 LLM 看着图池（基准主图
                      //     + 参考图）**写出**新的提示词。
                      //
                      '<button class="bc-btn bc-btn--primary" ' +
                        'id="bcAiFission"' +
                        (poolRefs().length || mainImageId()
                          ? '' : ' disabled') +
                        ' title="' +
                        (poolRefs().length || mainImageId()
                          ? '让模型看着图池写出新的提示词，并裂变成卡片'
                          : '先给画布配一张基准主图或参考图') + '">' +
                        'AI 裂变</button>' +
                      // 裂几张 —— 一个窄数字框，挨着按钮。
                      //
                      // 它默认**禁用**：没配图的时候裂变不出东西，
                      // 让它可点只是让人点了才报错。
                      '<label class="bc-fission-count" ' +
                        (poolRefs().length || mainImageId()
                          ? '' : ' title="先给画布配一张基准主图或参考图"') + '>' +
                        '<span class="bc-fission-count__label">裂</span>' +
                        '<input class="bc-input bc-input--mini" type="number" ' +
                          'id="bcAiFissionCount" min="1" max="12" step="1" ' +
                          'value="' + aiFissionCount() + '"' +
                          (poolRefs().length || mainImageId()
                            ? '' : ' disabled') + ' />' +
                        '<span class="bc-fission-count__label">张</span>' +
                      '</label>') +
                '</span>' +
              '</div>' +
              (isGlobal && detachedCount
                // 有卡片被单独改过 —— 得说清楚「它们为什么没跟上」。
                ? '<div class="bc-prompt-panel-note bc-prompt-panel-note--warn">' +
                  '⚠ ' + detachedCount + ' 张卡片被单独微调过，全局同步不会动它们' +
                  ' <button class="bc-link-btn" id="bcResetAllToGlobal">' +
                    '强制重置全部跟随全局</button>' +
                  '</div>'
                : '') +
            '</div>');
    }

    /** 当前是哪种模式 —— ``"global"`` 还是 ``"fission"``。 */
    function promptMode() {
        return State.promptMode === 'fission' ? 'fission' : 'global';
    }

    /** 全局提示词改了、但还没套用到卡片上吗。 */
    function globalPromptDirty() {
        const current = (State.globalPrompt || '').trim();
        if (!current) return false;
        return current !== (State.globalPromptApplied || '').trim();
    }

    /** 已经套用到卡片上的那一版全局提示词。 */
    function appliedPrompt() {
        return (State.globalPromptApplied || '').trim();
    }

    /** 全局提示词拼到前面还是后面。 */
    function globalPromptMode() {
        return State.globalPromptMode === 'prepend' ? 'prepend' : 'append';
    }

    /**
     * 画布在共享选择器（``generation-picker.js``）里的那份上下文。
     *
     * 模块本身不存状态 —— 它只负责画和判断，画布的状态在
     * ``State.params`` 里，输入栏的状态在 ``STATE.params`` 里。
     */
    function pickerCtx() {
        return {
            type: 'image',
            model: () => currentModel(),
            options: () => modelOptions(),
            params: () => paramValues(),
            count: () => Number((State.params || {}).count || 1),
            advancedOpen: () => !!(State.params || {}).advancedOpen,
            ready: () => modelReady(),
            ensureDefaults: () => ensureParamDefaults(),
            setParam: (paramId, value) => {
                State.params[paramId] = value;
                rememberParams(currentModel());
                saveParams();
            },
            clearParam: (paramId) => {
                delete State.params[paramId];
                rememberParams(currentModel());
                saveParams();
            },
            setCount: (count) => {
                State.params.count = count;
                saveParams();
            },
            setAdvancedOpen: (open) => {
                State.params.advancedOpen = open;
                saveParams();
            },
            onModel: (value) => selectModel(value),
            onRerender: () => renderParamsBar(),
        };
    }

    /**
     * 选一个模型。
     *
     * 参数是**模型专属**的 —— 换模型就要换一套参数。画布和输入栏
     * 共用同一份「每个型号记住的参数」，所以在画布里换了型号，
     * 输入栏下次打开也是它记住的那些值。
     */
    function selectModel(value) {
        if (!value) return;
        const changed = currentModel() !== value;
        State.params.model = value;
        // 换型号 = 换一套参数 —— 旧型号留下的值对不上新型号。
        applyModelParams(value, changed);
        rememberParams(value);
        // 输入栏也记住它 —— 两边共用一个选择。
        const store = window.MagpieModelSelection;
        if (store && typeof store.set === 'function') {
            try {
                store.set('image', value);
            } catch (_err) { /* 存不下也无所谓 */ }
        }
        const config = window.MagpieApiConfig;
        if (config && typeof config.setActiveModel === 'function') {
            config.setActiveModel(value);
        }
        saveParams();
        renderParamsBar();
    }

    /** 只重画参数条 —— 不动卡片，也不打断正在开着的菜单。 */
    function renderParamsBar() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const panel = host.querySelector('#bcParamsPanel');
        if (!panel) {
            render();
            return;
        }
        // 参数条现在是**内联**在提示词面板里的 —— 重画时保持内联
        // 形态（``true``），不然会多出一行「生成参数」标题。
        panel.innerHTML = paramsPanelInner(true);
        bindParams(host);
        syncGenerateButton();
        // 卡片也得跟上 —— 顶部换了比例，卡片的预览框得跟着换，
        // 不然用户看到的框和实际会出的图对不上。
        syncCardViews();
        // 菜单开着的时候触发器被换掉了 —— 把 dd 的锚点重新指回来。
        const picker = window.MagpieGenerationPicker;
        if (picker && picker.dd && picker.dd.open && picker.dd.trigger
            && picker.dd.trigger.id) {
            const next = host.querySelector('#' + picker.dd.trigger.id);
            if (next && next !== picker.dd.trigger) {
                picker.dd.trigger = next;
                // 重画之后「打开」的样式要补回来 —— 不然箭头不转。
                next.classList.add('aib-dd-trigger--open');
                if (picker.dd.position) picker.dd.position();
            }
        }
    }

    function generateButtonState() {
        const { cards, rerun } = generationTargets();
        const count = cards.length;
        const tasks = plannedTaskCount(cards);
        const running = State.cards.filter((card) => card.status === 'generating').length;
        let label = (rerun ? '重新生成全部' : '生成未完成') + ' (' + count + ')';
        if (tasks > count) label += ' · ' + tasks + ' 张图';
        if (!count && running) label = '生成中 (' + running + ')';
        return {
            label: State.generating ? '提交中…' : label,
            disabled: State.generating || !count,
            title: rerun ? '重新生成所有卡片，保留历史结果'
                : !State.cards.length ? '请先新增卡片' : '仅提交待生成和失败的卡片',
        };
    }

    function syncGenerateButton() {
        const button = document.getElementById('bcGenerateAll');
        if (!button) return;
        const { label, disabled, title } = generateButtonState();
        button.textContent = label;
        button.disabled = disabled;
        button.title = title;
    }

    function renderToolbar() {
        const generate = generateButtonState();
        return (
            '<div class="bc-toolbar" data-bc-region="toolbar">' +
              '<div class="bc-toolbar-left">' +
                '<button class="bc-btn" id="bcNewCanvas">新建画布</button>' +
                // 历史画布 —— 一层下拉弹窗，列出以前用过的所有画布。
                //
                // 为什么不是直接铺一排按钮：画布可能有几十张，
                // 铺开就把工具栏撑爆了；而且用户多数时候只想
                // 「回到上次那张」。所以收进一个弹窗里。
                '<button class="bc-btn bc-btn--ghost bc-history-trigger" ' +
                    'id="bcHistoryCanvas" ' +
                    'title="历史画布（以前用过的画布）">' +
                  historyIcon('history', 13) +
                  '<span>历史画布</span>' +
                  '<span class="bc-history-trigger__chevron">' +
                    historyIcon('chevron', 12) + '</span>' +
                '</button>' +
                // 第三方抓取服务的入口。以前它在起步区的提示行里 ——
                // 起步区删了之后这个功能就没人找得到了，所以挪到工具栏。
                '<button class="bc-btn bc-btn--ghost" id="bcAmazonSettings">' +
                  '抓取服务设置</button>' +
                '<span class="bc-cols-switch">' +
                  '<button class="bc-btn bc-btn--mini' +
                    (State.gridCols === 6 ? ' is-active' : '') +
                    '" data-grid-cols="6" title="每行 6 张">6 列</button>' +
                  '<button class="bc-btn bc-btn--mini' +
                    (State.gridCols === 5 ? ' is-active' : '') +
                    '" data-grid-cols="5" title="每行 5 张">5 列</button>' +
                  '<button class="bc-btn bc-btn--mini' +
                    (State.gridCols === 4 ? ' is-active' : '') +
                    '" data-grid-cols="4" title="每行 4 张">4 列</button>' +
                  '<button class="bc-btn bc-btn--mini' +
                    (State.gridCols === 3 ? ' is-active' : '') +
                    '" data-grid-cols="3" title="每行 3 张">3 列</button>' +
                '</span>' +
              '</div>' +
              '<div class="bc-toolbar-right">' +
                '<button class="bc-btn bc-btn--ghost" id="bcAddCard">+ 新增卡片</button>' +
                '<button class="bc-btn bc-btn--primary" id="bcGenerateAll"' +
                    (generate.disabled ? ' disabled' : '') +
                    ' title="' + generate.title + '">' + generate.label +
                '</button>' +
              '</div>' +
            '</div>');
    }

    function renderRefPool() {
        const mainId = mainImageId();

        // 主图槽 —— 空的时候给两个入口（从图库挑 / 直接上传），
        // 有图的时候在角上留一个「上传」用来**换**主图。
        //
        // 之前这个槽只能「从图库挑」—— 用户手里有现成的主图文件时，
        // 得先自己去图库导入一趟才能用，手上传的图完全进不来。
        const main = mainId
            ? '<div class="bc-main-slot">' +
                '<div class="bc-slot-label">基准主图 · <b>@图1</b>' +
                  '<span class="bc-slot-sub">所有卡片共用</span></div>' +
                '<img class="bc-slot-img" src="/api/thumb/' +
                    mainId + '?w=200" alt="" loading="lazy" decoding="async">' +
                '<button class="bc-slot-clear" data-clear-main="1" ' +
                    'title="取消基准主图">✕</button>' +
                // 有图的时候，「上传」用来**换掉**这张主图。
                // 按钮放在图**下面**而不是压在图上 —— 压着会挡住
                // 用户看主图内容（主图是要照着看的）。
                '<div class="bc-slot-actions">' +
                  '<button class="bc-btn bc-btn--mini" ' +
                    'data-pick-main="1" title="从图库里换一张基准主图">' +
                    '换主图</button>' +
                  '<button class="bc-btn bc-btn--mini" data-upload-main="1" ' +
                    'title="上传本地图片，换掉现在的基准主图">上传</button>' +
                '</div>' +
              '</div>'
            : '<div class="bc-main-slot bc-main-slot--empty">' +
                '<div class="bc-slot-label">基准主图 · @图1</div>' +
                '<div class="bc-slot-hint">从图库挑一张，或直接上传</div>' +
                '<div class="bc-slot-actions">' +
                  '<button class="bc-btn bc-btn--mini" data-pick-main="1" ' +
                    'title="从图库里挑一张当基准主图">从图库挑</button>' +
                  '<button class="bc-btn bc-btn--mini" data-upload-main="1" ' +
                    'title="上传本地图片当基准主图">上传</button>' +
                '</div>' +
              '</div>';

        // 参考图的编号要跟提示词里的「图N」对上 ——
        // 图1 永远是基准主图，参考图从图2 开始排。
        // 主图如果也在池子里（图库选的主图），它占着图1，
        // 参考图就整体后移一位。
        const all = poolRefs();
        const pool = all.filter((ref) => ref.id !== mainId);
        const offset = all.length - pool.length;

        // 所有图都走**横向缩略图**排列 —— 不再按 A+ 分组竖排。
        //
        // 以前 A+ 走竖向长条，是因为亚马逊的 A+ 模块本来是「一条长图被
        // 切成若干段」，竖着接起来能还原那条版式。但用户明确说了：
        // **入库之后放到画布里的时候不需要长图显示，单张参考横向缩略图
        // 排列就行**。竖排长条在画布里占地方太大，而且画布里这些图是
        // 「参考」，不是「版式示意」—— 用户要的是一眼扫过整池。
        //
        // 点一下参考图 = **切换选中态** —— 只勾选的部分参与批量生成。
        const refCell = (ref, index) => {
            const picked = ref.selected !== false;
            // 「→ 卡片 #N」按**实际绑定**算，不按下标 —— 删掉一张参考图
            // 时，后面的卡片绑的是谁还是谁，编号不会整体前移。
            //
            // 每张卡的引用表里存的是图库 id，所以拿 ref.id 去对。
            const pairedSlots = State.cards
                .filter((card) => cardRefIds(card).indexOf(Number(ref.id)) >= 0)
                .map((card) => card.slot)
                .filter((slot) => typeof slot === 'number');
            const targetText = pairedSlots.length
                ? '→ 卡片 ' + pairedSlots.map((slot) => '#' + slot).join(' ')
                : '→ 未配对';
            return '<div class="bc-ref' + (picked ? '' : ' is-off') + '" ' +
                'data-ref-id="' + ref.id + '" data-toggle-ref="' + ref.id +
                '" data-ref-index="' + index + '" draggable="true" ' +
                'role="button" tabindex="0" title="' +
                (picked ? '点击取消选用' : '点击选用这张参考图') + '">' +
              // 编号徽章说清两件事：它是**第几张参考图**（池子里的位置），
              // 以及它会配出**第几张卡**。
              //
              // 关键：徽章上写的是「参考 #N」，**不是**「图N」——
              // 提示词里能用的变量只有「@图1」（基准主图）和「@图2」
              // （这张卡配上的那张参考图）。参考图是**轮流**的：每张卡
              // 拿到的那张都叫「@图2」。
              //
              // 以前这里写「@图2」「@图3」「@图4」—— 于是用户在提示词里
              // 写「把图一换成图二」，池子这边却是「@图3」，两套说法
              // 指的不是一回事。现在只有「参考 #N」这一个口径，
              // 跟提示词里的「@图1 / @图2」彻底分开。
              '<div class="bc-ref-head">' +
                '<span class="bc-ref-code">参考 #' + (index + 1) + '</span>' +
                '<span class="bc-ref-target">' + targetText + '</span>' +
              '</div>' +
              '<img class="bc-ref-img" src="/api/thumb/' + ref.id +
                  '?w=160" alt="" loading="lazy" decoding="async">' +
              '<span class="bc-ref-label">' + esc(ref.label || '') + '</span>' +
              '<span class="bc-ref-code bc-ref-code--alt">' +
                  esc(ref.code || '') + '</span>' +
              '<span class="bc-ref-check">' + (picked ? '✓' : '') + '</span>' +
              '<button class="bc-ref-del" data-del-ref="' + ref.id +
                  '" title="移除">✕</button>' +
              // 这一格**自己也能换图** —— 两个入口：上传 / 从图库挑。
              //
              // 样式跟**基准主图**那套一样 —— 缩略图**下方**的一行
              // 小按钮，而不是压在图上的角标。角标会挡住图（用户得
              // 看清这张参考图长什么样），而且位置跟主图的按钮对不上。
              //
              // 两个入口都在这一行里，所以点它们**不能**顺手把这一格
              // 的「选中态」切了 —— 事件绑定里要拦一下。
              '<div class="bc-slot-actions bc-ref-actions">' +
                '<button class="bc-btn bc-btn--mini" ' +
                  'data-pick-ref="' + ref.id + '" ' +
                  'title="从图库里挑一张图，替换这一格参考图">' +
                  '从图库挑</button>' +
                '<button class="bc-btn bc-btn--mini" ' +
                  'data-upload-ref="' + ref.id + '" ' +
                  'title="上传一张图，替换这一格参考图">上传</button>' +
                '<button class="bc-btn bc-btn--mini" ' +
                  'data-preview-ref="' + ref.id + '" ' +
                  'title="查看大图">预览</button>' +
                '<button class="bc-btn bc-btn--mini" ' +
                  'data-set-main="' + ref.id + '" ' +
                  'title="把这张设为基准主图（@图1）">设为图1</button>' +
              '</div>' +
            '</div>';
        };

        const cells = pool.map((ref, index) => refCell(ref, index)).join('');

        // 同步状态胶囊 —— 它回答的是「助手那边现在看到的是不是这一批」。
        //
        // 前面那个圆点**不用字符**（● / ○）—— 那两个是 Unicode
        // 符号，字体缺字形时会掉成豆腐块（乱码）。改成一个 CSS
        // 画的小圆点（``.bc-pool-sync__dot``），形状由我们决定，
        // 任何机器上都一样。
        const active = selectedRefs();
        const syncPill = '<span class="bc-pool-sync' +
            (active.length ? ' is-on' : '') + '">' +
            '<span class="bc-pool-sync__dot" aria-hidden="true"></span>' +
            (State.uploading
                ? '正在上传…'
                : active.length
                    ? (mainId ? '主图1 + ' : '') + active.length + ' 张参考图已关联'
                    : '等待提取图片入池') +
            '</span>';

        // 组合公式 —— 把「1 张主图 × N 张参考图 = N 张卡片」写出来。
        //
        // 为什么要有：之前池子里写「图2」「图3」，提示词里写
        // 「把图一换成图二」，两边说的是不同的东西 —— 第 2 张卡
        // （图1 + 图3）就自相矛盾了。公式把「谁配谁」一次说清：
        // **主图恒为 @图1**，参考图**轮流**充当 @图2。
        //
        // 数的是**参考图**（``pool`` 里那些），**不含主图** —— 主图
        // 已经被左边那个槽单独列出来了，公式里数一遍就变成 2 张主图。
        const refTotal = pool.filter((ref) => ref.selected !== false).length;
        const formula = '<span class="bc-pool-formula">' +
            '<span class="bc-pool-formula__main">1 主图 @图1</span>' +
            '<span class="bc-pool-formula__op">×</span>' +
            '<span class="bc-pool-formula__refs">' + refTotal +
              ' 参考图 @图2</span>' +
            '<span class="bc-pool-formula__op">=</span>' +
            '<span class="bc-pool-formula__cards">点「+ 新增卡片」配对</span>' +
            '</span>';

        return (
            '<div class="bc-refpool" data-bc-region="refpool">' +
              '<div class="bc-refpool-head">' +
                '<span class="bc-refpool-title">参考图池</span>' +
                formula +
                syncPill +
                '<span class="bc-refpool-actions">' +
                  // 头部只留三个**常用**动作，其余收进「⋯」菜单。
                  //
                  // 换主图直接在左边的主图槽里操作；加参考图点队列
                  // 末尾的「+ 添加参考图」卡槽。
                  '<button class="bc-btn bc-btn--ghost" id="bcCiteAll"' +
                    ' title="把基准主图和整池参考图一起钉到图库助手，' +
                    '好让助手照着它们写提示词">' +
                    '一键引用到图库助手</button>' +
                  '<button class="bc-btn bc-btn--ghost" id="bcSelectAll">' +
                    '全选参考图</button>' +
                  // 「清空参考图」—— 一个**破坏性**动作，所以排在
                  // 最右边、跟别的按钮隔开一点。
                  '<button class="bc-btn bc-btn--ghost bc-btn--danger-ghost" ' +
                    'id="bcClearPool" title="清空整池参考图">' +
                    '清空参考图</button>' +
                  '<span class="bc-pool-more" data-pool-more>' +
                    '<button class="bc-btn bc-btn--ghost" data-pool-more-toggle ' +
                      'title="更多">⋯</button>' +
                    '<span class="bc-pool-more__menu">' +
                      '<button class="bc-btn bc-btn--ghost" id="bcPickMain">' +
                        '从图库选主图</button>' +
                      '<button class="bc-btn bc-btn--ghost" id="bcPickRef">' +
                        '从图库挑参考图</button>' +
                      '<button class="bc-btn bc-btn--ghost" id="bcUploadRef">' +
                        '上传参考图</button>' +
                    '</span>' +
                  '</span>' +
                '</span>' +
              '</div>' +
              '<div class="bc-refpool-body">' + main +
                // 中间的「×」—— 把「谁配谁」说出来。
                '<div class="bc-pool-op" aria-hidden="true">×</div>' +
                cells +
                // 末尾的**大虚线卡槽** —— 这就是「加参考图」的入口。
                //
                // 之前是一个小小的「+」圆按钮，夹在一堆缩略图中间，
                // 用户得盯着看才找得到。现在它跟参考图**一样大**，
                // 位置固定在队列末尾 —— 想加图，眼睛往右一移就到了。
                //
                // 槽里给**两个**入口（从图库挑 / 上传）—— 两个都要：
                // 用户手里有文件就用上传，没文件就从图库里挑。
                '<div class="bc-add-slot" ' +
                  'title="添加一张参考图到池子 —— 加图本身不会建卡，' +
                  '点上方「+ 新增卡片」会把池子里的图配到新卡上">' +
                  '<span class="bc-add-slot__icon">+</span>' +
                  '<span class="bc-add-slot__title">添加参考图 (@图2)</span>' +
                  '<span class="bc-add-slot__hint">加入参考图池；' +
                    '点「+ 新增卡片」配对建卡</span>' +
                  '<div class="bc-add-slot__actions">' +
                    '<button class="bc-btn bc-btn--mini" data-add-ref-pick="1" ' +
                      'title="从图库里挑一张当参考图">从图库挑</button>' +
                    '<button class="bc-btn bc-btn--mini" data-add-ref-upload="1" ' +
                      'title="上传一张本地图片当参考图">上传</button>' +
                  '</div>' +
                '</div>' +
              '</div>' +
            '</div>');
    }

    function renderCards() {
        // ⚠️ 整块外面**必须**有 ``data-bc-region="cards"`` 根节点。
        //
        // ``renderRegions(['cards'])`` 靠这个标记定位自己的根节点 ——
        // 找不到它就会走 ``insertRegion``，**再插一份**进画布，越堆
        // 越多。而卡片区是「队列小结行 + 批量操作条 + 网格」三段拼
        // 起来的，没有天然的唯一根 —— 所以这里显式包一层。
        //
        // 这层包裹是**无语义的**（``display: contents``）——
        // 不能改变 ``.batch-canvas`` 那个 flex column 的排布，
        // 否则卡片区的间距、顺序都会跟其它区域错位。
        return '<div data-bc-region="cards" class="bc-cards-region">' +
            renderCardsBody() +
            '</div>';
    }

    /** 卡片区的内容 —— 小结行 + 批量条 + 网格（或被区域根节点包裹）。 */
    function renderCardsBody() {
        if (State.cards.length && !visibleCards().length) {
            return '<div class="bc-empty">' +
                '<div class="bc-empty-title">没有符合当前筛选的卡片</div>' +
                '<div class="bc-empty-sub">换个筛选条件，或清除搜索词看看全部卡片。</div>' +
                '<div class="bc-empty-actions">' +
                  '<button class="bc-btn bc-btn--primary" data-clear-filter="1">' +
                    '清除筛选，显示全部</button>' +
                '</div></div>';
        }
        if (!State.cards.length) {
            // 空状态的措辞要说清楚**下一步该干什么** ——
            // 用户刚进画布看到一片空白，得知道去哪加图。
            //
            // （这里曾经写成 ``在**图库助手**里`` —— 那是 Markdown 的
            // 加粗语法，HTML 不会解析，界面上就露出两个星号。）
            return '<div class="bc-empty">' +
                '<div class="bc-empty-title">当前没有待生成卡片</div>' +
                '<div class="bc-empty-sub">' +
                '先在上方「参考图池」添加基准主图 / 参考图（加图只入池，' +
                '不会自动建卡），再点「+ 新增卡片」把图配到卡上，' +
                '或在上方用「裂变成卡片 / AI 裂变」一次生成一批卡。</div>' +
                '<div class="bc-empty-actions">' +
                  '<button class="bc-btn bc-btn--primary bc-add-card-btn">' +
                    '+ 新增卡片</button>' +
                '</div>' +
                '</div>';
        }
        const cols = State.gridCols === 3 ? 3
            : State.gridCols === 4 ? 4
            : State.gridCols === 6 ? 6 : 5;

        return renderQueueHead() +
            renderBatchBar() +
            '<div class="bc-cards bc-cards--cols' + cols + '">' +
            visibleCards().map(renderCard).join('') +
            '<div class="bc-drop-end" data-drop-end title="拖到这里放到末尾">放到末尾 ↓</div>' +
            '</div>';
    }

    /**
     * **keyed** 卡片渲染 —— 按 ``data-card-id`` 复用已有的 DOM。
     *
     * 原来的做法是 ``grid.innerHTML = ...`` —— 整个网格**推倒重来**。
     * 代价有三样：
     *
     *   1. 几十张卡的 HTML 全部重新解析；
     *   2. 每张卡上的 DOM 状态（textarea 里用户正在打的字、滚动位置、
     *      焦点）全部丢失；
     *   3. 缩略图的 ``<img>`` 全部重新请求 —— 浏览器缓存再快也要
     *      重新走一遍解码。
     *
     * 这里改成：**命中就复用，没命中才重建**。
     *
     * 复用的前提是**那张卡的 HTML 没变**。所以每张卡都带一个
     * ``data-bc-sig`` —— 它的内容是这张卡**所有影响外观的字段**的
     * 指纹。指纹一样就说明 HTML 一样，节点可以留着；不一样才重建。
     *
     * ⚠️ 指纹**必须覆盖所有影响外观的字段** —— 漏一个就会出现
     * 「改了却不更新」的界面 bug。宁可多算几个字段（便宜），也不能
     * 漏。
     */
    /** 参数签名用的稳定文本：键排序后拼接，避免每卡每帧 JSON.stringify 整表。 */
    function stableParamsText(obj) {
        if (!obj || typeof obj !== 'object') return '';
        return Object.keys(obj).sort().map((key) => {
            const v = obj[key];
            return key + '=' + (v && typeof v === 'object' ? stableParamsText(v) : String(v));
        }).join('&');
    }

    function cardSignature(card) {
        // 这些字段**全都**影响卡片的外观 —— 少一个就会出现
        // 「界面没跟着更新」。
        const parts = [
            card.title || '',
            card.prompt || '',
            card.model || '',
            card.status || '',
            card.detached ? '1' : '0',
            card.expanded ? '1' : '0',
            card.mainImageId || '',
            card.refImageId || '',
            card.taskId || '',
            card.resultImageId || '',
            (card.resultImageIds || []).join(','),
            (card.resultCount || 0),
            (card.resultTotal || 0),
            // Result rows drive the preview — a regenerate can change a
            // row's status/imageId without touching the fields above
            // (e.g. mixed done+failed history), and keyed reuse would
            // then keep serving the stale preview node.
            (card.results || []).map((item) => item
                ? (item.taskId || '') + ':' + (item.status || '') + ':'
                    + (item.imageId || '') + ':' + (item.error || '')
                : '').join(','),
            card.error || '',
            card._unsaved ? '1' : '0',
            (State.duplicateRejected && State.duplicateRejected.has(card.id)) ? '1' : '0',
            (card.refs || []).map((ref) => ref && (ref.id || ref.value || ''))
                .join(','),
            stableParamsText(card.params || {}),
            stableParamsText(card.overrides || {}),
            card.slot || 0,
            (State.previewImageByCard && State.previewImageByCard[card.id]) || '',
            State.selected.has(card.id) ? '1' : '0',
        ];
        // **哈希**，不是原文。
        //
        // 原文有两个问题：
        //   1. 提示词会**原样出现在 HTML 属性里** —— 一张卡上
        //      「提示词只出现一次」这条契约就破了（测试会挂）。
        //   2. 属性可能很长（提示词 + 参数 + 覆盖），每张卡都挂
        //      一份，整页 HTML 体积翻倍。
        return hashText(JSON.stringify(parts));
    }

    /**
     * 文本的**短哈希** —— 给签名用。
     *
     * 为什么不是直接用原文：见 ``cardSignature``。为什么不用
     * ``crypto``：那是个**同步**接口在这里拿不到，而且多一个
     * 依赖就多一份「在某些环境里不存在」的风险。
     *
     * FNV-1a —— 够快、够散。冲突概率对「同一张卡的前后两次
     * 渲染」这个用途来说可以忽略（不同卡撞上的话，最坏结果是
     * 少重建一次，肉眼看不出来）。
     */
    function hashText(text) {
        const str = String(text == null ? '' : text);
        let hash = 0x811c9dc5;
        for (let i = 0; i < str.length; i += 1) {
            hash ^= str.charCodeAt(i);
            // FNV 的质数乘法 —— 乘数 16777619。
            hash = (hash + ((hash << 1) + (hash << 4) + (hash << 7)
                + (hash << 8) + (hash << 24))) >>> 0;
        }
        return hash.toString(16);
    }

    });
