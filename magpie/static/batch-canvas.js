/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布（入口）

   一张画布 = 一组生成卡片。每张卡片 = 基准主图 + 参考图 + 提示词
   + 生成参数 + 结果槽位。

   这层只做**编排**：真正生成还是走 /api/tasks 那条既有链路。所以：
     * 进度靠 window.MagpieTaskQueue 的事件流，不用自己轮询；
     * 结果靠任务行里的 imageId 反查图库缩略图；
     * 提示词里的「[图1]」由后端翻译成 referenceBlock，和输入栏同源。

   ── 这个文件为什么这么绕 ────────────────────────────────────

   实现被拆成了 ``magpie/static/batch-canvas/`` 下的九个**分段**：
   状态、数据加载、历史画布、渲染、卡片渲染、图片懒加载、事件绑定、
   挑图与上传、卡片编排。

   分段之间**共享同一个作用域** —— 顶层的 ``const`` /
   ``function`` 互相可见，和拆分之前完全一样。做法是：每一段把
   自己**函数体**的源码登记进来，这个入口把所有函数体**拼成一个
   函数体**，一次性执行。

   为什么用「拼源码」而不是「各自导出、互相 import」：
   那样改一处调用就得改两处（定义 + 调用）—— 几百处跨段调用
   意味着几百次机械改动，每一处都是潜在的回归点。而拼接执行
   让拆分**纯粹是物理上的**：语义一个字节都没变。
   ═══════════════════════════════════════════════════════════════════ */

