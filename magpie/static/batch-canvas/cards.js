/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 卡片编排

卡片的排序 / 复制 / 多选 / 批量操作、删除的后悔药、
单卡生成与批量生成，以及进度同步。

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

    /* ── 单卡生成 ─────────────────────────────── */
    /* ── 单卡生成 ──────────────────────────────────────────────── */

    /**
     * 只生成这一张卡片。
     *
     * 走的是服务端那条**和批量完全一致**的 payload 组装路径 ——
     * 参考图、referenceBlock 一个都不少，所以单卡出来的图跟批量那批
     * 是同一个味道。
     */
    function generateCard(cardId, button) {
        if (!cardId) return;
        if (State.duplicateRejected) State.duplicateRejected.delete(cardId);
        if (button) {
            button.disabled = true;
            button.textContent = '提交中…';
        }
        // 带上**当前项目** —— 这张图该落在用户正在看的那个项目里。
        api('/api/batch/cards/' + encodeURIComponent(cardId) + '/generate',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ folderId: currentFolderId() }),
            })
            .then((data) => {
                if (!data || data.ok === false) {
                    toast((data && data.error) || '提交失败', 'error');
                } else {
                    toast('已提交这一张到队列');
                    // 先把服务端返回的任务**就地**并到卡片上。
                    //
                    // 只等 ``loadCanvas`` 的话有一段时间差：队列的
                    // SSE 帧可能比画布刷新晚到，这几天卡片上既没有
                    // 新任务、也没有进度标记 —— 进度卡就停在占位
                    // 状态，用户只能刷新页面才看到它动。
                    //
                    // 本地先记上（跟后端刚写的那几行一致），进度
                    // 立刻就能画出来；``loadCanvas`` 回来之后再以
                    // 服务端为准。
                    mergeGeneratedTasks(findCard(cardId), data.tasks
                        || (data.task ? [data.task] : []));
                    syncGenerateButton();
                    // Paint the optimistic generating state right away —
                    // do not leave the old failed preview on screen while
                    // ``loadCanvas`` is in flight.
                    scheduleRender(['cards']);
                    syncFromQueue();
                }
                return loadCanvas(State.canvasId);
            })
            .then(() => scheduleRender(['cards']))
            .catch((err) => {
                toast(err.message || '提交失败', 'error');
            });
    }

    /**
     * 把「刚提交的任务」并进卡片的本地状态。
     *
     * 跟后端 ``batch_card_generate`` 写的那几条对齐：``taskId`` 指向
     * 第一个任务，每个任务在 ``results`` 里占一条（状态
     * ``generating``，图还没出来）。
     *
     * 旧结果**不动** —— 历史按钮里的张数要留着。
     */
    function mergeGeneratedTasks(card, tasks) {
        if (!card || !tasks || !tasks.length) return;
        const results = (card.results || []).slice();
        let nextSlot = 0;
        results.forEach((item) => {
            if (item && item.slot > nextSlot) nextSlot = item.slot;
        });
        tasks.forEach((task) => {
            const taskId = task && task.id;
            if (!taskId) return;
            nextSlot += 1;
            const existing = results.find((item) => item && item.taskId === taskId);
            if (existing) {
                existing.status = 'generating';
                existing.imageId = existing.imageId || null;
            } else {
                results.push({ taskId: taskId, imageId: null,
                    status: 'generating', slot: nextSlot });
            }
        });
        card.results = results;
        card.taskId = (tasks[0] && tasks[0].id) || card.taskId;
        card.status = 'generating';
        card.resultTotal = results.length;
        // 重新生成 → 丢掉这一张卡上「用户翻到第几张」的选择。
        //
        // 不丢的话，新图出来之后预览区还停在旧图上（选择优先于
        // 「最新一张」），用户会以为生成没生效。翻页本来就该从
        // 最新一张重新开始。
        if (State.previewImageByCard) delete State.previewImageByCard[card.id];
    }

    /* ── 编排：排序 / 复制 / 多选 / 批量操作 ─────────────────────────────── */
    /* ── 编排：排序 / 复制 / 多选 / 批量操作 ───────────────────── */

    /**
     * 把卡片顺序提交到后端。
     *
     * ``ids`` 是**新的完整顺序** —— 前端已经算好了该长什么样，
     * 后端只管按这个顺序重写 ``slot``。
     */
    let cardOrderSeq = 0;

    function submitCardOrder(ids) {
        if (!State.canvasId || !ids || !ids.length) return Promise.resolve(null);
        const canvasId = State.canvasId;
        const seq = ++cardOrderSeq;
        return api('/api/batch/canvases/' + encodeURIComponent(canvasId)
            + '/cards/order', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ cardIds: ids }),
        }).then((data) => {
            // 连续拖拽 / 方向键排序时，旧请求迟到不得覆盖新顺序。
            if (seq !== cardOrderSeq
                || String(State.canvasId || '') !== String(canvasId)) return null;
            if (data && data.cards) {
                State.cards = data.cards;
                reindexCards();
            }
            return loadCanvas(canvasId);
        }).catch((err) => {
            if (String(State.canvasId || '') !== String(canvasId)) return null;
            toast(err.message || '排序没能存住', 'error');
            return loadCanvas(canvasId);
        });
    }

    /** 当前画布上的卡片顺序（按 slot）。 */
    function cardOrder() {
        return State.cards.slice().sort((a, b) => (a.slot || 0) - (b.slot || 0))
            .map((card) => card.id);
    }

    /**
     * 灯箱在画布里该走的那一串图。
     *
     * 图库里的缩略条和左右方向键读的是网格的数据集；画布模式下那批图
     * 跟用户正在看的东西没关系。这里按**卡片顺序**排开每张卡的结果图
     * —— 从卡片点结果图时，缩略条 / 方向键就只在这批结果里走。
     *
     * 参考图池的图是「生成素材」，不是结果，不混进这条序列（否则
     * 方向键会从参考图一路翻起，跟卡片结果对不上）。
     *
     * 只列有效 id 并去重（还在生成中的卡没有可看的图）。
     */
    function previewItems() {
        const seen = {};
        const items = [];
        const push = (value, filename) => {
            const id = Number(value);
            if (!Number.isFinite(id) || id <= 0 || seen[id]) return;
            seen[id] = true;
            items.push({ id: id, coverId: id, filename: filename });
        };
        State.cards.slice().sort((a, b) => (a.slot || 0) - (b.slot || 0))
            .forEach((card) => {
                if (!card) return;
                const ids = (card.resultImageIds && card.resultImageIds.length)
                    ? card.resultImageIds
                    : (card.resultImageId ? [card.resultImageId] : []);
                const title = String(card.title || '').trim();
                ids.forEach((value) => {
                    push(value, (title ? title + ' · ' : '') + '#' + value);
                });
            });
        return items;
    }

    // 预览的来源钩子：gallery.js 只在批量画布视图下读它。
    //   items()      缩略条 / 方向键的序列
    //   coverFor()   打开某张图时灯箱先挂哪一张（这里没有独立的封面层）
    //   onClosed()   灯箱关闭后画布要做什么（重画卡片区，让新结果可见）
    window.MagpiePreviewHost = {
        items: previewItems,
        coverFor: function (id) { return Number(id) || 0; },
        onClosed: function () { scheduleRender(['cards']); },
    };

    /**
     * 拖拽排序的事件绑定。
     *
     * 为什么拖拽**只**在卡片区做，而且拖动过程中**绝不** ``render()``：
     * 全量重画会把正在拖的元素从 DOM 里换掉，拖拽就断了。所以
     * 拖拽期间只**就地改 class**（高亮、插入位指示线），松手之后
     * 才整体重画。
     */
    /** 当前视图是否允许拖拽改 slot 顺序：仅画布顺序（slot）且无筛选/搜索时。 */
    function dragReorderEnabled() {
        return (State.sort || 'slot') === 'slot'
            && (State.filter || 'all') === 'all'
            && !String(State.search || '').trim();
    }

    function bindCardDrag(host) {
        const grid = host.querySelector('.bc-cards');
        if (!grid) return;

        // 幂等守卫：``renderCardsOnly`` 之后节点是**复用**的同一批
        // DOM，重复绑定会让一次拖拽触发多次落位。
        host.querySelectorAll('[data-card-grip]').forEach((grip) => {
            if (grip._bcDragBound) return;
            grip._bcDragBound = true;
            grip.addEventListener('dragstart', (event) => {
                if (!dragReorderEnabled()) {
                    event.preventDefault();
                    toast('切换到「画布顺序」排序后再拖拽排序（当前为筛选/排序视图）', 'warn');
                    return;
                }
                const cardId = grip.dataset.cardGrip;
                State.dragId = cardId;
                if (event.dataTransfer) {
                    event.dataTransfer.effectAllowed = 'move';
                    // Firefox 要求必须 setData，否则不触发 drag。
                    event.dataTransfer.setData('text/plain', cardId);
                }
                const node = host.querySelector('[data-card-id="' + cardId + '"]');
                if (node) node.classList.add('is-dragging');
            });
            grip.addEventListener('dragend', () => {
                State.dragId = null;
                State.dragOverId = null;
                host.querySelectorAll('.is-dragging, .is-drop-target')
                    .forEach((node) => {
                        node.classList.remove('is-dragging', 'is-drop-target');
                    });
                const grid2 = host.querySelector('.bc-cards');
                if (grid2) {
                    grid2.querySelectorAll('.bc-drop-line')
                        .forEach((line) => line.remove());
                }
            });
        });

        grid.querySelectorAll('[data-card-id]').forEach((node) => {
            if (node._bcDropBound) return;
            node._bcDropBound = true;
            node.addEventListener('dragover', (event) => {
                // 没在拖 —— 不接管。
                if (!State.dragId) return;
                const cardId = node.dataset.cardId;
                if (cardId === State.dragId) return;
                event.preventDefault();
                if (event.dataTransfer) {
                    event.dataTransfer.dropEffect = 'move';
                }
                if (State.dragOverId === cardId) return;
                State.dragOverId = cardId;
                host.querySelectorAll('.is-drop-target').forEach((other) => {
                    other.classList.remove('is-drop-target');
                });
                node.classList.add('is-drop-target');
            });
            node.addEventListener('drop', (event) => {
                event.preventDefault();
                event.stopPropagation();
                const from = State.dragId;
                const to = node.dataset.cardId;
                if (!from || !to || from === to) return;
                // 落点在目标卡后半区 → 插到其后（最后一张之后即末尾）。
                const rect = node.getBoundingClientRect();
                const horizontal = rect.width >= rect.height;
                const after = horizontal
                    ? event.clientX >= rect.left + rect.width / 2
                    : event.clientY >= rect.top + rect.height / 2;
                applyLocalMove(from, to, after);
            });
        });

        // 网格末尾落点 —— 拖到此处即放末尾，不必精确瞄最后一张卡。
        host.querySelectorAll('[data-drop-end]').forEach((zone) => {
            if (zone._bcDropEndBound) return;
            zone._bcDropEndBound = true;
            zone.addEventListener('dragover', (event) => {
                if (!State.dragId) return;
                event.preventDefault();
                if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
                zone.classList.add('is-drop-target');
            });
            zone.addEventListener('dragleave', () => {
                zone.classList.remove('is-drop-target');
            });
            zone.addEventListener('drop', (event) => {
                event.preventDefault();
                event.stopPropagation();
                zone.classList.remove('is-drop-target');
                const from = State.dragId;
                if (!from) return;
                const order = cardOrder().filter((id) => id !== from);
                if (!order.length) return;
                applyLocalMove(from, order[order.length - 1], true);
            });
        });
    }

    /**
     * 把一张卡拖到另一张卡的位置 —— 先**本地**算出新顺序。
     *
     * 为什么先本地算：拖拽松手的那一刻用户要看到卡片**立刻**挪位。
     * 等一次网络往返再重画，用户会觉得「没反应」。
     *
     * 落位规则：默认拖到目标卡前面；``after`` 为真（目标后半区或
     * 网格末尾落区）则插到其后，最后一张之后即落到末尾。
     */
    function applyLocalMove(fromId, toId, after) {
        const order = cardOrder();
        const from = order.indexOf(fromId);
        const to = order.indexOf(toId);
        if (from < 0 || to < 0) return;
        order.splice(from, 1);
        let insertAt = order.indexOf(toId);
        if (after) insertAt += 1;
        order.splice(insertAt, 0, fromId);
        // 本地先把 slot 排好 —— 用户马上看到卡片挪了。
        order.forEach((id, index) => {
            const card = findCard(id);
            if (card) card.slot = index + 1;
        });
        reindexCards();
        render();
        submitCardOrder(order);
    }

    /**
     * 上移 / 下移一张卡 —— 拖拽之外的备选入口。
     *
     * HTML5 拖拽在**触控设备**上不触发。平板用户如果只有拖拽，
     * 排序功能在他们手上就是死的。所以每个按钮都配一条路径。
     */
    function moveCard(cardId, direction) {
        const order = cardOrder();
        const index = order.indexOf(cardId);
        if (index < 0) return;
        const target = direction === 'up' ? index - 1 : index + 1;
        if (target < 0 || target >= order.length) return;
        order.splice(index, 1);
        order.splice(target, 0, cardId);
        order.forEach((id, i) => {
            const card = findCard(id);
            if (card) card.slot = i + 1;
        });
        reindexCards();
        render();
        submitCardOrder(order);
    }

    /** 复制一张卡。 */
    function duplicateCard(cardId) {
        if (!cardId) return;
        api('/api/batch/cards/' + encodeURIComponent(cardId) + '/duplicate',
            { method: 'POST' })
            .then((data) => {
                if (data && data.cards) {
                    State.cards = data.cards;
                    reindexCards();
                }
                toast('已复制这张卡');
                return loadCanvas(State.canvasId);
            })
            .catch((err) => {
                toast(err.message || '复制失败', 'error');
            });
    }

    /* ── 多选与批量操作 ─────────────────────────────── */
    /* ── 多选与批量操作 ────────────────────────────────────────── */

    /** 选中 / 取消选中一张卡。 */
    function toggleCardSelected(cardId, checked) {
        if (!cardId) return;
        if (checked) {
            State.selected.add(cardId);
        } else {
            State.selected.delete(cardId);
        }
        renderCardSelection();
    }

    /**
     * 卡片区上的多选 / 筛选 / 批量操作的事件绑定。
     *
     * 单独抽出来，因为 ``renderCardsOnly``（只重画列表）也要用同一套
     * 绑定 —— 两处各写一遍的话，迟早有一处漏掉新按钮。
     */
    function bindCardSelections(host) {
        // 幂等守卫：``renderCardsOnly`` 之后这些节点常常是**复用**的
        // 同一批 DOM，重复绑定会让一次点击触发多次重画。
        host.querySelectorAll('[data-select-card]').forEach((box) => {
            if (box._bcSelBound) return;
            box._bcSelBound = true;
            box.addEventListener('change', () => {
                toggleCardSelected(box.dataset.selectCard, box.checked);
            });
        });

        host.querySelectorAll('[data-select-all]').forEach((btn) => {
            if (btn._bcSelBound) return;
            btn._bcSelBound = true;
            btn.addEventListener('click', () => {
                visibleCards().forEach((card) => State.selected.add(card.id));
                renderCardSelection();
            });
        });
        host.querySelectorAll('[data-select-invert]').forEach((btn) => {
            if (btn._bcSelBound) return;
            btn._bcSelBound = true;
            btn.addEventListener('click', () => {
                visibleCards().forEach((card) => {
                    if (State.selected.has(card.id)) {
                        State.selected.delete(card.id);
                    } else {
                        State.selected.add(card.id);
                    }
                });
                renderCardSelection();
            });
        });
        host.querySelectorAll('[data-select-none]').forEach((btn) => {
            if (btn._bcSelBound) return;
            btn._bcSelBound = true;
            btn.addEventListener('click', () => {
                State.selected.clear();
                renderCardSelection();
            });
        });

        host.querySelectorAll('[data-batch]').forEach((btn) => {
            if (btn._bcSelBound) return;
            btn._bcSelBound = true;
            btn.addEventListener('click', () => {
                runBatchAction(btn.dataset.batch, btn);
            });
        });

        host.querySelectorAll('[data-filter]').forEach((btn) => {
            if (btn._bcSelBound) return;
            btn._bcSelBound = true;
            btn.addEventListener('click', () => {
                State.filter = btn.dataset.filter || 'all';
                // 筛选只影响**列表** —— 不整块重画（搜索框里可能有
                // 用户正在打的字）。
                renderCardsOnly();
                markActiveFilterChips();
            });
        });
        host.querySelectorAll('[data-sort]').forEach((btn) => {
            if (btn._bcSelBound) return;
            btn._bcSelBound = true;
            btn.addEventListener('click', () => {
                State.sort = btn.dataset.sort || 'slot';
                renderCardsOnly();
                markActiveFilterChips();
            });
        });

        const searchBox = host.querySelector('#bcCardSearch');
        if (searchBox && !searchBox._bcBound) {
            searchBox._bcBound = true;
            searchBox.addEventListener('input', () => {
                // **不整块重画** —— 用户正在打字，重画一次光标就没了。
                //
                // 而且要**防抖** —— 每敲一键都重画整个卡片网格的话，
                // 敲十个字就是十次全量重建（几十张卡的 innerHTML +
                // 重新绑定监听器）。300ms 之后只重画**最后**那一次。
                State.search = searchBox.value;
                clearTimeout(State.searchTimer);
                State.searchTimer = setTimeout(() => {
                    State.searchTimer = null;
                    renderCardsOnly();
                }, 300);
            });
        }
    }

    /**
     * 把当前生效的筛选 / 排序那颗芯片**点亮**。
     *
     * 筛选条**不整块重画** —— 搜索框在里面，用户可能正在里面打字。
     * 所以只改芯片上的 class。
     */
    function markActiveFilterChips() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        host.querySelectorAll('[data-filter]').forEach((btn) => {
            const active = (State.filter || 'all') === (btn.dataset.filter || 'all');
            btn.className = 'bc-filter-chip' + (active ? ' is-active' : '');
        });
        host.querySelectorAll('[data-sort]').forEach((btn) => {
            const active = (State.sort || 'slot') === (btn.dataset.sort || 'slot');
            btn.className = 'bc-filter-chip' + (active ? ' is-active' : '');
        });
    }

    /**
     * 批量操作的一个动作。
     *
     * ``action``：``generate`` / ``applyGlobal`` / ``resetGlobal`` /
     * ``delete``。
     *
     * 批量删除是**破坏性**动作 —— 要点两次确认，跟「清空参考图池」
     * 同一套模式。用户误点一次「批量删除」，二十张卡的提示词就没了。
     */
    function runBatchAction(action, button) {
        if (State.batchActionBusy) {
            toast('上一批操作还在进行，请稍等', 'warn');
            return;
        }
        // 只保留当前画布上真实存在的卡片 —— 跨画布残留的选中 id
        // 绝不能带到新画布上执行删除 / 生成。
        const ids = Array.from(State.selected || []).filter((id) => !!findCard(id));
        // 从选中态里摘掉这批 id —— **不在这里摘**：批量删除要二次确认，
        // 第一次点击只「武装」状态，选中态必须留到确认那一刻，
        // 否则第二次点击算出来的 ids 为空，删除永远执行不到。
        const clearIdsFromSelection = (list) => {
            (list || []).forEach((id) => {
                if (!State.selected.has(id)) return;
                State.selected.delete(id);
                const box = document.querySelector('[data-select-card="' + id + '"]');
                if (box) box.checked = false;
                const node = document.querySelector('[data-card-id="' + id + '"]');
                if (node) node.classList.remove('bc-card--selected');
            });
        };
        if (!ids.length) {
            renderCardSelection();
            toast('先选几张卡片', 'error');
            return;
        }
        if (!State.canvasId) {
            toast('还没有画布', 'error');
            return;
        }

        if (action === 'delete') {
            // 二次确认 —— 第一次点把按钮变成「确认删除？」。
            // 确认状态记在 State 上，重写批量条时不丢失。
            if (!State.batchDeleteArmed || State.batchDeleteArmedIds !== ids.join(',')) {
                State.batchDeleteArmed = true;
                State.batchDeleteArmedIds = ids.join(',');
                renderCardSelection();
                if (State.batchDeleteArmTimer) {
                    window.clearTimeout(State.batchDeleteArmTimer);
                }
                State.batchDeleteArmTimer = window.setTimeout(() => {
                    State.batchDeleteArmed = false;
                    State.batchDeleteArmedIds = '';
                    State.batchDeleteArmTimer = null;
                    renderCardSelection();
                }, 3000);
                return;
            }
            State.batchDeleteArmed = false;
            State.batchDeleteArmedIds = '';
            if (State.batchDeleteArmTimer) {
                window.clearTimeout(State.batchDeleteArmTimer);
                State.batchDeleteArmTimer = null;
            }
            // 逐张删除 —— 快照整批留存，撤销可一次整体还原（按原 slot 排序）。
            const snapshots = ids.map((id) => {
                const card = findCard(id);
                return card ? { card: cardSnapshot(card), slot: card.slot } : null;
            }).filter(Boolean).sort((a, b) => (a.slot || 0) - (b.slot || 0));
            State.batchActionBusy = true;
            renderCardSelection();
            Promise.all(ids.map((id) => api('/api/batch/cards/' + encodeURIComponent(id),
                    { method: 'DELETE' }).catch(() => null)))
            .then((results) => {
                const deletedIds = ids.filter((id, i) => !!results[i]);
                State.batchActionBusy = false;
                if (!deletedIds.length) {
                    renderCardSelection();
                    toast('删除失败，请重试', 'error');
                    return null;
                }
                // 撤销快照**在删除成功后**才记 —— 以前先记后删，
                // 删除失败时「撤销」按钮会对着一张没删掉的卡发 restore。
                const doneSnapshots = snapshots.filter(
                    (s) => deletedIds.indexOf(s.card.id) >= 0);
                if (doneSnapshots.length) rememberCardUndo({ cards: doneSnapshots });
                clearIdsFromSelection(deletedIds);
                toast('已删除 ' + deletedIds.length + ' 张卡片（可撤销）');
                return loadCanvas(State.canvasId);
            })
            .catch((err) => {
                State.batchActionBusy = false;
                renderCardSelection();
                toast(err.message || '删除失败', 'error');
            });
            return;
        }

        clearIdsFromSelection(ids);
        State.batchActionBusy = true;
        renderCardSelection();
        api('/api/batch/canvases/' + encodeURIComponent(State.canvasId)
            + '/cards/batch', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                action: action,
                cardIds: ids,
                mode: State.globalPromptMode,
                folderId: currentFolderId(),
            }),
        }).then((data) => {
            State.batchActionBusy = false;
            renderCardSelection();
            if (!data || data.ok === false) {
                toast((data && data.error) || '操作失败', 'error');
                return null;
            }
            if (action === 'generate') {
                toast('已提交 ' + (data.count || 0) + ' 个任务到队列');
                if (data.rejected && data.rejected.length) {
                    markDuplicateRejected(data.rejected);
                    toast('有 ' + data.rejected.length +
                        ' 张卡片被拒绝（提示词与参数完全重复）', 'warn');
                }
                if (typeof window.switchWorkspaceTab === 'function') {
                    window.switchWorkspaceTab('queue');
                }
            } else if (action === 'applyGlobal') {
                toast('已套用到 ' + (data.changed || 0) + ' 张卡片');
            } else if (action === 'resetGlobal') {
                toast('已把 ' + (data.changed || 0) + ' 张卡片拉回跟随全局');
            }
            return loadCanvas(State.canvasId);
        }).catch((err) => {
            State.batchActionBusy = false;
            renderCardSelection();
            toast(err.message || '操作失败', 'error');
        });
    }

    /** 批量操作按钮的原始文案。 */
    function batchActionLabel(action) {
        if (action === 'generate') return '批量生成';
        if (action === 'applyGlobal') return '批量套用全局';
        if (action === 'resetGlobal') return '批量恢复同步';
        if (action === 'delete') return '批量删除';
        return '批量操作';
    }

    /* ── 删除的后悔药 ─────────────────────────────── */
    /* ── 删除的后悔药 ──────────────────────────────────────────── */

    /**
     * 卡片快照 —— 删掉之后能原样恢复的那一份。
     *
     * 为什么要存全：那张卡可能**已经出图了**。只存提示词的话，
     * 撤销之后结果图找不回来了 —— 用户白生成一次。
     */
    function cardSnapshot(card) {
        return {
            id: card.id,
            canvasId: State.canvasId,
            slot: card.slot,
            title: card.title,
            prompt: card.prompt,
            model: card.model,
            params: JSON.parse(JSON.stringify(card.params || {})),
            overrides: JSON.parse(JSON.stringify(card.overrides || {})),
            mainImageId: card.mainImageId,
            refImageId: card.refImageId,
            taskId: card.taskId,
            status: card.status,
            resultImageId: card.resultImageId,
            // 一张卡可以挂**多张**结果图 —— 快照必须把它们一起带走，
            // 否则撤销之后只剩第一张，用户白生成的那几张就找不回来了。
            results: JSON.parse(JSON.stringify(card.results || [])),
            resultImageIds: (card.resultImageIds || []).slice(),
            globalPrompt: card.globalPrompt,
            detached: !!card.detached,
        };
    }

    /**
     * 删一张卡 —— 顺手留一份快照，5 秒内能撤销。
     */
    /** 记一笔卡片删除的后悔药（单张或整批），5 秒后自动失效，与参考图池同一套节奏。 */
    function rememberCardUndo(undo) {
        State.undoCard = undo;
        if (State.undoCardTimer) window.clearTimeout(State.undoCardTimer);
        State.undoCardTimer = window.setTimeout(() => {
            State.undoCard = null;
            State.undoCardTimer = null;
            render();
        }, 5000);
    }

    function deleteCardWithUndo(cardId) {
        const card = findCard(cardId);
        if (!card) return;
        const snapshot = { card: cardSnapshot(card), slot: card.slot };
        // 卡片没了，它那条「翻到第几张」的记录也没意义了。
        if (State.previewImageByCard) delete State.previewImageByCard[cardId];
        api('/api/batch/cards/' + encodeURIComponent(cardId),
            { method: 'DELETE' })
            .then(() => {
                // 删除真的成功了才亮「撤销」条 —— 以前先记后删，
                // 删除失败时撤销按钮会对着没删掉的卡 restore 一次。
                rememberCardUndo({ cards: [snapshot] });
                return loadCanvas(State.canvasId);
            })
            .catch((err) => {
                toast(err.message || '删除失败', 'error');
            });
    }

    /**
     * 撤销条 —— 有「可撤销的事」时才出现。
     *
     * 5 秒窗口：跟「清空参考图池」的两次点击同一套节奏。删除是
     * 破坏性动作，但撤销窗口太长会让用户搞不清「现在还能不能撤」。
     */
    function renderUndoBar() {
        // 显示和点击必须看同一笔后悔药 —— 以前显示卡片删除、
        // 点击却撤销参考图池，按钮名实不符。
        const undo = State.undoCard || State.undoPool;
        if (!undo) return '';
        let label = State.undoPool ? State.undoPool.label : '';
        if (State.undoCard) {
            const undoCount = State.undoCard.cards
                ? State.undoCard.cards.length
                : (State.undoCard.card ? 1 : 0);
            label = '已删除 ' + undoCount + ' 张卡片';
        }
        return '<div class="bc-undo-bar" id="bcUndoBar" ' +
            'data-bc-region="undo">' +
            '<span>' + esc(label) + '</span>' +
            '<button class="bc-btn bc-btn--mini" id="bcUndoDelete">撤销</button>' +
            '</div>';
    }

    function bindUndoBar(host) {
        const bar = host.querySelector('#bcUndoBar');
        if (!bar) return;
        const btn = host.querySelector('#bcUndoDelete');
        if (!btn || btn._bcBound) return;
        btn._bcBound = true;
        btn.addEventListener('click', () => {
            if (State.undoCard) undoLastDelete();
            else if (State.undoPool) undoLastPoolChange();
        });
    }

    /**
     * 记一笔池子的后悔药。
     *
     * ``restore`` 是一个函数：撤销时把池子改回原样（它自己负责
     * render + savePool）。只留最新的一笔。
     */
    function rememberPoolUndo(label, restore) {
        State.undoPool = { label: label, restore: restore };
        if (State.undoPoolTimer) window.clearTimeout(State.undoPoolTimer);
        // 5 秒窗口，跟卡片删除同一套节奏。
        State.undoPoolTimer = window.setTimeout(() => {
            State.undoPool = null;
            State.undoPoolTimer = null;
            render();
        }, 5000);
    }

    function undoLastPoolChange() {
        const undo = State.undoPool;
        if (!undo) return;
        State.undoPool = null;
        if (State.undoPoolTimer) {
            window.clearTimeout(State.undoPoolTimer);
            State.undoPoolTimer = null;
        }
        undo.restore();
        toast('已撤销');
    }

    /** 撤销上一次删除（单张或整批，按原 slot 顺序逐个 restore）。 */
    function undoLastDelete() {
        const undo = State.undoCard;
        if (!undo) return;
        const items = undo.cards && undo.cards.length
            ? undo.cards : (undo.card ? [undo] : []);
        if (!items.length) return;
        State.undoCard = null;
        if (State.undoCardTimer) {
            window.clearTimeout(State.undoCardTimer);
            State.undoCardTimer = null;
        }
        const restoreOne = (item) => api(
            '/api/batch/cards/' + encodeURIComponent(item.card.id) + '/restore', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ card: item.card, slot: item.slot }),
            });
        items.reduce((chain, item) => chain.then(() => restoreOne(item).catch(() => null)),
            Promise.resolve())
            .then(() => {
                toast(items.length > 1
                    ? '已撤销，恢复 ' + items.length + ' 张卡片' : '已撤销');
                return loadCanvas(State.canvasId);
            })
            .catch((err) => {
                toast(err.message || '撤销失败', 'error');
            });
    }

    /* ── 批量生成 ─────────────────────────────── */
    /* ── 批量生成 ──────────────────────────────────────────────── */

    /**
     * 这一批要出多少张图 —— 「卡片数 × 每卡张数」。
     *
     * 为什么要在提交**之前**算出来：
     *
     * 顶部参数栏可以选「每卡出 10 张」，画布上又有二十张卡 —— 那
     * 就是 **200 次上游调用**。用户点一下按钮才发现这件事，已经太
     * 晚了（钱已经花了）。
     *
     * 所以这里先把规模摆在他面前，让他决定要不要真的做。
     */
    function plannedTaskCount(cards) {
        let total = 0;
        (cards || []).forEach((card) => {
            const count = Number(cardParams(card).count || 1);
            // 与后端 MAX_CARD_OUTPUTS（10）对齐：前端曾显示 100、
            // 实际只提 10 张，确认框会误导计费预期。
            total += Number.isFinite(count) && count > 0
                ? Math.min(10, Math.floor(count)) : 1;
        });
        return total;
    }

    /**
     * 提交前的规模确认。
     *
     * 只在**值得问**的时候问 —— 一两张卡出几张图，用户心里有数，
     * 多问一句就是添乱。所以门槛是「超过 10 个任务」。
     */
    function confirmScale(cards) {
        const total = plannedTaskCount(cards);
        if (total <= 10) return Promise.resolve(true);
        const dialog = window.MagpieDialog;
        if (!dialog || typeof dialog.confirm !== 'function') {
            return Promise.resolve(true);
        }
        return dialog.confirm(
            '这一批要出 ' + total + ' 张图？',
            {
                body: cards.length + ' 张卡片，共 ' +
                    total + ' 次生成。会按这个数量计费。',
                okText: '开始生成',
                cancelText: '再想想',
            });
    }

    /** 工具栏、规模确认和提交共用同一范围。运行中的卡片不重复入队。 */
    function generationTargets() {
        const all = State.cards;
        const rerun = all.length > 0 && all.every((card) => card.status === 'completed');
        const cards = rerun ? all.slice() : all.filter((card) =>
            !card.status || card.status === 'ready' || card.status === 'failed');
        return { cards, rerun };
    }

    function generateAll() {
        if (State.generating) return;
        if (!State.canvasId) {
            toast('还没有画布', 'error');
            return;
        }
        const { cards } = generationTargets();
        if (!cards.length) return;
        const canvasId = State.canvasId;
        // 规模确认是异步弹窗 —— 在弹窗期间就要占位锁住，
        // 否则连点两下会通过两次 State.generating 检查、下两单。
        State.generating = true;
        syncGenerateButton();
        confirmScale(cards).then((ok) => {
            if (!ok || canvasId !== State.canvasId) {
                State.generating = false;
                syncGenerateButton();
                return;
            }
            submitGenerateAll(cards);
        }).catch((err) => {
            State.generating = false;
            syncGenerateButton();
            toast(err.message || '提交失败', 'error');
        });
    }

    function submitGenerateAll(cards) {
        State.generating = true;
        syncGenerateButton();
        api('/api/batch/canvases/' +
            encodeURIComponent(State.canvasId) + '/generate',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                // 带上**当前项目** —— 这一批图该落在用户正在看的那个
                // 项目里，而不是散在「所有图片」里。
                body: JSON.stringify({
                    folderId: currentFolderId(),
                    cardIds: cards.map((card) => card.id),
                }),
            })
            .then((data) => {
                State.generating = false;
                if (!data || data.ok === false) {
                    toast((data && data.error) || '提交失败', 'error');
                } else {
                    toast('已提交 ' + (data.count || 0) + ' 个任务到队列');
                    if (data.rejected && data.rejected.length) {
                        markDuplicateRejected(data.rejected);
                        toast('有 ' + data.rejected.length +
                            ' 张卡片被拒绝（提示词与参数完全重复）', 'warn');
                    }
                    if (typeof window.switchWorkspaceTab === 'function') {
                        window.switchWorkspaceTab('queue');
                    }
                }
                return loadCanvas(State.canvasId);
            })
            .catch((err) => {
                State.generating = false;
                toast(err.message || '提交失败', 'error');
                scheduleRender();
            });
    }

    /* ── 进度同步（靠队列的事件流） ─────────────────────────────── */
    /* ── 进度同步（靠队列的事件流）────────────────────────────── */

    let _resultsSyncInFlight = false;
    let _resultsSyncQueued = null;
    let _resultsSyncQueuedCanvas = '';

    /** 结果上报合流 —— 在途时新 pending 先合并排队，失败有限重试。 */
    function postResultsPending(pending, canvasId, attempt) {
        if (!pending.length || !canvasId) return;
        if (String(State.canvasId || '') !== String(canvasId)) return;
        if (_resultsSyncInFlight) {
            const byKey = new Map();
            (_resultsSyncQueued || []).concat(pending).forEach((p) => {
                byKey.set(p.cardId + ':' + p.taskId, p);
            });
            _resultsSyncQueued = Array.from(byKey.values());
            _resultsSyncQueuedCanvas = canvasId;
            return;
        }
        _resultsSyncInFlight = true;
        api('/api/batch/canvases/' + encodeURIComponent(canvasId)
            + '/results', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ results: pending }),
        }).then(() => {
            _resultsSyncInFlight = false;
            const queued = _resultsSyncQueued;
            const queuedCanvas = _resultsSyncQueuedCanvas;
            _resultsSyncQueued = null;
            _resultsSyncQueuedCanvas = '';
            if (queued && queued.length) postResultsPending(queued, queuedCanvas, 0);
        }).catch((err) => {
            _resultsSyncInFlight = false;
            const tries = attempt || 0;
            if (tries < 3 && String(State.canvasId || '') === String(canvasId)) {
                window.setTimeout(
                    () => postResultsPending(pending, canvasId, tries + 1), 2000);
            } else {
                console.warn('[magpie] 卡片结果保存失败', err);
                toast('部分生成结果没能存住（已重试 3 次）', 'warn');
            }
            const queued = _resultsSyncQueued;
            const queuedCanvas = _resultsSyncQueuedCanvas;
            _resultsSyncQueued = null;
            _resultsSyncQueuedCanvas = '';
            if (queued && queued.length) postResultsPending(queued, queuedCanvas, 0);
        });
    }

    function syncFromQueue() {
        const queue = window.MagpieTaskQueue;
        if (!queue || !State.cards.length) return;
        const tasks = queue.state && queue.state.tasks
            ? queue.state.tasks : [];
        // 按 id 找任务是 O(1) 的 —— 队列模块维护了一张索引表
        // (``taskIndex``)。旧代码用的是 ``tasks.find(t => t.id === ...)``，
        // 那是一次线性扫描，而且这个函数是对**每一张**画布卡片都扫一遍。
        const index = queue.state && queue.state.taskIndex;
        let dirty = false;
        // 这一轮**要落库**的结果 —— 攒起来一次发出去。
        //
        // 原来每变化一个任务就发一个 POST：40 张卡 × 每卡 2 个任务
        // = **80 个并发写请求**。它们会互相抢 SQLite 的写锁（同一
        // 时刻只允许一个写事务），于是排成一队一个个来；浏览器还给
        // 同一个域名限流（HTTP/1.1 下 6 个并发），于是变成好几轮
        // 往返。
        //
        // 聚成**一个**请求 —— 一次写事务，一轮往返。
        const pending = [];
        State.cards.forEach((card) => {
            // 一张卡可能挂**多个**任务（顶部选了「每卡出 4 张」就是
            // 4 个任务）—— 每个任务各出一张图。
            //
            // 所以这里不是「找一个任务」，是「把这张卡的**全部**任务
            // 都对一遍」。少对的那几个，图就永远不显示。
            const taskIds = cardTaskIds(card);
            if (!taskIds.length) return;
            let changed = false;
            taskIds.forEach((taskId) => {
                // The raw index can lag the tasks array (a task unshifted
                // in without updating ``taskIndex``) — fall back to a
                // linear scan / the queue's own freshness-checked lookup
                // so freshly submitted regenerate tasks are not invisible.
                const task = (index && index.get(taskId))
                    || tasks.find((t) => t.id === taskId)
                    || (typeof queue.findTask === 'function'
                        ? queue.findTask(taskId) : null);
                if (!task) return;
                const next = task.status === 'completed' ? 'completed'
                    : (task.status === 'failed' || task.status === 'cancelled')
                        ? 'failed'
                    : (task.status === 'pending' || task.status === 'processing')
                        ? 'generating' : card.status;
                const imageId = (task.result && task.result.imageId)
                    || task.imageId || null;
                // 这个任务的结果有没有变。
                const known = cardResultOf(card, taskId);
                if (known && known.status === next
                    && (known.imageId || null) === (imageId || null)) {
                    return;
                }
                changed = true;
                // 结果图**落库** —— 不然刷新页面缩略图就没了。
                // 只在真的变了的时候写，别每帧都发请求。
                pending.push({
                    cardId: card.id,
                    taskId: taskId,
                    imageId: imageId,
                    status: next,
                    error: (next === 'failed') ? (task.error || task.errorMessage || '') : '',
                });
            });
            if (changed) {
                dirty = true;
                // 本地先记上 —— 等后端回来之前界面就该对。
                applyCardResults(card, taskIds, index, tasks);
            }
        });
        if (pending.length && State.canvasId) {
            postResultsPending(pending, State.canvasId, 0);
        }
        syncProgressTicker();
        if (dirty) scheduleRender();
    }

    /**
     * 一张卡关联的全部任务 id。
     *
     * 老卡片只有 ``taskId``（一个）；新卡片有 ``results`` 数组
     * （每个结果一条）。两个都认 —— 老画布不能因为升级就显示不出图。
     */
    function cardTaskIds(card) {
        const ids = [];
        (card.results || []).forEach((item) => {
            if (item && item.taskId && ids.indexOf(item.taskId) < 0) {
                ids.push(item.taskId);
            }
        });
        if (card.taskId && ids.indexOf(card.taskId) < 0) {
            ids.push(card.taskId);
        }
        return ids;
    }

    /** 某个任务在这张卡上的已知结果。 */
    function cardResultOf(card, taskId) {
        const found = (card.results || []).find((item) =>
            item && item.taskId === taskId);
        return found || null;
    }

    /**
     * 结果条目在卡片内的排序权重。
     *
     * 序号（slot）从 1 开始，**没有序号**的条目（老数据、队列临时补上的）
     * 排到最后 —— 不能当成 0 排到最前面。以前就是 0，于是最新出的那
     * 一张反而跑到开头，翻页翻到末尾又跳回第一张。
     */
    function resultSlotRank(item) {
        const slot = item && item.slot;
        return slot > 0 ? slot : Number.MAX_SAFE_INTEGER;
    }

    /**
     * 把队列里的最新状态**就地**写到卡片的本地状态上。
     *
     * 不等后端回来 —— 用户盯着的是画布，不是网络。
     *
     * **只改队列里找得到的那些任务。** 队列是**瞬时**的 —— 任务跑完
     * 之后会被归档、被重启清空。老任务的图早就落库了（子表里），
     * 但队列里查不到那个任务了。
     *
     * 所以这里**不能**拿「队列里找到的任务」重建整张图列表 ——
     * 那样一跑同步，画布上就只剩队列里还留着的那几张，历史按钮
     * 跟着消失。图像列表要从**结果条目**里收（条目 = 服务端给的
     * 全部结果 + 队列补充的），不是从队列任务里收。
     */
    function applyCardResults(card, taskIds, index, tasks) {
        const results = (card.results || []).slice();
        let sawQueue = false;
        // 新条目要接着现有的序号往下排。
        //
        // 以前新条目是 ``slot: 0``，而列表按 slot 升序 —— 于是刚出来
        // 的那张（本该在**最后**）反而排到了**最前面**：左右切换一翻
        // 到末尾就跳回开头，历史菜单的「第 N 张」也跟着错位。
        let nextSlot = 0;
        results.forEach((item) => {
            if (item && item.slot > nextSlot) nextSlot = item.slot;
        });
        taskIds.forEach((taskId) => {
            // Same stale-index fallback as ``syncFromQueue``.
            const task = (index && index.get(taskId))
                || (tasks || []).find((t) => t.id === taskId);
            if (!task) return;
            const status = task.status === 'completed' ? 'completed'
                : (task.status === 'failed' || task.status === 'cancelled')
                    ? 'failed'
                : (task.status === 'pending' || task.status === 'processing')
                    ? 'generating' : null;
            if (!status) return;
            const imageId = (task.result && task.result.imageId)
                || task.imageId || null;
            let entry = results.find((item) =>
                item && item.taskId === taskId);
            if (!entry) {
                nextSlot += 1;
                entry = { taskId: taskId, imageId: null, status: status,
                    slot: nextSlot };
                results.push(entry);
            }
            entry.status = status;
            if (status === 'failed') {
                const errText = task.error || task.errorMessage || task.message || '';
                if (errText) entry.error = errText;
                card.error = entry.error || card.error || '';
            } else if (status === 'generating' || status === 'completed') {
                entry.error = '';
            }
            // 队列这一下没带图（比如任务刚进队列还没跑完）**不抹掉**
            // 已经有的图 —— 图不会「消失」，它只是暂时还没出现。
            if (imageId) entry.imageId = imageId;
            sawQueue = true;
        });

        // 图像列表从**结果条目**里收 —— 条目含服务端给的全部结果。
        //
        // 按卡内序号（slot）排，不按数组顺序：新结果总是追加在
        // ``results`` 末尾，而 slot 才是「这是这张卡的第几张」。
        // 不排序的话，‹ › 翻页和历史菜单的「第 N 张」会跟用户
        // 期待的顺序对不上（尤其重新生成之后）。
        //
        // 没有条目的**老卡片**（子表存在之前生成的）走兜底：它们的
        // 主结果写在 ``resultImageId`` 里，保住它，历史按钮才不至于
        // 被同步抹平。
        const imageIds = [];
        results.slice()
            .sort((a, b) => resultSlotRank(a) - resultSlotRank(b))
            .forEach((item) => {
                const imageId = item && item.imageId;
                if (imageId && imageIds.indexOf(imageId) < 0) {
                    imageIds.push(imageId);
                }
            });

        let done = 0;
        let running = 0;
        let failed = 0;
        results.forEach((item) => {
            const status = item && item.status;
            if (status === 'completed') done += 1;
            else if (status === 'failed' || status === 'cancelled') failed += 1;
            else running += 1;
        });

        // 没有条目的**老卡片**（子表存在之前生成的）走兜底：它们的
        // 主结果写在 ``resultImageId`` 里，保住它，历史按钮才不至于
        // 被同步抹平。
        if (!imageIds.length && !results.length) {
            const legacy = card.resultImageId;
            if (legacy) {
                imageIds.push(legacy);
                // 老卡片只有**一张**结果 —— 计数得跟上，别让状态胶囊
                // 显示出「0/0」。
                done = 1;
            }
        }

        card.results = results;
        card.resultImageIds = imageIds;
        card.resultCount = done;
        card.resultTotal = results.length;
        if (imageIds.length) {
            card.resultImageId = imageIds[0];
        }
        // 卡片状态 = 所有结果的聚合。
        if (running) card.status = 'generating';
        else if (done) card.status = 'completed';
        else if (failed) card.status = 'failed';
        // 队列里一个任务都没找到时**别动状态** —— 那只说明队列清空了，
        // 不代表卡片的图没了。
        else if (sawQueue) card.status = 'failed';
    }

    /**
     * 有卡片在跑的时候，每秒重画一次卡片里的进度卡。
     *
     * 进度是**按已用时间模拟推进**的（``task-progress.js``）—— 不重画
     * 的话百分比会一直停在原地。图库那张进度卡是同一套节奏
     * （``progress-card.js`` 的 ticker），所以两边的数字永远一致。
     *
     * 只重画**进度卡那一小块**，不重画整张画布 —— 否则用户正在
     * 打的字会被冲掉。
     */
    function syncProgressTicker() {
        const running = State.cards.some((card) => card.status === 'generating');
        if (running && !State.progressTimer) {
            State.progressTimer = setInterval(paintProgressCards, 1000);
        } else if (!running && State.progressTimer) {
            clearInterval(State.progressTimer);
            State.progressTimer = null;
        }
    }

    /**
     * 就地刷新每张卡片里的进度卡（不拆整张画布的 DOM）。
     *
     * **不重建 SVG** —— 只改会变的那几个节点（百分比、状态文案、
     * 进度环）。整张重建的话，SVG 每秒被拆一次建一次：浪费，
     * 而且在用户鼠标底下抖。
     *
     * 只有「结构变了」（比如从「生成中」变成「失败」，失败块和
     * 重试按钮是**新增**的）才整张重建一次。
     */
    function paintProgressCards() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const progressCard = window.MagpieProgressCard;
        if (!progressCard || typeof progressCard.renderCard !== 'function') return;

        if (!State.cards.some((card) => card.status === 'generating')) return;
        host.querySelectorAll('[data-bc-progress]').forEach((node) => {
            const cardId = node.getAttribute('data-bc-progress');
            const card = findCard(cardId);
            if (!card) return;
            //
            // ⚠️ 早期版本写的是 ``if (!card || !card.taskId) return;`` ——
            // 那会漏掉**多结果卡片**：它们的 ``taskId`` 可能是空的
            // （任务都记在 ``results`` 数组里），于是**永远不刷新**。
            //
            // 现在取「第一个还在跑的任务」—— 没有单独的
            // ``taskId`` 也没关系，从 ``results`` 里找。
            // 现在取「第一个还在跑的任务」优先，其次才是 ``taskId``
            // （重新生成之后它可能还指着旧任务）。
            const taskId = runningTaskIdOf(card) || card.taskId;
            if (!taskId) return;
            const task = findQueueTask(taskId);
            if (!task) return;
            try {
                const inner = node.firstElementChild;
                // 已经有卡片了 —— **就地**更新。
                //
                // 「就地」的前提是结构没变：同样的状态类型（都是
                // 生成中 / 都是失败）。结构变了（多了失败块、多了
                // 重试按钮）才整张重建。
                //
                // ⚠️ 占位卡也是一种「结构」：刚点下「生成此卡」时
                // 队列里还没有任务，节点里画的是 ``.bc-card-preview__
                // pending``（没有进度环、没有百分比）。它虽然也长得像
                // ``.cgc``，但 ``patchCard`` 要的那几个节点它一个都
                // 没有 —— 拿去 patch 等于什么都不改，进度卡就永远停在
                // 占位状态。所以先认「是不是真的进度卡」，不是就整张
                // 重建。
                const isProgress = !!inner
                    && !!inner.querySelector('.cgc__core')
                    && inner.classList.contains('cgc')
                    && !inner.classList.contains('cgc--pending');
                if (isProgress
                    && typeof progressCard.patchCard === 'function'
                    && sameProgressShape(inner, task)) {
                    progressCard.patchCard(inner, task);
                    return;
                }
                const holder = document.createElement('div');
                holder.innerHTML = progressCard.renderCard(task);
                const next = holder.firstElementChild;
                if (!next) return;
                // 换掉旧的，但保留外层的定位盒。
                while (node.firstChild) node.removeChild(node.firstChild);
                node.appendChild(next);
                progressCard.bindActions(node, {
                    retry: function () { generateCard(cardId); },
                    cancel: function (tid) {
                        const q = window.MagpieTaskQueue;
                        if (q && typeof q.cancelTask === 'function') q.cancelTask(tid);
                        else api('/api/tasks/' + encodeURIComponent(tid) + '/cancel', { method: 'POST' }).catch(function () {});
                        toast('已请求取消生成');
                    },
                });
                node.querySelectorAll('[data-cgc-action]').forEach((btn) => { btn._bcBound = true; });
            } catch (err) {
                console.warn('[magpie] 进度卡刷新失败', err);
            }
        });
    }

    /**
     * 一张卡上**还在跑**的那个任务 id。
     *
     * 多结果的卡片（顶部选了「每卡出 4 张」）的任务都记在
     * ``results`` 里 —— ``taskId`` 字段可能是空的。进度卡要跟的
     * 是「还在跑的那个」。
     */
    function runningTaskIdOf(card) {
        const results = card.results || [];
        for (let i = 0; i < results.length; i += 1) {
            const item = results[i];
            if (!item || !item.taskId) continue;
            if (item.status === 'completed' || item.status === 'failed'
                || item.status === 'cancelled') {
                continue;
            }
            return item.taskId;
        }
        return null;
    }

    /**
     * 进度卡的**结构**跟任务的状态对得上吗？
     *
     * 「结构」= 哪些块会出现（错误块、成功块、动作行）。结构变了
     * 就得整张重建 —— 只 patch 数值的话，失败块永远不出现。
     */
    function sameProgressShape(inner, task) {
        const status = task.status || 'pending';
        const failed = status === 'failed' || status === 'cancelled';
        const completed = status === 'completed';
        const hasError = failed && !!task.error;
        const hasActions = failed;
        return (!!inner.querySelector('.cgc__error') === hasError)
            && (!!inner.querySelector('.cgc__actions') === hasActions)
            && (!!inner.querySelector('.cgc__success') === completed);
    }

    /* ── receiveRefs ─────────────────────────────── */
    /**
     * 承接提取好的参考图。
     *
     * 从**图库助手**发起提取后，图落到这里 —— 它们进参考图池，按
     * 「图1 = 基准主图，图2..图N = 池子」编号。
     *
     * ``group`` / ``isLastInGroup`` 是 A+ 长版式的分组信息 —— 池子里
     * 的展示要按它把横幅接成一条（亚马逊的 A+ 本来就是一条长图被切成
     * 若干段）。
     */
    function receiveRefs(images, asin) {
        // 助手提取出来的图**进池子**，然后整池落库。
        //
        // 不是直接覆盖 ``State.pool.refs`` 再渲染 —— 池子落库之后，
        // 助手那边看到的和画布这边看到的就是同一份数据。
        const incoming = (images || []).map((item) => {
            // 上游（助手提取 / Amazon 抓取）可能带槽位信息；没带就
            // 按旧兼容池归到 ref，绝不让它不带 slotType 直接落库。
            const type = SLOT_TYPES.indexOf(item.slotType) >= 0
                ? item.slotType : 'ref';
            return {
                id: item.id,
                code: item.code,
                category: type === 'ref'
                    ? (item.category || poolSlotCategory('ref'))
                    : poolSlotCategory(type),
                slotType: type,
                label: item.label,
                group: item.group,
                isLastInGroup: !!item.isLastInGroup,
                selected: true,
            };
        });
        if (!incoming.length) return;

        // 主图已经在池子里的话别重复加。
        const existing = poolRefs();
        incoming.forEach((ref) => {
            if (existing.some((item) => item.id === ref.id)) return;
            State.pool.refs.push(ref);
        });

        // 第一张参考图默认当基准主图 —— 用户还没挑主图时，
        // 至少让画布有个起点。
        //
        // **但 A+ 版式图不能当主图。** A+ 是一整条长版式被切成几段，
        // 拿其中一段当基准主图，生出来的是一张残缺的横幅 —— 而且它
        // 还得从长条里抠出来，图池的排布也就散了。主图得是用户从
        // 图库里另外挑的那张。
        const firstMain = State.pool.refs.find(
            (ref) => ref.category !== 'A+图');
        if (!mainImageId() && firstMain) {
            State.pool.mainImageId = firstMain.id;
        }
        render();
        savePool();
    }

    /* ── fillCards ─────────────────────────────── */
    function fillCards(payload) {
        const data = payload || {};
        const cards = data.cards || [];
        if (data.mainImageId) State.pool.mainImageId = data.mainImageId;
        // 分区挂参考图（与后端 split_pool_refs 同规则）：主图 + 非卖点槽位
        // 整池每卡都挂；卖点图每卡只挂轮到的那 1 张。主图不在池里
        // 分区（它占着图1），否则会被挂两次。
        normalizePoolSlotTypes();
        const mainId = mainImageId();
        const poolSelection = selectedRefs()
            .filter((ref) => ref.id !== mainId);
        const isSelling = (ref) => ref.slotType === 'sellingPoint'
            || ref.category === '卖点图' || ref.category === '卖点';
        const commonRefIds = poolSelection
            .filter((ref) => !isSelling(ref)).map((ref) => ref.id);
        const sellingRefIds = poolSelection
            .filter(isSelling).map((ref) => ref.id);
        const poolRefIds = commonRefIds.concat(sellingRefIds);
        const refsForCard = (index) => {
            const refs = [];
            const seen = new Set();
            const push = (id) => {
                if (id == null) return;
                const key = String(id);
                if (seen.has(key)) return;
                seen.add(key);
                refs.push({ kind: 'id', value: key });
            };
            push(mainId);
            commonRefIds.forEach(push);
            if (sellingRefIds.length) {
                push(sellingRefIds[index % sellingRefIds.length]);
            }
            return refs;
        };
        ensureCanvas().then(() => api(
            '/api/batch/canvases/' + encodeURIComponent(State.canvasId) +
                '/cards/replace',
            {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mainImageId: mainId,
                    cards: cards.map((card, index) => {
                        const overrides = newCardOverrides(card.params);
                        // 助手**明确给了型号** —— 这张卡就用它自己的，
                        // 记成 override（优先级高于顶部默认值）。
                        //
                        // 助手没给（大多数情况）—— 不记，卡片跟着顶部走。
                        if (card.model) overrides.model = card.model;
                        const entry = {
                            title: card.title,
                            prompt: card.prompt,
                            mainImageId: card.mainImageId || mainId,
                            // 助手给了就用它给的；没给就**按顺序轮着分**
                            // —— 优先绑本卡轮到的卖点图（与 refs 里挂的
                            // 那张对得上）；没有卖点图才轮询其余参考图。
                            // 不能让后面几张的「图2」空着。
                            refImageId: card.refImageId != null
                                ? card.refImageId
                                : (sellingRefIds.length
                                    ? sellingRefIds[index % sellingRefIds.length]
                                    : (commonRefIds.length
                                        ? commonRefIds[index % commonRefIds.length]
                                        : null)),
                            // 模型和参数**跟顶部走** —— 助手分发的卡片
                            // 不该偷偷用另一个型号。
                            //
                            // 只有助手**明确给了**参数（自己的卡片带着
                            // 尺寸 / 分辨率）才记成这张卡的 overrides。
                            overrides: overrides,
                        };
                        const perCardRefs = refsForCard(index);
                        if (perCardRefs.length) entry.refs = perCardRefs;
                        return entry;
                    }),
                }),
            })).then(() => loadCanvas(State.canvasId))
            .then(() => toast('已分发 ' + cards.length + ' 组到批量画布'))
            .catch((err) => {
                console.warn('[magpie] 分发卡片失败', err);
                toast((err && err.message) || '分发失败', 'error');
            });
    }

    /* ── open ─────────────────────────────── */
    function open() {
        // **先渲染，再去拿数据。**
        //
        // 以前是反过来的：open() 先 POST 建画布，成功了才 render()。
        // 于是后端一报错（路由 404、库锁住、网络断了），画布就**永远**
        // 是一片空白 —— 用户看到的不是「加载中」，是「什么都没有」。
        //
        // 起步区（链接输入框、三步引导）是纯前端的东西，不依赖任何
        // 后端数据，所以必须无条件先画出来。
        //
        // 首次进入画布 = 全新的一眼，从顶部开始；已经在同一张画布里
        // （助手再次触发 open()、切回画布视图）不要打断当前滚动位置。
        const canvasHost = document.getElementById('batchCanvas');
        const firstOpen = !State.canvasId
            || !canvasHost || !canvasHost.hasChildNodes();
        if (firstOpen) resetCanvasScroll();
        render();
        if (typeof loadSkillContext === 'function') loadSkillContext();

        const uiState = window.MagpieUiState;
        const stored = uiState ? uiState.read('batch.canvasId', '') : '';
        if (stored) {
            State.canvasId = stored;
            loadCanvas(stored).catch((err) => {
                // 存的画布没了（删了 / 换了库）—— 建一个新的。
                State.canvasId = '';
                ensureCanvas().catch((err2) => {
                    console.warn('batch canvas: 建画布失败', err2);
                    State.error = '无法创建画布：' + (err2.message || err2);
                    scheduleRender();
                });
            });
        } else {
            ensureCanvas().catch((err) => {
                console.warn('batch canvas: 建画布失败', err);
                State.error = '无法创建画布：' + (err.message || err);
                scheduleRender();
            });
        }
        if (window.MagpieTaskQueue && !State.subscribed) {
            State.subscribed = true;
            window.MagpieTaskQueue.onTasksChanged(syncFromQueue);
        }
    }

    });
