/*!
 * 图库的「位置感」和「回头路」。
 *
 * 之前图库把滚动条**故意藏掉**了（``.app-main::-webkit-scrollbar`` 的
 * 宽度是 0），于是图片一多就出现两个症状：
 *
 *   1. 往下滚的时候右边一点反馈都没有 —— 不知道自己在第几屏，也不知道
 *      还剩多少图没看完；
 *   2. 到了最底部（无限滚动，每页 60 张，图库里有几千张）没法马上回到
 *      最上面 —— 只能靠 PageUp 一路按回去。
 *
 * 这里补上两样东西：
 *
 *   * **一根悬浮的细滚动条** —— 滚动时淡入、停下 1 秒淡出，可以拖动，
 *     也可以点轨道跳转。它是 ``position: fixed`` 浮在内容**上方**的，
 *     所以完全不占布局宽度 —— 瀑布流（``masonry.js``）算出来的列宽
 *     一个像素都不会变。
 *
 *     为什么不用浏览器自带的滚动条？自带的那根要么常驻、要么直接不见，
 *     **没有淡出动画**，而且它是内容流的一部分 —— 想让它悬浮就得把它
 *     藏掉再自己画一根。所以原生那条继续藏着（``gallery.css`` 里
 *     ``scrollbar-width: none``），这里自己画一根。
 *
 *   * **一个「回到顶部」胶囊** —— 贴着底部输入框的**右上角外侧**、右对齐，
 *     滚过一段距离才出现，点一下平滑回到顶部。
 *
 * 外加 ``Home`` / ``Ctrl+Home`` 快捷键 —— 肌肉记忆里「回到顶部」就是
 * 这两个键，之前在图库里按了没反应。
 *
 * 这个脚本只读/写**滚动容器**的 ``scrollTop``，不碰网格结构，也不碰
 * ``masonry.js`` 的排版 —— 瀑布流的既有约定（DOM 顺序 === 视觉顺序）
 * 一个字节都不会变。
 */