(function (window) {
    'use strict';

    /** 分段登记表 —— 每个分段脚本把自己的**函数体**推进来。 */
    const parts = window.MagpieBatchCanvasParts
        || (window.MagpieBatchCanvasParts = []);

    /**
     * 把一个分段函数的源码剥成**函数体**。
     *
     * 分段登记的是 ``function (window) { … }`` —— 外壳只是运输
     * 工具，里面那段代码才是要的。剥掉外壳，两个分段的内容才能
     * 拼进**同一个**函数体里 —— 那才是共享作用域的地方。
     */
    function bodyOf(part) {
        const text = Function.prototype.toString.call(part);
        const open = text.indexOf('{');
        const close = text.lastIndexOf('}');
        if (open < 0 || close < 0) return '';
        return text.slice(open + 1, close);
    }

    /**
     * 把所有分段拼成一个函数体，执行。
     *
     * 为什么是「拼」而不是「逐个调用」：分段之间要**共享**顶层
     * 作用域 —— ``render()`` 在渲染段里定义，``cards.js`` 里要用。
     * 逐个调用的话每个分段有自己的作用域，跨段引用全断。
     */
    function assemble() {
        if (!parts.length) return;
        const bodies = [];
        // ``parts`` 是扁平的：名字、函数、名字、函数……
        for (let i = 0; i < parts.length; i += 1) {
            if (typeof parts[i] !== 'function') continue;
            bodies.push(bodyOf(parts[i]));
        }
        if (!bodies.length) return;
        // 原来那层 IIFE 是 ``'use strict'`` —— 挪到函数体开头，
        // 语义一致。
        const source = "'use strict';\n" + bodies.join('\n');
        // eslint-disable-next-line no-new-func
        const runner = new Function('window', source);
        runner(window);
    }

    // 入口自己也是一个分段 —— 「对外接口」那张表和实现代码在
    // **同一个**作用域里，否则表里引用的函数一个都找不到。
    parts.push('entry', function (window) {
    const MagpieBatchCanvas = {
        open: open,
        render: render,
        resetCanvasScroll: resetCanvasScroll,
        receiveRefs: receiveRefs,
        fillCards: fillCards,
        uploadRefs: uploadRefs,
        openPicker: openPicker,
        // 改画布级的生成参数 —— 助手也可以调它。
        setParams: function (params) {
            Object.assign(State.params, params || {});
            saveParams();
            scheduleRender();
        },
        setMainImage: function (imageId) {
            State.pool.mainImageId = imageId;
            scheduleRender();
            savePool();
        },
        // 全局提示词 —— 助手也能调它。
        //
        // 只**改**提示词，不套用 —— 套用要用户在画布上点一下，
        // 助手替用户把一批卡片的内容冲掉不该由它决定。
        setGlobalPrompt: function (prompt) {
            State.globalPrompt = String(prompt || '');
            saveGlobalPrompt();
            render();
        },
        // 把全局提示词套用到所有卡片。
        applyGlobalPrompt: function (mode) {
            if (mode) {
                State.globalPromptMode = mode === 'prepend'
                    ? 'prepend' : 'append';
            }
            applyGlobalPrompt();
        },
        // 「裂变成卡片」—— 助手写完提示词可以直接塞进来切。
        fissure: function (prompts) {
            State.fissionDraft = String(prompts || '');
            State.promptMode = 'fission';
            fissionCards();
        },
        // 切换提示词面板的模式 —— ``"global"``、``"fission"`` 或 ``"skill"``。
        setPromptMode: function (mode) {
            State.promptMode = (mode === 'fission' || mode === 'skill')
                ? mode : 'global';
            render();
        },
        // 整池落库 —— 助手侧改动引用后走这一条。
        savePool: savePool,
        // 指令整套替换 —— 文本进需求栏、四模块图进参考图池（助手/自检可用）。
        applyInstructionToCanvas: applyInstructionToCanvas,
        loadPool: loadPool,
        // 把一张卡上的主图 / 参考图**摘掉** —— 卡片配对浮层上的
        // 「✕」按钮走的就是它。
        clearCardRef: clearCardRef,
        // 往一张卡上**追加**若干张参考图 —— 图库弹层多选 / 上传
        // 多张都走它。
        addCardRefs: addCardRefs,
        // 换掉某一槽的图 —— slotIndex: -1 = 主图，0… = 参考图。
        setCardRef: setCardRef,
        // 这张卡绑了哪些参考图（渲染、编号都靠它）。
        cardRefIds: cardRefIds,
        cardRefEntries: cardRefEntries,
        // ── 历史画布 ────────────────────────────────────────────
        // 助手侧也能切画布 —— 比如用户在对话里说「回到上次那张」。
        switchCanvas: switchCanvas,
        createNewCanvas: createNewCanvas,
        listCanvases: loadCanvases,
        // 历史列表的内部逻辑 —— 前端自检要能直接驱动它们
        //（空画布的过滤、悬停预览的内容）。
        historyRows: historyRows,
        historyRowIsEmpty: historyRowIsEmpty,
        historyEmptyCount: historyEmptyCount,
        historyPanelHtml: historyPanelHtml,
        historyPreviewHtml: historyPreviewHtml,
        historyRowImageIds: historyRowImageIds,
        historyPreview: historyPreview,
        openHistoryMenu: openHistoryMenu,
        historyState: function () {
            return {
                filterFolder: historyFilterFolder,
                showEmpty: historyShowEmpty,
            };
        },
        setHistoryShowEmpty: function (value) {
            historyShowEmpty = !!value;
        },
        setHistoryFilterFolder: function (value) {
            historyFilterFolder = value === null || value === undefined
                ? null : Number(value);
        },
        // ── 编排 ────────────────────────────────────────────────
        // 复制一张卡 —— 助手说「再来一张一样的」时用得上。
        duplicateCard: duplicateCard,
        // 重排卡片 —— 传完整的新顺序。
        reorderCards: submitCardOrder,
        // 选中 / 取消选中 —— 批量操作的前置。
        selectCards: function (cardIds) {
            State.selected.clear();
            (cardIds || []).forEach((id) => State.selected.add(id));
            render();
        },
        // 批量操作的一个动作 —— 助手也能用。
        runBatchAction: runBatchAction,
        cardOrder: cardOrder,
        visibleCards: visibleCards,
        // ── 规模预览 / 多结果渲染 ────────────────────────────
        // 前端自检要能直接驱动它们。
        plannedTaskCount: plannedTaskCount,
        confirmScale: confirmScale,
        renderCardHistoryButton: renderCardHistoryButton,
        renderCardHistoryMenu: renderCardHistoryMenu,
        // 预览区该显示哪张图 / 生成中的进度卡外层。
        latestResultImageId: latestResultImageId,
        renderCardProgress: renderCardProgress,
        cardTaskIds: cardTaskIds,
        applyCardResults: applyCardResults,
        state: State,
    };
        window.MagpieBatchCanvas = MagpieBatchCanvas;
    });

    // 分段登记完再装配 —— 入口脚本本身排在所有分段**之后**加载。
    assemble();
})(window);
