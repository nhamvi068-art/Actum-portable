/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 卡片渲染

卡片网格的渲染：keyed 复用（``renderCardsKeyed``）、筛选 / 排序 /
搜索、单张卡片的 HTML、进度卡、历史按钮。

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

    /* ── 卡片渲染 ─────────────────────────────── */
    /* ── 图片懒加载 ────────────────────────────────────────────── */


    /** 真正把 ``data-src`` 写进 ``src`` —— 触发这一次网络请求。 */



    /**
     * 把 ``cards`` 渲染进 ``grid`` —— keyed 复用。
     *
     * 顺序也照着 ``cards`` 来 —— 复用的节点会被 ``insertBefore``
     * 挪到正确的位置（挪动一个已经在正确位置的节点是无操作）。
     */
    function renderCardsKeyed(grid, cards) {
        if (!grid) return;
        const wanted = cards || [];

        // 现有的节点按 id 索引 —— 复用的前提。
        const existing = {};
        const children = Array.prototype.slice.call(grid.children || []);
        children.forEach((node) => {
            const id = node.getAttribute && node.getAttribute('data-card-id');
            if (id) existing[id] = node;
        });

        const holder = document.createElement('div');
        holder.innerHTML = wanted.map(renderCard).join('');
        const fresh = Array.prototype.slice.call(holder.children || []);

        // 挨着走一遍：能复用的**原地留着**，不能复用的换成新的。
        //
        // 顺序用 ``insertBefore`` 保证 —— 它是**幂等**的（已经在
        // 正确的位置时什么也不做）。
        //
        // ``kept`` 记的是**这一轮真正留下的节点对象**，不是 id。
        //
        // 为什么必须是节点而不是 id：同一张卡可能同时在 DOM 里
        // 挂着**两份**（签名变了之后新节点被插进来，旧的还在）。
        // 按 id 判断「要不要留」时，旧节点因为 id 还想要而永远
        // 被留下 —— 每次切换结果图就多叠一张卡片，点击还常常
        // 命中那张看不见的旧节点。按节点判断，没被这一轮选中的
        // 一律摘掉。
        const kept = new Set();
        let anchor = null;
        for (let i = wanted.length - 1; i >= 0; i -= 1) {
            const card = wanted[i];
            const next = fresh[i];
            if (!next) continue;
            const id = card.id;
            const old = existing[id];
            const sig = next.getAttribute('data-bc-sig');
            if (old && !kept.has(old) && old.getAttribute('data-bc-sig') === sig) {
                // **命中** —— 签名一样说明 HTML 一样，节点可以留着。
                // 换掉 ``next``（它是刚解析出来的、马上要丢的）。
                grid.insertBefore(old, anchor);
                kept.add(old);
                anchor = old;
                continue;
            }
            // **没命中**（或同 id 的旧节点已经被留下了）—— 重建。
            grid.insertBefore(next, anchor);
            kept.add(next);
            anchor = next;
        }

        // 剩下的节点（被筛掉、被删掉的，以及同一个 id 多出来的
        // 旧副本）—— 从 DOM 里摘掉。
        //
        // 快照遍历：边删边改 children 会跳元素。
        Array.prototype.slice.call(grid.children || []).forEach((node) => {
            if (!node.getAttribute) return;
            if (!node.getAttribute('data-card-id')) return;
            if (kept.has(node)) return;
            if (node.parentNode) node.parentNode.removeChild(node);
        });

        // 非卡片子节点（网格末尾的「放到末尾」落点 .bc-drop-end）必须
        // 留在最后一张卡之后 —— 上面的倒序 insertBefore 以 null 为首个
        // 锚点，最后一张卡会被 append 到网格真正的末尾、绕过这个落点，
        // 把它留在最前面（切 5/6 列只重画卡片区时最明显）。把非卡片
        // 节点依次 appendChild 挪回末尾（已在末尾的挪动是无操作）。
        Array.prototype.slice.call(grid.children || []).forEach((node) => {
            if (!node.getAttribute) return;
            if (node.getAttribute('data-card-id')) return;
            grid.appendChild(node);
        });

        // 新卡片里的图挂上懒加载观察。
        observeLazyImagesIn(grid);
        cardHoverPreview.sync();
    }

    /**
     * 卡片区的小结行 —— 说清楚「现在有几张卡、其中几张在跟着全局」，
     * 外加筛选 / 排序 / 搜索和选择工具。
     *
     * 为什么放在卡片区上面：用户盯着的是**下面这一堆卡**，不是
     * 上面那个输入框。同步状态写在卡片区这儿，才对得上视线。
     *
     * **筛选条在同一条行里**（不另开一层面板）—— 卡片区上方的
     * 空间本来就紧，6 列时卡片的提示词框已经被压扁了；再叠一层
     * 工具条，网格就被挤到屏幕下面去了。同一行靠 flex 换行
     * 兜底，宽了就折一行，不影响网格的宽度。
     *
     * 单独抽成函数：``renderCardsOnly``（只重画列表）也要动它 ——
     * 「清除 (N)」那个按钮上的数字得跟着选中数走。
     */
    function renderQueueHead() {
        const followCount = State.cards.filter((c) => !c.detached).length;
        const detachedCount = State.cards.length - followCount;
        return '<div class="bc-queue-head">' +
            '<span class="bc-queue-title">生成卡片队列</span>' +
            '<span class="bc-queue-summary" id="bcQueueSummary">' +
                (detachedCount
                    ? '共 ' + State.cards.length + ' 张卡片 · ' +
                      followCount + ' 张跟随全局，' + detachedCount + ' 张已独立微调'
                    : '共 ' + State.cards.length + ' 张卡片 · 全部跟随全局配置') +
            '</span>' +
            // 图例 —— 一眼分清两种状态的颜色含义。
            '<span class="bc-queue-legend">' +
                '<span class="bc-queue-legend__item">' +
                '<i class="bc-dot bc-dot--follow"></i>跟随全局：改顶部自动同步</span>' +
                '<span class="bc-queue-legend__item">' +
                '<i class="bc-dot bc-dot--detached"></i>独立微调：已锁定防误覆盖</span>' +
            '</span>' +
            renderFilterBar() +
            renderSelectTools() +
            '</div>';
    }

    /**
     * 筛选 / 排序 / 搜索 —— 跟小结**同一行**。
     *
     * 不另开一层面板 —— 卡片区上方的空间本来就紧（6 列时提示词框
     * 已经被压扁），再叠一层工具条就把网格挤到屏幕下面去了。
     * 同一行靠 flex 换行兜底：宽了就折一行，网格的宽度不受影响。
     *
     * 筛选**不**影响批量操作的对象：筛出来的和选中的是两回事。
     * 「筛选只是让我少看到几张」，不是「接下来要处理哪几张」。
     * 批量操作永远只作用于显式选中的卡。
     */
    function renderFilterBar() {
        const filters = [
            ['all', '全部'],
            ['ready', '待生成'],
            ['generating', '生成中'],
            ['completed', '已出图'],
            ['failed', '失败'],
            ['detached', '已微调'],
        ];
        const counts = filterCounts();
        const chips = filters.map(([key, label]) => {
            const count = counts[key] || 0;
            const active = (State.filter || 'all') === key;
            return '<button class="bc-filter-chip' +
                (active ? ' is-active' : '') + '" data-filter="' + key + '" ' +
                'title="' + label + '">' + label +
                (count ? ' ' + count : '') + '</button>';
        }).join('');

        const sorts = [
            ['slot', '画布顺序'],
            ['status', '按状态'],
            ['model', '按模型'],
            ['title', '按标题'],
        ];
        const sortChips = sorts.map(([key, label]) => {
            const active = (State.sort || 'slot') === key;
            return '<button class="bc-filter-chip' +
                (active ? ' is-active' : '') + '" data-sort="' + key + '" ' +
                'title="' + label + '">' + label + '</button>';
        }).join('');

        return '<span class="bc-filter-group">' + chips +
            '<span class="bc-filter-split"></span>' + sortChips + '</span>' +
            '<input class="bc-filter-search" type="search" ' +
                'id="bcCardSearch" placeholder="搜索标题或提示词" ' +
                'value="' + esc(State.search || '') + '" ' +
                'aria-label="搜索卡片">';
    }

    /**
     * 每个筛选条件下各有多少张卡 —— **一次遍历**算完。
     *
     * 原来每颗芯片各调一次 ``filterCount(key)``，于是**六次**全量
     * 遍历 ``State.cards``。卡片多了之后这是纯浪费 —— 遍历的次数跟
     * 芯片数一样多，而它们看的是**同一份**数据。
     *
     * 返回 ``{all, ready, generating, completed, failed, detached}``。
     */
    function filterCounts() {
        const counts = {
            all: 0, ready: 0, generating: 0,
            completed: 0, failed: 0, detached: 0,
        };
        const cards = State.cards || [];
        for (let i = 0; i < cards.length; i += 1) {
            const card = cards[i];
            if (!card) continue;
            counts.all += 1;
            if (card.detached) counts.detached += 1;
            const status = card.status || 'ready';
            if (status === 'ready') counts.ready += 1;
            else if (status === 'generating') counts.generating += 1;
            else if (status === 'completed') counts.completed += 1;
            else if (status === 'failed') counts.failed += 1;
        }
        return counts;
    }

    /** 某个筛选条件下有多少张卡。 */
    function filterCount(key) {
        return filterCounts()[key] || 0;
    }

    /**
     * 批量操作条 —— 只在**有选中**的时候出现。
     *
     * 没有选中就整条藏起来：一条永远在的、但点什么都没用的
     * 工具条是噪音。
     */
    function renderBatchBar() {
        const count = State.selected ? State.selected.size : 0;
        if (!count) return '';
        const busy = !!State.batchActionBusy;
        const armed = !!State.batchDeleteArmed;
        const disabled = busy ? ' disabled' : '';
        const delLabel = busy ? '处理中…'
            : (armed ? '确认删除 ' + count + ' 张？' : '批量删除');
        return '<div class="bc-batch-bar">' +
            '<span class="bc-batch-count">已选 ' + count + ' 张</span>' +
            '<button class="bc-btn bc-btn--mini" data-batch="generate" ' +
                'title="只生成选中的这几张"' + disabled + '>' +
                (busy ? '处理中…' : '批量生成') + '</button>' +
            '<button class="bc-btn bc-btn--mini" data-batch="applyGlobal" ' +
                'title="把全局提示词套用到选中的卡（已独立微调的不动）"' +
                disabled + '>批量套用全局</button>' +
            '<button class="bc-btn bc-btn--mini" data-batch="resetGlobal" ' +
                'title="把选中的卡拉回跟随全局"' + disabled + '>' +
                '批量恢复同步</button>' +
            '<button class="bc-btn bc-btn--mini bc-btn--danger-ghost' +
                (armed ? ' is-armed' : '') + '" ' +
                'data-batch="delete" title="删除选中的卡片"' + disabled + '>' +
                delLabel + '</button>' +
            '<button class="bc-btn bc-btn--mini bc-btn--ghost" ' +
                'data-select-none="1">取消选择</button>' +
            '</div>';
    }

    /**
     * 当前**应该显示**哪些卡片 —— 按筛选、搜索、排序过滤一遍。
     *
     * 为什么单独抽出来：显示集合和「批量操作的对象」是**两件事**。
     * 筛选只影响**看**，批量操作只作用于**选中的**。用户筛出
     * 「失败的那三张」然后点「全选」—— 选中的应该是那三张，不是
     * 全部二十张。混在一起的话，用户点一个按钮，结果动了
     * 一堆他没看见的卡片。
     *
     * 排序同理：排序只改**显示顺序**，不改卡片的 ``slot``。
     * 用户按状态排一下看看哪张失败了，卡片在画布上的真实位置
     * 不该跟着变 —— 那个位置是「批量生成的顺序」。
     */
    function visibleCards() {
        const filter = State.filter || 'all';
        const search = String(State.search || '').trim().toLowerCase();
        let list = State.cards.slice();

        if (filter === 'detached') {
            list = list.filter((card) => card.detached);
        } else if (filter !== 'all') {
            list = list.filter((card) => (card.status || 'ready') === filter);
        }

        if (search) {
            list = list.filter((card) => {
                const title = String(card.title || '').toLowerCase();
                const prompt = String(card.prompt || '').toLowerCase();
                return title.indexOf(search) >= 0 || prompt.indexOf(search) >= 0;
            });
        }

        const sort = State.sort || 'slot';
        if (sort === 'status') {
            // 排序的优先级：**失败排最前** —— 用户打开画布第一眼要看到的
            // 就是「哪张炸了」，而不是一堆成功的把它埋在下面。
            //
            // 注意 ``rank[x] || 9`` 这个写法是**错的** —— ``failed`` 的
            // 排名是 0，``0 || 9`` 会得到 9，失败的卡就被排到最后去了。
            // 所以要用「是不是 undefined」来判断。
            const rank = { failed: 0, generating: 1, ready: 2, completed: 3 };
            const rankOf = (status) => {
                const value = rank[status || 'ready'];
                return value === undefined ? 9 : value;
            };
            list.sort((a, b) => {
                const diff = rankOf(a.status) - rankOf(b.status);
                return diff || (a.slot || 0) - (b.slot || 0);
            });
        } else if (sort === 'model') {
            list.sort((a, b) => {
                const ma = String(cardModel(a) || '');
                const mb = String(cardModel(b) || '');
                return ma.localeCompare(mb) || (a.slot || 0) - (b.slot || 0);
            });
        } else if (sort === 'title') {
            list.sort((a, b) => {
                const ta = String(a.title || '');
                const tb = String(b.title || '');
                return ta.localeCompare(tb) || (a.slot || 0) - (b.slot || 0);
            });
        }
        // ``slot``（默认）—— 保持后端给的画布顺序，不重排。
        return list;
    }

    /**
     * 预览区该显示哪一张图。
     *
     * 一张卡可能出了**多张**（重新生成、每卡出 N 张），而结果是按
     * 卡内序号（slot）往后追加的 —— 最新的一张在**最后**。
     *
     * 以前取 ``resultIds[0]``：重新生成之后预览永远停在**第一张**，
     * 新图出来了也看不见，用户以为生成没生效。
     *
     * 取法：
     *   1. 有结果条目时，按 slot **从大到小**找第一张已完成的图；
    2. 没有条目（老卡片）或都还没完成时，退回第一张；
    3. 已出图但一张图都没有时，退回主结果字段。
     */
    function latestResultImageId(card, resultIds, status) {
        if (status === 'generating') return null;
        const results = (card.results || []).slice().sort(
            (a, b) => (b.slot || 0) - (a.slot || 0));
        for (let i = 0; i < results.length; i += 1) {
            const item = results[i];
            if (!item || !item.imageId) continue;
            if (item.status && item.status !== 'completed') continue;
            return item.imageId;
        }
        if (resultIds.length) return resultIds[0];
        return status === 'completed' ? card.resultImageId : null;
    }

    /**
     * 预览区那张图在结果列表里是第几张（1 起）。
     *
     * ``primaryImageId`` 不一定在 ``resultIds`` 里：卡片还只有主结果字段
     * （老卡片）、或者结果条目里暂时没有图时，预览走的是兜底字段。
     * 那样 ``indexOf`` 是 -1，直接 ``+1`` 就成了「0 / 3」—— 用户看到
     * 一个不存在的第 0 张，还以为翻页越界了。夹到 1 起。
     */
    function previewPositionOf(primaryImageId, resultIds) {
        const list = resultIds || [];
        if (!list.length) return 1;
        const index = list.indexOf(primaryImageId);
        if (index < 0) return 1;
        return index + 1;
    }

    /**
     * 预览区切到某一张之后，**就地**把那张图换上去。
     *
     * 为什么不是切完直接 ``renderCardsOnly()``：那会把整个卡片网格的
     * HTML 重新拼一遍、重新解析、重新挂监听。用户只是想看一眼下一张
     * 图，却付出了整屏卡片的代价 —— 每点一次 ‹ › 都要卡一下，
     * 图还得等懒加载观察器回调才真正开始请求。
     *
     * 这里只动三样：``<img>`` 的地址、灯箱要打开的图片 id、
     * 计数文字。图片**直接**写 ``src``（不走 ``data-src``+观察器）——
     * 用户刚点了切换，这张图必然在视口里，没有「先不请求」的理由，
     * 少等一轮回调就是快的来源。
     *
     * 返回 ``false`` 表示节点不在 / 结构对不上（比如刚好在进度卡状态），
     * 交给调用方退回整块重画。
     */
    function paintCardPreviewInPlace(card, imageId, ids) {
        const host = document.getElementById('batchCanvas');
        if (!host || !host.querySelector) return false;
        const node = host.querySelector('[data-card-id="' + card.id + '"]');
        if (!node) return false;
        const img = node.querySelector('.bc-card-preview__img');
        if (!img) return false;
        const src = '/api/thumb/' + imageId + '?w=360';
        // 先把旧图留着当底（不清 src）再换新地址：解码期间屏幕上
        // 还是上一张，而不是一片空白闪一下。
        img.setAttribute('data-preview-image', imageId);
        img.removeAttribute('data-src');
        img.setAttribute('src', src);
        const counter = node.querySelector('.bc-card-preview__counter');
        if (counter) {
            counter.textContent = previewPositionOf(imageId, ids) + ' / ' + ids.length;
        }
        preloadAdjacentPreview(ids, ids.indexOf(imageId));
        return true;
    }

    /**
     * 预取相邻的两张预览图。
     *
     * 翻页几乎总是连着翻（看第 2 张、第 3 张…），提前把左右两张
     * 丢给浏览器缓存，下一次点击就是**瞬时**的。``w=360`` 跟预览区
     * 用的是同一个地址，命中同一份缓存。
     */
    function preloadAdjacentPreview(ids, index) {
        if (!ids || ids.length < 2 || index < 0) return;
        const targets = [
            ids[(index + 1) % ids.length],
            ids[(index - 1 + ids.length) % ids.length],
        ];
        targets.forEach((id) => {
            if (!id || id === ids[index]) return;
            try {
                // eslint-disable-next-line no-new
                const pre = new Image();
                pre.decoding = 'async';
                pre.src = '/api/thumb/' + id + '?w=360';
            } catch (err) {
                // 没有 Image 的环境（测试替身）—— 预取只是优化，跳过。
            }
        });
    }

    /** 多结果卡预览区左右切换 —— 循环到下一张/上一张并只重画卡片区。 */
    function cycleCardPreview(cardId, dir) {
        const card = findCard(cardId);
        if (!card) return;
        const ids = card.resultImageIds || [];
        if (ids.length < 2) return;
        const cur = (State.previewImageByCard || {})[cardId];
        let idx = cur ? ids.indexOf(cur) : -1;
        if (idx < 0) idx = ids.indexOf(latestResultImageId(card, ids, card.status || 'ready'));
        if (idx < 0) idx = 0;
        idx = (idx + (dir > 0 ? 1 : -1) + ids.length) % ids.length;
        if (!State.previewImageByCard) State.previewImageByCard = {};
        State.previewImageByCard[cardId] = ids[idx];
        // 快路径：只换这一张卡上的预览图。
        if (paintCardPreviewInPlace(card, ids[idx], ids)) return;
        // 兜底：结构对不上（进度卡 / 卡片不在视口内被筛掉）时整块重画。
        renderCardsOnly();
    }

    function renderCard(card) {
        const picker = window.MagpieGenerationPicker;
        const status = card.status || 'ready';
        const params = cardParams(card);
        // 这张卡是不是被选中了（多选批量操作）。
        const isSelected = State.selected && State.selected.has(card.id);
        // 宽高比藏在不同型号的不同参数里（``size`` / ``ratio`` /
        // ``mj_ar`` …），值也有 ``1:1`` / ``1x1`` / ``1024x1024``
        // 三种写法 —— 统一读成 ``宽:高``。
        const size = ratioOf(params) || '3:4';
        const ratio = size.split(':').map(Number);

        // 预览区**跟着这张卡选的比例走**。
        //
        // 之前写死 3:4 —— 用户在顶部或卡片里选了 16:9 / 9:16，预览框
        // 还是竖的，出来的图被 ``cover`` 裁掉一大截，看着像"比例没生效"。
        // 现在把算出来的比例直接写成 ``aspect-ratio``，框和图对得上。
        //
        // 比例算不出来（型号没给比例、或选了「自动」）时退回 3:4。
        const previewRatio = (ratio.length === 2 && ratio[0] > 0 && ratio[1] > 0)
            ? (ratio[0] + ' / ' + ratio[1])
            : '3 / 4';

        // 配对浮层：左下角「主图1 + 参考图N」。
        //
        // 这一条是**可增删的缩略图条** —— 主图占第 1 个槽（恒定），
        // 后面跟着这张卡自己绑的 N 张参考图，末尾还有一个「+」空槽
        // 用来加新的参考图。
        //
        // 这些缩略图**可以点** —— 点哪颗就换哪张：
        //
        //   * 点主图 → 换这张卡的基准主图（它占着「图1」）；
        //   * 点参考图 → 换这张卡复刻的那张版式参考图。
        //
        // 它们是**这张卡自己的**绑定，跟参考图池里那一份**各自独立**
        // —— 池子里换了别的图，不该顺手把已经配好的卡片也改了。
        //
        // 每颗缩略图角上还有一颗**删除按钮** —— 卡片配错了图时，
        // 不必非得「换」一张，直接**摘掉**就行（换图还要先挑一张
        // 替代品，删掉是「我就要空着」的诚实表达）。
        //
        // 悬浮时还会弹**大图预览**（和输入栏那排参考图的悬浮预览
        // 一模一样）—— 卡片缩略图太小，光看缩略图分不清两张图。
        //
        // 结构上：删除按钮是**缩略图按钮的兄弟**，不是儿子 ——
        // 按钮套按钮是**非法 HTML**，浏览器解析时会把它拆开，
        // 页面结构就乱了（点删除会变成点缩略图）。
        const mainId = card.mainImageId;
        const pairMain = mainId
            ? '<span class="bc-card-pair__slot">' +
                '<img class="bc-card-pair__main" data-src="/api/thumb/' +
                  mainId + '?w=160" alt="" title="基准主图 图1" ' +
                  'loading="lazy" decoding="async">' +
                '<i class="bc-card-pair__tag bc-card-pair__tag--main">图1</i>' +
              '</span>'
            : '<span class="bc-card-pair__slot">' +
                '<span class="bc-card-pair__main bc-card-pair__main--none"></span>' +
                '<i class="bc-card-pair__tag bc-card-pair__tag--main">图1</i>' +
              '</span>';

        // 参考图槽 —— 编号是**这张卡自己的**序号：
        // 第 1 张参考图叫「图2」，第 2 张叫「图3」……
        //
        // 跟提示词里的标记一一对应 —— 用户写「[图3]的构图」，
        // 指的就是这里的第三颗（index = 1）。
        const refSlots = cardRefEntries(card).map((entry) => {
            const label = '图' + (entry.index + 2);
            return '<span class="bc-card-pair__wrap">' +
                '<button class="bc-card-pair__btn" data-card-pick-ref="' +
                    card.id + '" data-card-ref-slot="' + entry.index + '" ' +
                    'title="更换这张卡的第 ' + (entry.index + 1) + ' 张参考图 ' +
                    label + '" data-bc-hover="' + entry.id + '">' +
                    '<span class="bc-card-pair__slot">' +
                      '<img class="bc-card-pair__ref" ' +
                        'data-src="/api/thumb/' + entry.id +
                        '?w=160" alt="" title="参考图 ' + label + '" ' +
                        'loading="lazy" decoding="async">' +
                      '<i class="bc-card-pair__tag bc-card-pair__tag--ref">' +
                        label + '</i>' +
                    '</span>' +
                '</button>' +
                '<button class="bc-card-pair__del" type="button" ' +
                    'data-card-del-ref="' + card.id + '" ' +
                    'data-card-ref-slot="' + entry.index + '" ' +
                    'title="移除这张卡的第 ' + (entry.index + 1) + ' 张参考图" ' +
                    'aria-label="移除参考图 ' + label + '">✕</button>' +
                '</span>';
        }).join('');

        const pair = '<div class="bc-card-pair">' +
            '<span class="bc-card-pair__wrap">' +
              '<button class="bc-card-pair__btn" data-card-pick-main="' +
                  card.id + '" title="更换这张卡的基准主图" ' +
                  'data-bc-hover="' + (mainId || '') + '">' +
                  pairMain + '</button>' +
              (mainId
                ? '<button class="bc-card-pair__del" type="button" ' +
                    'data-card-del-main="' + card.id + '" ' +
                    'title="移除这张卡的基准主图" ' +
                    'aria-label="移除基准主图">✕</button>'
                : '') +
            '</span>' +
            refSlots +
            // 末尾的「+」空槽 —— 往这张卡上加参考图。
            //
            // 入口只有一个：从**参考图池**里挑（可多选）。卡片的图
            // 只能来自池子，否则配对公式和编号就说不清了。
            '<button class="bc-card-pair__add" data-card-add-ref="' +
                card.id + '" type="button" ' +
                'title="给这张卡加参考图 —— 从参考图池里挑（可多选）">+</button>' +
            '</div>';

        // 预览区：3:4 竖屏。
        //
        // **生成中 / 失败时用图库那张同款进度卡**（``.cgc``）——
        // 同一个组件（``progress-card.js``）渲染的，所以圆环、百分比、
        // 阶段文案、失败详情块全都一模一样。用户不需要学两套语言。
        //
        // 出图之后**点一下就是图库那张大图灯箱**（``openLightbox``）——
        // 和图库网格里点图片完全一样：评分、备注、标签、文件夹都在。
        // 用户不用学第二套「怎么看大图」。
        //
        // 一张卡可能出**多张**（顶部选了「每卡出 4 张」）—— 但预览区
        // **始终是一张大图**，不是一排小格。
        //
        // 为什么：大图预览的职责是「看清这一张长什么样」。切成 2×2 的
        // 小格之后，每张只剩几十像素 —— 那不叫预览，叫缩略图墙。用户
        // 想比较的话，去图库里比；画布上要的是**一眼看到主体**。
        //
        // 其余几张放在**历史按钮**里（``renderCardHistoryButton``）——
        // 想翻的时候再翻，不占主视觉位。
        const resultIds = card.resultImageIds || [];
        // 生成中 → **进度卡优先**。
        //
        // 重新生成时旧结果不再被清空（历史按钮要留着那几张），所以
        // 只看「有没有图」会把旧图一直顶在预览区 —— 用户点下生成，
        // 画面却纹丝不动，以为没提交。进度卡才是「这一张正在跑」的
        // 证据。
        //
        // 其它状态（已出图 / 失败 / 待生成）走原来的逻辑。
        const chosenImageId = State.previewImageByCard
            ? State.previewImageByCard[card.id] : null;
        const primaryImageId = status === 'generating'
            ? null
            : (chosenImageId && resultIds.indexOf(chosenImageId) >= 0
                ? chosenImageId
                : latestResultImageId(card, resultIds, status));
        const preview = primaryImageId
            ? '<img class="bc-card-preview__img" ' +
              'data-src="/api/thumb/' + primaryImageId +
              '?w=360" alt="" data-preview-image="' +
              primaryImageId + '" loading="lazy" decoding="async">' +
              '<span class="bc-card-preview__zoom" aria-hidden="true">' +
              '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" ' +
                'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
                'stroke-linejoin="round"><circle cx="11" cy="11" r="8"></circle>' +
                '<path d="m21 21-4.3-4.3"></path>' +
                '<path d="M11 8v6M8 11h6"></path></svg>' +
              '</span>' +
              (resultIds.length >= 2
                ? '<button type="button" class="bc-card-preview__switch bc-card-preview__switch--prev" ' +
                    'data-card-preview-prev="' + card.id + '" aria-label="上一张结果" title="上一张结果">‹</button>' +
                  '<button type="button" class="bc-card-preview__switch bc-card-preview__switch--next" ' +
                    'data-card-preview-next="' + card.id + '" aria-label="下一张结果" title="下一张结果">›</button>' +
                  '<span class="bc-card-preview__counter">' +
                    previewPositionOf(primaryImageId, resultIds) +
                    ' / ' + resultIds.length + '</span>'
                : '')
            : renderCardProgress(card, status);

        // 「跟随全局」还是「已独立微调」——
        //
        // 这是整套交互的**核心状态**。用户在卡片上单独改过提示词，
        // 这张卡就进入**保护状态**：顶部的全局同步不再碰它。
        //
        // 「恢复同步」是一个**按钮**，不是一个要解释的标签 —— 用户
        // 一看就知道怎么把它拉回去。
        const detached = !!card.detached;
        const syncBadge = detached
            ? '<button class="bc-card-sync bc-card-sync--detached" ' +
                'data-card-follow-global="' + card.id + '" ' +
                'title="这张卡被单独改过，全局同步不会动它。点一下拉回跟随全局">' +
                '<span>✎ 已独立微调</span>' +
                '<span class="bc-card-sync__undo">恢复同步</span>' +
              '</button>'
            : '<span class="bc-card-sync bc-card-sync--follow" ' +
                'title="这张卡跟着顶部的全局配置走 —— 顶部一改，这里自动跟上">' +
                '跟随全局</span>';

        // 提示词 —— **只出现一次**。
        //
        // 之前同一句提示词在卡上出现三遍：左上角黑条、输入框、底栏。
        // 三遍意味着三处都可能过期，用户根本不知道哪一处是准的。
        //
        // 现在：**输入框一直在**（它就是提示词本身，不是第二份），
        // 默认显示三行。点它就地展开成多行。
        // 标题（卡片名）挪到了卡片头上 —— 那是**另一个东西**，
        // 跟提示词无关，之前它在底栏，位置也偏。
        const promptText = card.prompt || '';
        const promptBlock = '<textarea class="bc-prompt' +
            (card.expanded ? ' bc-prompt--expanded' : ' bc-prompt--compact') +
            '" data-prompt-card="' + card.id + '" ' +
            'rows="' + (card.expanded ? '4' : '3') + '" ' +
            'title="点一下展开成多行">' +
            esc(promptText) + '</textarea>';

        // 状态胶囊 —— 卡片头上只放**状态**，不放提示词。
        //
        // 之前「待生成」那行黑条上写的是卡片标题（提示词的第一行），
        // 于是同一句话在卡上出现了三次。
        //
        // 一张卡出多张时，胶囊写「已出图 3/4」/「生成中 1/4」——
        // 用户一眼看出「还差几张」，而不是笼统的「已出图」。
        const resultTotal = card.resultTotal || 0;
        const resultCount = card.resultCount || 0;
        const multi = resultTotal > 1;
        const counter = multi
            ? ' ' + resultCount + '/' + resultTotal
            : '';
        const statusPill = status === 'completed'
            ? '<span class="bc-card-status bc-card-status--done' +
                (multi && resultCount < resultTotal
                    ? ' bc-card-status--partial' : '') + '">' +
                '已出图' + counter +
              '</span>'
            : status === 'generating'
                ? '<span class="bc-card-status bc-card-status--run">生成中' +
                  counter + '</span>'
                : status === 'failed'
                    ? '<span class="bc-card-status bc-card-status--fail">失败</span>'
                    : '<span class="bc-card-status">待生成</span>';

        // 卡片内的模型 / 参数选择器 —— 和顶部生成参数栏**同一段代码**
        // （``generation-picker.js``）渲染的，样式与行为都一致。
        //
        // 底栏左边那行**状态说明** —— 不是卡片标题。
        //
        // 为什么：卡片标题就是提示词的第一行（后端 ``_default_title``
        // 从提示词里截的），放在底栏等于把同一句话又印了一遍 ——
        // 「提示词只出现一次」就破功了。底栏改成说**这张卡现在
        // 什么状态**，跟卡片头上的状态胶囊是同一件事的两面：
        // 胶囊给状态词，底栏给下一步该干什么。
        const cardStateText = status === 'completed'
            ? (multi
                ? '已出图 ' + resultCount + '/' + resultTotal + ' · 可重新生成'
                : '已出图 · 可重新生成')
            : status === 'generating'
                ? (multi
                    ? '生成中 ' + resultCount + '/' + resultTotal + ' · 稍等'
                    : '生成中 · 稍等')
                : status === 'failed'
                    ? '生成失败 · 点「重新生成」'
                    : '准备就绪 · 写好提示词再生成';
        const isDupRejected = State.duplicateRejected
            && State.duplicateRejected.has(card.id);
        const cardBadges =
            (card._unsaved
                ? '<button class="bc-card-badge bc-card-badge--unsaved" data-retry-save="'
                    + esc(card.id) + '" title="这张卡的改动没存住，点此重试保存">未保存·重试</button>' : '')
            + (isDupRejected
                ? '<span class="bc-card-badge bc-card-badge--dup" title="提示词与参数与已有任务完全重复，未提交">重复未提交</span>' : '');

        return '<div class="bc-card bc-card--' + status +
            (isDupRejected ? ' bc-card--dup-rejected' : '') +
            (card._unsaved ? ' bc-card--unsaved' : '') +
            (detached ? ' bc-card--detached' : '') +
            (isSelected ? ' bc-card--selected' : '') + '" data-card-id="' +
            card.id + '" data-bc-sig="' + esc(cardSignature(card)) + '">' +
            '<div class="bc-card-head">' +
                // 多选框 —— 勾上就进「已选」集合，批量操作条会亮起来。
                //
                // 放在卡片头的**最左边**，紧挨着拖拽手柄：这两个
                // 都是「对这张卡本身的操作」，挤在一起用户才找得到。
                '<label class="bc-card-check" title="选中这张卡">' +
                    '<input type="checkbox" data-select-card="' + card.id + '"' +
                    (isSelected ? ' checked' : '') +
                    ' aria-label="选中这张卡">' +
                '</label>' +
                // 拖拽手柄 —— **只有它**可以拖。
                //
                // 为什么不是整张卡：卡上有 textarea（选词）、有悬浮
                // 大图预览、还有一堆按钮。整张卡可拖的话，用户想
                // 选一段提示词文字就会变成拖动卡片。
                //
                // 为什么必须有手柄：HTML5 拖拽在**触控设备**上根本
                // 不触发。所以手柄旁边还有「上移 / 下移」两个按钮
                // （见 ``data-card-move``）—— 拖不动的用户至少有
                // 那条路，排序功能不会在平板上变成死的。
                '<span class="bc-card-grip" draggable="true" tabindex="0" role="button" ' +
                    'data-card-grip="' + card.id + '" ' +
                    'title="拖动排序（聚焦后按 ↑ ↓ 方向键，或用旁边的 ↑ ↓ 按钮）" ' +
                    'aria-label="拖动排序（聚焦后按方向键移动）">⠿</span>' +
                '<span class="bc-card-no">#' + (card.slot || 0) + '</span>' +
                // 配对公式 —— 用**统一口径**的写法：``@图1 + @图2``。
                //
                // 为什么是「@图1 + @图2」而不是「@图1 + REF_01」：
                // 提示词里能用的变量就这两个 —— 基准主图是 @图1，
                // 这张卡配上的那张参考图是 @图2。参考图是**轮流**的，
                // 每张卡拿到的那张都叫 @图2。
                //
                // 以前这里写「图1 + REF_01」，池子那边写「图2 / 图3」，
                // 提示词里用户写「把图一换成图二」—— 三套说法，
                // 第 2 张卡就自相矛盾了。现在只有一套。
                //
                // 参考图不止一张时**按实际数量列出来** —— 卡片能绑
                // 任意多张参考图，公式得跟着变，否则用户对着公式
                // 数不出自己绑了几张。
                '<span class="bc-card-meta">' +
                    '<span class="bc-card-pairing">' + cardPairingLabel(card) + '</span>' +
                    cardBadges + syncBadge +
                '</span>' +
                // 顺序调整 —— 拖拽之外的备选入口（触控设备用）。
                '<span class="bc-card-move">' +
                    '<button class="bc-icon-btn bc-icon-btn--tiny" ' +
                        'data-card-move="up" data-card-move-id="' +
                        card.id + '" title="上移一位">↑</button>' +
                    '<button class="bc-icon-btn bc-icon-btn--tiny" ' +
                        'data-card-move="down" data-card-move-id="' +
                        card.id + '" title="下移一位">↓</button>' +
                '</span>' +
                '<button class="bc-icon-btn" data-dup-card="' + card.id +
                    '" title="复制这张卡（新卡会插在它后面）">⧉</button>' +
                '<button class="bc-icon-btn" data-del-card="' + card.id +
                    '" title="移除此卡">✕</button>' +
            '</div>' +
            '<div class="bc-card-preview" style="aspect-ratio: ' +
                previewRatio + '">' +
                preview + pair +
                statusPill +
                // 「历史」按钮 —— 摆在预览区的**右上角**。
                //
                // 为什么贴着大图而不是塞在卡片头：它说的就是**这张图
                // 的其它几张**，离得越近越不会认错。
                renderCardHistoryButton(card, resultIds) +
            '</div>' +
            cardPickerRowHtml(card) +
            promptBlock +
            '<div class="bc-card-foot">' +
                '<span class="bc-card-state">' + esc(cardStateText) + '</span>' +
                '<button class="bc-btn bc-btn--mini" data-gen-card="' + card.id + '">' +
                    (status === 'completed' ? '重新生成' : '生成此卡') +
                '</button>' +
            '</div>' +
            '</div>';
    }

    /**
     * 把一张卡**就地**标成「已独立微调」。
     *
     * 为什么不用 ``render()`` 重画整张卡：用户正在那个 textarea
     * 里打字，重画一次光标就没了、刚打的字也不见了。
     *
     * 所以这里只动两个地方 —— 状态胶囊和卡片的边框 class。
     * 两者都是**装饰**，换成哪一份都不影响用户正在输入的内容。
     */
    function markCardDetached(cardId) {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const node = host.querySelector('[data-card-id="' + cardId + '"]');
        if (!node) return;

        const badge = node.querySelector('.bc-card-sync');
        if (badge) {
            badge.className = 'bc-card-sync bc-card-sync--detached';
            badge.setAttribute('data-card-follow-global', cardId);
            badge.setAttribute('title',
                '这张卡被单独改过，全局同步不会动它。点一下拉回跟随全局');
            badge.innerHTML = '<span>✎ 已独立微调</span>' +
                '<span class="bc-card-sync__undo">恢复同步</span>';
            // 换出来的是个按钮 —— 但**不用**再挂监听器：
            // 卡片动作走**事件委托**（``bindCardActions``），网格上
            // 那一个监听器会按 ``data-card-follow-global`` 分发到它。
        }
        node.classList.add('bc-card--detached');
        refreshPromptSyncStatus();
    }

    /**
     * **就地**刷新提示词面板上的「跟随 / 独立」状态说明。
     *
     * 为什么单独抽出来：卡片被单独微调时不能整块 ``render()`` ——
     * 用户正在 textarea 里打字，重画一次光标就没了。所以卡片那边
     * 只改徽章，**面板这边的说明文字也得跟着改**，否则会留着
     * 「同步给 3 张」这种已经过期的数字。
     *
     * 面板这半边是纯展示，重画它不碰用户输入 —— 但也不能整体
     * ``render()``（那会把整个卡片区也带上）。所以这里只换那一行
     * 说明 + 那条警告。
     */
    function refreshPromptSyncStatus() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const panel = host.querySelector('#bcPromptPanel');
        if (!panel) return;
        // 只有「全局提示词」模式才有「跟随 / 独立」这回事 ——
        // 裂变模式下覆盖它会把说明文字说错。
        if (promptMode() !== 'global') return;

        const followCount = State.cards.filter((c) => !c.detached).length;
        const detachedCount = State.cards.length - followCount;
        const auto = State.autoSyncGlobal !== false;

        // 1) 那一行「同步给 N 张」的数字
        const note = panel.querySelector('#bcPromptSyncNote');
        if (note) {
            note.textContent = auto
                ? '改完自动同步给 ' + followCount + ' 张「跟随全局」的卡片' +
                  (detachedCount
                    ? ' · ' + detachedCount + ' 张已独立微调（受保护）'
                    : '')
                : '不调模型 —— 点一下就把这段拼进每张卡片的提示词。';
        }

        // 2) 那条「有卡片被单独微调过」的警告 + 后悔药
        let warn = panel.querySelector('.bc-prompt-panel-note--warn');
        if (detachedCount) {
            if (!warn) {
                warn = document.createElement('div');
                warn.className = 'bc-prompt-panel-note bc-prompt-panel-note--warn';
                panel.appendChild(warn);
            }
            warn.innerHTML = '⚠ ' + detachedCount +
                ' 张卡片被单独微调过，全局同步不会动它们' +
                ' <button class="bc-link-btn" id="bcResetAllToGlobal">' +
                '强制重置全部跟随全局</button>';
            const btn = warn.querySelector('#bcResetAllToGlobal');
            if (btn) btn.addEventListener('click', resetAllCardsToGlobal);
        } else if (warn) {
            warn.remove();
        }

        // 4) 面板头上的**同步状态胶囊** —— 跟脚注、跟卡片区小结
        // 说的是同一件事，只是长在用户第一眼会看的位置。
        //
        // 就地更新（不重画整块面板），不然用户正在提示词框里
        // 打的字会被冲掉。
        const pill = panel.querySelector('#bcSyncPill');
        if (pill) {
            pill.className = 'bc-sync-pill ' + (auto
                ? (detachedCount ? 'bc-sync-pill--warn' : 'bc-sync-pill--on')
                : 'bc-sync-pill--off');
            pill.textContent = auto
                ? (detachedCount
                    ? '⚠ 实时同步 · ' + detachedCount + ' 张已独立微调'
                    : '● 实时同步 · ' + followCount + ' 张卡片跟随')
                : '○ 实时同步已关闭';
            pill.title = auto
                ? (detachedCount
                    ? '实时同步已开启 · 有 ' + detachedCount +
                      ' 张卡片被单独微调，同步不会动它们'
                    : '实时同步已开启 · 改这里会实时同步给 ' +
                      followCount + ' 张跟随全局的卡片')
                : '实时同步已关闭 · 改这里不会自动同步给卡片';
        }

        // 3) 卡片区上方那行小结 —— 数字也得跟上。
        //
        // 它跟面板说的是同一件事，只是长在用户**正在看**的地方
        // （下面那堆卡）。两处都得准。
        const summary = host.querySelector('#bcQueueSummary');
        if (summary) {
            summary.textContent = detachedCount
                ? '共 ' + State.cards.length + ' 张卡片 · ' +
                  followCount + ' 张跟随全局，' + detachedCount + ' 张已独立微调'
                : '共 ' + State.cards.length + ' 张卡片 · 全部跟随全局配置';
        }
    }

    /**
     * 卡片里的那一行：模型触发器 + 参数触发器 + 尺寸标签。
     *
     * 单独抽出来是因为**就地同步**也要用它 —— 顶部参数改了以后，
     * 卡片这一行得跟着变（摘要文字、型号），但整张卡重画会把
     * 用户正在敲的提示词弄丢。
     */
    function cardPickerRowHtml(card) {
        const picker = window.MagpieGenerationPicker;
        if (!picker) return '';
        const ctx = cardPickerCtx(card);
        const model = cardModel(card);
        const modelPicker = picker.modelTriggerHtml(ctx, 'bcCardModel_' + card.id);
        const paramPicker = modelParams(model).length
            ? picker.paramTriggerHtml(ctx, 'bcCardParam_' + card.id)
            : '';
        return '<div class="bc-card-picker">' +
            modelPicker +
            paramPicker +
            '<span class="bc-card-size">' + esc(ratioOf(cardParams(card)) || '3:4') +
            '</span>' +
            '</div>';
    }

    /**
     * 顶部参数改了以后，**就地**把卡片跟上。
     *
     * 只动两样东西：
     *
     *   1. 预览框的宽高比 —— 它得跟这张卡实际会出的图一致；
     *   2. 模型 / 参数触发器的摘要 —— 型号换了、比例换了，摘要得跟着换。
     *
     * 刻意**不重画整张卡** —— 那会把用户正在输入的提示词清空
     * （提示词是防抖存后端的，重画时读的是后端那份旧值）。
     */
    function syncCardViews() {
        const host = document.getElementById('batchCanvas');
        if (!host) return;
        const picker = window.MagpieGenerationPicker;

        State.cards.forEach((card) => {
            const node = host.querySelector('[data-card-id="' + card.id + '"]');
            if (!node) return;

            // 1) 预览框的比例。
            const ratio = (ratioOf(cardParams(card)) || '3:4').split(':').map(Number);
            const previewRatio = (ratio.length === 2 && ratio[0] > 0 && ratio[1] > 0)
                ? (ratio[0] + ' / ' + ratio[1])
                : '3 / 4';
            const preview = node.querySelector('.bc-card-preview');
            if (preview) preview.style.aspectRatio = previewRatio;

            // 2) 触发器那一行 —— 换新的（摘要变了）。
            if (picker) {
                const row = node.querySelector('.bc-card-picker');
                if (row) {
                    const tmp = document.createElement('div');
                    tmp.innerHTML = cardPickerRowHtml(card);
                    const fresh = tmp.firstElementChild;
                    if (fresh) row.replaceWith(fresh);
                }
            }
        });

        // 换掉的触发器要重新接上共享选择器。
        if (picker) bindCardParams(host);
    }

    /**
     * 卡片生成中 / 失败时的预览区。
     *
     * **复用图库那张进度卡**（``progress-card.js`` 的 ``renderCard``）——
     * 两边渲染的是同一个组件，所以圆环、百分比、阶段文案、失败详情
     * 块、进度节奏全都一致。用户不需要学两套语言。
     *
     * 找不到那个模块时（后端没更新 / 缓存了旧页面）退回一个简单的
     * 状态胶囊 —— 不能白屏。
     */
    function renderCardProgress(card, status) {
        const progressCard = window.MagpieProgressCard;
        // 优先跟**正在跑**的那个任务：重新生成之后 ``taskId`` 可能
        // 指着旧任务（老卡片），而进度卡该显示的是新的这张。
        const taskId = runningTaskIdOf(card) || card.taskId;
        const task = taskId ? findQueueTask(taskId) : null;

        if (progressCard && typeof progressCard.renderCard === 'function' && task) {
            try {
                // 卡片上要显示的是**这张卡**的提示词 —— 队列任务里的
                // 提示词是一样的，但用卡片自己的更准确。
                const html = progressCard.renderCard(task);
                return '<div class="bc-card-progress" data-bc-progress="' +
                    esc(card.id) + '">' + html + '</div>';
            } catch (err) {
                console.warn('[magpie] 进度卡渲染失败', err);
            }
        }

        // 兜底：还没有关联到队列任务（刚点下「生成此卡」的瞬间）。
        //
        // 「待生成」不是一个**空白** —— 它得告诉用户三件事：
        //
        //   1. 这张卡在等什么（等出图）；
        //   2. 它会照着**谁**出图（主图1 + 参考图）；
        //   3. 下一步该干什么（写提示词 / 点生成）。
        //
        // 所以这里给一个**设计过的占位**：一个图标 + 一句说明。
        //
        // **背景用的是生成中那张进度卡的同一套**（``.cgc`` 的暖琥珀
        // 底 + 光晕 + 扫光 + 点阵网格）—— 两张卡长得像，用户才觉得
        // 「这是同一个流程里的两张卡」，而不是两种不同的界面元素。
        // 所以这里直接复用 ``.cgc`` / ``.cgc__glow`` / ``.cgc__refresh``
        // / ``.cgc__grid-bg`` 这几个类。
        //
        // 这里**不放**「生成此卡」按钮 —— 卡片底部已经有一个了（出图
        // 之后它还会变成「重新生成」）。同一个动作有两个按钮，用户会
        // 不知道该点哪个；底部那个才是**一直都在**的那个，位置固定，
        // 用户点习惯了一个就够用了。
        const failedReason = status === 'failed'
            ? (card.error || ((card.results || []).filter((r) => r && r.error).pop() || {}).error || '')
            : '';
        const pendingHint = status === 'generating'
            ? '正在生成…'
            : status === 'failed'
                ? (failedReason ? ('生成失败：' + failedReason) : '上次生成失败了（点重新生成重试）')
                : '写好提示词后点下方「生成此卡」';
        return '<div class="bc-card-preview__pending cgc cgc--pending ' +
                'cgc--tone-' + (status === 'failed' ? 'danger' : 'default') +
                '"' + (status === 'generating' || status === 'failed'
                    // 生成中 / 失败 → 挂上进度标记。
                    //
                    // 点下「生成此卡」的那一刻队列里可能还没有这个
                    // 任务（SSE 帧晚于画布刷新）。不挂标记的话，
                    // ``paintProgressCards`` 永远找不到这个节点，
                    // 进度卡就永远停在占位状态 —— 只有刷新页面才动。
                    //
                    // 挂上之后：任务一出现，每秒的那次刷新就会把
                    // 占位卡**升级**成真正的进度卡（见
                    // ``paintProgressCards``）。
                    ? ' data-bc-progress="' + esc(card.id) + '"'
                    : '') + '>' +
                '<div class="cgc__glow" aria-hidden="true"></div>' +
                '<div class="cgc__surface">' +
                  '<div class="cgc__refresh" aria-hidden="true"></div>' +
                  '<div class="cgc__grid-bg" aria-hidden="true"></div>' +
                  '<div class="cgc__core">' +
                    '<div class="bc-card-pending__icon" aria-hidden="true">' +
                      '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" ' +
                        'stroke="currentColor" stroke-width="1.6" ' +
                        'stroke-linecap="round" stroke-linejoin="round">' +
                        '<rect x="3" y="3" width="18" height="18" rx="3"></rect>' +
                        '<circle cx="8.5" cy="8.5" r="1.5"></circle>' +
                        '<path d="m21 15-3.5-3.5L9 20"></path>' +
                      '</svg>' +
                    '</div>' +
                    '<div class="bc-card-pending__title">' +
                      (status === 'failed' ? '生成失败' : '待生成') +
                    '</div>' +
                    '<div class="bc-card-pending__hint"' +
                      (status === 'failed' && failedReason ? ' title="' + esc(failedReason) + '"' : '') + '>' +
                      esc(pendingHint) +
                    '</div>' +
                  '</div>' +
                '</div>' +
              '</div>';
    }

    /**
     * 一张卡的**结果历史** —— 一个按钮 + 一个弹出菜单。
     *
     * 为什么要菜单而不是把多张图摆在卡片上：
     *
     *   * 预览区的职责是「看清主体」—— 切成 2×2 小格之后每张只剩
     *     几十像素，那不叫预览，叫缩略图墙；
     *   * 多出来的结果**默认不该抢主视觉**。用户大多数时候只关心
     *     「这一张最好的长什么样」，其余几张是备选 —— 备选就该
     *     收在需要时才打开的地方；
     *   * 想横向比较的场景，图库才是干这个的（那边有网格、筛选、
     *     评分）。画布是**编排**的地方，不是看图的地方。
     *
     * 所以：卡片上**始终一张大图**，其余结果挂在「历史」按钮里。
     * 菜单里的缩略图**悬浮可以放大**（复用配对浮层那套悬浮预览），
     * 点一下开图库那张大图灯箱。
     *
     * 按钮**始终摆着**，只有一张结果时置灰不可点 —— 按钮的位置和
     * 含义不该随着结果数变化：用户重新生成出第二张时，按钮该在
     * 原地亮起来，而不是凭空冒出来。
     */
    function renderCardHistoryButton(card, resultIds) {
        const ids = resultIds || [];
        const disabled = ids.length < 2;
        const label = ids.length + ' 张';
        return '<button class="bc-card-history-btn' +
            (disabled ? ' bc-card-history-btn--disabled' : '') +
            '" type="button" ' +
            'data-card-history="' + card.id + '" ' +
            (disabled
                ? 'disabled aria-disabled="true" '
                : 'aria-haspopup="menu" aria-expanded="false" ') +
            'title="' + (disabled
                ? '只有 ' + ids.length + ' 张结果'
                : '这张卡出了 ' + ids.length + ' 张 —— 点开看全部') + '">' +
            '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" ' +
                'stroke="currentColor" stroke-width="2" stroke-linecap="round" ' +
                'stroke-linejoin="round" aria-hidden="true">' +
                '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/>' +
                '<path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>' +
            '</svg>' +
            '<span>' + label + '</span>' +
        '</button>';
    }

    /**
     * 历史菜单的内容 —— 一排缩略图。
     *
     * 每张缩略图：
     *   * **悬浮** → 弹出大图（``cardHoverPreview`` 那套悬浮预览）；
     *   * **点击** → 开图库那张大图灯箱。
     *
     * 菜单挂在 ``<body>`` 上（``position: fixed``）—— 画布的卡片区
     * 有 ``overflow: hidden``，挂在卡片里面会被裁掉。
     */
    function renderCardHistoryMenu(resultIds) {
        const tiles = (resultIds || []).map((imageId, index) =>
            '<button class="bc-card-history__thumb" type="button" ' +
                'data-preview-image="' + imageId + '" ' +
                'data-bc-hover="' + imageId + '" ' +
                'title="第 ' + (index + 1) + ' 张 —— 悬浮看大图，点开进灯箱">' +
                '<img src="/api/thumb/' + imageId + '?w=200" alt="" ' +
                'loading="lazy" decoding="async">' +
                '<i class="bc-card-history__no">' + (index + 1) + '</i>' +
            '</button>').join('');
        return '<div class="bc-card-history" role="menu" ' +
            'data-bc-card-history-menu="1">' +
            '<div class="bc-card-history__head">共 ' +
                resultIds.length + ' 张结果</div>' +
            '<div class="bc-card-history__grid">' + tiles + '</div>' +
        '</div>';
    }

    /**
     * 结果历史菜单的开关。
     *
     * 一个菜单节点，只有一个 —— 点开就复用它，换卡就重画它。
     * 挂在 ``<body>`` 上，``position: fixed``，按按钮的位置摆。
     */
    const cardHistoryMenu = {
        node: null,
        cardId: null,
        anchorBtn: null,
        scrollBound: false,

        ensure() {
            if (this.node && this.node.isConnected) return this.node;
            const div = document.createElement('div');
            div.className = 'bc-card-history-wrap';
            div.setAttribute('aria-hidden', 'true');
            document.body.appendChild(div);
            this.node = div;
            // 点菜单外面 —— 关掉。
            document.addEventListener('click', (event) => {
                if (!this.node) return;
                if (this.node.contains(event.target)) return;
                if (event.target.closest
                    && event.target.closest('[data-card-history]')) return;
                this.close();
            }, true);
            // Esc —— 关掉。
            document.addEventListener('keydown', (event) => {
                if (event.key === 'Escape') this.close();
            });
            if (!this.scrollBound) {
                this.scrollBound = true;
                // 滚动 / 缩放时菜单会脱离锚点 —— 直接关掉，
                // 不留一颗飘在旧坐标上的悬空菜单。
                window.addEventListener('scroll', () => {
                    if (this.cardId) this.close({ restoreFocus: false });
                }, true);
                window.addEventListener('resize', () => {
                    if (this.cardId) this.close({ restoreFocus: false });
                });
            }
            return div;
        },

        /** 打开（或切换）某张卡的历史菜单。 */
        toggle(card, anchor) {
            if (!card || !anchor) return;
            const resultIds = card.resultImageIds || [];
            if (resultIds.length < 2) return;
            if (this.cardId === card.id && this.node
                && this.node.classList.contains('bc-card-history-wrap--open')) {
                this.close();
                return;
            }
            this.anchorBtn = anchor;
            anchor.setAttribute('aria-expanded', 'true');
            const node = this.ensure();
            node.innerHTML = renderCardHistoryMenu(resultIds);
            node.classList.add('bc-card-history-wrap--open');
            node.setAttribute('aria-hidden', 'false');
            this.cardId = card.id;

            // 摆在按钮下方 —— 位置按视口算（``position: fixed``）。
            //
            // **右对齐**到按钮的右边缘：按钮在预览区的右上角，菜单
            // 如果左对齐就会往画布外面伸，右对齐才不会顶出屏幕。
            const rect = anchor.getBoundingClientRect();
            const width = node.offsetWidth || 190;
            const left = Math.max(8, Math.min(
                rect.right - width, window.innerWidth - width - 8));
            node.style.left = left + 'px';
            node.style.top = (rect.bottom + 6) + 'px';

            // 菜单是**每次打开现画的** —— 监听器也得每次重挂。
            bindHistoryMenuThumbs(node);
            const firstThumb = node.querySelector('[data-preview-image]');
            if (firstThumb && typeof firstThumb.focus === 'function') firstThumb.focus();
        },

        close(options) {
            this.cardId = null;
            if (this.anchorBtn) {
                this.anchorBtn.setAttribute('aria-expanded', 'false');
                if ((!options || options.restoreFocus !== false)
                    && this.anchorBtn.isConnected
                    && typeof this.anchorBtn.focus === 'function') {
                    try { this.anchorBtn.focus({ preventScroll: true }); }
                    catch (err) { this.anchorBtn.focus(); }
                }
                this.anchorBtn = null;
            }
            if (!this.node) return;
            this.node.classList.remove('bc-card-history-wrap--open');
            this.node.setAttribute('aria-hidden', 'true');
        },
    };

    /**
     * 菜单里缩略图的两套交互。
     *
     *   * **点击** → 开图库那张大图灯箱；
     *   * **悬浮** → 弹出大图（配对浮层那套悬浮预览）。
     */
    function bindHistoryMenuThumbs(node) {
        node.querySelectorAll('[data-preview-image]').forEach((thumb) => {
            const id = Number(thumb.getAttribute('data-preview-image'));
            if (!Number.isFinite(id)) return;
            thumb.addEventListener('click', (event) => {
                event.preventDefault();
                event.stopPropagation();
                cardHistoryMenu.close();
                if (typeof window.openLightbox === 'function') {
                    window.openLightbox(id);
                    return;
                }
                window.open('/api/file/' + id, '_blank', 'noopener noreferrer');
            });
        });
        node.querySelectorAll('[data-bc-hover]').forEach((thumb) => {
            const imageId = thumb.dataset.bcHover;
            if (!imageId) return;
            thumb.addEventListener('mouseenter', () => {
                cardHoverPreview.show(imageId, thumb);
            });
            thumb.addEventListener('mouseleave', () => {
                cardHoverPreview.hide();
            });
        });
    }

    /**
     * 在队列里找一张卡对应的任务。
     *
     * 走队列自己的 **O(1) 索引**（``MagpieTaskQueue.findTask``）——
     * 队列里已经有那张按 id 索引的 Map 了（``task-queue.js`` 的
     * ``taskIndex``），而这里原来是自己线性扫一遍 ``tasks``。
     *
     * 为什么重要：这条查找在**每秒一次的进度刷新**里对**每一张**可见
     * 卡片都要做一遍。40 张卡 × 200 个任务 = 每秒 8000 次比较 ——
     * 而队列那边已经把索引建好了。
     *
     * 队列还没加载出来的时候退回线性扫描 —— 那时 ``state`` 还不存在。
     */
    function findQueueTask(taskId) {
        const queue = window.MagpieTaskQueue;
        if (!queue || !taskId) return null;
        if (typeof queue.findTask === 'function') {
            const hit = queue.findTask(taskId);
            if (hit) return hit;
            // The index says "no such task" — but the queue may not have
            // loaded yet, in which case there is nothing to find anyway.
            return null;
        }
        if (!queue.state) return null;
        const tasks = queue.state.tasks || [];
        for (let i = 0; i < tasks.length; i += 1) {
            if (tasks[i] && tasks[i].id === taskId) return tasks[i];
        }
        return null;
    }

    });
