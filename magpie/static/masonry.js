/*!
 * 行优先（row-major）的瀑布流布局。
 *
 * 之前图库网格用的是 CSS 多列（``columns: 5 216px``）。多列是**竖着**填的：
 * 第一列填满才轮到第二列，而且浏览器为了「列高平衡」还会把内容在列之间
 * 重新分配 —— 于是 DOM 顺序（后端给的排序）和肉眼看到的顺序对不上，刚
 * 上传的图片会莫名其妙地出现在中间某一列，网格看上去「很乱」。
 *
 * 这里改成 CSS Grid，每张卡片的位置**完全由脚本指定**：
 *
 *   * 容器是 ``grid-template-columns: repeat(var(--masonry-cols), 1fr)``，
 *     每一行高 1px（``grid-auto-rows: 1px``）且行间距为 0 —— 卡片之间的
 *     间距是算进行跨度里的，所以间距是精确的，不会像「按行高取整」那样
 *     忽大忽小；
 *   * 每张卡片被放进**当前最矮的那一列**（最短列优先）。因为每列初始
 *     高度都是 0，最前面的 N 张会依次落到 N 个不同的列上 —— 正好横着
 *     排成第一行，然后才是第二行；
 *   * 卡片用 ``grid-column`` / ``grid-row-start`` / ``grid-row-end``
 *     钉死自己的格子，所以浏览器的自动放置完全没有自由发挥的余地。
 *
 * 结果：DOM 顺序 === 视觉顺序 === 后端的排序（最新在前）。
 *
 * 卡片的高度由宽高比算出来：图库里的卡片高度就是图片高度，而图片宽度
 * 是满列宽的，所以高度 = 列宽 / 宽高比。图片加载完之后再按真实像素校正
 * 一次（EXIF 旋转过的图，其真实比例和库里记的不一样）。
 */
