/*!
 * 全站统一的「滚动时才出现」悬浮滚动条。
 *
 * 所有原生滚动条默认隐藏（见 gallery.css 顶部）。这根 fixed 悬浮细条
 * 会自动跟随当前正在滚动的容器：主图库、批量画布、工作区面板、队列、
 * 设置窗口、技能窗口、对话抽屉、灯箱详情……同一时刻只显示一根。
 * 滚动时淡入、停下 1 秒淡出，可拖动滑块或点轨道跳转；不占布局宽度。
 *
 * 附带「回到顶部」胶囊（仅主图库/批量画布），滚过一段距离才出现。
 */
(function (global) {
    'use strict';

    var doc = global.document;

    var FADE_DELAY = 1000;
    var TOP_BUTTON_THRESHOLD = 400;
    var MIN_THUMB = 28;
    var TRACK_GAP = 8;
    var BOTTOM_RESERVE = 20;
    var TRACK_WIDTH = 10;
    var BUTTON_HEIGHT = 30;
    var BUTTON_GAP = 10;

    /* 候选滚动容器：按优先级从主内容到各浮层/抽屉。
       只有可见、且确实能滚的容器才参与；多个容器同时出现时，
       以最后一次触发 scroll 的容器为准。 */
    var SCROLL_SELECTORS = [
        '#batchCanvas',
        '#appMain',
        '.ws-body',
        '.tq-vlist',
        '.tag-overflow-list',
        '.tq-item__error-details',
        '.tq-list',
        '.side-panel',
        '.chat-panel [class*="scroll"]',
        '.chat-panel [class*="messages"]',
        '.chat-panel .pm-list',
        '.chat-panel',
        '#lightbox .lb-info-body',
        '#lightbox .lb-rail-list',
        '#lightbox .lb-dock-panel',
        '.lb-info-popover',
        '.sd-content-panel',
        '.sd-sidebar-list',
        '.sd-provider-groups',
        '.sk-root [class*="scroll"]',
        '.sk-root [class*="body"]',
        '.sk-root [class*="list"]',
        '.sk-root',
        '.mdd-dialog',
        '.mgb-picker__grid',
        '.sd-setup-dialog',
        '.pm-list',
        '.ai-input-bar__input',
        '.prompt-list-panel__list',
        '.prompt-hover-card__text',
        '.tq-item__layers'
    ];

    var track = null;
    var thumb = null;
    var topButton = null;
    var hideTimer = null;
    var dragging = false;
    var dragOffset = 0;
    var frame = 0;
    var activeEl = null;
    var bound = [];

    function isVisible(el) {
        if (!el) return false;
        if (el.offsetParent !== null) return true;
        return el.getClientRects().length > 0;
    }

    function clamp(value, low, high) {
        if (value < low) return low;
        if (value > high) return high;
        return value;
    }

    function scrollable(el) {
        if (!isVisible(el)) return false;
        var style = global.getComputedStyle(el);
        var oy = style.overflowY;
        var ox = style.overflowX;
        if (oy !== 'auto' && oy !== 'scroll' && ox !== 'auto' && ox !== 'scroll') return false;
        return (el.scrollHeight - el.clientHeight) > 1 || (el.scrollWidth - el.clientWidth) > 1;
    }

    function candidates() {
        var list = [];
        for (var i = 0; i < SCROLL_SELECTORS.length; i++) {
            var nodes = doc.querySelectorAll(SCROLL_SELECTORS[i]);
            for (var j = 0; j < nodes.length; j++) {
                if (scrollable(nodes[j]) && list.indexOf(nodes[j]) === -1) list.push(nodes[j]);
            }
        }
        return list;
    }

    function activeContainer() {
        if (dragging && draggingEl) return draggingEl;
        if (activeEl && scrollable(activeEl)) return activeEl;
        var list = candidates();
        /* 主内容容器优先于浮层：页面刚打开、还没滚动时就贴着画布右缘。 */
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === 'batchCanvas' || list[i].id === 'appMain') return list[i];
        }
        return list[0] || doc.getElementById('appMain');
    }

    function isHorizontal(el) {
        var style = global.getComputedStyle(el);
        return (style.overflowY !== 'auto' && style.overflowY !== 'scroll') &&
               (style.overflowX === 'auto' || style.overflowX === 'scroll');
    }

    function metrics() {
        var el = activeContainer();
        if (!el) return null;
        var horizontal = isHorizontal(el);
        var max = horizontal
            ? Math.max(0, el.scrollWidth - el.clientWidth)
            : Math.max(0, el.scrollHeight - el.clientHeight);
        return {
            el: el,
            horizontal: horizontal,
            scrollTop: horizontal ? el.scrollLeft : el.scrollTop,
            max: max,
            clientSize: horizontal ? el.clientWidth : el.clientHeight,
            scrollSize: horizontal ? el.scrollWidth : el.scrollHeight
        };
    }

    function contentRight() {
        var main = doc.getElementById('appMain');
        if (!main) return global.innerWidth;
        var rect = main.getBoundingClientRect();
        var style = global.getComputedStyle(main);
        var padRight = parseFloat(style.paddingRight) || 0;
        return rect.right - padRight;
    }

    /* 浮动条贴着当前滚动容器自身的右缘；对主内容区则贴着内容右缘，
       让开右侧的助手面板。 */
    function trackGeometry(m) {
        var el = m.el;
        var rect = el.getBoundingClientRect();
        if (!rect.height || !rect.width) return null;

        var right = (el.id === 'appMain' || el.id === 'batchCanvas')
            ? contentRight() : rect.right;
        var top = rect.top + TRACK_GAP;
        var header = el.querySelector && el.querySelector('.header');
        if (header && isVisible(header)) {
            top = Math.max(top, header.getBoundingClientRect().bottom + TRACK_GAP);
        }
        var bottom = Math.min(global.innerHeight - BOTTOM_RESERVE, rect.bottom - TRACK_GAP);
        var height = bottom - top;
        if (height < 40) return null;

        return {
            left: Math.max(0, right - TRACK_WIDTH - 4),
            top: top,
            height: height
        };
    }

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
        var right = contentRight();
        return {
            right: right - 8,
            top: global.innerHeight - BOTTOM_RESERVE - 90,
            anchored: false
        };
    }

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

    function update() {
        if (!track || !thumb) return;
        var m = metrics();
        if (!m) {
            hideTrack();
            if (topButton) topButton.classList.remove('is-visible');
            return;
        }
        var geo = trackGeometry(m);
        if (!geo) {
            hideTrack();
            if (topButton) topButton.classList.remove('is-visible');
            return;
        }

        var panel = doc.getElementById('folder-panel');
        var panelOpen = !!(panel && panel.classList.contains('open'));
        track.style.display = panelOpen ? 'none' : '';
        if (topButton) topButton.style.display = panelOpen ? 'none' : '';

        track.style.left = geo.left + 'px';
        track.style.top = geo.top + 'px';
        track.style.height = geo.height + 'px';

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
            hideTrack();
            if (topButton) topButton.classList.remove('is-visible');
            return;
        }

        var thumbHeight = clamp(geo.height * (m.clientSize / m.scrollSize), MIN_THUMB, geo.height);
        var travel = geo.height - thumbHeight;
        var thumbTop = travel * (m.scrollTop / m.max);
        thumb.style.height = thumbHeight + 'px';
        thumb.style.top = thumbTop + 'px';

        var mainArea = m.el.id === 'appMain' || m.el.id === 'batchCanvas';
        if (topButton && !lightboxOpen && mainArea) {
            var btn = buttonGeometry();
            topButton.style.right = Math.max(0, global.innerWidth - btn.right) + 'px';
            topButton.style.top = Math.max(0, btn.top) + 'px';
            if (m.scrollTop > TOP_BUTTON_THRESHOLD) {
                topButton.classList.add('is-visible');
            } else {
                topButton.classList.remove('is-visible');
            }
        } else if (topButton) {
            topButton.classList.remove('is-visible');
        }
    }

    function scheduleUpdate() {
        if (frame) return;
        frame = global.setTimeout(function () {
            frame = 0;
            update();
        }, 16);
    }

    function scrollToTop(el) {
        if (!el) return;
        if (typeof el.scrollTo === 'function') {
            try {
                el.scrollTo({ top: 0, left: 0, behavior: 'smooth' });
                return;
            } catch (err) { /* 兜底 */ }
        }
        el.scrollTop = 0;
    }

    var dragStartScroll = 0;
    var draggingEl = null;

    function onPointerDown(e) {
        if (e.button !== 0 && e.pointerType === 'mouse') return;
        activeEl = null;
        var m = metrics();
        if (!m || m.max <= 0) return;
        var geo = trackGeometry(m);
        if (!geo) return;

        if (e.target === thumb) {
            dragging = true;
            draggingEl = m.el;
            var thumbRect = thumb.getBoundingClientRect();
            dragOffset = e.clientY - thumbRect.top;
            dragStartScroll = m.scrollTop;
            try { track.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
            track.classList.add('is-dragging');
            showTrack();
        } else {
            var ratio = clamp((e.clientY - geo.top) / geo.height, 0, 1);
            if (m.horizontal) m.el.scrollLeft = ratio * m.max;
            else m.el.scrollTop = ratio * m.max;
            showTrack();
        }
        e.preventDefault();
    }

    function onPointerMove(e) {
        if (!dragging) return;
        var m = metrics();
        if (!m || m.max <= 0) return;
        var geo = trackGeometry(m);
        if (!geo) return;
        var thumbRect = thumb.getBoundingClientRect();
        var travel = Math.max(1, geo.height - thumbRect.height);
        var top = clamp(e.clientY - geo.top - dragOffset, 0, travel);
        if (m.horizontal) m.el.scrollLeft = (top / travel) * m.max;
        else m.el.scrollTop = (top / travel) * m.max;
        showTrack();
    }

    function onPointerUp() {
        if (!dragging) return;
        dragging = false;
        draggingEl = null;
        activeEl = null;
        track.classList.remove('is-dragging');
        scheduleHide();
        scheduleUpdate();
    }

    function onKeyDown(e) {
        if (e.key !== 'Home') return;
        var t = e.target;
        if (t) {
            var tag = t.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
            if (t.isContentEditable) return;
        }
        var lb = doc.getElementById('lightbox');
        if (lb && lb.classList.contains('open')) return;
        var el = activeContainer();
        if (!el || el.scrollTop <= 0) return;
        e.preventDefault();
        scrollToTop(el);
    }

    function onScroll(e) {
        if (e.target === activeEl) {
            if (!dragging) showTrack();
            scheduleHide();
            scheduleUpdate();
        } else if (!dragging && scrollable(e.target)) {
            activeEl = e.target;
            showTrack();
            scheduleHide();
            scheduleUpdate();
        }
    }

    /* 动态插入的面板（设置窗口、技能窗口、对话消息等）也要纳入监听。 */
    function bindContainer(el) {
        if (!el || bound.indexOf(el) !== -1) return;
        bound.push(el);
        el.addEventListener('scroll', onScroll, { passive: true });
    }

    function bindAll() {
        for (var i = 0; i < SCROLL_SELECTORS.length; i++) {
            var nodes = doc.querySelectorAll(SCROLL_SELECTORS[i]);
            for (var j = 0; j < nodes.length; j++) bindContainer(nodes[j]);
        }
    }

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

        bindAll();
        doc.addEventListener('keydown', onKeyDown);
        global.addEventListener('resize', scheduleUpdate);

        if (global.MutationObserver) {
            new global.MutationObserver(function () {
                bindAll();
                scheduleUpdate();
            }).observe(doc.body, {
                childList: true,
                subtree: true,
                attributes: true,
                attributeFilter: ['class', 'hidden']
            });
        }
        if (global.ResizeObserver) {
            var ro = new global.ResizeObserver(scheduleUpdate);
            ['#appMain', '#grid', '#folder-grid', '#aibBar', '#wsSidebar'].forEach(function (sel) {
                var el = doc.querySelector(sel);
                if (el) ro.observe(el);
            });
        }
    }

    function init() {
        if (doc.getElementById('appMain') && !doc.querySelector('.gallery-scrollbar')) {
            build();
        }
        update();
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