(function (global) {
    'use strict';

    var doc = global.document;

    /* 停下来多久，条才开始淡出（毫秒）。 */
    var FADE_DELAY = 1000;
    /* 「回到顶部」按钮在滚过这么多像素以后才出现。 */
    var TOP_BUTTON_THRESHOLD = 400;
    /* 滑块的最小高度 —— 太短就抓不住了。 */
    var MIN_THUMB = 28;
    /* 轨道两端各留一点余量。 */
    var TRACK_GAP = 8;
    /* 轨道底端离视口底部的距离。 */
    var BOTTOM_RESERVE = 20;
    /* 轨道宽度（含命中区），滑块比它窄。 */
    var TRACK_WIDTH = 10;
    /* 回顶胶囊的高度 —— 位置是算出来的，所以这里必须跟 CSS 对上。 */
    var BUTTON_HEIGHT = 30;
    /* 胶囊和输入框之间的缝隙。 */
    var BUTTON_GAP = 10;

    var track = null;
    var thumb = null;
    var topButton = null;

    var hideTimer = null;
    var dragging = false;
    var dragOffset = 0;
    var frame = 0;

    /* ── 小工具 ────────────────────────────────────────────────────── */

    function isVisible(el) {
        if (!el) return false;
        if (el.offsetParent !== null) return true;
        /* 固定定位的元素 ``offsetParent`` 是 null，所以再问一次几何。 */
        return el.getClientRects().length > 0;
    }

    function clamp(value, low, high) {
        if (value < low) return low;
        if (value > high) return high;
        return value;
    }

    /**
     * 当前真正在滚的那个容器。
     *
     * 图库模式下是 ``.app-main``（它自己是 ``overflow-y: auto``）；
     * 批量画布模式下画布卡片自己滚（``.batch-canvas`` 有自己的
     * ``overflow-y: auto``），``.app-main`` 那时并不滚 —— 所以每次都得
     * 现问一遍，不能写死。
     */
    function activeContainer() {
        var batch = doc.getElementById('batchCanvas');
        if (isVisible(batch)) return batch;
        return doc.getElementById('appMain');
    }

    /* ── 几何 ──────────────────────────────────────────────────────── */

    /**
     * 滚动容器的度量。
     *
     * ``max`` 是能滚出去的最大距离（``scrollHeight - clientHeight``）。
     * 滑块的位置和大小都由它算出来。
     */
    function metrics() {
        var el = activeContainer();
        if (!el) return null;
        var scrollHeight = el.scrollHeight;
        var clientHeight = el.clientHeight;
        return {
            el: el,
            scrollTop: el.scrollTop,
            scrollHeight: scrollHeight,
            clientHeight: clientHeight,
            max: Math.max(0, scrollHeight - clientHeight)
        };
    }

    /**
     * 图库**内容区**的右缘（视口坐标）。
     *
     * 不是视口的右缘 —— 右侧的助手面板开着的时候，``.app-main`` 的右
     * 内边距会让出它那一栏，所以内容右缘自然就退到了助手面板左边，
     * 贴着它的条不会被压住。
     */
    function contentRight() {
        var main = doc.getElementById('appMain');
        if (!main) return global.innerWidth;
        var rect = main.getBoundingClientRect();
        var style = global.getComputedStyle(main);
        var padRight = parseFloat(style.paddingRight) || 0;
        return rect.right - padRight;
    }

    /**
     * 滚动条的轨道位置。
     *
     * 顶边贴着顶栏的下沿 —— 顶栏是 ``sticky`` 的，会一直占着那一条，
     * 条从它下面开始才不会被压住。
     */
    function trackGeometry() {
        var main = doc.getElementById('appMain');
        if (!main) return null;
        var rect = main.getBoundingClientRect();
        var right = contentRight();

        var header = main.querySelector('.header');
        var top = rect.top + TRACK_GAP;
        if (header) {
            top = header.getBoundingClientRect().bottom + TRACK_GAP;
        }
        var bottom = global.innerHeight - BOTTOM_RESERVE;
        var height = bottom - top;
        if (height < 60) return null;

        return {
            left: right - TRACK_WIDTH - 4,
            top: top,
            height: height
        };
    }

    /**
     * 回顶胶囊的位置。
     *
     * 它贴在**底部输入框的右上角外面**、右对齐 —— 也就是输入框所在
     * 那一块的右上角，紧挨着它上方一点点的位置。这样它离「我的图片在
     * 哪里」最近，却又不挡住输入框本身。
     *
     * 输入框的壳（``.ai-input-bar__container``）才是真正看得见的那块
     * 卡片；``.ai-input-bar`` 只是个居中的定位壳，宽 720px，比卡片宽，
     * 所以要量壳里的容器，不是外壳。
     *
     * 输入框被藏起来的时候（大图预览、批量画布模式），没有右上角可贴，
     * 于是退回到内容右缘靠下的位置。
     */
    function buttonGeometry() {
        var composer = doc.getElementById('aibBar');
        var container = composer ? composer.querySelector('.ai-input-bar__container') : null;
        if (container && isVisible(container)) {
            var r = container.getBoundingClientRect();
            return {
                right: r.right,
                top: r.top - BUTTON_HEIGHT - BUTTON_GAP,
                anchored: true
            };
        }
        /* 输入框不在 —— 贴着内容右缘，放低一点。 */
        var right = contentRight();
        return {
            right: right - 8,
            top: global.innerHeight - BOTTOM_RESERVE - 90,
            anchored: false
        };
    }

    /* ── 显隐 ──────────────────────────────────────────────────────── */

    function showTrack() {
        if (!track) return;
        track.classList.add('is-visible');
        if (hideTimer) {
            global.clearTimeout(hideTimer);
            hideTimer = null;
        }
    }

    function scheduleHide() {
        if (hideTimer) global.clearTimeout(hideTimer);
        hideTimer = global.setTimeout(function () {
            hideTimer = null;
            if (dragging) return;
            if (track) track.classList.remove('is-visible');
        }, FADE_DELAY);
    }

    function hideTrack() {
        if (hideTimer) {
            global.clearTimeout(hideTimer);
            hideTimer = null;
        }
        if (track) track.classList.remove('is-visible');
    }

    /* ── 更新 ──────────────────────────────────────────────────────── */

    function update() {
        if (!track || !thumb) return;
        var m = metrics();
        var geo = trackGeometry();
        if (!m || !geo) {
            hideTrack();
            if (topButton) topButton.classList.remove('is-visible');
            return;
        }

        /* 折叠抽屉（文件夹 / 标签管理器）开着的时候，它浮在页面右边
         * 380px 宽的地方，会把条盖住 —— 那时候干脆把条收起来。 */
        var panel = doc.getElementById('folder-panel');
        var panelOpen = !!(panel && panel.classList.contains('open'));
        track.style.display = panelOpen ? 'none' : '';
        if (topButton) topButton.style.display = panelOpen ? 'none' : '';

        track.style.left = geo.left + 'px';
        track.style.top = geo.top + 'px';
        track.style.height = geo.height + 'px';

        /* 全屏看图的时候，胶囊得让开 —— 预览是 z-index 200 的全屏层，
         * 而胶囊要压在输入框（z-index 400）**之上**，不然它会被输入框
         * 的卡片盖住。所以这里得自己躲开，不能只靠层级。 */
        var lb = doc.getElementById('lightbox');
        var lightboxOpen = !!(lb && lb.classList.contains('open'));
        if (topButton) {
            if (lightboxOpen) {
                topButton.classList.remove('is-visible');
                topButton.style.display = 'none';
            } else {
                topButton.style.display = panelOpen ? 'none' : '';
            }
        }

        if (m.max <= 0) {
            /* 没有可滚的内容 —— 没有条，也没有回顶按钮。 */
            hideTrack();
            if (topButton) topButton.classList.remove('is-visible');
            return;
        }

        var thumbHeight = clamp(geo.height * (m.clientHeight / m.scrollHeight), MIN_THUMB, geo.height);
        var travel = geo.height - thumbHeight;
        var thumbTop = travel * (m.scrollTop / m.max);
        thumb.style.height = thumbHeight + 'px';
        thumb.style.top = thumbTop + 'px';

        /* 回顶胶囊：滚过一段距离才出现，回到顶上就收起来。 */
        if (topButton && !lightboxOpen) {
            var btn = buttonGeometry();
            topButton.style.right = Math.max(0, global.innerWidth - btn.right) + 'px';
            topButton.style.top = Math.max(0, btn.top) + 'px';
            if (m.scrollTop > TOP_BUTTON_THRESHOLD) {
                topButton.classList.add('is-visible');
            } else {
                topButton.classList.remove('is-visible');
            }
        }
    }

    /**
     * 合并一次更新。
     *
     * 用的是 ``setTimeout`` 而不是 ``requestAnimationFrame`` —— 标签页在
     * 后台时，浏览器会把 ``rAF`` 掐到每秒一帧（甚至一帧都不给），于是
     * 「助手面板开了 / 抽屉关了」这种变化就迟迟不会反映到条上：条会
     * 卡在一个错的位置上，直到用户再滚一下才恢复。
     *
     * 定时器不受这个限制 —— 后台标签页的定时器最多被拖到 1 秒，但
     * **一定会**跑。而且这里更新的只是几个数字的位置，不碰布局，
     * 60fps 根本不是必需的。
     */
    function scheduleUpdate() {
        if (frame) return;
        frame = global.setTimeout(function () {
            frame = 0;
            update();
        }, 16);
    }

    /* ── 回到顶部 ──────────────────────────────────────────────────── */

    function scrollToTop(el) {
        if (!el) return;
        if (typeof el.scrollTo === 'function') {
            try {
                el.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
                return;
            } catch (err) {
                /* 老浏览器不认这个对象形式 —— 落到下面的兜底。 */
            }
        }
        el.scrollTop = 0;
    }

    /* ── 拖动 ──────────────────────────────────────────────────────── */

    function onPointerDown(e) {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        var m = metrics();
        if (!m || m.max <= 0) return;
        var geo = trackGeometry();
        if (!geo) return;

        if (e.target === thumb) {
            dragging = true;
            var thumbRect = thumb.getBoundingClientRect();
            /* 指针落在滑块的哪一格 —— 拖动时不能跳。 */
            dragOffset = e.clientY - thumbRect.top;
            try { track.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
            track.classList.add('is-dragging');
            showTrack();
        } else {
            /* 点轨道空白处 —— 直接跳到那个位置。 */
            var ratio = (e.clientY - geo.top) / geo.height;
            ratio = clamp(ratio, 0, 1);
            m.el.scrollTop = ratio * m.max;
            showTrack();
        }
        e.preventDefault();
    }

    function onPointerMove(e) {
        if (!dragging) return;
        var m = metrics();
        if (!m || m.max <= 0) return;
        var geo = trackGeometry();
        if (!geo) return;
        var travel = geo.height - thumb.offsetHeight;
        if (travel <= 0) return;
        var top = e.clientY - geo.top - dragOffset;
        top = clamp(top, 0, travel);
        m.el.scrollTop = (top / travel) * m.max;
        showTrack();
    }

    function onPointerUp(e) {
        if (!dragging) return;
        dragging = false;
        track.classList.remove('is-dragging');
        try { track.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
        scheduleHide();
    }

    /* ── 键盘 ──────────────────────────────────────────────────────── */

    function onKeyDown(e) {
        if (e.key !== 'Home') return;
        /* 焦点在输入框里时不能劫持 —— 否则在搜索框里按 Home 会把页面
         * 甩回顶上，光标也跟着跳走。 */
        var t = e.target;
        if (t) {
            var tag = t.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
            if (t.isContentEditable) return;
        }
        /* 全屏看图的时候不要动页面。 */
        var lb = doc.getElementById('lightbox');
        if (lb && lb.classList.contains('open')) return;
        var el = activeContainer();
        if (!el || el.scrollTop <= 0) return;
        e.preventDefault();
        scrollToTop(el);
    }

    /* ── 启动 ──────────────────────────────────────────────────────── */

    function build() {
        track = doc.createElement('div');
        track.className = 'gallery-scrollbar';
        track.setAttribute('aria-hidden', 'true');
        track.title = '滚动条（拖动可跳转）';
        thumb = doc.createElement('div');
        thumb.className = 'gallery-scrollbar__thumb';
        track.appendChild(thumb);

        topButton = doc.createElement('button');
        topButton.type = 'button';
        topButton.className = 'gallery-to-top';
        topButton.title = '回到顶部 (Home)';
        topButton.setAttribute('aria-label', '回到顶部');
        topButton.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" '
            + 'stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">'
            + '<path d="M12 19V5"/><path d="m5 12 7-7 7 7"/></svg>'
            + '<span>回到顶部</span>';
        topButton.addEventListener('click', function () {
            scrollToTop(activeContainer());
            hideTrack();
        });

        doc.body.appendChild(track);
        doc.body.appendChild(topButton);

        track.addEventListener('pointerdown', onPointerDown);
        global.addEventListener('pointermove', onPointerMove);
        global.addEventListener('pointerup', onPointerUp);
        global.addEventListener('pointercancel', onPointerUp);

        /* 滚动 —— 两个容器都挂着，靠 ``activeContainer()`` 过滤。
         * 批量画布和图库会来回切，挂一个就得重挂另一个。 */
        var main = doc.getElementById('appMain');
        if (main) main.addEventListener('scroll', onScroll, { passive: true });
        var batch = doc.getElementById('batchCanvas');
        if (batch) batch.addEventListener('scroll', onScroll, { passive: true });

        doc.addEventListener('keydown', onKeyDown);
        global.addEventListener('resize', scheduleUpdate);

        /* 助手面板开/关、工作区收起/展开 —— 都会改 ``.app-main`` 的
         * 内边距，也就是内容右缘，所以要重新算条的位置。 */
        if (global.MutationObserver) {
            new global.MutationObserver(scheduleUpdate).observe(doc.body, {
                attributes: true,
                attributeFilter: ['class']
            });
            /* 折叠抽屉（文件夹 / 标签管理器）自己也会开/关，而它是
             * ``body`` 的**子节点** —— 只盯着 ``body`` 自己的 class 是
             * 看不见它开合的，所以这个也得单独盯一份。 */
            var panel = doc.getElementById('folder-panel');
            if (panel) {
                new global.MutationObserver(scheduleUpdate).observe(panel, {
                    attributes: true,
                    attributeFilter: ['class']
                });
            }
            /* 全屏看图（灯箱）开着的时候，胶囊得让开 —— 它是
             * ``#lightbox`` 的 class 变化，同样要盯着。 */
            var lightbox = doc.getElementById('lightbox');
            if (lightbox) {
                new global.MutationObserver(scheduleUpdate).observe(lightbox, {
                    attributes: true,
                    attributeFilter: ['class']
                });
            }
        }
        if (global.ResizeObserver) {
            var ro = new global.ResizeObserver(scheduleUpdate);
            if (main) ro.observe(main);
            var header = main && main.querySelector('.header');
            if (header) ro.observe(header);
            /* 底部输入框会随输入内容变高（展开的文本框），它的右上角
             * 跟着动 —— 胶囊得跟着动。 */
            var composer = doc.getElementById('aibBar');
            if (composer) ro.observe(composer);
            /* 无限滚动会一直往网格里加卡片 —— 网格长高了，条的滑块
             * 长度也就跟着变。 */
            var grid = doc.getElementById('grid');
            if (grid) ro.observe(grid);
            var folderGrid = doc.getElementById('folder-grid');
            if (folderGrid) ro.observe(folderGrid);

            /* 输入框的壳（``.ai-input-bar__container``）每次渲染都会被
             * **整个重建**（``ai-input-bar.js`` 把它从模板里重新造一遍）。
             * 所以盯住一个固定的节点是没用的 —— 那个节点很快就从文档里
             * 掉下来了，胶囊的位置也就跟着僵在那儿。
             *
             * 所以这里盯的是**外壳** ``#aibBar``：它在文档里是稳的，而
             * 壳每次重建都会让外壳的尺寸变一下 —— 外壳的尺寸跟着壳走，
             * 于是这个观察者照样能察觉「输入框变高了」。
             *
             * 胶囊自己的位置由 ``buttonGeometry()`` 现算（它每次都重新
             * 问一次 ``.ai-input-bar__container`` 的位置），所以壳换了
             * 也不怕。 */
        }
    }

    function onScroll(e) {
        /* 只有当前真正在滚的那个容器的滚动才算数。 */
        if (e.target !== activeContainer()) return;
        showTrack();
        scheduleHide();
        scheduleUpdate();
    }

    function init() {
        if (doc.getElementById('appMain') && !doc.querySelector('.gallery-scrollbar')) {
            build();
        }
        update();
        /* 瀑布流排版是异步的（图片加载完才校正高度），所以过一会儿
         * 再算一次，滑块长度才准。 */
        global.setTimeout(update, 300);
        global.setTimeout(update, 1200);
    }

    if (doc.readyState === 'loading') {
        doc.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    global.MagpieGalleryScroll = {
        scrollToTop: function () { scrollToTop(activeContainer()); },
        update: update
    };
})(window);
