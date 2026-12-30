/* ═══════════════════════════════════════════════════════════════════
   Magpie — 批量生图画布 · 历史画布

历史画布弹窗：列表、筛选、重命名、删除、切换画布，
以及历史行的悬停大图预览。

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

    /* ── 历史画布 ─────────────────────────────── */
    /* ── 历史画布 ──────────────────────────────────────────────── */

    /**
     * 建一张新画布并切过去。
     *
     * 「新建画布」按钮和历史弹窗里的「+ 新建」走**同一个函数** ——
     * 两处做的事必须一模一样（落当前项目、记住 id、清空卡片），
     * 少一处就会出「从历史弹窗新建的画布图落错项目」这种怪事。
     */
    function createNewCanvas() {
        // 旧画布尚未发出的去抖池子保存绝不能落到新画布上。
        if (typeof cancelPendingPoolSave === 'function') {
            cancelPendingPoolSave();
        }
        return api('/api/batch/canvases', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                name: '批量画布 ' + new Date().toLocaleString(),
                // 新画布也归到**当前项目** —— 用户在项目 A 里
                // 新建的画布，生成的图该落在 A 里。
                folderId: currentFolderId(),
            }),
        }).then((data) => {
            State.canvasId = data.canvas.id;
            State.canvas = data.canvas;
            State.cards = [];
            reindexCards();
            resetCanvasUiState();
            // 新画布从顶部开始看。
            resetCanvasScroll(State.canvasId);
            if (window.MagpieUiState) {
                window.MagpieUiState.write(
                    'batch.canvasId', State.canvasId);
            }
            scheduleRender();
            // 新画布自己的参数 / 全局提示词 / 池子从服务端重新拉。
            return loadCanvas(State.canvasId, true);
        }).then(() => State.canvasId);
    }

    /**
     * 历史画布的**当前筛选**（项目）。
     *
     * 只活在内存里 —— 它是「这一次浏览弹窗时」的视角，不该落库。
     * ``null`` = 不限项目（看全部）。
     */
    let historyFilterFolder = null;

    /** 历史弹窗里那次「正在重命名」的画布 id。 */
    let historyRenamingId = '';

    /**
     * 历史列表要不要把**空画布**也摆出来。
     *
     * 默认 ``false`` —— 空画布（一张卡都没有、一张图都没出）在历史
     * 列表里就是噪声：用户点开历史是为了找「我上次做的那批」，
     * 一堆空画布挤在前面反而挡路。
     *
     * 但**不删**它们 —— 画布是持久的工作单元，用户可能「先建好，
     * 分两次做」。所以是藏起来，不是清掉；旁边的「显示空画布 (N)」
     * 随时能把它们放回来。
     */
    let historyShowEmpty = false;

    /**
     * 历史弹窗的「重新加载」回调。
     *
     * 存在模块作用域里，是因为 ``commitRename`` 在弹窗**外面**被
     * 调用（它是个独立的事件处理），但改完名字得让弹窗里的列表
     * 跟着更新。弹窗开着的时候这个回调是有效的；弹窗关了就是
     * ``null``，那就不用管了。
     */
    let historyReload = null;

    /** 历史弹窗的「只换筛选、不重新拉数据」回调。 */
    let historyFilterApply = null;

    /**
     * 历史画布的**下拉弹窗**。
     *
     * 为什么是弹窗而不是把历史画布铺在画布上面：画布本身已经很满了
     * （参数条 + 参考图池 + 一堆卡片），把历史也铺上去就没法干活了。
     * 所以历史是**按需弹出来的** —— 一个触发器 + 一层浮层。
     *
     * 浮层复用 ``generation-picker`` 的 ``dd``（挂到 body、JS 定位、
     * 点外面收起、Esc 关闭）—— 和「模型选择」「生成参数」那些下拉是
     * **同一套**交互，用户不用学两遍。
     *
     * 用的是 ``dd`` 的 **panel 模式**（跟「模型选择」那个三栏面板
     * 一样）：面板自己管行、选中高亮和键盘。为什么不用扁平的 options
     * 模式：历史行里套着「重命名输入框」和「删除按钮」，
     * 扁平的 options 模式会把整行绑成「点一下就切换画布」——
     * 用户想改个名字却把画布切走了。
     */
    function openHistoryMenu(trigger) {
        const picker = window.MagpieGenerationPicker;
        if (!picker) return;
        // 每次打开都从「全部」开始 —— 上次选了哪个项目是**上一次
        // 打开时**的事，用户现在点开是想看全部的。
        historyFilterFolder = null;
        // 弹窗**立刻**打开 —— 数据在里面加载。
        //
        // 等数据回来才弹窗的话，用户会以为按钮坏了（网络慢的时候
        // 更明显）。先弹一个「加载中」，数据到了再填进去。
        picker.dd.show(trigger, '', [], historyPanel());
    }

    /**
     * 一张画布是不是**空的**。
     *
     * 「空」= 一张卡片都没有，也没有产出图 —— 画布建出来了但用户
     * 还没往上面放东西。
     */
    function historyRowIsEmpty(row) {
        if (!row) return true;
        return !row.cardCount && !row.resultCount;
    }

    /**
     * 历史列表的行数据 —— 按筛选后的项目过滤，按更新时间倒序。
     *
     * 过滤在**前端**做而不是后端：列表本来就不长（几十张画布），
     * 一把拉回来还能顺手按项目分组，不必来回请求。
     *
     * 空画布默认**不出现**（见 ``historyShowEmpty``）—— 但数量还是
     * 要算出来，筛选胶囊上要写「显示空画布 (N)」。
     */
    function historyRows(list) {
        const all = (list || []).slice();
        let rows = all;
        if (historyFilterFolder !== null) {
            rows = rows.filter((row) => (row.folderId || null)
                === historyFilterFolder);
        }
        if (!historyShowEmpty) {
            rows = rows.filter((row) => !historyRowIsEmpty(row));
        }
        return rows;
    }

    /** 当前筛选下被藏起来的空画布有几张。 */
    function historyEmptyCount(list) {
        const all = (list || []).slice();
        const scoped = historyFilterFolder === null
            ? all
            : all.filter((row) => (row.folderId || null)
                === historyFilterFolder);
        return scoped.filter((row) => historyRowIsEmpty(row)).length;
    }

    /**
     * 历史弹窗面板。
     *
     * ``mount`` 画整个面板，``onKey`` 管 ↑↓ / Enter。
     *
     * 数据是**异步**拉来的：``list`` 一开始是空的，等 ``reload()``
     * 回来才有内容。筛选变了、刷新按钮点了，都走 ``reload()``。
     */
    function historyPanel() {
        let list = [];
        let rows = [];
        let loading = true;
        let highlighted = -1;

        const panel = {
            className: 'bc-history-menu',

            mount(node, menuCtx) {
                const paint = () => {
                    node.innerHTML = loading
                        ? historyLoadingHtml()
                        : historyPanelHtml(rows, list);
                    bindHistoryPanel(node, menuCtx, list, reload, paint);
                    // 筛选 / 刷新改变了行数 —— 高亮重新落到当前画布或首行，
                    // 免得方向键 / Enter 选到另一张画布。
                    const items = node.querySelectorAll('.bc-history-row');
                    const active = Array.prototype.findIndex.call(
                        items, (el) =>
                            el.dataset.bcHistory === State.canvasId);
                    highlighted = active >= 0 ? active : 0;
                    highlight(items, highlighted);
                    // 列表刚被重画 —— 预览指着的那一行可能已经不是
                    // 原来那行了，重新推导，别把一张过期的图留在屏幕
                    // 上。
                    historyPreview.sync();
                };

                // 只换筛选条件 —— 数据不用重新拉（列表已经全在手里了）。
                const applyFilter = () => {
                    rows = historyRows(list);
                    highlighted = -1;
                    paint();
                };

                const reload = () => {
                    loading = true;
                    paint();
                    loadCanvases().then((data) => {
                        list = data || [];
                        rows = historyRows(list);
                        loading = false;
                        paint();
                    }).catch((err) => {
                        console.warn('[magpie] 历史画布加载失败', err);
                        loading = false;
                        rows = [];
                        paint();
                        toast('历史画布加载失败', 'error');
                    });
                };

                // 让弹窗外面的代码（比如 ``commitRename``）也能触发刷新。
                historyReload = reload;
                // 筛选的回调要能被 ``bindHistoryPanel`` 用到。
                historyFilterApply = applyFilter;
                reload();
            },

            afterMount(node) {
                const active = node.querySelector('.bc-history-row--active');
                if (active && active.scrollIntoView) {
                    active.scrollIntoView({ block: 'nearest' });
                }
            },

            onKey(event) {
                // 正在重命名 —— 打字和方向键都归输入框，弹窗别插手。
                const target = event.target;
                if (target && (target.tagName === 'INPUT'
                    || target.tagName === 'TEXTAREA')) {
                    return false;
                }
                // ``dd`` 就是那个共享浮层 —— 它自己会 ``close()``。
                //
                // 为什么不用 ``mount`` 里拿到的 ``menuCtx``：``onKey``
                // 是**另一个函数**，不在 ``mount`` 的作用域里 ——
                // 闭包里拿不到 ``menuCtx``（会直接抛
                // ``ReferenceError``，键盘就整个失灵了）。
                // ``dd`` 是模块级的单例，从 ``window`` 上随时能拿到。
                const menu = window.MagpieGenerationPicker
                    ? window.MagpieGenerationPicker.dd : null;
                const items = menu && menu.node
                    ? menu.node.querySelectorAll('.bc-history-row') : [];
                if (!items.length) return false;
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    highlighted = (highlighted
                        + (event.key === 'ArrowDown' ? 1 : -1)
                        + items.length) % items.length;
                    highlight(items, highlighted);
                    return true;
                }
                if (event.key === 'Enter') {
                    event.preventDefault();
                    const row = items[highlighted];
                    if (row) {
                        const id = row.dataset.bcHistory;
                        if (menu) menu.close();
                        switchCanvas(id);
                    }
                    return true;
                }
                return false;
            },

            // 弹窗关了 —— 预览也得跟着收起来。
            //
            // 预览节点挂在 ``<body>`` 上，不属于弹窗，所以弹窗收起
            // 时它不会跟着消失 —— 得显式收掉，不然屏幕上会留一个
            // 指着已经不存在的行的图览。
        destroy() {
            historyPreview.hide();
            highlighted = -1;
        },
        };
        return panel;
    }

    function highlight(items, index) {
        items.forEach((el, i) => {
            el.classList.toggle('bc-history-row--highlighted', i === index);
        });
        const active = items[index];
        if (active && active.scrollIntoView) {
            active.scrollIntoView({ block: 'nearest' });
        }
    }

    /**
     * 历史弹窗的内容。
     *
     * 结构（从上到下）：
     *
     *   1. 标题行 —— 「历史画布」+ 数量 + 刷新按钮；
     *   2. 项目筛选 —— 一排胶囊，「全部」+ 用户有的项目；
     *   3. 列表 —— 每行：名字 / 项目 / 卡片数 / 出图数 / 时间；
     *   4. 底部 —— 「+ 新建画布」。
     *
     * 当前正在用的那张画布高亮标出来 —— 用户点开弹窗第一眼要
     * 知道「我人在哪张上」。
     */
    function historyPanelHtml(rows, allRows) {
        const current = State.canvasId;
        const list = rows.map((row) => {
            const active = row.id === current;
            // 这一行的**产出图 id** —— 悬停预览靠它把图摆出来。
            //
            // 放在 data 属性里（而不是另建一张表）是刻意的：图览是
            // 「这一行」的属性，跟着这一行走 —— 列表重画之后它自然
            // 跟着更新，不会跟某次渲染的结果错位。
            const imageIds = row.resultImageIds || [];
            return '<div class="bc-history-row' +
                (active ? ' bc-history-row--active' : '') +
                '" data-bc-history="' + esc(row.id) + '" role="option" ' +
                'aria-selected="' + (active ? 'true' : 'false') + '"' +
                (imageIds.length
                    ? ' data-bc-history-imgs="' +
                      esc(JSON.stringify(imageIds)) + '"'
                    : '') + '>' +
                '<div class="bc-history-row__main">' +
                '<div class="bc-history-row__name">' +
                (row.id === historyRenamingId
                    ? '<input class="bc-history-row__rename" ' +
                      'data-bc-history-rename="' + esc(row.id) + '" ' +
                      'value="' + esc(row.name) + '" ' +
                      'placeholder="给这张画布起个名" />'
                    : esc(row.name || '未命名批量画布')) +
                '</div>' +
                '<div class="bc-history-row__meta">' +
                (row.folderName
                    ? '<span class="bc-history-row__folder">' +
                      esc(row.folderName) + '</span>'
                    : '') +
                '<span>' + row.cardCount + ' 张卡片</span>' +
                (row.resultCount
                    ? '<span>已出 ' + row.resultCount + ' 张图</span>'
                    : '') +
                '<span>' + esc(formatHistoryTime(row.updatedAt)) + '</span>' +
                '</div></div>' +
                '<div class="bc-history-row__actions">' +
                '<button class="bc-history-row__action" ' +
                'data-bc-history-rename-btn="' + esc(row.id) + '" ' +
                'title="重命名" aria-label="重命名">' +
                historyIcon('pencil') + '</button>' +
                '<button class="bc-history-row__action ' +
                'bc-history-row__action--danger" ' +
                'data-bc-history-delete="' + esc(row.id) + '" ' +
                'title="删除" aria-label="删除">' +
                historyIcon('trash') + '</button>' +
                '</div>' +
                (active
                    ? '<span class="bc-history-row__check">' +
                      historyIcon('check') + '</span>'
                    : '') +
                '</div>';
        });

        // 标题行 —— 数量是**筛选后**的条数，但筛选胶囊始终是
        // **全部**项目（否则选中一个项目后，别的项目的胶囊就
        // 消失了，用户没法换回去）。
        const head = '<div class="aib-dd__header">' +
            historyIcon('history', 14) +
            '<span>历史画布</span>' +
            '<span class="bc-history-count">' + rows.length + '</span>' +
            '<button class="bc-history-refresh" data-bc-history-refresh ' +
            'title="刷新" aria-label="刷新">' +
            historyIcon('refresh') + '</button>' +
            '</div>';

        const filters = historyFilterHtml(allRows || rows, allRows || rows);

        if (!rows.length) {
            return head + filters +
                '<div class="aib-dd__empty">' +
                (historyFilterFolder !== null
                    ? '这个项目下还没有画布'
                    : '还没有历史画布 —— 点下面的「新建画布」开始') +
                '</div>' +
                historyFooterHtml();
        }

        return head + filters +
            '<div class="bc-history-list">' + list.join('') + '</div>' +
            historyFooterHtml();
    }

    /**
     * 项目筛选的那排胶囊。
     *
     * ``rows`` 是**全部**画布（不是筛选后的）—— 筛选胶囊必须始终
     * 摆出所有项目，否则选中一个项目之后别的项目的胶囊就消失了，
     * 用户没法换回去。
     *
     * ``allRows`` 同样要全部：空画布的数量是按**当前筛选**算的
     * （在「项目 A」下藏了几张空画布），所以它得用全量列表再按
     * 筛选过滤一次。
     */
    function historyFilterHtml(rows, allRows) {
        // 从历史列表里反推用户有的项目 —— 有画布的项目才有意义。
        const folders = [];
        const seen = new Set();
        rows.forEach((row) => {
            if (row.folderId === null || row.folderId === undefined) return;
            if (seen.has(row.folderId)) return;
            seen.add(row.folderId);
            folders.push({
                id: row.folderId,
                name: row.folderName || '未命名项目',
            });
        });

        const chip = (id, label, active) =>
            '<button class="bc-history-chip' +
            (active ? ' bc-history-chip--active' : '') +
            '" data-bc-history-filter="' +
            (id === null ? '' : esc(String(id))) + '" type="button">' +
            esc(label) + '</button>';

        // 空画布的开关 —— 只在**确实有**空画布时才出现。
        //
        // 没有空画布的时候摆一个「显示空画布 (0)」是纯噪音。
        const emptyCount = historyEmptyCount(allRows || rows);
        const emptyToggle = emptyCount
            ? '<button class="bc-history-chip bc-history-chip--toggle' +
              (historyShowEmpty ? ' bc-history-chip--active' : '') +
              '" data-bc-history-empty="1" type="button">' +
              esc((historyShowEmpty ? '隐藏空画布' : '显示空画布')
                  + ' (' + emptyCount + ')') +
              '</button>'
            : '';

        if (!folders.length && !emptyToggle) return '';

        return '<div class="bc-history-filters">' +
            chip(null, '全部', historyFilterFolder === null) +
            folders.map((f) => chip(f.id, f.name, historyFilterFolder === f.id))
                .join('') +
            emptyToggle +
            '</div>';
    }

    /** 弹窗底部 —— 「+ 新建画布」。 */
    function historyFooterHtml() {
        return '<button class="aib-dd__footer" data-bc-history-new ' +
            'type="button">' + historyIcon('plus', 14) +
            '<span>新建画布</span></button>';
    }

    /**
     * 加载中的样子。
     *
     * 弹窗是**先开、数据后到**的 —— 这中间得有个东西占位，
     * 不然用户看到的是一个空白的框，分不清是「没数据」还是
     * 「还没加载完」。
     */
    function historyLoadingHtml() {
        return '<div class="aib-dd__header">' +
            historyIcon('history', 14) +
            '<span>历史画布</span></div>' +
            '<div class="aib-dd__empty">正在加载…</div>';
    }

    /* ── 历史行的悬停图览 ─────────────────────────────── */
    /* ── 历史行的悬停图览 ────────────────────────────────────────── */

    /**
     * 悬浮一行历史画布时，右侧弹出的**产出图预览**。
     *
     * 为什么需要它：历史列表里全是文字（名字 / 卡片数 / 出图数 /
     * 时间），名字多半还是自动生成的「批量画布 2026/11/23 10:32」。
     * 用户记得的是「上次那批图长什么样」，而不是「第 3 张画布」。
     * 所以得把**图本身**摆出来 —— 不切换画布就能认出是哪张。
     *
     * 实现跟 ``cardHoverPreview`` 是同一套思路：
     *
     *   * 节点挂在 ``<body>`` 上，``position: fixed`` 定位 ——
     *     历史弹窗自己会滚动，挂在里面会被裁掉；
     *   * 只有一个节点，悬浮下一行就把同一个节点**重新指过去**；
     *   * 记住的是**图库 id 列表**，每次显示时重新推导地址。
     *
     * **延迟显示**：鼠标扫过一列行是很常见的动作 —— 每一行都弹一
     * 个面板会闪得看不清。所以先等一小会儿（``SHOW_DELAY_MS``）
     * 再弹，鼠标快速掠过去就不弹。
     */
    const historyPreview = {
        node: null,
        imageIds: [],
        anchor: null,
        timer: null,
        hideTimer: null,
        bound: false,

        // 悬浮多久才弹出来 —— 扫过不算悬浮。
        SHOW_DELAY_MS: 180,
        // 移开多久才收起来 —— 从行移到预览面板上时不该闪一下。
        HIDE_DELAY_MS: 120,

        ensure() {
            this.node = bcHoverLayer('bc-history-preview', this.node);
            if (!this.bound) {
                this.bound = true;
                // 鼠标进入预览面板就取消收起；滚动 / 缩放直接收起。
                this.node.addEventListener('mouseenter', () => this.cancelHide());
                this.node.addEventListener('mouseleave', () => this.hideSoon());
                window.addEventListener('scroll', () => this.hide(), true);
                window.addEventListener('resize', () => this.hide());
            }
            return this.node;
        },

        /** 记住一行，等一会儿再弹。 */
        schedule(row) {
            this.cancelHide();
            if (this.timer) clearTimeout(this.timer);
            this.timer = setTimeout(() => {
                this.timer = null;
                this.show(row);
            }, this.SHOW_DELAY_MS);
        },

        show(row) {
            if (!row) return;
            const ids = historyRowImageIds(row);
            // 没有产出图的行**不弹**，同时立刻收起上一行的预览。
            if (!ids.length) {
                this.cancelHide();
                this.hide();
                return;
            }
            this.imageIds = ids;
            this.anchor = row;
            this.sync();
        },

        /** 重新推导预览内容 —— 列表重画之后旧 id 可能已经没了。 */
        sync() {
            if (!this.anchor || !this.anchor.isConnected
                || !this.imageIds.length) {
                this.hide();
                return;
            }
            const node = this.ensure();
            const key = this.imageIds.join(',');
            if (node.dataset.bcKey !== key) {
                node.innerHTML = historyPreviewHtml(this.imageIds);
                node.dataset.bcKey = key;
            }
            node.classList.add('bc-history-preview--visible');
            this.position();
        },

        position() {
            if (!this.node || !this.anchor || !this.anchor.isConnected) return;
            const panel = document.querySelector('.bc-history-menu');
            const rowRect = this.anchor.getBoundingClientRect();
            const panelRect = panel
                ? panel.getBoundingClientRect()
                : rowRect;

            const node = this.node;
            const width = node.offsetWidth || 260;
            const height = node.offsetHeight || 0;
            const gap = 8;
            const padding = 12;

            // 贴在历史面板的**右侧** —— 那一侧是空的（图库里没有
            // 别的浮层），预览不会盖住列表本身。
            let left = panelRect.right + gap;
            if (left + width > window.innerWidth - padding) {
                // 右边放不下 —— 翻到左侧。
                left = panelRect.left - width - gap;
            }
            if (left < padding) left = padding;

            // 垂直方向跟这一行对齐 —— 视线不用乱跑。
            let top = rowRect.top - 4;
            if (top + height > window.innerHeight - padding) {
                top = Math.max(padding,
                    window.innerHeight - padding - height);
            }
            if (top < padding) top = padding;

            node.style.left = left + 'px';
            node.style.top = top + 'px';
        },

        hideSoon() {
            this.cancelHide();
            this.hideTimer = setTimeout(() => {
                this.hideTimer = null;
                this.hide();
            }, this.HIDE_DELAY_MS);
        },

        cancelHide() {
            if (this.hideTimer) {
                clearTimeout(this.hideTimer);
                this.hideTimer = null;
            }
        },

        hide() {
            this.cancelHide();
            if (this.timer) {
                clearTimeout(this.timer);
                this.timer = null;
            }
            this.imageIds = [];
            this.anchor = null;
            if (!this.node) return;
            this.node.classList.remove('bc-history-preview--visible');
        },
    };

    /** 读一行上的产出图 id —— 放在 data 属性里，跟着行走。 */
    function historyRowImageIds(row) {
        if (!row) return [];
        const raw = row.dataset ? row.dataset.bcHistoryImgs : '';
        if (!raw) return [];
        try {
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return [];
            return parsed.filter((id) => id !== null && id !== undefined);
        } catch (err) {
            return [];
        }
    }

    /** 预览面板的内容 —— 一格格产出图。 */
    function historyPreviewHtml(imageIds) {
        const cells = imageIds.map((id) =>
            '<img class="bc-history-preview__img" src="/api/thumb/' +
            encodeURIComponent(String(id)) + '?w=200" alt="" ' +
            'loading="lazy">').join('');
        return '<div class="bc-history-preview__grid">' + cells + '</div>';
    }

    /**
     * 弹窗里的交互（切换、重命名、删除、筛选、刷新、新建）。
     *
     * 「切换画布」是**点整行**—— 但行里套着的两个按钮（重命名 /
     * 删除）必须**不触发**切换，所以它们各自 ``stopPropagation``。
     */
    function bindHistoryPanel(node, menuCtx, list, reload, repaint) {
        if (!node) return;

        // 整行点击 = 切换画布。
        node.querySelectorAll('[data-bc-history]').forEach((row) => {
            row.addEventListener('mousedown', (e) => {
                // 重命名输入框在行里 —— 别拦它。
                if (e.target && e.target.closest
                    && e.target.closest('.bc-history-row__rename')) {
                    return;
                }
                e.preventDefault();
            });
            row.addEventListener('click', (e) => {
                if (e.target && e.target.closest
                    && e.target.closest('.bc-history-row__actions')) {
                    return;
                }
                if (e.target && e.target.closest
                    && e.target.closest('.bc-history-row__rename')) {
                    return;
                }
                e.stopPropagation();
                menuCtx.close();
                switchCanvas(row.dataset.bcHistory);
            });

            // 悬浮这一行 → 右侧弹出它的产出图。
            //
            // 没有产出图的行**不弹** —— 一个空框只会让人以为「出图
            // 了但没显示出来」。
            row.addEventListener('mouseenter', () => {
                if (!historyRowImageIds(row).length) return;
                historyPreview.schedule(row);
            });
            row.addEventListener('mouseleave', () => {
                historyPreview.hideSoon();
            });
        });

        // 「显示空画布」开关 —— 藏起来的空画布随时能放回来。
        node.querySelectorAll('[data-bc-history-empty]').forEach((btn) => {
            btn.addEventListener('mousedown', (e) => e.preventDefault());
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                historyShowEmpty = !historyShowEmpty;
                // 开关变了 —— 重画列表（数据已经在手边，不用重拉）。
                if (historyFilterApply) historyFilterApply();
                else repaint();
            });
        });

        node.querySelectorAll('[data-bc-history-filter]').forEach((btn) => {
            btn.addEventListener('mousedown', (e) => e.preventDefault());
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const raw = btn.dataset.bcHistoryFilter;
                historyFilterFolder = raw === '' ? null : Number(raw);
                // 筛选变了 —— 重画列表（数据已经在手边，不用重拉）。
                if (historyFilterApply) historyFilterApply();
                else repaint();
            });
        });

        const refreshBtn = node.querySelector('[data-bc-history-refresh]');
        if (refreshBtn) {
            refreshBtn.addEventListener('mousedown', (e) => e.preventDefault());
            refreshBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                // 刷新 = 重新拉一次列表。
                reload();
            });
        }

        const newBtn = node.querySelector('[data-bc-history-new]');
        if (newBtn) {
            newBtn.addEventListener('mousedown', (e) => e.preventDefault());
            newBtn.addEventListener('click', (e) => {
                e.stopPropagation();
                menuCtx.close();
                createNewCanvas().then(() => {
                    toast('已新建画布');
                }).catch((err) => {
                    console.warn('[magpie] 新建画布失败', err);
                    toast('新建画布失败', 'error');
                });
            });
        }

        // 重命名 —— 点铅笔图标就地编辑。
        node.querySelectorAll('[data-bc-history-rename-btn]')
            .forEach((btn) => {
                btn.addEventListener('mousedown', (e) => {
                    e.preventDefault();
                    e.stopPropagation();
                });
                btn.addEventListener('click', (e) => {
                    e.stopPropagation();
                    historyRenamingId = btn.dataset.bcHistoryRenameBtn;
                    repaint();
                    const input = node.querySelector(
                        '.bc-history-row__rename');
                    if (input) {
                        input.focus();
                        input.select();
                    }
                });
            });

        node.querySelectorAll('[data-bc-history-rename]').forEach((input) => {
            input.addEventListener('mousedown', (e) => e.stopPropagation());
            input.addEventListener('click', (e) => e.stopPropagation());
            input.addEventListener('keydown', (e) => {
                // dd 在 document 的捕获阶段监听 Escape —— 得在捕获阶段
                // 拦下来，否则按 Esc 会连整个历史弹窗一起关掉。
                e.stopPropagation();
                if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopImmediatePropagation();
                    historyRenamingId = '';
                    repaint();
                    return;
                }
                if (e.key === 'Enter') {
                    e.preventDefault();
                    commitRename(input.dataset.bcHistoryRename, input.value);
                }
            }, true);
            input.addEventListener('blur', () => {
                commitRename(input.dataset.bcHistoryRename, input.value);
            });
        });

        node.querySelectorAll('[data-bc-history-delete]').forEach((btn) => {
            btn.addEventListener('mousedown', (e) => {
                e.preventDefault();
                e.stopPropagation();
            });
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const id = btn.dataset.bcHistoryDelete;
                const row = (list || []).find((r) => r.id === id);
                const name = row ? (row.name || '未命名批量画布')
                    : '这张画布';
                // 确认框用项目自己的 ``MagpiePrompt`` ——
                // 原生 ``window.confirm`` 在这个 webview 里**不可用**
                // （Chromium 的模态弹窗被禁用，``confirm()`` 可能永远
                // 不返回），那会让「删除」看起来完全没反应。
                confirmDeleteCanvas(name).then((ok) => {
                    if (!ok) return;
                    menuCtx.close();
                    deleteCanvas(id);
                });
            });
        });
    }

    /**
     * 删除画布前的确认。
     *
     * 走 ``app-dialog.js``（真实 DOM 对话框）——
     * 见该文件顶部的说明：原生 ``confirm()`` 在这个 webview 里不可靠
     * （Chromium 的模态弹窗被禁用，``confirm()`` 可能永远不返回），
     * 那会让「删除」看起来完全没反应。
     *
     * 没有对话框时（比如脚本没加载）**直接放行** —— 总比卡住不动强。
     */
    function confirmDeleteCanvas(name) {
        const dialog = window.MagpieDialog;
        if (!dialog || typeof dialog.confirm !== 'function') {
            return Promise.resolve(true);
        }
        return dialog.confirm(
            '删除「' + name + '」？',
            {
                body: '画布上的卡片会一起删掉。' +
                    '已经生成到图库里的图会保留。',
                okText: '删除',
                cancelText: '取消',
                danger: true,
            });
    }

    /**
     * 提交重命名。
     *
     * ``blur`` 也会触发提交 —— 所以「回车」和「点别处」都能存下，
     * 而 ``Esc`` 取消时靠 ``historyRenamingId`` 已被清空来跳过提交。
     */
    function commitRename(id, name) {
        if (!id || historyRenamingId !== id) return;
        historyRenamingId = '';
        const text = String(name || '').trim();
        api('/api/batch/canvases/' + encodeURIComponent(id) + '/name', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ name: text }),
        }).then(() => {
            // 当前画布改名了 —— 界面上的名字也得跟上。
            if (id === State.canvasId) {
                loadCanvas(id);
            }
            // 列表里的名字也得刷新 —— 重新拉一次。
            if (historyReload) historyReload();
        }).catch((err) => {
            console.warn('[magpie] 重命名失败', err);
            toast('重命名失败', 'error');
        });
    }

    /** 删掉一张画布。删掉当前那张时切到新画布。 */
    function deleteCanvas(id) {
        if (id === State.canvasId
            && typeof cancelPendingPoolSave === 'function') {
            cancelPendingPoolSave();
        }
        return api('/api/batch/canvases/' + encodeURIComponent(id), {
            method: 'DELETE',
        }).then(() => {
            if (id === State.canvasId) {
                // 删掉了正在用的那张 —— 得有一张能接着用的。
                State.canvasId = '';
                if (window.MagpieUiState) {
                    window.MagpieUiState.write('batch.canvasId', '');
                }
                return createNewCanvas().then(() => {
                    toast('画布已删除');
                });
            }
            toast('画布已删除');
            return null;
        }).catch((err) => {
            console.warn('[magpie] 删除画布失败', err);
            toast('删除画布失败', 'error');
        });
    }

    /**
     * 切到另一张画布。
     *
     * 切之前得把**当前**画布的状态存好 —— 参数条上改了一半的比例、
     * 刚勾上的参考图…… 不存就切走，回来时那些改动就没了。
     *
     * 「参考图池」是**每张画布各自一份**（落库在 ``batch_canvas_refs``
     * 里）—— 切画布时池子会跟着 ``loadCanvas`` 一起换掉。
     */
    function switchCanvas(id) {
        if (!id || id === State.canvasId) return Promise.resolve(null);
        // 先把当前画布的改动落库：saveParams 现在返回 Promise，
        // savePool 去抖的首发 + 尾随合并也要真正 flush 完才切。
        const pending = [];
        if (State.canvasId) {
            pending.push(Promise.resolve(saveParams()).catch(() => null));
            pending.push(Promise.resolve(flushPoolSave()).catch(() => null));
        }
        return Promise.all(pending).then(() => {
            State.canvasId = id;
            if (window.MagpieUiState) {
                window.MagpieUiState.write('batch.canvasId', id);
            }
            // 清掉上一张画布的选中 / 筛选 / 撤销 / 池子缓存。
            resetCanvasUiState();
            // 换画布 —— 参数**整体替换**（那张画布存什么就是什么）。
            return loadCanvas(id, true);
        }).then((canvas) => {
            toast('已切换到「' + ((canvas && canvas.name)
                || '未命名批量画布') + '」');
            return canvas;
        }).catch((err) => {
            console.warn('[magpie] 切换画布失败', err);
            toast('切换画布失败', 'error');
            return null;
        });
    }

    /** 相对时间 —— 「刚刚 / 5 分钟前 / 昨天 14:03」。 */
    function formatHistoryTime(timestamp) {
        if (!timestamp) return '';
        const then = new Date(String(timestamp).replace(' ', 'T'));
        if (isNaN(then.getTime())) return String(timestamp);
        const now = new Date();
        const diff = Math.max(0, now.getTime() - then.getTime());
        if (diff < 60000) return '刚刚';
        if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
        if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
        const sameYear = then.getFullYear() === now.getFullYear();
        const pad = (n) => (n < 10 ? '0' + n : '' + n);
        const md = (then.getMonth() + 1) + '/' + then.getDate();
        const hm = pad(then.getHours()) + ':' + pad(then.getMinutes());
        if (diff < 172800000) return '昨天 ' + hm;
        return (sameYear ? md : then.getFullYear() + '/' + md) + ' ' + hm;
    }

    /* ── 历史弹窗的图标 ─────────────────────────────── */
    /* ── 历史弹窗的图标 ────────────────────────────────────────── */

    const HISTORY_ICONS = {
        history: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l4 2"/>',
        check: '<path d="M20 6 9 17l-5-5"/>',
        plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
        chevron: '<path d="m6 9 6 6 6-6"/>',
        pencil: '<path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z"/><path d="m15 5 4 4"/>',
        trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
        refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    };

    function historyIcon(name, size) {
        const px = size || 14;
        return '<svg viewBox="0 0 24 24" width="' + px + '" height="' + px +
            '" fill="none" stroke="currentColor" stroke-width="2" ' +
            'stroke-linecap="round" stroke-linejoin="round" ' +
            'aria-hidden="true">' + (HISTORY_ICONS[name] || '') + '</svg>';
    }

    });