(function (global) {
    'use strict';

    /* 卡片之间的垂直间距（像素）。它被算进行跨度里，所以间距是精确的。 */
    var GAP = 12;

    /* 兜底列宽（CSS 变量读不到时用）。 */
    var DEFAULT_MIN_COL = 216;
    var DEFAULT_MAX_COL = 5;
    var DEFAULT_COL_GAP = 12;

    /* ── 小工具 ────────────────────────────────────────────────────── */

    function px(value, fallback) {
        var n = parseFloat(value);
        return isFinite(n) && n > 0 ? n : fallback;
    }

    function gridStyle(grid) {
        return global.getComputedStyle(grid);
    }

    /** 网格的内容宽度（去掉左右内边距）。 */
    function contentWidth(grid) {
        var style = gridStyle(grid);
        var width = grid.clientWidth
            - px(style.paddingLeft, 0)
            - px(style.paddingRight, 0);
        return width > 0 ? width : 0;
    }

    /** 列数：能放下多少个「最小列宽 + 间距」，但不超过上限。 */
    function columnCount(grid, width) {
        var style = gridStyle(grid);
        var minCol = px(style.getPropertyValue('--masonry-min-col'), DEFAULT_MIN_COL);
        var maxCol = px(style.getPropertyValue('--masonry-max-cols'), DEFAULT_MAX_COL);
        var gap = px(style.getPropertyValue('--masonry-col-gap'), DEFAULT_COL_GAP);
        if (width <= 0) return 1;
        var count = Math.floor((width + gap) / (minCol + gap));
        count = Math.max(1, Math.min(count, Math.floor(maxCol) || 1));
        return count;
    }

    /** 列间距（列宽计算要用它）。 */
    function columnGap(grid) {
        var style = gridStyle(grid);
        return px(style.getPropertyValue('--masonry-col-gap'),
                  px(style.columnGap, DEFAULT_COL_GAP));
    }

    /**
     * 卡片的高度（含边框）。
     *
     * 优先用卡片上的 ``data-masonry-ratio``（宽高比 = 宽 / 高）。图片
     * 已经加载完的话，用它的真实像素再算一次 —— EXIF 旋转过的图，浏览
     * 器显示的方向和库里记的宽高是反的。
     *
     * ``colWidth`` 是列宽（边框盒）。图片是 ``width: 100%``，也就是说它
     * 填的是卡片的内容盒 —— 所以宽高比要作用在内容宽上，再把上下边框
     * 加回去。用列宽直接除，宽高比就会差出一个边框的比例。
     *
     * 这里的 computed style **只读一次**。
     *
     * 为什么要小心：``getComputedStyle`` 是一次**强制同步布局**。旧代码
     * 在这里调一次、在 ``borderHeight`` 里又调一次 —— 于是每张卡片要读
     * 两次布局，一页 60 张就是 120 次强制重排。样式从这一次读取里传
     * 下去，所以每张卡片只读一次。
     */
    function cardHeight(item, colWidth) {
        var style = global.getComputedStyle(item);

        var ratio = parseFloat(item.getAttribute('data-masonry-ratio'));
        if (!isFinite(ratio) || ratio <= 0) {
            /* The generation progress card carries its ratio in a custom
               property (``--cgc-ratio``) instead of a data attribute. */
            ratio = parseFloat(style.getPropertyValue('--cgc-ratio'));
        }
        if (isFinite(ratio) && ratio > 0) {
            /* The progress card keeps its own ``aspect-ratio`` (OpenTu
               parity) and that ratio describes the WHOLE card — border box
               included. So its height is exactly the ratio's height. */
            if (item.classList.contains('cgc')) {
                return colWidth / ratio;
            }
            /* Every other card is a picture with a one-pixel frame: the
               picture fills the content box, so the card is the content
               width divided by the ratio, plus the frame. */
            var content = colWidth
                - px(style.borderLeftWidth, 0)
                - px(style.borderRightWidth, 0);
            return content / ratio + borderHeight(item);
        }

        var img = item.querySelector('img');
        if (img && img.complete && img.naturalWidth > 0) {
            var content2 = colWidth
                - px(style.borderLeftWidth, 0)
                - px(style.borderRightWidth, 0);
            return content2 * (img.naturalHeight / img.naturalWidth)
                + borderHeight(item);
        }

        /* 什么都不知道 —— 当成正方形。 */
        return colWidth + borderHeight(item);
    }

    /** 卡片上下两边的边框 —— 它们算在盒子的高度里，但不占图片的位置。 */
    function borderHeight(item) {
        var style = global.getComputedStyle(item);
        return px(style.borderTopWidth, 0) + px(style.borderBottomWidth, 0);
    }

    /* ── 布局 ──────────────────────────────────────────────────────── */

    /**
     * 重新排一次网格。
     *
     * 每张卡片被放进当前最矮的那一列，于是前 N 张横着排成第一行。
     */
    function layout(grid) {
        if (!grid || !grid.isConnected) return;
        if (grid.classList.contains('hidden')) return;

        var cards = [];
        var helpers = [];
        for (var i = 0; i < grid.children.length; i++) {
            var node = grid.children[i];
            if (node.nodeType !== 1) continue;
            /* 哨兵之类的辅助节点不占格子 —— 它们被放到所有卡片之后。 */
            if (node.hasAttribute('data-masonry-ignore')) {
                helpers.push(node);
                continue;
            }
            /* 空状态占满整行。 */
            if (node.classList.contains('empty')) {
                helpers.push(node);
                continue;
            }
            cards.push(node);
        }

        var width = contentWidth(grid);
        if (width <= 0) return;

        var cols = columnCount(grid, width);
        var gap = columnGap(grid);
        var computed = (width - gap * (cols - 1)) / cols;
        if (computed <= 0) return;

        grid.style.setProperty('--masonry-cols', String(cols));

        /* The measured width of a card IS the width of a column — and it
           is the width the pictures are actually rendered at. The computed
           width can be off by a fraction of a pixel (and it is off
           entirely when the grid was laid out at a different width), so
           the card that is already on the screen is the better source.
           With no cards on the screen there is nothing to measure, so the
           computed width is used until the first card is there. */
        var colWidth = columnWidthOf(grid) || computed;

        /* 每一列的下一个可用行（行的单位是 1px）。 */
        var cursors = [];
        for (var c = 0; c < cols; c++) cursors.push(0);

        var maxRow = 0;

        /* 先把**所有**卡片的高度算出来，再统一写样式。
         *
         * 旧代码是「读一次样式 → 写一次样式 → 读下一次卡片」交替进行。
         * 每写一次 ``style.gridRowStart`` 都会让浏览器的布局失效，
         * 于是下一次 ``getComputedStyle`` 又得把布局重算一遍 ——
         * 60 张卡片就是 60 次「写 → 强制重排 → 读」的循环。
         *
         * 现在分成两段：先读完（每张卡片一次 ``getComputedStyle``），
         * 再统一写。浏览器只在最后重排一次。
         */
        var boxes = new Array(cards.length);
        for (var k = 0; k < cards.length; k++) {
            /* ``box-sizing: border-box`` — the height of the card INCLUDES
               its borders. */
            boxes[k] = cardHeight(cards[k], colWidth);
        }

        for (var k2 = 0; k2 < cards.length; k2++) {
            var card = cards[k2];
            var box = boxes[k2];

            /* 最短列优先 —— 这一步就是「横着排」的关键。 */
            var column = 0;
            for (var c2 = 1; c2 < cols; c2++) {
                if (cursors[c2] < cursors[column]) column = c2;
            }

            /* 行跨度 = 卡片高度 + 间距。行高是 1px，所以跨度就是像素数
               向上取整 —— 间距因此是精确的（最多多出 1px）。 */
            var span = Math.max(1, Math.ceil(box + GAP));
            var row = cursors[column];

            card.style.gridColumn = String(column + 1);
            card.style.gridRowStart = String(row + 1);
            card.style.gridRowEnd = String(row + span + 1);

            /* The generation progress card keeps its own ``aspect-ratio``
               (OpenTu parity) — the script must not take the height away
               from it. Every other card gets its height from the script,
               so the picture is neither stretched nor cropped. */
            if (!card.classList.contains('cgc')) {
                card.style.height = box + 'px';
            }

            cursors[column] = row + span;
            if (cursors[column] > maxRow) maxRow = cursors[column];
        }

        /* 辅助节点（哨兵、空状态）排在所有卡片之后，横跨整行。 */
        for (var h = 0; h < helpers.length; h++) {
            var helper = helpers[h];
            helper.style.gridColumn = '1 / -1';
            helper.style.gridRowStart = String(maxRow + 1);
            helper.style.gridRowEnd = 'auto';
        }
    }

    /* ── 调度 ──────────────────────────────────────────────────────── */

    /* The grids that are waiting for a re-layout.
       A ``Set`` — not a ``WeakMap``. ``WeakMap`` has no ``forEach``
       method, so iterating one throws a ``TypeError`` and the re-layout
       never happens; the grid then keeps the layout of its last render
       and every card that is added afterwards sits wherever the browser
       dropped it. */
    var pending = new Set();
    var frame = 0;
    var timer = 0;

    /**
     * 把重排推到下一帧，同一帧内多次调用只跑一次。
     *
     * ``requestAnimationFrame`` 只能在页面可见时执行 —— a tab in the
     * background never gets its frames, so the callback would never run
     * and the flag would stay set, which silently disabled every
     * re-layout from that moment on. A timer runs in the background as
     * well, so the two race and whichever fires first does the work.
     */
    function schedule(grid) {
        if (!grid) return;
        pending.add(grid);
        /* Both handles are already armed — the re-layout is on its way. */
        if (frame || timer) return;

        function run() {
            if (!frame && !timer) return;
            frame = 0;
            timer = 0;
            if (global.clearTimeout) global.clearTimeout(runTimer);

            /* Collect first, clean up afterwards — the set is emptied
               before the layouts run, so a layout that schedules another
               one does not cancel the work that is already under way. */
            var grids = [];
            pending.forEach(function (node) {
                grids.push(node);
            });
            pending.clear();
            for (var i = 0; i < grids.length; i++) {
                layout(grids[i]);
            }
        }

        var runTimer = 0;
        frame = global.requestAnimationFrame(run);
        runTimer = global.setTimeout(run, 60);
        timer = runTimer;
    }

    /* ── 观察 ──────────────────────────────────────────────────────── */

    /**
     * 网格的宽度。
     *
     * ``ResizeObserver`` 看着网格自己的内容盒，但网格的宽度是由外层的
     * flex 布局决定的，Chrome 不一定会在它变化时通知我们（实测：窗口
     * 缩放后网格宽度变了，观察器却一次都没有回调）。
     *
     * 所以宽度是**量出来的**：卡片有多宽，列就有多宽。观察卡片比观察
     * 网格可靠得多 —— 卡片是网格的直接产物，它一变，列宽就一定变了。
     */
    function columnWidthOf(grid) {
        var cards = grid.querySelectorAll('.card, .cgc');
        for (var i = 0; i < cards.length; i++) {
            var w = cards[i].getBoundingClientRect().width;
            if (w > 0) return w;
        }
        return 0;
    }

    /**
     * 接管一个网格：尺寸变了、图片加载完了、节点增删了，都会自动重排。
     */
    function attach(grid) {
        if (!grid || grid.__magpieMasonry) return;
        grid.__magpieMasonry = true;

        /* The width of a card IS the width of a column — so a change of
           the card's width is a change of the layout. A ResizeObserver
           on the cards themselves is reliable where one on the grid is
           not. */
        if (global.ResizeObserver) {
            var ro = new global.ResizeObserver(function (entries) {
                for (var i = 0; i < entries.length; i++) {
                    var target = entries[i].target;
                    if (target.__magpieMasonryWidth === entries[i].contentRect.width) {
                        continue;
                    }
                    target.__magpieMasonryWidth = entries[i].contentRect.width;
                    schedule(grid);
                }
            });
            grid.__magpieMasonryResize = ro;
            grid.__magpieMasonryObserver = ro;
            // The set of the cards the observer is watching — the
            // removal of a card has to be undone explicitly.
            grid.__magpieMasonryObservedCards = new Set();
        }

        if (global.MutationObserver) {
            var mo = new global.MutationObserver(function (records) {
                /* A generation card repaints its percentage every second.
                   That text change does not alter the layout — the card
                   keeps its own ``aspect-ratio`` and its own height — so
                   it must not trigger a gallery re-layout. Only the
                   addition or the removal of a card does.

                   Without this filter every running task made the whole
                   gallery re-layout once a second, and that layout calls
                   ``getComputedStyle`` on every card (a forced synchronous
                   layout of the entire grid). */
                var structural = false;
                for (var r = 0; r < records.length; r++) {
                    var target = records[r].target;
                    /* A text mutation reports the text node itself — it
                       has no ``closest``, so the element is taken from
                       its parent. */
                    var element = (target && target.nodeType === 3)
                        ? target.parentElement
                        : target;
                    if (element && element.closest && element.closest('.cgc')) {
                        continue;
                    }
                    structural = true;
                    break;
                }
                if (!structural) return;

                /* A new card has to be watched too, and the new card may
                   come with a different column width. */
                observeCards(grid);
                schedule(grid);
            });
            mo.observe(grid, {
                childList: true,
                subtree: true,
                characterData: true,
            });
            grid.__magpieMasonryMutation = mo;
        }

        /* 图片加载完之后按真实像素再算一次高度。 */
        grid.addEventListener('load', function (event) {
            if (event.target && event.target.tagName === 'IMG') schedule(grid);
        }, true);

        observeCards(grid);
        layout(grid);
    }

    /** 让观察器盯着网格里的每一张卡片。 */
    function observeCards(grid) {
        var ro = grid.__magpieMasonryObserver;
        if (!ro) return;
        var cards = grid.querySelectorAll('.card, .cgc');
        for (var i = 0; i < cards.length; i++) {
            var card = cards[i];
            if (card.__magpieMasonryObserved) continue;
            card.__magpieMasonryObserved = true;
            card.__magpieMasonryWidth = contentWidthOf(card);
            ro.observe(card);
            if (grid.__magpieMasonryObservedCards) {
                grid.__magpieMasonryObservedCards.add(card);
            }
        }
        /* A card that was removed from the grid has to be unobserved —
           a ``ResizeObserver`` keeps a strong reference to its targets, so
           a card that is no longer in the document would still be held
           (and still trigger a layout) forever. */
        var tracked = grid.__magpieMasonryObservedCards;
        if (!tracked) return;
        tracked.forEach(function (card) {
            if (!card.isConnected || !grid.contains(card)) {
                ro.unobserve(card);
                tracked.delete(card);
                card.__magpieMasonryObserved = false;
            }
        });
    }

    /** 卡片的内容盒宽度 —— 和 ``ResizeObserver`` 报告的是同一个盒子。 */
    function contentWidthOf(card) {
        var style = global.getComputedStyle(card);
        if (!style) return 0;
        var box = card.getBoundingClientRect();
        return box.width
            - parseFloat(style.paddingLeft || 0)
            - parseFloat(style.paddingRight || 0)
            - parseFloat(style.borderLeftWidth || 0)
            - parseFloat(style.borderRightWidth || 0);
    }

    global.MagpieMasonry = {
        layout: layout,
        schedule: schedule,
        attach: attach,
        GAP: GAP
    };
})(window);
