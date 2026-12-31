const API = '';
const MAGPIE_SIGNATURE = '<(•  )@HarrisonCUI-2026';

/* ── The composer and the picture preview ─────────────────────────────
   The AI input bar is a fixed element at the bottom of the page, so it
   would float *on top* of the fullscreen picture preview. While the
   preview is open the bar is hidden, so the picture can be looked at
   without the composer in the way.

   The bar is only hidden — never rebuilt and never moved — so the
   composer keeps its state (the prompt, the attached references) and
   reappears exactly as the user left it when the preview closes.

   底部输入栏有两个「藏起来」的理由：
     1. 大图预览打开时（预览是全屏的，输入栏会浮在上面）；
     2. **批量画布模式下** —— 画布自己管输入（提示词由图库助手写），
        底下这条输入栏跟画布抢地方，而且跟画布的「生成参数」条
        长得几乎一样，看着像两个东西叠在一起。

   两条理由是**独立**的：预览在画布模式里打开时，关掉预览不能把
   输入栏放出来 —— 所以可见性由一个函数统一算，而不是谁想显示
   就直接删 class。 */

/* ── One preview/composer state machine ────────────────────────────────
   The lightbox, the shared `#aibBar` and the dark preview theme used to
   be driven by three independent booleans. That let the read of one flag
   disagree with the DOM (most visibly, the bar kept a dark skin after the
   preview was closed, or turned dark only after the details arrived).
   Keep the source of truth here and derive both the DOM classes and the
   `body.lightbox-open` theme from it. Every lifecycle transition goes
   through `setPreviewUiState()`; nothing else writes these classes. */
const previewUi = {open: false, edit: false, theme: false};

function applyPreviewTheme() {
    document.body.classList.toggle('lightbox-open', previewUi.theme);
    // Floating layers are portalled to <body> and their colour was chosen
    // when they were created. Re-sync them on every theme flip so a menu
    // opened just before/after the preview cannot keep the wrong skin.
    if (window.MagpieInputBar && typeof window.MagpieInputBar.syncPromptHoverTheme === 'function') {
        try { window.MagpieInputBar.syncPromptHoverTheme(); } catch (_e) { /* noop */ }
    }
    if (window.MagpieGenerationPicker && typeof window.MagpieGenerationPicker.syncTheme === 'function') {
        try { window.MagpieGenerationPicker.syncTheme(); } catch (_e) { /* noop */ }
    }
}

/**
 * Set one or more parts of the preview state, then reconcile the DOM once.
 * `theme` defaults to `open` so every preview entry is dark from the first
 * frame; closing restores the light theme only after all preview UI has
 * been torn down by the caller.
 */
function setPreviewUiState(patch) {
    if (!patch) return;
    if ('open' in patch) previewUi.open = !!patch.open;
    if ('edit' in patch) previewUi.edit = !!patch.edit;
    if ('theme' in patch) previewUi.theme = !!patch.theme;
    else if ('open' in patch) previewUi.theme = previewUi.open;
    applyPreviewTheme();
    const bar = document.getElementById('aibBar');
    if (bar) bar.classList.toggle('ai-input-bar--edit', previewUi.open && previewUi.edit);
    applyComposerVisibility();
}

let composerHiddenByPreview = false;
let composerHiddenByBatch = false;
/* The lightbox's 「编辑」 turns the same composer into the edit prompt:
   this override is owned by previewUi.edit and only read here. */

/**
 * 按当前状态重新计算输入栏的可见性。
 *
 * 只有「预览打开」和「批量画布模式」都不成立时，输入栏才可见。
 *
 * 编辑是例外：灯箱里的「编辑」/ 智能识别把同一条输入栏变成编辑提示词
 * 框，这时无论预览还是批量画布模式都不该压住它。批量画布里的预览和
 * 图库里的预览共用同一个灯箱，这条豁免必须对两边一致。
 */
function applyComposerVisibility() {
    const bar = document.getElementById('aibBar');
    if (!bar) return;
    const hidden = !previewUi.edit
        && (composerHiddenByBatch || composerHiddenByPreview);
    bar.classList.toggle('ai-input-bar--hidden', hidden);
    // The composer must not keep the keyboard focus while it is gone,
    // otherwise the user would type into an invisible prompt.
    if (hidden && bar.contains(document.activeElement)) {
        document.activeElement.blur();
    }
}

function hideComposerForPreview() {
    recordGalleryComposerWidth();
    composerHiddenByPreview = true;
    setPreviewUiState({open: true, edit: false, theme: true});
}

function showComposerAfterPreview() {
    composerHiddenByPreview = false;
    /* Leaving the preview ends any preview-edit session: the next send
       from this composer is a gallery task again. */
    if (window.MagpieInputBar && typeof window.MagpieInputBar.clearPreviewEditSource === 'function') {
        window.MagpieInputBar.clearPreviewEditSource();
    }
    const lb = document.getElementById('lightbox');
    if (lb) lb.classList.remove('lb-edit-composer', 'lb-blur-dock-mode');
    clearEditComposerLayout();
    setPreviewUiState({open: false, edit: false, theme: false});
}

/* 切换编辑模式之前量下的两个盒子（图片 / 「编辑」胶囊）。
   进入和退出编辑时，图片的位移都要从这个盒子上开始做起 —— 而一旦
   底部工具条被隐藏或放回，布局就已经变了，所以必须在改布局之前量。 */
let editTransitionRects = null;

/** 切换编辑模式之前调用：记下图片和「编辑」按钮此刻的屏幕盒。 */
function beginEditComposerTransition() {
    const frame = document.getElementById('lb-frame');
    const btn = document.getElementById('lb-enter-edit');
    editTransitionRects = {
        frame: frame ? frame.getBoundingClientRect() : null,
        entry: btn ? btn.getBoundingClientRect() : null,
    };
}

/**
 * 灯箱编辑模式：把图库的输入栏当作编辑提示词框用。
 *
 * ``on`` 为真时输入栏出现在图片正下方，并且**从「编辑」按钮的位置长出来**：
 * 底部那条工具条会先被隐藏，所以这里要在它还看得见的时候量下它的位置，
 * 再让输入栏以那个小胶囊为起点做一次 0.28s 的放大。
 */
function setEditComposerVisible(on) {
    const lb = document.getElementById('lightbox');
    const bar = document.getElementById('aibBar');
    const rects = editTransitionRects || {};
    editTransitionRects = null;

    if (!on) {
        setPreviewUiState({edit: false});
        if (window.MagpieInputBar && typeof window.MagpieInputBar.clearPreviewEditSource === 'function') {
            window.MagpieInputBar.clearPreviewEditSource();
        }
        const lb = document.getElementById('lightbox');
        if (lb) lb.classList.remove('lb-edit-composer', 'lb-blur-dock-mode');
        markLightboxThumb(false);
        const railEl = document.getElementById('lb-tool-rail');
        if (railEl) railEl.hidden = true;
        clearEditComposerLayout();
        /* 退出编辑：图片从「被压小」的盒子长回原来的大小，别直接跳。 */
        flipPicture(rects.frame);
        return;
    }

    /* 「编辑」胶囊的真实盒子 —— 输入栏就是从这里长出来的。 */
    const source = rects.entry || editEntryRect();

    setPreviewUiState({edit: true});
    /* 进入预览编辑会话：之后的发送在输入栏侧按显式标记路由（挂预览
       右侧生成信息），不再靠 lightbox 的 DOM class 判断。源图 id 取
       当前预览图；取不到就不置位，避免误标。 */
    if (window.MagpieInputBar && typeof window.MagpieInputBar.setPreviewEditSource === 'function') {
        window.MagpieInputBar.setPreviewEditSource(
            Number(window._lbCurrentId || 0), _peState.stageImageId || window._lbCurrentId || 0);
    }
    /* 进入编辑的动画只跑一次 FLIP（下面的 growComposerFrom）：图片保持
       原来的尺寸，然后一边缩小一边被输入栏推上去。这里先关掉 CSS 过渡，
       否则图片和输入栏会各自瞬移 / 各跑各的。 */
    if (lb) lb.classList.add('lb-edit-no-motion');
    markLightboxThumb(false);
    if (bar) bar.style.transition = 'none';
    if (lb) lb.classList.add('lb-edit-composer');
    watchEditComposerCenter();
    /* 先算高度预算（它会给图片定下新的尺寸），再按图片的宽度定输入栏的宽度。 */
    syncEditComposerLayout();
    syncEditComposerWidth();
    requestAnimationFrame(() => {
        syncEditComposerLayout();
        syncEditComposerWidth();
    });
    flipPicture(rects.frame);
    growComposerFrom(bar, source);
    followEditComposer(300);
    requestAnimationFrame(() => {
        if (bar) bar.style.transition = '';
        if (lb) lb.classList.remove('lb-edit-no-motion');
    });
}

/**
 * 「编辑」模糊模式的底部横条：和智能识别输入栏同一套展开。
 * on 为真时横条从「编辑」按钮位置长出来（0.28s 放大），贴图片正下方居中，
 * 图片同步被推上去；on 为假时收起横条。输入栏本身不显示。
 * 调用方（lightbox-edit.js）必须先 beginTransition 量好「编辑」按钮与图片的盒子。
 */
function setBlurDockVisible(on) {
    const lb = document.getElementById('lightbox');
    const rail = document.getElementById('lb-tool-rail');
    const rects = editTransitionRects || {};
    editTransitionRects = null;
    if (!on) {
        if (lb) lb.classList.remove('lb-blur-dock-mode', 'lb-edit-composer');
        markLightboxThumb(false);
        if (rail) rail.hidden = true;
        clearEditComposerLayout();
        flipPicture(rects.frame);
        return;
    }
    const source = rects.entry || editEntryRect();
    if (lb) { lb.classList.add('lb-edit-no-motion'); lb.classList.add('lb-blur-dock-mode'); }
    markLightboxThumb(false);
    if (rail) { rail.hidden = false; rail.style.transition = 'none'; }
    // Force the dock into the same layout box the bottom composer uses.
    // Without --lb-edit-* the blur/crop rail falls back to its normal
    // bottom-centred position and the two tools render off the image.
    syncEditComposerLayout();
    syncEditComposerWidth();
    requestAnimationFrame(() => {
        syncEditComposerLayout();
        syncEditComposerWidth();
    });
    const bar = document.getElementById('aibBar');
    if (bar) bar.classList.add('ai-input-bar--hidden');
    watchEditComposerCenter();
    /* 只缩放内层 .blur-dock 卡片（和输入栏缩 .ai-input-bar__container 一样），
       不要缩外层 #lb-tool-rail：外层就是 syncEditComposerLayout 量高度的地方，
       缩它会让量到的横条顶边一路变化，图片先被压下去再弹回来。 */
    const dock = rail ? rail.querySelector('.blur-dock') : null;
    if (dock && source && typeof dock.animate === 'function') {
        const dst = dock.getBoundingClientRect();
        if (dst.width && dst.height) {
            const sx = Math.max(source.width / dst.width, 0.02);
            const sy = Math.max(source.height / dst.height, 0.02);
            const dx = (source.left + source.width / 2) - (dst.left + dst.width / 2);
            const dy = (source.top + source.height / 2) - (dst.top + dst.height / 2);
            dock.style.transformOrigin = 'center bottom';
            const animation = dock.animate([
                { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')', opacity: 0.25, borderRadius: '9999px' },
                { transform: 'translate(0px,0px) scale(1,1)', opacity: 1, borderRadius: '24px' },
            ], { duration: 280, easing: 'cubic-bezier(.22,.9,.26,1)' });
            animation.onfinish = () => { dock.style.transformOrigin = ''; };
        }
    }
    flipPicture(rects.frame);
    requestAnimationFrame(() => {
        if (rail) rail.style.transition = '';
        if (lb) lb.classList.remove('lb-edit-no-motion');
    });
}

/* 模糊 dock、图层 dock 和输入栏共用同一套「贴图居中」布局：是否处于下栏模式。
   智能识别开 .lb-edit-composer（显示输入栏），「编辑」开 .lb-blur-dock-mode
   （显示模糊横条），「图层」开 .lb-layer-dock-mode（显示图层横条），
   三者互斥，但量中心、算留白、定宽度的逻辑完全相同。 */
function inBottomBarMode() {
    const lb = document.getElementById('lightbox');
    return !!(lb && (lb.classList.contains('lb-edit-composer')
        || lb.classList.contains('lb-blur-dock-mode')
        || lb.classList.contains('lb-layer-dock-mode')));
}
function bottomBarEl() {
    const lb = document.getElementById('lightbox');
    if (lb && lb.classList.contains('lb-blur-dock-mode')) return document.getElementById('lb-tool-rail');
    if (lb && lb.classList.contains('lb-layer-dock-mode')) return document.getElementById('lb-layer-rail');
    return document.getElementById('aibBar');
}

/* 图片从原来的盒子过渡到编辑模式下的盒子（FLIP）。输入栏也是同时长大的，
   两边同一个时长 / 同一条缓动，看起来就是输入栏把图片推上去。 */
function flipPicture(beforeRect) {
    const frame = document.getElementById('lb-frame');
    if (!frame || !beforeRect || !beforeRect.width || typeof frame.animate !== 'function') return;
    const after = frame.getBoundingClientRect();
    if (!after.width || !after.height) return;
    const sx = beforeRect.width / after.width;
    const sy = beforeRect.height / after.height;
    /* A uniform scale keeps the picture's own proportions throughout the
       FLIP. Non-uniform (sx, sy) stretches a wide shot into a tall one when
       entering the layer dock. */
    const scale = Math.min(sx, sy);
    const dx = (beforeRect.left + beforeRect.width / 2) - (after.left + after.width / 2);
    const dy = (beforeRect.top + beforeRect.height / 2) - (after.top + after.height / 2);
    if (Math.abs(scale - 1) < 0.01 && Math.abs(dx) < 1 && Math.abs(dy) < 1) return;
    frame.style.transformOrigin = 'center center';
    const animation = frame.animate([
        { transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + scale + ')' },
        { transform: 'translate(0px,0px) scale(1)' },
    ], { duration: 280, easing: 'cubic-bezier(.22,.9,.26,1)' });
    animation.onfinish = () => { frame.style.transformOrigin = ''; };
}

/* 「编辑」按钮的屏幕盒 —— 输入栏就是从这个胶囊里长出来的。 */
function editEntryRect() {
    const btn = document.getElementById('lb-enter-edit');
    const rect = btn && btn.getBoundingClientRect();
    if (rect && rect.width && rect.height) return rect;
    /* 按钮已经被隐藏时的兜底：图片下边缘居中，也就是它平时待的地方。
       尺寸和「编辑」按钮自己的盒子对齐（44px 高、20px 内边距）。 */
    const frame = document.getElementById('lb-frame');
    const f = frame && frame.getBoundingClientRect();
    if (!f || !f.width) return null;
    const w = 96;
    const h = 44;
    return { left: f.left + f.width / 2 - w / 2, top: f.bottom + 10, width: w, height: h };
}

/* 以「编辑」按钮为起点的放大动画。用 WAAPI 而不是 CSS transition：
   起点是量出来的坐标，不是固定值。 */
function growComposerFrom(bar, source) {
    if (!bar || !source) return;
    const container = bar.querySelector('.ai-input-bar__container');
    if (!container || typeof container.animate !== 'function') return;

    /* 先让输入栏直接就位（不跑它自己的 0.28s 位移过渡），这样量到的终点
       就是最终位置；否则起点会在动画途中被过渡再挪一次，看起来会漂。 */
    const prevTransition = bar.style.transition;
    bar.style.transition = 'none';
    const dst = container.getBoundingClientRect();
    bar.style.transition = prevTransition;
    if (!dst.width || !dst.height) return;

    const sx = Math.max(source.width / dst.width, 0.02);
    const sy = Math.max(source.height / dst.height, 0.02);
    const dx = (source.left + source.width / 2) - (dst.left + dst.width / 2);
    const dy = (source.top + source.height / 2) - (dst.top + dst.height / 2);
    container.style.transformOrigin = 'center bottom';
    const animation = container.animate([
        {
            transform: 'translate(' + dx + 'px,' + dy + 'px) scale(' + sx + ',' + sy + ')',
            opacity: 0.25,
            borderRadius: '9999px',
        },
        { transform: 'translate(0px,0px) scale(1,1)', opacity: 1, borderRadius: '24px' },
    ], { duration: 280, easing: 'cubic-bezier(.22,.9,.26,1)' });
    animation.onfinish = () => { container.style.transformOrigin = ''; };
}

/**
 * 编辑模式下让图片跟着输入栏走。
 *
 * 输入栏展开 / 收起是一个 200ms 的动画，ResizeObserver 只在动画的每一帧
 * 报一次尺寸 —— 但它回调里写 CSS 变量会立刻触发一次重排，图片会一顿一顿
 * 地跟着跳。所以这里只记录「输入栏在动」，然后用 requestAnimationFrame
 * 在每一帧重新量一次高度：图片与输入栏始终是同一帧的尺寸，看起来就是
 * 输入栏一边长大、图片一边被推上去。
 */
function followEditComposer(ms) {
    // Only true while the preview edit bar or the blur dock is on screen.
    // Merely opening a picture used to start this per-frame measure/write
    // loop for 260–300ms and forced several layouts on every frame.
    if (!inBottomBarMode()) return;
    const startedAt = performance.now();
    let raf = 0;
    const step = () => {
        raf = 0;
        if (!inBottomBarMode()) return;
        // One layout pass: read the boxes once, then write all variables.
        // Repeating sync+width re-measured the same boxes multiple times.
        syncEditComposerLayout();
        if (performance.now() - startedAt < ms) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    // One trailing pass catches the composer's final settled height.
    setTimeout(() => {
        if (raf) cancelAnimationFrame(raf);
        if (inBottomBarMode()) syncEditComposerLayout();
    }, ms + 16);
}

/**
 * 把输入栏摆到「图片」的正下方 —— 对齐的是图片的水平中心，不是视窗中心。
 *
 * 右侧还有生成信息栏，图片本来就不在视窗正中；输入栏又是个 fixed 元素，
 * 只能靠 JS 量出图片的实际位置再写进 CSS 变量。同时写出两个高度变量：
 *
 *   ``--lb-edit-reserve``   图片下边缘到输入栏之间要空出来的距离（相对
 *                           放映区的底边量，所以底部工具条 / 安全区怎么变
 *                           都不会算错）；
 *   ``--lb-edit-stage-h``   放映区里真正能给图片用的高度。
 *
 * 图片的高度和下方的留白都读这两个变量，因此输入栏展开（聚焦、多行提示
 * 词）时上面的图会同步缩小、被推上去，而不是被输入栏盖住。
 */
function syncEditComposerLayout() {
    if (!inBottomBarMode()) return;
    const root = document.documentElement;
    const viewport = document.getElementById('lb-viewport');
    const bar = bottomBarEl();
    const viewRect = viewport && viewport.getBoundingClientRect();
    const barRect = bar && bar.getBoundingClientRect();
    if (!viewRect || !viewRect.width) return;

    /* 用放映区**内容盒**的水平中心：图片在 .lb-viewport 里是
       justify-content: center 摆的，两者必然同一条竖线；而放映区的盒子
       不会被入场动画的 transform 放大，量它不会让输入栏在动画中左右漂。
       内容盒已扣掉两侧对称的 56px 留白，所以这个中心也就是图片的中心。 */
    const cs = getComputedStyle(viewport);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padR = parseFloat(cs.paddingRight) || 0;
    const padTop = parseFloat(cs.paddingTop) || 0;
    const contentLeft = viewRect.left + padL;
    const contentWidth = Math.max(0, viewRect.width - padL - padR);
    root.style.setProperty('--lb-edit-left', (contentLeft + contentWidth / 2) + 'px');

    if (barRect && barRect.height) {
        /* 放映区底边 → 输入栏顶边，留 16px。图片在可用高度里居中，
           所以它离输入栏的距离是「这 16px + 上下剩余空白的一半」——
           图片本来就不跳，只是围绕自己的中心缩放。 */
        const GAP_UNDER = 16;
        const reserve = Math.max(12, Math.round(viewRect.bottom - barRect.top + GAP_UNDER));
        root.style.setProperty('--lb-edit-reserve', reserve + 'px');
        /* 放映区自己的高度不会因为内边距变化而变（它是 flex 撑满的），
           所以这里的减法不会来回振荡。
           上面用了 clamp 的顶部内边距（让宽屏图坐得低一些），图片的可用
           高度必须把这条内边距也扣掉，否则图片会顶穿内边距、压到输入栏上。 */
        const stageH = Math.max(120, Math.round(viewRect.height - padTop - reserve));
        root.style.setProperty('--lb-edit-stage-h', stageH + 'px');
    }
}

/**
 * 记下输入栏在**图库界面**里的宽度，供灯箱编辑模式复用。
 *
 * 输入栏可见时直接量。批量画布模式下它被藏起来了（``display:none``），
 * 量出来是 0 —— 但从批量画布里打开预览再点「编辑」用的是同一条输入栏，
 * 宽度不该因此掉回写死的 720。所以不可见时按图库的公式算：
 * ``min(720px, 100vw - --canvas-left - --shell-gap - 48px)``
 * （见 gallery.css 里 ``.ai-input-bar`` 的 width）。
 */
function recordGalleryComposerWidth() {
    const bar = document.getElementById('aibBar');
    if (!bar || bar.classList.contains('ai-input-bar--edit')) return;
    const rect = bar.getBoundingClientRect();
    let width = rect.width;
    if (!width) {
        const root = document.documentElement;
        const cs = getComputedStyle(document.body || root);
        const canvasLeft = parseFloat(cs.getPropertyValue('--canvas-left')) || 0;
        const shellGap = parseFloat(cs.getPropertyValue('--shell-gap')) || 0;
        width = Math.min(720, window.innerWidth - canvasLeft - shellGap - 48);
    }
    if (width > 0) {
        document.documentElement.style.setProperty('--aib-gallery-width', Math.round(width) + 'px');
    }
}

/**
 * 输入栏在编辑模式下保持和图库主界面完全一样的宽度。
 *
 * 图库里的 .ai-input-bar 固定为 `min(720px, calc(100vw - ... - 48px))`；
 * 之前这里让宽度跟随图片，会在大图上变成 1018px，和小图库输入栏对不上。
 * 因此直接读取输入栏离开预览时的宽度并写进变量；拿不到时才回退到 720px。
 */
function syncEditComposerWidth() {
    if (!inBottomBarMode()) return;
    const root = document.documentElement;
    let width = 720;

    const saved = parseFloat(getComputedStyle(root).getPropertyValue('--aib-gallery-width'));
    const viewportWidth = Math.max(240, window.innerWidth - 24);
    if (saved >= 240) width = Math.min(saved, viewportWidth);
    root.style.setProperty('--lb-edit-width', Math.round(width) + 'px');
}

function clearEditComposerLayout() {
    const root = document.documentElement;
    root.style.removeProperty('--lb-edit-left');
    root.style.removeProperty('--lb-edit-width');
    root.style.removeProperty('--lb-edit-reserve');
    root.style.removeProperty('--lb-edit-stage-h');
}

/**
 * 编辑模式下图片 / 输入栏尺寸变了就重新对齐（换图、输入栏展开收起、
 * 窗口缩放）。ResizeObserver 比监听 window resize 更准确。
 */
/** Lazily install the resize listeners once the user really enters edit
 *  mode. Normal preview opening must not register an observer that fires
 *  layout work on every composer/rail resize. */
function watchEditComposerCenter() {
    if (window._lbEditCenterObserver || typeof ResizeObserver !== 'function') return;
    const onChange = () => {
        if (inBottomBarMode()) followEditComposer(80);
    };
    const observer = new ResizeObserver(onChange);
    /* Watch the composer only. Watching the picture as well would be a loop:
       the sync writes CSS variables that resize the picture, which the same
       observer would report straight back. The picture's own changes (image
       loaded, different aspect ratio) are handled by the `load` handler in
       ``openLightbox`` and by the window resize listener. */
    const bar = document.getElementById('aibBar');
    if (bar) observer.observe(bar);
    const rails = [document.getElementById('lb-tool-rail'), document.getElementById('lb-layer-rail')];
    rails.forEach((r) => { if (r) observer.observe(r); });
    window._lbEditCenterObserver = observer;

    /* The picture column changes width without any `window.resize`: opening
       or closing the generation rail gives its 292px to `.lb-main` (and takes
       it back), and `.lightbox` is a grid, so that is a pure layout change.
       Without this observer the composer kept the centre it measured before
       the toggle and the picture slid out from under it.
       Only a *width* change is acted on: height changes on this box are our
       own doing (``--lb-edit-reserve`` is its bottom padding), so following
       them would just feed the loop described above. */
    const viewport = document.getElementById('lb-viewport');
    if (viewport) {
        let lastContentWidth = -1;
        const columnObserver = new ResizeObserver((entries) => {
            if (!inBottomBarMode()) return;
            /* The *content* box, not the border box: the picture lives inside
               the viewport's padding, and that padding is not the same in the
               two modes (0px sides normally, a symmetric 56px gutter in edit
               mode). Comparing the content width also catches a breakpoint
               that only changes the padding. */
            const entry = entries[entries.length - 1];
            const width = entry && entry.contentRect ? entry.contentRect.width
                : viewport.getBoundingClientRect().width;
            if (lastContentWidth < 0) { lastContentWidth = width; return; }
            if (Math.abs(width - lastContentWidth) < 0.5) return;
            lastContentWidth = width;
            /* Synchronous, not deferred to rAF: ResizeObserver callbacks run
               after layout and before paint, so writing the variables here
               puts the composer in its new place in the *same* frame the
               picture moves. Deferring made the two land a frame apart,
               which is exactly the sideways slip that was visible.
               Order matters: the height budget reshapes the picture first,
               then its new width sets the bar's width, then the reserve is
               re-measured against the bar's new height. */
            syncEditComposerLayout();
        });
        columnObserver.observe(viewport);
        window._lbEditColumnObserver = columnObserver;
    }

    if (!window._lbEditResizeBound) {
        window._lbEditResizeBound = true;
        window.addEventListener('resize', () => {
            if (inBottomBarMode()) syncEditComposerLayout();
        });
    }
}

/* The object editor (lightbox-edit.js) is a separate file loaded before
   this one, so it reaches the composer through this small bridge instead of
   touching globals that are declared later in the parse order. */
window.MagpieGalleryComposer = {
    setEditVisible: setEditComposerVisible,
    showEditorComposer: function () { setEditComposerVisible(true); },
    hideEditorComposer: function () { setEditComposerVisible(false); },
    setBlurDockVisible: setBlurDockVisible,
    beginTransition: beginEditComposerTransition,
};

/**
 * 批量画布模式下藏起底部输入栏。
 *
 * ``on`` 为真表示当前在批量画布里。
 */
function setComposerHiddenForBatch(on) {
    composerHiddenByBatch = !!on;
    applyComposerVisibility();
}

let currentPage = 1, currentFilter = {tag:null,rating:null,format:null,color:null,folder_id:null,sort:'newest'};
/* 页面级的轻量状态源。本轮只统一视图显隐、灯箱序列和工作区折叠，
   不把 gallery.js 里其余局部变量一次性迁进来。 */
const GalleryState = {
    view: 'grid',
    images: [],
    activeImageId: null,
    workspaceCollapsed: false,
};
let allTags = [];
let allFormats = [];
let creatingFolder = false;
let internalImageDrag = false;
let colorFilterOpen = false;
let loadRequestId = 0;
// The infinite-scroll sentinel's observer. Every gallery refresh creates
// a new sentinel, so the observer of the old one has to be disconnected —
// otherwise the observers pile up and every one of them keeps paging the
// gallery in.
let sentinelObserver = null;
let colorBoardHue = 0;

/* ── 滚动锚点：网格被重建时把用户留在原来的位置 ───────────────────
 *
 * 图库是 #appMain 在滚（批量画布模式下 #batchCanvas 自己滚）。
 * 网格重建 / 刷新 / 生成完成都会清空并重新填充 #grid，内容高度瞬间
 * 塌陷，浏览器把 scrollTop 钳回 0 —— 于是「填入输入栏」「点击生成」
 * 「打开预览」之后画面就自己跑回顶部。
 *
 * 这里在重建前记下当前位置，重建后写回去，并在下一帧和稍后的定时器
 * 再补写一次：瀑布流排版、图片解码、进度卡插入都会把高度再改一轮，
 * 只补一次还不够；定时器兜底是为了后台标签页 rAF 被节流的情况。
 * 主动切换视图 / 项目 / 筛选时调用 resetGalleryScroll() 允许归零。
 */
let galleryScrollResetPending = false;

function galleryScrollContainers() {
    const list = [];
    const main = document.getElementById('appMain');
    if (main) list.push(main);
    const batch = document.getElementById('batchCanvas');
    if (batch && !batch.classList.contains('hidden') && batch.style.display !== 'none') {
        list.push(batch);
    }
    return list;
}

function captureGalleryScroll() {
    if (galleryScrollResetPending) return null;
    const saved = [];
    galleryScrollContainers().forEach((el) => {
        const top = Number(el.scrollTop) || 0;
        if (top > 0) saved.push({ el, top });
    });
    return saved.length ? saved : null;
}

function restoreGalleryScroll(saved) {
    if (galleryScrollResetPending) {
        galleryScrollResetPending = false;
        return;
    }
    if (!saved || !saved.length) return;
    const apply = () => {
        saved.forEach((entry) => {
            if (entry.el.isConnected) entry.el.scrollTop = entry.top;
        });
    };
    apply();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(apply);
    globalThis.setTimeout(apply, 60);
}

/** 主动切换视图 / 项目 / 筛选时才回到顶部。 */
function resetGalleryScroll() {
    galleryScrollResetPending = false;
    galleryScrollContainers().forEach((el) => { el.scrollTop = 0; });
}

/* 等待测量 AI 徽标位置的卡片。
 *
 * 徽标的位置要用 id 徽标的 ``offsetLeft`` / ``offsetWidth`` 算出来，
 * 而读这两个属性会**强制浏览器同步重排**。旧代码在每张卡片加进 DOM
 * 之后立刻就测量 —— 一页 60 张卡片就是 60 次强制重排，而且每一次
 * 重排都要把刚加进去的 60 张卡片重新排一遍。
 *
 * 现在把卡片攒起来，最后统一测一次：那一次重排里所有卡片都已经在
 * DOM 上了，所以只有一次重排，而不是 60 次。 */
let pendingBadgeCards = [];

/**
 * 量一遍攒着的卡片，把 AI 徽标摆到 id 徽标后面。
 *
 * 读 ``offsetLeft`` / ``offsetWidth`` 会强制同步重排，所以这里
 * **先全部读完**，再全部写 —— 读和写交错的话，每写一次就要再重排一次。
 */
function measureCardBadges() {
    if (!pendingBadgeCards.length) return;
    const cards = pendingBadgeCards;
    pendingBadgeCards = [];
    /* 先读。 */
    const placements = [];
    for (let i = 0; i < cards.length; i++) {
        const card = cards[i];
        const idPill = card.querySelector('.card-asset-id');
        if (!idPill) continue;
        let cursor = idPill.offsetLeft + idPill.offsetWidth + 4;
        const pinBadge = card.querySelector('.card-pin-badge');
        if (pinBadge) {
            placements.push([pinBadge, cursor]);
            cursor += pinBadge.offsetWidth + 4;
        }
        const aiBadge = card.querySelector('.card-ai-badge');
        if (aiBadge) {
            placements.push([aiBadge, cursor]);
            cursor += aiBadge.offsetWidth + 4;
        }
        const layersBadge = card.querySelector('.card-layers-badge');
        if (layersBadge) {
            placements.push([layersBadge, cursor]);
        }
    }
    /* 再写。 */
    for (let i = 0; i < placements.length; i++) {
        placements[i][0].style.left = placements[i][1] + 'px';
    }
}

// ── Workspace sidebar state ────────────────────────────────────
let wsProjects = [];
let wsActiveTab = 'projects';
let wsCollapsed = false;
let wsMasterCovers = [];

// ── 项目归档 ───────────────────────────────────────────────────
// 侧边栏的「进行中 / 已归档」切换器。
let wsProjectFilter = 'active';   // 'active' | 'archived'
// 已归档卡片的显示密度：紧凑一行 / 大图 Bento 封面。
let wsArchivedDensity = 'compact'; // 'compact' | 'card'

// The folder overview (the "文件空间" grid) and the workspace sidebar
// show the same data — they are both built from ``/api/folders-preview``.
// Fetching it twice for a single refresh was wasteful, so the result is
// kept here and both views read from it.
//
// ``folderPreviewData`` holds the payload of the last successful request.
// It is only replaced when a request succeeds, so a failed request keeps
// showing the last known state instead of blanking the views.
//
// These two live up here instead of next to ``fetchFolderPreview()``
// further down. The boot sequence calls ``refreshFolderViews()`` while the
// script is still being evaluated, and ``fetchFolderPreview()`` reads
// ``folderPreviewPromise`` synchronously — a ``let`` declared further down
// would still be in its temporal dead zone at that moment, and the boot
// would die with "Cannot access 'folderPreviewPromise' before
// initialization", leaving the workspace sidebar empty.
let folderPreviewData = [];
let folderPreviewPromise = null;

// ── 批量画布的「来源项目」 ────────────────────────────────────
//
// 批量画布不是图库的一个筛选态，是一张**编排台** —— 它跟图库是
// 平级的两张桌子。所以「切过去再切回来」必须是**可逆**的：
//
//   用户在项目 A 里 → 切进批量画布 → 切回图库 → 应该还在项目 A
//
// 以前切回去是「所有图片」—— 用户得重新点一遍项目才能找到自己
// 刚才那批图。这个变量记着**进画布时所在的项目**，切回去时用它。
//
// 它是**一个项目 id**，不是「当前筛选」—— 筛选（标签 / 评分 …）
// 跟项目是两回事，切换项目时筛选本来就该清掉。
let batchReturnFolderId = null;
let batchReturnFolderName = '';

// 「进批量画布时所在的项目」的持久化 key。
//
// 它也得**存下来** —— 刷新页面时 ``currentFilter.folder_id`` 已经
// 没了，但用户还在批量画布里。刷新完切回图库，得回到他刚才在
// 那个项目，而不是「所有图片」。
const BATCH_RETURN_FOLDER_KEY = 'batch.returnFolderId';

// The view state is kept in localStorage, so a reload brings the user
// back to the panel and the project they were working in (OpenTu
// ProjectDrawer.tsx:134-141 writes the active tab the same way).
// The module is loaded before gallery.js — see templates/gallery.html.
const UIState = window.MagpieUiState;

// The tab of the workspace sidebar (项目 / 角色库 / 提示词 / 队列 / 诊断).
const WS_TAB_KEY = 'workspace.tab';
const WS_COLLAPSED_KEY = 'workspace.collapsed';
const WS_TABS = ['projects', 'styles', 'workflows', 'queue', 'diagnostics'];

// The gallery view — which project is open and which filters are on.
const GALLERY_VIEW_KEY = 'gallery.view';
// 'batch' 是批量生图画布 —— 它不是图库的一个筛选态，是一张**编排台**。
const GALLERY_VIEWS = ['grid', 'folders', 'folder-images', 'batch'];

// Whether a newer version exists is checked against PyPI.
//
// The package is not published yet, so the check is switched off — the
// request would only produce a 404 in the browser console, and the
// "有可用更新" button has nothing to point at. Turn it back on by
// flipping ``CHECK_FOR_UPDATES`` once the package is on PyPI.
//
// The declaration lives up here with the other module-level constants:
// the boot sequence calls ``checkUpdate()`` before this file is fully
// parsed, so a ``const`` declared further down would still be in its
// temporal dead zone at that moment.
const CHECK_FOR_UPDATES = false;

// ── Subbar (tags / rating) state ──────────────────────────────
let openSubbar = null; // 'tags' | 'rating' | null

// The custom drag payload the gallery puts on a card: the library id of the
// picture. The composer reads it to attach the picture as a reference image.
// The plain-text flavour of the same drag (`[#id] filename`) is only meant
// for chat windows — it must never end up in a prompt, so the composer
// always prefers this payload.
//
// ai-input-bar.js loads *before* gallery.js, so the constant is also put on
// `window` — the drop handler reads it when the drag happens, long after
// both files have been parsed.
const GALLERY_REF_MIME = 'application/x-magpie-gallery-ref';
window.MAGPIE_GALLERY_REF_MIME = GALLERY_REF_MIME;

/**
 * The single entry point for "show the preview composer and focus it".
 *
 * Every rail action that edits the picture must go through here: toggling
 * the edit class, setting the preview-edit source and focusing the prompt
 * are one operation. Doing any of them separately left the bar visible but
 * unfocused (or dark but still hidden), which is what users saw as "the
 * buttons did nothing".
 */
function focusPreviewComposer() {
    const edit = window.MagpieLightboxEdit;
    if (!edit || !edit.state || !edit.state.editMode) {
        if (edit && typeof edit.setEditMode === 'function') {
            edit.setEditMode(true, {tool: 'marquee'});
        } else if (window.MagpieGalleryComposer
            && typeof window.MagpieGalleryComposer.showEditorComposer === 'function') {
            window.MagpieGalleryComposer.showEditorComposer();
        }
    }
    const bar = window.MagpieInputBar;
    if (bar && typeof bar.setPreviewEditSource === 'function') {
        const root = Number(window._lbCurrentId || 0);
        bar.setPreviewEditSource(root, Number(_peState.stageImageId || root));
    }
    if (bar && typeof bar.focus === 'function') {
        requestAnimationFrame(() => { try { bar.focus(); } catch (_e) {} });
    }
}

/**
 * Fill a generation reference into the shared preview composer.
 * Gallery ids can be attached directly; a file/URL is imported through the
 * composer's own upload path so the model receives real image bytes.
 */
async function showPreviewComposerForRef(ref, name) {
    const bar = window.MagpieInputBar;
    if (!bar) {
        showToast('输入栏尚未就绪');
        return;
    }
    const kind = (ref && ref.kind) || 'id';
    const value = String((ref && ref.value) || '');
    if (!value) {
        showToast('这张参考图不可填入');
        return;
    }
    if (kind === 'file' && typeof bar.uploadReferenceToLibrary === 'function') {
        try {
            const fileRes = await fetch('/api/generation-ref/' + encodeURIComponent(value));
            if (!fileRes.ok) throw new Error('HTTP ' + fileRes.status);
            const blob = await fileRes.blob();
            const imported = await bar.uploadReferenceToLibrary(
                blob, (ref && ref.name) || name || '参考图');
            if (imported && imported.id) {
                bar.addRefById(imported.id, imported.name || name || '参考图',
                    imported.width, imported.height);
            } else {
                const data = await bar.attachReferenceAsDataUrl(blob, name || '参考图');
                bar.addRefById(data.value, data.name, data.width, data.height);
            }
        } catch (_err) {
            showToast('这张参考图暂不可填入');
            return;
        }
    } else if (kind !== 'id' || typeof bar.addRefById !== 'function') {
        showToast('这类参考图暂不支持直接填入预览输入栏');
        return;
    } else {
        await fillImageToInputBar(value, {fromPreview: true});
    }
    focusPreviewComposer();
}


async function fetchJSON(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(r.status);
    return r.json();
}

function debounceSearch() {
    clearTimeout(window._st);
    window._st = setTimeout(() => {
        currentPage = 1;
        resetGalleryScroll();
        saveGalleryView();
        loadImages();
    }, 300);
}

function clearGallerySearch() {
    const input = document.getElementById('search');
    if (input) input.value = '';
    const btn = document.getElementById('clearSearchBtn');
    if (btn) btn.classList.add('hidden');
    currentPage = 1;
    resetGalleryScroll();
    loadImages();
}

// ── Top search ↔ clear button ──────────────────────────────────
function syncClearSearchBtn() {
    const input = document.getElementById('search');
    const btn = document.getElementById('clearSearchBtn');
    if (!input || !btn) return;
    if (input.value.length > 0) btn.classList.remove('hidden');
    else btn.classList.add('hidden');
}

// ── Subbar toggle (参考稿的展开/收起 + 互斥) ────────────────────
const SUBBAR_MAP = { tags: 'subbar-tags', rating: 'subbar-rating', select: 'subbar-select' };

function toggleSubbar(name) {
    if (!SUBBAR_MAP[name]) return;
    const next = (openSubbar === name) ? null : name;
    setOpenSubbar(next);
}

// 选择 button: opens the subbar and turns select mode on; clicking it
// again while open collapses the row and leaves select mode.
function openSelectSubbar() {
    if (openSubbar === 'select') {
        setOpenSubbar(null);
        if (selectMode) toggleSelectMode();
        return;
    }
    setOpenSubbar('select');
    if (!selectMode) toggleSelectMode();
}

function setOpenSubbar(name) {
    openSubbar = name;
    Object.entries(SUBBAR_MAP).forEach(([k, id]) => {
        const row = document.getElementById(id);
        const btn = document.getElementById('subbar-btn-' + k);
        if (!row || !btn) return;
        const open = (name === k);
        row.classList.toggle('open', open);
        btn.classList.toggle('open', open);
    });
    if (name === 'rating') renderRatingBar();
    if (name === 'select') renderTopActionBar();
}

// ── Stats + active-filter chips ────────────────────────────────
function renderStats() {
    const sb = document.getElementById('stats-bar');
    if (!sb) return;
    // current view title
    const crumb = document.getElementById('crumb-title');
    let viewName = '所有图片';
    if (currentFilter.folder_id && window._lastFolderName) viewName = window._lastFolderName;
    if (crumb) crumb.textContent = viewName;
    const total = document.getElementById('grid')?.children.length
        ? document.querySelectorAll('#grid .card').length
        : 0;
    const formats = (window._lastStats && window._lastStats.formats) || [];
    const fmtSummary = formats.slice(0, 4).map(f => `${(f.format||'?').toUpperCase()}: ${f.count}`).join(' · ');
    const active = [];
    if (currentFilter.tag)     active.push({ key:'tag', label:'#' + currentFilter.tag });
    if (currentFilter.rating)  active.push({ key:'rating', label:starsFor(currentFilter.rating) });
    if (currentFilter.format)  active.push({ key:'format', label:currentFilter.format });
    if (currentFilter.color)   active.push({ key:'color', label:currentFilter.color });
    const pillsHtml = active.map(p =>
        `<span class="stats-pill">${escapeHtml(p.label)}<button title="清除" onclick="clearFilter('${p.key}')">✕</button></span>`
    ).join('');
    sb.innerHTML = `
        <span class="stats-text">已筛选 <strong>${total}</strong> 张图片${fmtSummary ? ' · ' + escapeHtml(fmtSummary) : ''}</span>
        <span class="stats-active">${pillsHtml}</span>
    `;

    // Right side of the status row: current scope + a short hint
    const scope = document.getElementById('stats-scope');
    if (scope) {
        const name = (currentFilter.folder_id && window._lastFolderName) ? window._lastFolderName : '所有图片';
        scope.innerHTML = `<span>当前视图：<strong class="stats-scope-name">${escapeHtml(name)}</strong></span>`;
    }
}

function clearFilter(key) {
    if (key === 'tag') setFilter('tag', null);
    if (key === 'rating') setRateFilter(null);
    if (key === 'format') setFormatFilter(null);
    if (key === 'color') clearColorFilter();
}

// ── Filter UI sync (chips, segmented buttons, format/color active) ──
function syncFilterUI() {
    syncClearSearchBtn();
    // chips inside tag subbar
    document.querySelectorAll('#filter-bar .chip').forEach(c => {
        const t = c.textContent.split(' (')[0];
        c.classList.toggle('active',
            (currentFilter.tag && t === currentFilter.tag) || (!currentFilter.tag && t === '全部'));
    });
    // rating chips
    document.querySelectorAll('#rating-bar .chip').forEach(c => {
        c.classList.toggle('active',
            (currentFilter.rating && c.dataset.rating == currentFilter.rating) ||
            (!currentFilter.rating && c.dataset.rating === 'all'));
    });
    // format & color filter wraps
    document.getElementById('format-filter')?.classList.toggle('active', !!currentFilter.format);
    document.getElementById('color-filter')?.classList.toggle('active', !!currentFilter.color);
}

/**
 * Update the counter next to the title in the top bar.
 *
 * The counter used to be a plain copy of the library total, which was
 * wrong the moment a project (folder) was open: the title said "项目名"
 * but the number next to it was still the whole library. The counter
 * now follows the view:
 *
 *   • no project open  → the library total (``/api/stats``)
 *   • a project open   → the number of pictures in that project
 *
 * The project's own count comes from ``/api/folder-options`` (which
 * counts the pictures per folder) and is cached in
 * ``window._lastFolderCount`` — it is refreshed every time a project is
 * opened, so a picture that was just imported is included.
 */
function updateHeaderCount() {
    const el = document.getElementById('total-count');
    if (!el) return;
    const inFolder = !!currentFilter.folder_id;
    if (inFolder) {
        // The count of the project is not known yet (the folder list is
        // still loading) — keep whatever is on screen instead of
        // flashing a wrong number.
        if (typeof window._lastFolderCount !== 'number') return;
        el.textContent = `${window._lastFolderCount}`;
    } else {
        const total = (window._lastStats && typeof window._lastStats.total === 'number')
            ? window._lastStats.total
            : 0;
        el.textContent = `${total}`;
    }
}
window.updateHeaderCount = updateHeaderCount;

async function loadStats() {
    const s = await fetchJSON('/api/stats');
    window._lastStats = s;
    allFormats = s.formats.filter(f => f.format);
    updateHeaderCount();
    renderFormatFilter();
    renderStats();
    // The master card in the workspace sidebar shows the total as well,
    // so it has to be repainted. The cover thumbnails are NOT refreshed
    // here — their ids live in ``wsProjects`` / ``wsMasterCovers`` and are
    // only fetched by ``refreshFolderViews()``. Repainting alone would
    // keep the old picture, which is why every path that can change the
    // library calls ``refreshGallery()`` instead.
    if (wsActiveTab === 'projects' && document.getElementById('wsProjectList')) renderWorkspaceProjects();
}

/**
 * Refresh everything that shows the library.
 *
 * The gallery has three views of the same data:
 *
 *   • the image grid          — ``loadImages()``
 *   • the counters            — ``loadStats()``
 *   • the workspace sidebar   — ``refreshFolderViews()``
 *
 * The third one is the reason this function exists. The cover
 * thumbnails of the project folders and of the master library are built
 * from ids that only ``refreshFolderViews()`` fetches
 * (``/api/folders-preview`` returns ``cover_ids`` and the master covers
 * come from ``/api/images?per_page=3``). ``renderWorkspaceProjects()``
 * alone just repaints the ids that are already in memory — so a
 * sidebar refreshed that way keeps showing the picture from before the
 * upload.
 *
 * Every path that can put a picture into the library ends up here, which
 * makes this the one place that has to stay in sync.
 */
/**
 * 刷新图库并保留用户当前所在的位置（默认行为）。
 *
 * 关预览、生成完成、删除/移动/导入之后都要「原地刷新」：用户滚到
 * 第几页、滚到哪儿，回来还在那儿。网格重建会把滚动位置钳回 0，页码
 * 归 1 还会把已经翻出来的页丢掉 —— 所以先记下来，重建之后再放回去。
 *
 * 只有显式传 ``{ resetView: true }``（切换视图 / 项目 / 筛选等主动
 * 跳转）才归零；兼容旧调用方的 ``keepView: false``。
 *
 * The counters come first: the master card of the sidebar shows the
 * total, so the sidebar is repainted once the number is known.
 *
 * The failures are swallowed on purpose. This function is called
 * without awaiting it (from the composer and the task queue), and a
 * rejected promise would end up as an unhandled rejection in the
 * console — while a failed refresh is not worth breaking anything
 * over. The next refresh tries again.
 */
async function refreshGallery(options) {
    const keepView = !(options && options.resetView)
        && !(options && options.keepView === false);
    const scrollAnchor = keepView ? captureGalleryScroll() : null;
    const savedPage = keepView ? currentPage : 1;
    try {
        await loadStats();
        // A refresh REPLACES the grid, so the pagination has to start
        // over. Without this the refresh happened on whatever page the
        // user had scrolled to, and the pages that were already on
        // screen were appended a second time — the grid ended up with
        // duplicates and the order looked scrambled.
        currentPage = 1;
        await Promise.all([
            loadImages(),
            refreshFolderViews(),
        ]);
        // 把用户翻到的那几页重新拉回来（第 1 页已经清了网格，
        // 后面的页只会追加，不会重复）。
        for (let page = 2; page <= savedPage; page += 1) {
            currentPage = page;
            await loadImages();
        }
        // 网格重建之后写回位置；rAF 和定时器补写抵消 masonry 排版、
        // 图片解码带来的高度变化。
        restoreGalleryScroll(scrollAnchor);
    } catch (err) {
        console.warn('Failed to refresh the gallery:', err);
    }
}
window.refreshGallery = refreshGallery;

async function loadTags() {
    const ts = await fetchJSON('/api/tags');
    allTags = ts;
    renderTagBar();
    renderFormatFilter();
    renderColorFilter();
}

// 标签栏里直接铺出来的标签数量上限。剩下的收进「更多标签」下拉 ——
// 标签一多，标签栏就会撑成两行，把整条工具条挤变形。
const TAG_BAR_VISIBLE = 24;

function renderTagBar() {
    const bar = document.getElementById('filter-bar');
    if (!bar) return;
    bar.innerHTML =
        '<span class="chip active" data-tag="" onclick="setFilter(\'tag\',null)">全部</span>' +
        '<span class="chip manage-chip" onclick="openTagManager()">标签管理</span>';
    allTags.slice(0, TAG_BAR_VISIBLE).forEach(t => {
        const chip = document.createElement('span');
        chip.className = 'chip';
        chip.dataset.tag = t.name;
        chip.textContent = `${t.name} (${t.count})`;
        chip.onclick = () => setFilter('tag', t.name);
        bar.appendChild(chip);
    });
    // 剩下的标签进下拉 —— 里面带搜索框。
    //
    // 以前它们直接被砍掉（``slice(0, 24)``），于是标签一多，想找的
    // 标签就**根本不在标签栏里**，只能去标签管理面板翻那个没有搜索的
    // 长列表。下拉里的搜索框让「找标签」变成敲两个字的事。
    if (allTags.length > TAG_BAR_VISIBLE) {
        const more = document.createElement('span');
        more.className = 'chip chip-more';
        more.innerHTML = `更多标签 (${allTags.length - TAG_BAR_VISIBLE}) ▾`;
        more.onclick = (event) => {
            event.stopPropagation();
            toggleTagOverflow(event.currentTarget);
        };
        bar.appendChild(more);
    }
    syncFilterUI();
}

/**
 * 「更多标签」下拉。
 *
 * 一个带搜索框的浮层：上面是输入框，下面是过滤后的标签列表。
 * 点标签就是筛选它，点外面关闭。
 */
function toggleTagOverflow(anchor) {
    const existing = document.getElementById('tag-overflow-pop');
    if (existing) {
        existing.remove();
        return;
    }

    const pop = document.createElement('div');
    pop.id = 'tag-overflow-pop';
    pop.className = 'tag-overflow-pop';
    pop.innerHTML =
        '<input type="search" class="tag-overflow-search" placeholder="搜索标签…" />' +
        '<div class="tag-overflow-list"></div>';

    const list = pop.querySelector('.tag-overflow-list');
    const search = pop.querySelector('.tag-overflow-search');

    function paint() {
        const needle = search.value.trim().toLowerCase();
        const matched = allTags.filter(t =>
            !needle || t.name.toLowerCase().indexOf(needle) !== -1);
        if (!matched.length) {
            list.innerHTML = '<div class="tag-overflow-empty">没有匹配的标签</div>';
            return;
        }
        list.innerHTML = matched.map(t =>
            `<span class="chip" data-tag="${escapeAttr(t.name)}">${escapeHtml(t.name)} (${t.count})</span>`
        ).join('');
        list.querySelectorAll('.chip').forEach(chip => {
            chip.onclick = () => {
                setFilter('tag', chip.dataset.tag);
                pop.remove();
            };
        });
    }

    paint();
    search.addEventListener('input', paint);
    search.addEventListener('click', (event) => event.stopPropagation());
    pop.addEventListener('click', (event) => event.stopPropagation());

    // 挂在标签栏下面，作为绝对定位的浮层。
    const bar = document.getElementById('filter-bar');
    bar.parentElement.appendChild(pop);
    pop.style.left = (anchor.offsetLeft - bar.offsetLeft) + 'px';

    // 点外面关闭。
    setTimeout(() => {
        const onOutside = (event) => {
            if (!pop.contains(event.target)) {
                pop.remove();
                document.removeEventListener('click', onOutside);
            }
        };
        document.addEventListener('click', onOutside);
    }, 0);

    search.focus();
}

function renderRatingBar() {
    const bar = document.getElementById('rating-bar');
    if (!bar) return;
    bar.innerHTML =
        '<span class="chip active" data-rating="all" onclick="setRateFilter(null)">全部评分</span>' +
        [5,4,3,2,1].map(r => `<span class="chip" data-rating="${r}" onclick="setRateFilter(${r})">${'★'.repeat(r)}</span>`).join('');
    syncFilterUI();
}

function renderFormatFilter() {
    const wrap = document.getElementById('format-filter');
    const options = document.getElementById('format-options');
    if (!wrap || !options) return;
    wrap.classList.toggle('active', !!currentFilter.format);
    options.innerHTML =
        `<button type="button" class="format-option ${!currentFilter.format?'active':''}" onclick="setFormatFilter(null)">全部格式</button>` +
        allFormats.map(f => {
            const fmt = String(f.format || '').toUpperCase();
            return `<button type="button" class="format-option ${currentFilter.format===fmt?'active':''}" onclick="setFormatFilter('${escapeJs(fmt)}')">${fmt} <span>${f.count}</span></button>`;
        }).join('');
}

function normalizeHexColor(value) {
    if (!value) return null;
    let raw = String(value).trim().toLowerCase();
    if (raw.startsWith('#')) raw = raw.slice(1);
    if (/^[0-9a-f]{3}$/.test(raw)) raw = raw.split('').map(c=>c+c).join('');
    if (/^[0-9a-f]{6}$/.test(raw)) return '#' + raw;
    return null;
}

function hexToHue(color) {
    const hex = normalizeHexColor(color);
    if (!hex) return 0;
    const r = parseInt(hex.slice(1,3), 16) / 255;
    const g = parseInt(hex.slice(3,5), 16) / 255;
    const b = parseInt(hex.slice(5,7), 16) / 255;
    const max = Math.max(r,g,b), min = Math.min(r,g,b), d = max - min;
    if (d === 0) return 0;
    let h = 0;
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
    return (h + 360) % 360;
}

function renderColorFilter() {
    const wrap = document.getElementById('color-filter');
    const wheel = document.getElementById('color-wheel');
    const options = document.getElementById('color-options');
    const color = normalizeHexColor(currentFilter.color);
    wrap.classList.toggle('active', !!color);
    wrap.classList.toggle('open', colorFilterOpen);
    options.innerHTML =
        `<div class="color-board" style="--board-hue:${colorBoardHue}" onclick="pickColorFromBoard(event)" title="Pick color"></div>` +
        `<div class="color-hue" onclick="pickHueFromBar(event)" title="Choose hue"></div>` +
        `<div class="color-footer"><span class="color-value">${color || '全部颜色'}</span><button type="button" class="color-clear" onclick="clearColorFilter()">全部颜色</button></div>`;
    if (color) {
        wheel.style.background = color;
    } else {
        wheel.style.background = 'conic-gradient(#f24d4d, #f2c94c, #55b96e, #42a5f5, #9b6df3, #f24d9d, #f24d4d)';
    }
}

function hsvToHex(h, s, v) {
    const c = v * s;
    const x = c * (1 - Math.abs((h / 60) % 2 - 1));
    const m = v - c;
    let r = 0, g = 0, b = 0;
    if (h < 60) [r,g,b] = [c,x,0];
    else if (h < 120) [r,g,b] = [x,c,0];
    else if (h < 180) [r,g,b] = [0,c,x];
    else if (h < 240) [r,g,b] = [0,x,c];
    else if (h < 300) [r,g,b] = [x,0,c];
    else [r,g,b] = [c,0,x];
    return '#' + [r+m,g+m,b+m].map(v=>Math.round(v*255).toString(16).padStart(2,'0')).join('');
}

function pickColorFromBoard(e) {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    const s = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const v = 1 - Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    setColorFilter(hsvToHex(colorBoardHue, s, v), true);
}

function pickHueFromBar(e) {
    e.stopPropagation();
    const rect = e.currentTarget.getBoundingClientRect();
    colorBoardHue = Math.round(Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width)) * 359);
    colorFilterOpen = true;
    document.querySelector('.color-board')?.style.setProperty('--board-hue', colorBoardHue);
}

function setColorFilter(color, immediate=false, options={}) {
    const normalized = normalizeHexColor(color);
    if (!normalized) return;
    colorFilterOpen = false;
    currentFilter.color = normalized;
    currentPage = 1;
    resetGalleryScroll();
    const search = document.getElementById('search');
    if (normalizeHexColor(search.value)) search.value = '';
    renderColorFilter();
    clearTimeout(window._ct);
    saveGalleryView();
    if (options.deferLoad) return;
    if (immediate) loadImages();
    else window._ct = setTimeout(loadImages, 180);
}

function clearColorFilter() {
    if (!currentFilter.color) return;
    currentFilter.color = null;
    colorFilterOpen = false;
    currentPage = 1;
    resetGalleryScroll();
    renderColorFilter();
    loadImages();
}

function toggleColorFilterMenu(e) {
    e?.stopPropagation();
    colorFilterOpen = !colorFilterOpen;
    if (colorFilterOpen && currentFilter.color) {
        colorBoardHue = Math.round(hexToHue(currentFilter.color));
    }
    renderColorFilter();
}

function closeColorFilterMenu() {
    if (!colorFilterOpen) return;
    colorFilterOpen = false;
    renderColorFilter();
}

function setRateFilter(rating) {
    currentFilter.rating = rating;
    currentFilter.tag = null;
    currentPage = 1;
    resetGalleryScroll();
    document.getElementById('search').value = '';
    syncClearSearchBtn();
    saveGalleryView();
    loadImages();
    renderTagBar();
    syncFilterUI();
}

function toggleFormatFilterMenu() {
    document.getElementById('format-filter')?.classList.toggle('open');
}

function setFormatFilter(format) {
    currentFilter.format = format;
    currentPage = 1;
    resetGalleryScroll();
    document.getElementById('search').value = '';
    syncClearSearchBtn();
    document.getElementById('format-filter')?.classList.remove('open');
    renderFormatFilter();
    syncFilterUI();
    saveGalleryView();
    loadImages();
}

function setFilter(key, val) {
    currentFilter[key] = val;
    if (key === 'tag') currentFilter.rating = null;
    if (key === 'rating') currentFilter.tag = null;
    currentPage = 1;
    resetGalleryScroll();
    document.getElementById('search').value = '';
    syncClearSearchBtn();
    syncFilterUI();
    saveGalleryView();
    loadImages();
}

/**
 * 网格上的事件 —— **委托**给网格本身，而不是每张卡片一个监听器。
 *
 * 旧代码给每张卡片装 ``onclick`` / ``ondragstart`` / ``ondragend``。
 * 一页 60 张卡片就是 180 个监听器对象，而且每翻一页就要再造一批 ——
 * 旧的那些随着 ``innerHTML = ''`` 一起被丢掉，但**新建**的开销还在。
 *
 * 现在整个网格只有**一个**点击监听器和一个拖拽监听器。事件从目标
 * 往上冒泡，网格看一眼 ``event.target.closest('.card')`` 就知道是哪
 * 一张卡片。翻页不增加任何监听器。
 */
function bindGridEvents() {
    const grid = document.getElementById('grid');
    if (!grid || grid.__magpieGridBound) return;
    grid.__magpieGridBound = true;

    grid.addEventListener('click', (e) => {
        // The buttons on the card carry their own ``onclick`` (they call
        // ``event.stopPropagation()``), so a click on them never reaches
        // here. What arrives is a click on the card itself.
        const card = e.target.closest && e.target.closest('.card');
        if (!card || !grid.contains(card)) return;
        const imgId = parseInt(card.dataset.imgId, 10);
        if (!imgId) return;
        if (selectMode) { toggleImageSelect(imgId); return; }
        openLightbox(imgId);
    });

    /* 提速：鼠标悬停卡片时提前在后台预载原图（去抖后只预载停留的那一张），点开即是缓存原图、秒开。 */
    let __hoverTimer = null;
    grid.addEventListener('mouseover', (e) => {
        const card = e.target.closest && e.target.closest('.card');
        if (!card || !grid.contains(card)) return;
        const imgId = parseInt(card.dataset.imgId, 10);
        if (!imgId) return;
        clearTimeout(__hoverTimer);
        __hoverTimer = setTimeout(() => {
            if (window._pePreloadImage) window._pePreloadImage(imgId);
        }, 120);
    });

    /* The delegated form of the old ``card.ondragstart`` — one listener
       for the whole grid instead of one per card. The payload is the
       same as it always was. */
    grid.addEventListener('dragstart', (e) => {
        const card = e.target.closest && e.target.closest('.card');
        if (!card || !grid.contains(card)) return;
        const imgId = parseInt(card.dataset.imgId, 10);
        if (!imgId) return;
        internalImageDrag = true;
        dragCounter = 0;
        dropZone.style.display = 'none';
        const filename = card.dataset.imgFilename || '';
        const format = card.dataset.imgFormat || '';
        const fileUrl = window.location.origin + namedFilePath({
            id: imgId, filename,
        });
        const downloadUrl = fileUrl + '?download=1';
        const mime = format ? `image/${String(format).toLowerCase().replace('jpg','jpeg').replace('svg','svg+xml')}` : 'image/png';
        e.dataTransfer.clearData();
        e.dataTransfer.setData('text/plain', `[#${imgId}] ${filename}`);
        e.dataTransfer.setData('text/uri-list', downloadUrl);
        e.dataTransfer.setData('text/html', `<img src="${fileUrl}" alt="${escapeHtml(filename)}">`);
        e.dataTransfer.setData('DownloadURL', `${mime}:${filename}:${downloadUrl}`);
        // The composer needs the library id to attach the picture as a
        // reference image — the plain-text payload above is only a
        // convenience for chat windows and must never reach the prompt.
        e.dataTransfer.setData(GALLERY_REF_MIME, String(imgId));
        e.dataTransfer.effectAllowed = 'copy';
    });

    /* The delegated form of the old ``card.ondragend``. */
    grid.addEventListener('dragend', () => { internalImageDrag = false; });
}

// Shared by loadImages and select-all so both honour the same active filters
function activeFilterParams() {
    const params = new URLSearchParams();
    if (currentFilter.tag) params.set('tag', currentFilter.tag);
    if (currentFilter.rating) params.set('rating', currentFilter.rating);
    if (currentFilter.format) params.set('format', currentFilter.format);
    if (currentFilter.color) params.set('color', currentFilter.color);
    if (currentFilter.folder_id) params.set('folder_id', currentFilter.folder_id);
    const q = document.getElementById('search').value.trim();
    if (q) params.set('search', q);
    return params;
}

async function loadImages() {
    const requestId = ++loadRequestId;
    const grid = document.getElementById('grid');
    const spin = document.getElementById('spinner');
    spin.style.display = 'block';
    // 第 1 页会清空 #grid，浏览器随之把 #appMain.scrollTop 钳回 0。
    // 先记下位置，等网格重建完再放回去（切视图/项目/筛选时由
    // resetGalleryScroll() 显式放行归零）。
    const rebuildsGrid = currentPage === 1 && grid
        && !grid.classList.contains('hidden');
    const scrollAnchor = rebuildsGrid ? captureGalleryScroll() : null;
    const params = new URLSearchParams({page: currentPage, per_page: 60, sort: currentFilter.sort});
    if (currentFilter.tag) params.set('tag', currentFilter.tag);
    if (currentFilter.rating) params.set('rating', currentFilter.rating);
    if (currentFilter.format) params.set('format', currentFilter.format);
    if (currentFilter.color) params.set('color', currentFilter.color);
    if (currentFilter.folder_id) params.set('folder_id', currentFilter.folder_id);
    const q = document.getElementById('search').value.trim();
    if (q) params.set('search', q);
    const data = await fetchJSON('/api/images?' + params);
    if (requestId !== loadRequestId) return;
    // The lightbox walks this data instead of the grid DOM, so arrow-key
    // navigation keeps working even when the grid is hidden by the batch
    // canvas view. Each page appends to the sequence; a fresh first page
    // replaces it.
    if (currentPage === 1) {
        GalleryState.images = Array.isArray(data.images) ? data.images.slice() : [];
    } else if (Array.isArray(data.images)) {
        GalleryState.images = GalleryState.images.concat(data.images);
    }
    if (document.getElementById('lightbox')?.classList.contains('open')) {
        renderLightboxThumbs();
    }
    // The response carries the number of pictures that match the current
    // view. It is only used as a fallback — it counts the pictures that
    // match the *filters*, so a format or colour filter would make it
    // smaller than the size of the project. The folder list below has
    // the real size of the project.
    if (currentFilter.folder_id
        && typeof data.total === 'number'
        && typeof window._lastFolderCount !== 'number') {
        window._lastFolderCount = data.total;
        updateHeaderCount();
    }
    allSelectActive = false;
    renderTopActionBar();
    spin.style.display = 'none';
    if (currentPage === 1) {
        grid.innerHTML = '';
        // The old sentinel is gone with the grid — its observer has to go
        // with it, or it keeps paging the gallery in the background.
        if (sentinelObserver) {
            sentinelObserver.disconnect();
            sentinelObserver = null;
        }
    }
    if (data.images.length === 0 && currentPage === 1) {
        GalleryState.images = [];
        grid.innerHTML = `
        <div class="empty">
            <div style="display:inline-flex; align-items:flex-end; justify-content:center; gap:10px; margin-bottom:16px;">
                <div class="empty-icon" style="margin:0; line-height:1; font-size:52px;">+</div>
                <img src="/static/404.svg" width="120" style="opacity:0.55; user-select:none; -webkit-user-drag:none; margin-bottom:6px;" alt="暂无图片">
            </div>
            <p>暂无图片。拖拽图片到这里导入。</p>
            <p class="hint">或者清除筛选条件查看更多结果</p>
        </div>`;
        renderStats();
        // The progress cards still belong on the canvas even when the
        // gallery has no images yet.
        if (window.MagpieProgressCard) window.MagpieProgressCard.render();
        return;
    }
    data.images.forEach(img => {
        const card = document.createElement('div');
        card.className = 'card selectable' + (selectMode ? ' select-mode' : '');
        card.draggable = true;
        card.dataset.imgId = img.id;
        /* The masonry layout needs the picture's aspect ratio to reserve
           the right amount of room BEFORE the thumbnail arrives — otherwise
           the row would jump around while the pictures load. */
        if (img.width && img.height) {
            const coverW = Number(img.cover_width || img.width);
            const coverH = Number(img.cover_height || img.height);
            card.dataset.masonryRatio = String(coverW / coverH);
        }
        /* The click and the drag are **delegated** to the grid (see
           ``bindGridEvents``) — one listener for the whole grid instead
           of one per card. A page holds 60 cards, so that is 120 fewer
           listener objects, and adding a page does not add any listeners
           at all. */
        card.dataset.imgFilename = img.filename || '';
        card.dataset.imgFormat = img.format || '';
        card.dataset.imgCoverId = String(img.cover_image_id || img.id);
        card.dataset.imgCoverWidth = String(img.cover_width || img.width || '');
        card.dataset.imgCoverHeight = String(img.cover_height || img.height || '');
        card.innerHTML = `
                <div class="card-media">
                <img src="/api/thumb/${img.cover_image_id || img.id}?w=520" loading="lazy" draggable="false" alt="${escapeAttr(img.filename)}"
                     style="background:${escapeAttr(img.dominant_color||'#333')}" onload="this.style.background='transparent'">
                ${img.pinned?'<span class="card-pin-badge" title="已置顶，排在当前文件夹最前面">置顶</span>':''}
                ${img.storage_mode==='reference'?`<span class="card-mode-badge" title="Referenced - not copied">Ref</span>`:''}
                <span class="card-asset-id">#${img.id}</span>
                ${img.ai_generated?`<span class="card-ai-badge" title="这张图片由 AI 生成">AI</span>`:''}
                ${img.has_layers?`<span class="card-layers-badge" title="分层图：包含多个可拆分图层">分层</span>`:''}
                ${img.has_preview_edits?`<span class="card-preview-edit-badge" title="多层任务：在预览里编辑过 ${img.preview_edit_count||''} 次，打开预览在右侧生成信息查看"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m12 2 9 4.9-9 4.9-9-4.9Z"/><path d="m3 11.9 9 4.9 9-4.9"/><path d="m3 16.9 9 4.9 9-4.9"/></svg>${img.preview_edit_count>1?`<b>${img.preview_edit_count}</b>`:''}</span>`:''}
                <div class="card-info">
                    <div class="card-filename">${escapeText(img.filename)}</div>
                    <div class="card-actions">
                        ${selectMode ? '' : `<button class="card-action-btn is-pin${img.pinned?' is-on':''}" onclick="event.stopPropagation();toggleImagePin(${img.id}, ${img.pinned ? 'true' : 'false'});" title="${img.pinned?'取消置顶':'置顶到当前文件夹第一张'}" aria-label="${img.pinned?'取消置顶':'置顶'}">${img.pinned?PIN_ON_ICON:PIN_OFF_ICON}<span>${img.pinned?'取消置顶':'置顶'}</span></button>`}
                        <button class="card-action-btn" onclick="event.stopPropagation();copyImageToAgent(${img.id});">复制引用</button>
                        <button class="card-action-btn" onclick="event.stopPropagation();fillImageToInputBar(${img.id});" title="作为参考图附加到 AI 输入栏（不会修改提示词）">填入输入栏</button>
                        <button class="card-action-btn" onclick="event.stopPropagation();openLightbox(${img.id});">查看 / 评分</button>
                        <button class="card-action-btn" onclick="event.stopPropagation();downloadImage(${img.id}, '${escapeAttrJs(img.filename || ('image-' + img.id))}');" title="下载原图到本地">下载</button>
                        <button class="card-action-btn" onclick="event.stopPropagation();referenceImageToChat(${img.id});" title="把这张图引用到右侧对话助手">@ 引用到对话</button>
                        ${img.ai_generated?`<button class="card-action-btn is-regenerate" onclick="event.stopPropagation();regenerateImage(${img.id});" title="以这张图的提示词再次生成（与队列的「以当前提示词再次生成」一致）">再来一次</button>`:''}
                        <button class="card-action-btn is-danger" onclick="event.stopPropagation();askCardDelete(${img.id}, this);" title="从图库中移除这张图片（文件仍保留在磁盘上）">删除</button>
                    </div>
                    <div class="card-meta">
                        ${img.rating>0?'<span class="stars">'+starsFor(img.rating)+'</span>':''}
                        <span>${img.width||'?'}×${img.height||'?'}</span>
                        <span>${img.format||'file'}</span>
                        <span>${img.storage_mode==='managed'?'图库':'来源'}</span>
                    </div>
                    <div class="card-tags">
                        ${img.folder_name?`<span class="lb-tag" style="background:rgba(255,255,255,.16);border-color:rgba(255,255,255,.18);color:#fff;">${escapeText(img.folder_name)}</span>`:''}
                        ${img.tags.slice(0,4).map(t=>`<span class="lb-tag" style="background:rgba(255,255,255,.16);border-color:rgba(255,255,255,.18);color:#fff;">${escapeText(t)}</span>`).join('')}
                    </div>
                </div>
            </div>`;
        grid.appendChild(card);
        /* The AI pill has to sit right after the id pill. The id pill's
           width depends on the number of digits, so its position is
           measured instead of guessed.

           This has to happen AFTER the card is in the DOM — before
           that the id pill has no layout, so its measured width is 0
           and the AI pill would land on top of it.

           The measurement is **deferred** to the end of the batch: reading
           ``offsetLeft``/``offsetWidth`` forces a synchronous layout, and
           doing it inside the loop means one forced reflow per card (60
           for a full page). The cards are all in the DOM by then, so one
           measurement pass at the end of the batch costs one reflow
           instead of sixty. */
        pendingBadgeCards.push(card);
    });
    measureCardBadges();
    // Infinite scroll
    if (data.images.length === 60) {
        const sentinel = document.createElement('div');
        sentinel.id = 'sentinel';
        sentinel.style.height='1px';
        /* The sentinel is a scroll trigger, not a card — the masonry
           layout must not give it a cell of its own. */
        sentinel.setAttribute('data-masonry-ignore', '');
        const oldSentinel = document.getElementById('sentinel');
        if (oldSentinel && oldSentinel.parentNode) {
            oldSentinel.parentNode.removeChild(oldSentinel);
        }
        grid.appendChild(sentinel);
        // One observer for the whole gallery — the previous one was
        // disconnected when the grid was rebuilt.
        if (sentinelObserver) sentinelObserver.disconnect();
        sentinelObserver = new IntersectionObserver((e)=>{
            if (e[0].isIntersecting) { currentPage++; loadImages(); }
        }, {threshold: 0.1});
        sentinelObserver.observe(sentinel);
    }
    // The grid is a CSS Grid with computed row spans — the new cards
    // have to be placed before they are visible.
    if (window.MagpieMasonry) window.MagpieMasonry.layout(grid);
    renderColorFilter();
    renderStats();
    syncFilterUI();
    updateSelectionUI();
    // The gallery refresh wipes the grid, so the generation progress
    // cards have to be put back (OpenTu keeps its anchor on the canvas
    // across re-renders).
    //
    // 这里**不再**排一次版 —— 旧代码在 ``render()`` 之后又排了一次，
    // 于是每次载入都要把整个网格重排两遍（第二遍的和第一遍的结果
    // 完全一样：进度卡自己就会在插入之后排一次版，见
    // ``progress-card.js``）。
    //
    // 一次重排要读 60 张卡片的 computed style —— 少一次就少一次
    // 强制同步重排。
    if (window.MagpieProgressCard) window.MagpieProgressCard.render();
    restoreGalleryScroll(scrollAnchor);
}

function namedFilePath(img) {
    return `/api/file/${img.id}/${encodeURIComponent(img.filename || 'image')}`;
}

function setLightboxAmbient(imageId, fallbackColor) {
    const ambient = document.getElementById('lb-ambient');
    const layer = document.getElementById('lb-ambient-image');
    if (!ambient || !layer) return;
    const id = Number(imageId || 0);
    ambient.style.setProperty('--lb-ambient-color', fallbackColor || '#2a2524');
    if (!id) {
        layer.style.backgroundImage = '';
        delete layer.dataset.imageUrl;
        return;
    }
    /* 氛围光只是背后一张模糊的背景：用和图库网格、右侧栏同一个 w=520，
       这样同一张图的缩略图只生成一次、也只缓存一份，开预览时几乎立刻就有。 */
    const url = `/api/thumb/${encodeURIComponent(id)}?w=520`;
    if (layer.dataset.imageUrl === url) return;
    layer.dataset.imageUrl = url;
    layer.style.backgroundImage = `url("${url}")`;
}

function lightboxEditLocked() {
    const s = window.MagpieLightboxEdit && window.MagpieLightboxEdit.state;
    if (s && (s.editMode || s.committing)) return true;
    const lb = document.getElementById('lightbox');
    return !!(lb && (lb.classList.contains('lb-blur-dock-mode')
        || lb.classList.contains('lb-layer-dock-mode')));
}

/**
 * 当前预览的「来源」。
 *
 * 灯箱不只有图库一个入口：批量画布里点结果图 / 参考图也走它。图库里
 * 缩略条和方向键的序列就是网格的数据集，但画布模式下那批图跟用户正
 * 在看的东西没关系。所以画布在 ``window.MagpiePreviewHost`` 上注册自
 * 己的一份（``items()`` / ``coverFor()`` / ``onClosed()``），这里只在
 * 当前视图是批量画布时才用它。
 */
function previewSourceHost() {
    const host = window.MagpiePreviewHost;
    if (!host) return null;
    if (typeof currentView === 'undefined' || currentView !== 'batch') return null;
    return host;
}

function renderLightboxThumbs(extra) {
    const track = document.getElementById('lb-thumbstrip-track');
    if (!track) return;
    const seen = new Set();
    const items = [];
    const host = previewSourceHost();
    const source = host && typeof host.items === 'function'
        ? (host.items() || [])
        : (GalleryState.images || []);
    source.concat(extra ? [extra] : []).forEach((img) => {
        const id = Number(img && img.id);
        if (!Number.isFinite(id) || id <= 0 || seen.has(id)) return;
        seen.add(id);
        const coverId = Number(img.cover_image_id || img.coverId || id);
        items.push({
            id,
            coverId,
            thumbId: coverId,
            filename: String(img.filename || ('#' + id)),
            version: _peDetailVersion(coverId),
        });
    });
    const canonical = items.slice().sort((a, b) => a.id - b.id);
    const signature = canonical.map((item) => [item.id, item.thumbId, item.filename, item.version].join(':')).join('|');
    /* 签名变了就必须重建：以前只在第一次写签名，从图库切到画布（或画布
       换了卡）之后缩略条永远停在上一次的内容上。 */
    if (track.dataset.lbStripSig !== signature) {
        track.dataset.lbStripSig = signature;
        track.innerHTML = items.map((item) => {
            const thumbId = Number.isFinite(item.thumbId) && item.thumbId > 0 ? item.thumbId : item.id;
            return `<button type="button" class="lb-thumb" data-lb-thumb-id="${item.id}" data-lb-thumb-src="/api/thumb/${thumbId}?w=160" role="tab" title="${escapeAttr(item.filename)}" aria-label="${escapeAttr(item.filename)}">
            <img src="/api/thumb/${thumbId}?w=160" alt="" loading="lazy" fetchpriority="low" decoding="async" draggable="false">
        </button>`;
        }).join('');
    }
    markLightboxThumb(true);
}

function markLightboxThumb(center) {
    const strip = document.getElementById('lb-thumbstrip');
    const track = document.getElementById('lb-thumbstrip-track');
    if (!strip || !track) return;
    const current = Number(window._lbCurrentId || 0);
    const active = track.querySelector(`[data-lb-thumb-id="${current}"]`);
    if (track.dataset.lbActiveId !== String(current) || center) {
        track.querySelectorAll('[data-lb-thumb-id].is-active').forEach((btn) => {
            btn.classList.remove('is-active');
            btn.removeAttribute('aria-selected');
        });
        if (active) {
            active.classList.add('is-active');
            active.setAttribute('aria-selected', 'true');
        }
        track.dataset.lbActiveId = String(current);
    }
    const buttons = Array.from(track.querySelectorAll('[data-lb-thumb-id]'));
    const prevBtn = document.getElementById('lb-thumb-prev');
    const nextBtn = document.getElementById('lb-thumb-next');
    if (prevBtn) prevBtn.classList.toggle('has-target', !!active && active !== buttons[0]);
    if (nextBtn) nextBtn.classList.toggle('has-target', !!active && active !== buttons[buttons.length - 1]);
    strip.classList.toggle('is-locked', lightboxEditLocked());
    if (active && center) {
        const target = active.offsetLeft - (track.clientWidth - active.offsetWidth) / 2;
        track.scrollTo({left: Math.max(0, target), behavior: 'auto'});
    }
}

function _peRememberLoadedImage(imageId) {
    const lbImg = document.getElementById('lb-img');
    if (lbImg) lbImg.dataset.loadedId = String(Number(imageId || 0));
}

function __cardElSafe(imageId) {
    return document.querySelector(`[data-img-id="${Number(imageId)}"]`);
}

async function openLightbox(id, options) {
    const numericId = Number(id);
    if (!Number.isFinite(numericId)) return;
    const refreshOnly = !!(options && options.refreshDetails);
    const retryLoad = !!(options && options.retry);
    let lightbox, lbImg;
    if (refreshOnly) {
        lightbox = document.getElementById('lightbox');
        lbImg = document.getElementById('lb-img');
        if (!lightbox || !lightbox.classList.contains('open') || !lbImg
            || Number(window._lbCurrentId) !== numericId) return;
    }

    window._lbCurrentId = numericId;
    GalleryState.activeImageId = numericId;
    // 记住打开时所在的视图 / 预览源 —— 若期间助手异步切到了画布，
    // 关灯箱仍按原来的来源刷新图库，不会漏掉刚改的评分 / 备注 / 删除。
    _peState.openSourceView = currentView;
    _peState.openSourceHost = previewSourceHost();
    setLightboxInfoPopover(false);
    const openSeq = ++_peState.openSeq;

    if (!refreshOnly) {
        lightbox = document.getElementById('lightbox');
        lbImg = document.getElementById('lb-img');
        const opening = lightbox && !lightbox.classList.contains('open');
        if (!lightbox || !lbImg) return;
        if (opening) {
            _peState.returnFocus = document.activeElement;
            if (lightbox.setAttribute) lightbox.setAttribute('aria-modal', 'true');
        }
        /* Build the thumbnail strip only on the first open; navigation only
           moves the highlight. This used to rebuild every thumbnail on each
           open, delaying the picture itself. */
        if (opening || !document.querySelector('#lb-thumbstrip-track [data-lb-thumb-id]')) {
            renderLightboxThumbs();
        } else {
            markLightboxThumb(true);
        }

        /* 卡片上已经挂着正确的原图且预览已打开：只切高亮，不重复初始化。 */
        const loadedId = Number(lbImg.dataset.loadedId || 0);
        const visibleId = loadedId || Number(lbImg.dataset.fullId || 0);
        if (!opening && !retryLoad && visibleId === numericId) return;

        /* 原图直读磁盘是最快的路径：先打开预览并直接挂原图，
           详情/文件夹列表随后补上 —— 不再先等详情接口、也不再绕缩略图。 */
        lightbox.classList.add('open');
        _peState.previewOpen = true;
        hideComposerForPreview();
        markLightboxThumb(true);
        const __seq = ++_peState.stageSeq;
        /* 封面 id：画布模式下由画布自己给（卡片没有图库网格那种
           [data-img-id] 节点），图库里才退回网格卡片上的封面。 */
        const __host = previewSourceHost();
        const __hostCover = __host && typeof __host.coverFor === 'function'
            ? Number(__host.coverFor(numericId) || 0) : 0;
        const __initialId = __hostCover
            || Number(__cardElSafe(numericId)?.dataset.imgCoverId || numericId);
        _peState.stageImageId = __initialId;
        _peState.stageTaskId = null;
        _peState.manualStage = __initialId !== numericId;
        lbImg.style.background = '#333';
        lbImg.onload = () => {
            if (_peState.stageSeq === __seq) {
                _peRememberLoadedImage(__initialId);
                _peOnStageLoaded(lbImg);
            }
        };
        lbImg.onerror = () => {
            if (_peState.stageSeq !== __seq) return;
            lbImg.style.background = '#2a1818';
            const retry = document.getElementById('lb-load-retry');
            if (retry) {
                retry.hidden = false;
                retry.onclick = () => {
                    retry.hidden = true;
                    openLightbox(numericId, {retry: true});
                };
            }
            showToast('图片加载失败，请点击图片上的重试');
        };
        lbImg.decoding = 'async';
        /* 大图是这个预览的主体：给它最高优先级，别让缩略条、氛围光
           的请求插在前面。 */
        try { lbImg.fetchPriority = 'high'; } catch (_e) { /* 老浏览器 */ }
        lbImg.removeAttribute('data-loaded-id');
        lbImg.src = `/api/file/${__initialId}`;
        if (lbImg.complete && lbImg.naturalWidth) {
            _peRememberLoadedImage(__initialId);
            _peOnStageLoaded(lbImg);
        }
    }

    /* 详情/文件夹接口在预览已可见后补齐；只刷新详情时完全跳过图片与工具初始化。 */
    const cached = _peState.detailCache.get(numericId);
    if (!refreshOnly && cached && cached.folders) {
        _applyLightboxDetails(cached.img, cached.folders, numericId, false, openSeq);
        return;
    }
    let img, folders;
    try {
        if (refreshOnly && cached) {
            img = await fetchJSON(`/api/images/${numericId}`);
            /* 缓存里的文件夹列表可能刚被 _peInvalidateFolderOptions 清掉。 */
            folders = cached.folders || await _peFolderOptions();
        } else {
            [img, folders] = await Promise.all([
                fetchJSON(`/api/images/${numericId}`),
                _peFolderOptions(),
            ]);
        }
    } catch (_e) {
        if (openSeq !== _peState.openSeq) return;
        showToast('预览详情加载失败；图片仍可正常查看');
        if (!(GalleryState.images || []).some((item) => Number(item && item.id) === numericId)) {
            renderLightboxThumbs({id: numericId, cover_image_id: numericId, filename: '#' + numericId});
        }
        const infoBody = document.getElementById('lb-info-body');
        if (infoBody) {
            infoBody.innerHTML = '<div class="lb-info-error">预览详情加载失败。' +
                '<button type="button" class="lb-info-retry" id="lb-info-retry">重试</button></div>';
            const retry = document.getElementById('lb-info-retry');
            if (retry) retry.onclick = () => openLightbox(numericId, {refreshDetails: true});
        }
        return;
    }
    if (openSeq !== _peState.openSeq || (!refreshOnly && Number(window._lbCurrentId) !== numericId)) return;
    _peState.detailCache.set(numericId, {img, folders: folders || []});
    _applyLightboxDetails(img, folders || [], numericId, refreshOnly, openSeq);
}

function _applyLightboxDetails(img, folders, id, refreshOnly, openSeq) {
    const numericId = Number(id);
    const lightbox = document.getElementById('lightbox');
    const lbImg = document.getElementById('lb-img');
    if (!lightbox || !lbImg || openSeq !== _peState.openSeq) return;
    if (img.dominant_color) lbImg.style.background = img.dominant_color;
    // Keep the ambient layer empty until the full picture has loaded: the
    // 480px ambient thumb used to be fetched in parallel with the original
    // and competed with it for bandwidth and decode time on first open.
    if (lbImg.complete && lbImg.naturalWidth) {
        setLightboxAmbient(Number(img.cover_image_id || numericId), img.dominant_color);
    }
    if (!document.querySelector('#lb-thumbstrip-track [data-lb-thumb-id]')
        || (img.id && !document.querySelector(`#lb-thumbstrip-track [data-lb-thumb-id="${numericId}"]`))) {
        renderLightboxThumbs(img);
    } else {
        markLightboxThumb(true);
    }
    const titleEl = document.getElementById('lb-title');
    if (titleEl) titleEl.textContent = img.filename || ('#' + numericId);
    const favBtn = document.getElementById('lb-favorite');
    if (favBtn) favBtn.classList.toggle('is-on', Number(img.rating || 0) >= 5);
    const lbAiBadge = document.getElementById('lb-ai-badge');
    if (lbAiBadge) lbAiBadge.hidden = true;
    const hasLayers = Array.isArray(img.layers) && img.layers.length > 1;
    const enterLayersBtn = document.getElementById('lb-enter-layers');
    if (enterLayersBtn) {
        enterLayersBtn.title = hasLayers
            ? `查看图层（共 ${img.layers.length} 层）`
            : '拆分图层（若尚未拆分）';
        enterLayersBtn.dataset.hasLayers = hasLayers ? '1' : '0';
    }
    /* 对比：底图可在生成信息参考图里切换，默认第一张（下标 0）；只保存
       有可用全图地址的参考图，无参考图（导入图 / 纯文生图）时按钮置灰。
       下标只在本次灯箱会话内有效：切图时复位 0，refreshOnly（同图刷新
       详情）保留当前选择。生成图一侧仍是舞台上正在显示的那张。 */
    const allCompareRefs = (img.generation && Array.isArray(img.generation.refs)) ? img.generation.refs : [];
    const compareRefs = allCompareRefs.filter((ref) => generationRefFullUrl(ref));
    window._lbCompareRefs = compareRefs;
    if (!refreshOnly || window._lbCompareRefIndex == null) {
        window._lbCompareRefIndex = 0;
    }
    if (!(window._lbCompareRefIndex >= 0 && window._lbCompareRefIndex < compareRefs.length)) {
        window._lbCompareRefIndex = 0;
    }
    const compareRef = compareRefs.length ? compareRefs[window._lbCompareRefIndex] : null;
    window._lbCompareRef = compareRef;
    const enterCompareBtn = document.getElementById('lb-enter-compare');
    if (enterCompareBtn) {
        const compareOk = !!(compareRef && generationRefFullUrl(compareRef));
        enterCompareBtn.disabled = !compareOk;
        enterCompareBtn.classList.toggle('is-disabled', !compareOk);
        enterCompareBtn.title = compareOk
            ? `与底图对比：${((compareRef && compareRef.name) || '').trim() || ('参考图 ' + (window._lbCompareRefIndex + 1))}`
            : '这张图没有底图记录（导入图或纯文生图）';
    }
    const infoBody = document.getElementById('lb-info-body');
    if (infoBody) infoBody.innerHTML = renderLightboxInfo(img, folders, numericId);
    const railEl = document.getElementById('lb-info-rail');
    const railList = document.getElementById('lb-rail-list');
    window._lbCurrentDetail = img;
    if (railEl && railList) {
        railList.innerHTML = renderLightboxRail(img, numericId);
        setLightboxRail(lightboxRailOpen());
    }
    if (window.MagpiePreviewEdits && typeof window.MagpiePreviewEdits.resetForImage === 'function') {
        window.MagpiePreviewEdits.resetForImage(img, numericId);
    }
    if (refreshOnly) return;

    const lbStage = document.getElementById('lb-stage');
    window._lbCurrentId = numericId;
    window._lbCurrentLayers = hasLayers ? img.layers : null;
    exitLightboxLayers({restoreBlur: false});
    exitLightboxCompare({restoreBlur: false});

    const rail = document.getElementById('lb-tool-rail');
    const railBody = document.getElementById('lb-tool-rail-body');
    window.renderToolRail = function (kind) {
        if (!railBody) return;
        if (kind === 'crop' && window.MagpieCropTool) {
            railBody.innerHTML = MagpieCropTool.getDockHTML();
            if (typeof MagpieCropTool.bindDock === 'function') MagpieCropTool.bindDock();
        } else if (window.MagpieBlurTool) {
            railBody.innerHTML = MagpieBlurTool.sidebarHTML();
            if (typeof MagpieBlurTool.bindUI === 'function') MagpieBlurTool.bindUI();
        }
    };
    if (rail && railBody && window.MagpieBlurTool && railBody.dataset.lbRailKind !== 'blur') {
        window.renderToolRail('blur');
        railBody.dataset.lbRailKind = 'blur';
    }
    if (rail) rail.hidden = true;
    window._lbImgMeta = {filename: img.filename, folder_id: img.folder_id, width: img.width, height: img.height};
    window._lbCurrentImage = {width: img.width, height: img.height, id: numericId};
    if (window.MagpieBlurTool) MagpieBlurTool.open(_peState.stageImageId || numericId, lbImg, window._lbImgMeta);
    if (window.MagpieCropTool) MagpieCropTool.open(_peState.stageImageId || numericId, lbImg, window._lbImgMeta);

    const bar = window.MagpieInputBar;
    const currentModel = (bar && bar.state && bar.state.model) || '';
    const generationParams = (bar && typeof bar.outgoingParams === 'function') ? bar.outgoingParams() : {};
    if (window.MagpieLightboxEdit) {
        MagpieLightboxEdit.open(numericId, lbImg, {
            layers: hasLayers ? img.layers : null,
            model: currentModel,
            generationParams: generationParams,
            folderId: (typeof currentFilter !== 'undefined' && currentFilter.folder_id) || img.folder_id,
            onCommitted: (payload) => {
                if (window.MagpiePreviewEdits && typeof window.MagpiePreviewEdits.register === 'function') {
                    window.MagpiePreviewEdits.register(payload, numericId);
                }
            },
        });
        const __stageId = _peState.stageImageId || numericId;
        if (__stageId !== numericId && MagpieLightboxEdit.setStageImage) {
            try { MagpieLightboxEdit.setStageImage(__stageId, lbImg); } catch (_e) {}
            if (lbImg.complete && lbImg.naturalWidth && MagpieLightboxEdit.syncStageSize) {
                try { MagpieLightboxEdit.syncStageSize(); } catch (_e) {}
            }
        }
    }
    const authoritativeCoverId = Number(img.cover_image_id || numericId);
    if (authoritativeCoverId !== numericId) {
        const __stageSeq = ++_peState.stageSeq;
        const __stageImg = document.getElementById('lb-img');
        if (__stageImg) {
            __stageImg.onload = () => { if (_peState.stageSeq === __stageSeq) _peOnStageLoaded(__stageImg); };
        }
        _peShowStageImage(authoritativeCoverId, _peState.stageTaskId || null);
    } else {
        _peMarkStageCard();
    }
    _peScrollRailToBottom();
}

/**
 * The lightbox info panel (ⓘ): generation provenance, file facts, rating,
 * note, folder, tags and the layer actions. It replaces the old always-on
 * right sidebar.
 */
function renderLightboxInfo(img, folders, id) {
    const palette = Array.isArray(img.palette) ? img.palette : [];
    const tags = Array.isArray(img.tags) ? img.tags : [];
    const folderOpts = folders.map(f=>`<option value="${f.id===null?'null':f.id}" ${(img.folder_id||null)===(f.id===null?null:f.id)?'selected':''}>${f.id===null?'未分类':escapeText(f.name)}</option>`).join('');
    const currentFolder = folders.find(f => (img.folder_id || null) === (f.id === null ? null : f.id));
    const fmt = (img.format || '').toUpperCase();
    const sizeMb = (img.file_size/1024/1024).toFixed(1);
    const updatedAgo = img.updated_at || img.imported_at || '';
    const hasLayers = Array.isArray(img.layers) && img.layers.length > 1;
    return `
        ${renderGenerationInfo(img.generation)}
        <div class="field-group">
            <div class="field-label"><strong>文件名</strong><span>失焦保存</span></div>
            <input class="lb-filename" value="${escapeAttr(img.filename)}"
                   onkeydown="if(event.key==='Enter'){event.preventDefault();renameImage(${id},this.value);this.blur();}"
                   onchange="renameImage(${id},this.value)">
        </div>
        <div class="lb-meta">
            <span>${img.width}×${img.height} · ${fmt || '?'} · ${sizeMb}MB</span>
            <span>${img.storage_mode==='managed'?'已复制到图库':'原位置引用'}</span>
            ${updatedAgo?`<span>更新时间: ${updatedAgo}</span>`:''}
        </div>
        <div class="ref-line" title="在 Codex 对话中使用">
            <span>引用</span>
            <span class="ref-code">[#${id}]</span>
            <button class="ref-copy" onclick="copyImageToAgent(${id})">复制</button>
        </div>
        ${palette.length>0?`<div class="lb-palette">${palette.map(c=>`<div class="swatch" style="background:${escapeAttr(c)}" title="双击复制 ${escapeAttr(c)}" ondblclick="copyColor('${escapeAttrJs(c)}')"></div>`).join('')}</div>`:''}
        <div class="lb-stars" id="lb-stars">
            ${[1,2,3,4,5].map(s=>`<button onclick="rateImage(${id},${s})" class="${s<=img.rating?'filled':''}">★</button>`).join('')}
        </div>
        <div class="field-group">
            <div class="field-label"><strong>备注</strong><span>失焦自动保存</span></div>
            <textarea class="lb-note" placeholder="Notes..." onchange="noteImage(${id},this.value)">${escapeText(img.note)}</textarea>
        </div>
        <div class="field-group">
            <div class="field-label"><strong>文件空间</strong><span>当前: ${currentFolder ? escapeText(currentFolder.name) : '未分类'}</span></div>
            <select id="lb-folder-${id}" onchange="moveToFolder(${id},this.value)" class="folder-select">
                <option value="">选择目标位置...</option>
                ${folderOpts}
            </select>
        </div>
        <div class="lb-tags" id="lb-tags">
            ${tags.map((t,i)=>`<span class="lb-tag">${escapeText(t)}<span class="x" data-untag="${escapeAttr(t)}" data-image-id="${id}">×</span></span>`).join('')}
        </div>
        <input class="tag-input" placeholder="添加标签..." onkeydown="if(event.key==='Enter'){tagImage(${id},this.value);this.value='';}">
        <div class="button-row">
            <button class="action-btn" onclick="copyImageToAgent(${id})">复制引用</button>
            <button class="action-btn dim" onclick="copyImageBlob(${id})">复制图片</button>
        </div>
        <div class="button-row">
            <button class="btn btn-accent" onclick="event.stopPropagation();downloadImage(${id},'${escapeAttrJs(img.filename)}')">下载</button>
            <button class="action-btn dim" onclick="event.stopPropagation();showFile(${id})">显示文件</button>
        </div>
        <div id="image-delete-area">
            <button class="btn btn-danger" onclick="showDeleteImageConfirm(${id})">删除</button>
        </div>
    `;
}

/**
 * The generation rail on the right of the lightbox.
 *
 * The reference lays the provenance out as stacked cards — a thumbnail with
 * the prompt underneath, small meta type below that — and grows the stack up
 * from the bottom edge. The same shape is used here, except the cards
 * describe the picture that is currently open instead of a history list.
 */
function renderLightboxRail(img, id) {
    const gen = img.generation || null;
    const prompt = gen ? String(gen.prompt || '').trim() : '';
    const refs = gen && Array.isArray(gen.refs) ? gen.refs : [];
    const modelMeta = gen ? [gen.provider, gen.model].filter(Boolean).join(' · ') : '';
    const cards = [];

    /* The picture itself first, then — right under it — the reference
       images it was built from, then the prompt. The card is the place to
       check the picture whole, so nothing is cropped: the thumbnail keeps
       the file's own aspect ratio and only its width is capped.

       The rail is 292px wide, so even a 2x screen needs ~584px: ``w=520``
       stays sharp, while a 900px WebP took ~130ms to encode (520 takes
       ~51ms) and almost twice the bytes. */
    const thumbUrl = `/api/thumb/${id}?w=520`;
    const refThumbs = refs.map((ref, index) => {
        const url = generationRefUrl(ref);
        const name = ((ref && ref.name) || '').trim() || `参考图 ${index + 1}`;
        return url
            ? `<span class="lb-rail-ref lb-ref-fill" title="点击填入预览输入栏：${escapeAttr(name)}" role="button" tabindex="0" ${_refFillAttrs(ref, name)}>
                   <img src="${escapeAttr(url)}" alt="${escapeAttr(name)}" loading="lazy"
                        onerror="this.parentElement.classList.add('lb-rail-ref--broken')">
               </span>`
            : `<span class="lb-rail-ref" title="${escapeAttr(name)}">无图</span>`;
    }).join('');

    cards.push(`<article class="lb-rail-card" data-pe-img="${escapeAttr(id)}">
        <span class="lb-rail-card__media"><button type="button" class="lb-rail-card__thumb" title="在左侧大图显示这张图" data-pe-show="${escapeAttr(id)}" data-pe-show-task=""><img src="${escapeAttr(thumbUrl)}" alt="" decoding="async" draggable="false"></button>${typeof _peHoverToolbar === 'function' ? _peHoverToolbar(id, img.hiddenInGallery || img.hidden_in_gallery || 0, img.filename || '') : ''}</span>
        ${refs.length ? `<div class="lb-rail-refs">${refThumbs}</div>` : ''}
        ${prompt ? `<div class="lb-rail-card__prompt-block">
            <div class="lb-rail-card__prompt-main">
                <p class="lb-rail-card__prompt" title="点击展开 / 收起提示词">${escapeHtml(prompt)}</p>
                <div class="lb-rail-card__prompt-actions">
                ${img.ai_generated ? `<button type="button" class="lb-rail-card__regen-btn" data-pe-regen="${escapeAttr(id)}" title="再来一次" aria-label="再来一次">${REGEN_ICON}</button>` : `<button type="button" class="lb-rail-card__copy lb-rail-card__copy-icon" data-prompt="${escapeAttr(prompt)}" title="复制提示词" aria-label="复制提示词">${COPY_ICON}</button>`}
                </div>
            </div>
        </div>` : `<div class="lb-rail-card__meta"><span>${img.ai_generated ? '无提示词记录' : '导入的图片'}</span></div>`}
    </article>`);

    /* Nothing else follows: model, provider, file name, size and rating are
       deliberately *not* repeated here — the top bar carries the file name,
       ⓘ carries the numbers, and the reference's right column stops at the
       prompt. */
    return cards.join('');
}

/* ══════════════════════════════════════════════════════════════════
   预览编辑的生成信息（右侧追加卡 + 左侧大图进度图）

   在预览里点「编辑」发送（局部编辑浮层、或编辑模式下的底部输入栏）
   都会入队，并且任务参数带 ``previewEdit`` + ``sourceImageId``。
   这类任务的-result 不单独进图库网格，而是挂在被编辑原图的右侧
   生成信息下面：一张卡一层编辑，生成中时卡面和左侧大图都显示
   同一张生成任务进度图，完成后右侧卡换成结果图。
   ══════════════════════════════════════════════════════════════════ */
const _peState = { timer: null, railSig: '', railStructSig: '', stageSig: '', bound: false,
    stageImageId: null, stageTaskId: null, prevStatus: {}, manualStage: false,
    stageSeq: 0, openSeq: 0, fullPreloaded: new Set(), scrollRailBottom: false,
    detailCache: new Map(), previewOpen: false, returnFocus: null, coverSaveSeq: 0,
    coverSavePending: null, coverSkipSource: 0 };

function _peDetailVersion(id) {
    const cached = _peState.detailCache.get(Number(id));
    return cached && cached.img ? cached.img.updated_at || cached.img.imported_at || '' : '';
}

/* 文件夹下拉的选项：预览每次打开都要用它填 ⓘ 面板的 <select>，但文件夹
   极少变化，没必要每次点开图片都重新请求一遍。缓存到文件夹增删改为止
   （loadFolders(true) / 移动图片时调用 _peInvalidateFolderOptions）。 */
let _peFolderOptionsPromise = null;
function _peFolderOptions() {
    if (!_peFolderOptionsPromise) {
        _peFolderOptionsPromise = fetchJSON('/api/folder-options').catch(() => {
            _peFolderOptionsPromise = null;
            return [];
        });
    }
    return _peFolderOptionsPromise;
}
function _peInvalidateFolderOptions() {
    _peFolderOptionsPromise = null;
    /* 详情缓存里也存着当时那份文件夹列表：一并丢掉，否则下拉框会一直
       显示改名 / 删除之前的旧选项。图片详情本身留着，下次打开只补文件夹。 */
    try {
        _peState.detailCache.forEach((entry) => {
            if (entry) entry.folders = null;
        });
    } catch (_e) { /* noop */ }
}

/* 原图走 /api/file 直读磁盘（带 1 天缓存头）：悬停时只提前预载这一张原图，
   点开/切换时直接命中缓存。不再经缩略图接口二次缩放、也不做离屏换图，
   避免多一轮解码和与当前大图抢带宽（上次那样反而更慢）。 */
function _pePreloadFull(id) {
    const nid = Number(id || 0);
    if (!nid || _peState.fullPreloaded.has(nid)) return;
    _peState.fullPreloaded.add(nid);
    const pre = new Image();
    pre.decoding = 'async';
    pre.src = `/api/file/${nid}`;
}
window._pePreloadImage = function (id) { _pePreloadFull(id); };
function _peScrollRailToBottom() {
    const list = document.getElementById('lb-rail-list');
    if (!list) return;
    const apply = () => { list.scrollTop = list.scrollHeight; };
    apply();
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(apply);
}
function _peOnStageLoaded(lbImg) {
    if (!lbImg) return;
    lbImg.style.background = 'transparent';
    setLightboxAmbient(Number(_peState.stageImageId || window._lbCurrentId || 0),
        (window._lbCurrentDetail && window._lbCurrentDetail.dominant_color) || '');
    const ec = document.getElementById('lb-edit-canvas');
    if (ec) { ec.hidden = true; try { const x = ec.getContext('2d'); x && x.clearRect(0, 0, ec.width, ec.height); } catch(_e){} }
    const bc = document.getElementById('lb-blur-canvas');
    if (bc) bc.hidden = true;
    if (window.MagpieLightboxEdit && MagpieLightboxEdit.state && MagpieLightboxEdit.state.editMode) {
        try { if (MagpieLightboxEdit.syncStageSize) MagpieLightboxEdit.syncStageSize(); } catch(_e){}
        try { MagpieLightboxEdit.refresh(); } catch(_e){}
    }
    syncEditComposerLayout();
}

/* 右侧被用户手动关掉的生成记录（失败任务的「关闭」按钮）——持久化在
   localStorage 里，重新打开这张原图时也不再冒出来。 */
const _PE_DISMISSED_KEY = 'magpie.preview_edit.dismissed';
function _peLoadDismissed() {
    try {
        const parsed = JSON.parse(localStorage.getItem(_PE_DISMISSED_KEY) || '{}');
        return (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (_e) { return {}; }
}
const _peDismissed = _peLoadDismissed();
function _peDismissPreviewTask(taskId) {
    if (!taskId) return;
    _peDismissed[String(taskId)] = true;
    try { localStorage.setItem(_PE_DISMISSED_KEY, JSON.stringify(_peDismissed)); } catch (_e) { /* 私密模式 */ }
    /* 先把当前 DOM 里的这张卡直接摘掉：别只等 _peSyncRail 按签名判断
       重建——签名没变/定时同步再跑一次时，旧的失败卡会被当成「没变化」
       原样留住或重新画回来，看起来就像关闭按钮点了没反应。摘掉之后
       同步只按已过滤的列表重画，不会把它带回来。 */
    document.querySelectorAll('[data-pe-task]').forEach((card) => {
        if (card.getAttribute('data-pe-task') === String(taskId)) card.remove();
    });
    const stageBox = document.getElementById('lb-gen-progress');
    const stageCard = stageBox && stageBox.querySelector('[data-cgc-card]');
    if (stageCard && stageCard.getAttribute('data-cgc-card') === String(taskId)) {
        stageBox.hidden = true;
        stageBox.innerHTML = '';
        const frame = document.getElementById('lb-frame');
        if (frame) frame.classList.remove('has-gen-progress');
        _peState.stageSig = '';
    }
    _peState.railSig = '';
    _peState.railStructSig = '';
    _peSyncRail();
}
window._peDismissPreviewTask = _peDismissPreviewTask;

function _peIsPreviewTask(task, sourceId) {
    if (!task || !task.params) return false;
    const p = task.params;
    const ctx = p.generationContext;
    if (ctx && typeof ctx === 'object') {
        if (ctx.surface !== 'preview') return false;
        return !sourceId || Number(ctx.previewSourceImageId) === Number(sourceId)
            || Number(p.sourceImageId) === Number(sourceId);
    }
    if (p.previewEdit || p.local_edit) {
        // 旧任务没有 generationContext；如果它显式写了 gallery 来源，
        // 不能再凭 previewEdit 塞进某张图的预览右栏。
        if (p.surface === 'gallery') return false;
    } else {
        return false;
    }
    return !sourceId || Number(p.sourceImageId) === Number(sourceId);
}

function _peLiveTasks(sourceId) {
    const q = window.MagpieTaskQueue;
    const tasks = (q && q.state && q.state.tasks) || [];
    return tasks.filter((t) => _peIsPreviewTask(t, sourceId));
}

function _peResultImageId(task) {
    if (task.resultDeleted) return null;
    if (task.imageId) return task.imageId;
    const r = task.result;
    return r && r.imageId ? r.imageId : null;
}

function _refFillAttrs(ref, name) {
    const kind = (ref && ref.kind) || 'id';
    const value = String((ref && ref.value) || '');
    return `data-ref-fill="${escapeAttr(JSON.stringify({kind, value, name: name || '', width: Number(ref.width) || 0, height: Number(ref.height) || 0}))}"`;
}

/**
 * 参考图大图预览用的地址。
 *
 * 缩略图只有 46px（`generationRefUrl` 给的是 w=480 的缩略图），悬停预览
 * 要看的是真正的原图：图库引用直读磁盘原文件，上传的参考图走 generation-ref，
 * 远程引用保留自己的 URL。
 */
function _refLargeUrl(ref) {
    const kind = (ref && ref.kind) || 'id';
    const value = String((ref && ref.value) || '');
    if (!value) return '';
    if (kind === 'id') return '/api/file/' + encodeURIComponent(value);
    if (kind === 'file') return '/api/generation-ref/' + encodeURIComponent(value);
    return value;
}

/**
 * 悬停参考图缩略图时浮出的大图预览。
 *
 * 和输入栏里参考图 chip 的悬停预览（ai-input-bar.js 的 refPreview）同一套
 * 表现：预览节点挂在 <body> 上、fixed 定位，因为 rail 和 ⓘ 面板都是
 * overflow 容器，放在里面会被裁掉。rail 会被反复 innerHTML 重建，所以
 * 事件走 document 委托，而不是逐个缩略图绑定。
 */
const _refHoverPreview = {
    node: null,
    anchor: null,

    ensure() {
        if (this.node && this.node.isConnected) return this.node;
        const div = document.createElement('div');
        div.className = 'lb-ref-hover';
        div.setAttribute('aria-hidden', 'true');
        document.body.appendChild(div);
        this.node = div;
        return div;
    },

    show(anchor, src) {
        if (!anchor || !src) return;
        const node = this.ensure();
        if (node.dataset.lbSrc !== src) {
            node.innerHTML = `<img src="${escapeAttr(src)}" alt="">`;
            node.dataset.lbSrc = src;
            const im = node.querySelector('img');
            if (im) im.addEventListener('load', () => this.position());
        }
        this.anchor = anchor;
        node.classList.add('lb-ref-hover--visible');
        this.position();
    },

    /** 放在缩略图上方居中；顶部放不下时翻到下方，左右贴边时收进视窗。 */
    position() {
        if (!this.node || !this.anchor || !this.anchor.isConnected) return;
        const rect = this.anchor.getBoundingClientRect();
        const box = this.node.getBoundingClientRect();
        const margin = 8;
        const half = (box.width || 0) / 2;
        let left = rect.left + rect.width / 2;
        if (half) {
            left = Math.min(Math.max(left, half + margin), window.innerWidth - half - margin);
        }
        let top = rect.top - margin;
        const below = top - (box.height || 0) < margin;
        if (below) top = rect.bottom + margin;
        this.node.style.left = left + 'px';
        this.node.style.top = top + 'px';
        this.node.classList.toggle('lb-ref-hover--below', below);
    },

    hide() {
        this.anchor = null;
        if (this.node) this.node.classList.remove('lb-ref-hover--visible');
    },
};

function _peRefsHtml(refs) {
    if (!Array.isArray(refs) || !refs.length) return '';
    const thumbs = refs.map((ref, i) => {
        const url = generationRefUrl(ref);
        const name = ((ref && ref.name) || '').trim() || ('参考图 ' + (i + 1));
        return url
            ? `<span class="lb-rail-ref lb-ref-fill" title="点击填入预览输入栏：${escapeAttr(name)}" role="button" tabindex="0" ${_refFillAttrs(ref, name)}><img src="${escapeAttr(url)}" alt="${escapeAttr(name)}" loading="lazy" onerror="this.parentElement.classList.add('lb-rail-ref--broken')"></span>`
            : `<span class="lb-rail-ref" title="${escapeAttr(name)}">无图</span>`;
    }).join('');
    return `<div class="lb-rail-refs">${thumbs}</div>`;
}

/** 任务的参考图：队列任务挂在 params.refs，详情记录里是顶层 refs。 */
function _peTaskRefs(task) {
    if (Array.isArray(task.refs) && task.refs.length) return task.refs;
    const p = task.params || {};
    if (Array.isArray(p.refs) && p.refs.length) return p.refs;
    return (task.refs || p.refs || []);
}

/** 可作比例依据的像素尺寸：结果图 > 记录上的最终尺寸 > 请求尺寸 >
 *  比例词换算 > 被编辑原图（预览编辑默认就按原图比例出图）。 */
function _peTaskSize(task) {
    const r = task.result || {};
    const p = task.params || {};
    const pairs = [
        [r.width, r.height],
        [task.width, task.height],
        [p.width, p.height],
    ];
    for (const [w, h] of pairs) {
        const W = Number(w || 0), H = Number(h || 0);
        if (W > 0 && H > 0) return {w: W, h: H};
    }
    for (const token of [p.aspectRatio, p.size]) {
        const m = String(token || '').trim().toLowerCase().match(/^(\d+(?:\.\d+)?)[:x](\d+(?:\.\d+)?)$/);
        if (!m) continue;
        const W = parseFloat(m[1]), H = parseFloat(m[2]);
        if (W > 0 && H > 0) return {w: Math.round(W * 100), h: Math.round(H * 100)};
    }
    const d = window._lbCurrentDetail || {};
    if (Number(d.width) > 0 && Number(d.height) > 0) return {w: Number(d.width), h: Number(d.height)};
    return null;
}

/** 给进度卡喂上与最终图一致的比例：局部编辑等任务的 params 里往往没有
 *  size，进度卡只能按默认 1:1 画，和最终图对不上。 */
function _peNormalizedTask(task) {
    const size = _peTaskSize(task);
    const clone = Object.assign({}, task, {
        params: Object.assign({}, task.params || {}),
    });
    if (!size) return clone;
    if (size) {
        clone.params.aspectRatio = `${size.w}x${size.h}`;
        if (!Number(clone.params.width) || !Number(clone.params.height)) {
            clone.params.width = size.w;
            clone.params.height = size.h;
        }
    }
    return clone;
}

/** 与队列/图库卡完全同源的显示进度（图片任务是按耗时模拟的）。 */
function _peDisplayProgress(task) {
    const tp = window.MagpieTaskProgress;
    if (tp && typeof tp.resolveTaskDisplayProgress === 'function') {
        const v = tp.resolveTaskDisplayProgress(task);
        if (v !== null && v !== undefined) return v;
    }
    const n = Number(task.progress);
    return isFinite(n) ? n : 0;
}

/** 右侧追加的一层「生成信息」卡：生成中是进度图，完成后就是最终图本身。 */
function _peCardHtml(task) {
    const pc = window.MagpieProgressCard;
    const status = task.status || '';
    const active = status === 'pending' || status === 'processing';
    const doneId = _peResultImageId(task);
    const prompt = String(task.prompt || '').trim();
    const time = task.completedAt || task.createdAt || '';
    const size = _peTaskSize(task);
    let media = '';
    // 和右侧生成信息里原图卡一样的显示规则：最大高度 190px、按自身比例
    // 缩放，窄图（竖图）就窄着显示，不整宽铺满右侧栏。进度卡与最终图
    // 共用这一块尺寸盒，生成完成时不会跳变。
    const boxStyle = size
        ? ` style="aspect-ratio: ${size.w} / ${size.h}; width: min(100%, ${Math.round(190 * size.w / size.h)}px)"`
        : ' style="width: min(100%, 190px)"';
    const ratioStyle = boxStyle;
    const progressWrapCls = size ? 'lb-rail-card__progress lb-rail-card__progress--ratio' : 'lb-rail-card__progress';
    if (active && pc && typeof pc.renderCard === 'function') {
        media = `<div class="${progressWrapCls}"${ratioStyle}>${pc.renderCard(_peNormalizedTask(task))}</div>`;
    } else if (status === 'failed' || status === 'cancelled') {
        media = pc && typeof pc.renderCard === 'function'
            ? `<div class="${progressWrapCls}"${ratioStyle}>${pc.renderCard(_peNormalizedTask(task))}</div>`
            : `<div class="lb-rail-card__meta"><span>生成失败${task.error ? '：' + escapeHtml(task.error) : ''}</span></div>`;
    } else if (task.resultDeleted) {
        media = `<div class="lb-rail-card__progress lb-rail-card__progress--ratio"${ratioStyle}>` +
            `<div class="lb-rail-card__deleted" role="status">` +
            `<span class="lb-rail-card__deleted-icon" aria-hidden="true">${REGEN_ICON}</span>` +
            `<span class="lb-rail-card__deleted-copy">` +
            `<strong>结果图已删除</strong><small>仍可根据原提示词重新生成</small></span>` +
            `<button type="button" class="lb-rail-card__regen-btn" data-pe-retry-task="${escapeAttr(task.id || '')}" ` +
            `title="重新生成" aria-label="重新生成">${REGEN_ICON}<span>重新生成</span></button>` +
            `</div></div>`;
    } else if (doneId) {
        // 预览编辑卡里的图就是最终图：按它自身的宽高比整宽显示，
        // 不走原生成卡那套 190px 限高缩略图。点图直接打开最终图预览。
        const dim = size ? ` width="${size.w}" height="${size.h}"` : '';
        media = `<span class="lb-rail-card__media"><button type="button" class="lb-rail-card__thumb lb-rail-card__thumb--final"${ratioStyle} title="在左侧大图显示这张图" data-pe-show="${escapeAttr(doneId)}" data-pe-show-task="${escapeAttr(task.id || '')}"><img src="/api/thumb/${encodeURIComponent(doneId)}?w=520"${dim} alt="" loading="lazy" draggable="false"></button>${_peHoverToolbar(doneId, task.hiddenInGallery || 0, task.filename || '')}</span>`;
    } else {
        media = `<div class="lb-rail-card__meta"><span>已生成，等待结果…</span></div>`;
    }
    const failed = status === 'failed' || status === 'cancelled';
    return `<article class="lb-rail-card lb-rail-card--edit" data-pe-task="${escapeAttr(task.id || '')}"${doneId ? ` data-pe-img="${escapeAttr(doneId)}"` : ''}>
        ${failed ? `<div class="lb-rail-card__edit-head"><button type="button" class="lb-rail-card__edit-close" data-pe-dismiss-task="${escapeAttr(task.id || '')}" title="关闭这条失败记录" aria-label="关闭这条失败记录">×</button></div>` : ''}
        ${media}
        ${_peRefsHtml(_peTaskRefs(task))}
        ${prompt ? `<div class="lb-rail-card__prompt-block"><div class="lb-rail-card__prompt-main"><p class="lb-rail-card__prompt" title="点击展开 / 收起提示词" onclick="this.classList.toggle('is-open')">${escapeHtml(prompt)}</p>${doneId && !task.resultDeleted ? `<div class="lb-rail-card__prompt-actions"><button type="button" class="lb-rail-card__regen-btn" onclick="regenerateImage(${Number(doneId)}, {editInPreview: true})" title="再来一次" aria-label="再来一次">${REGEN_ICON}</button></div>` : ''}</div></div>` : ''}
    </article>`;
}

/** 在左侧大图原地切换显示某张图（原图或某层编辑结果），不重新打开灯箱、
 *  不换右侧生成信息；点右侧任意一张图都走这里，也用于新图生成完成后自动切过去。 */
/* 三个图标按 14px 小尺寸重画：发送到图库=四宫格、下载=箭头落进托盘、
   加入输入栏=单独的 + 号（明确对应“填入输入栏”）；已发送时第一个换成对勾。 */
const PE_HOVER_ICONS = {
    gallery: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="13.5" width="7" height="7" rx="1.8"/></svg>',
    check: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 12.5 9.5 18 20 6.5"/></svg>',
    download: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v11"/><path d="m7 10 5 5 5-5"/><path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>',
    ref: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M12 5v14"/><path d="M5 12h14"/></svg>',
};
function _peHoverToolbar(imageId, hiddenInGallery, filename) {
    const id = escapeAttr(Number(imageId || 0));
    const sent = !Number(hiddenInGallery || 0);
    return `<span class="lb-rail-card__toolbar" role="group" aria-label="图片操作">
        <button type="button" class="lb-rail-card__tool${sent ? ' is-sent' : ''}" data-pe-gallery="${id}" title="${sent ? '已在图库中' : '发送到图库'}" aria-label="${sent ? '已在图库中' : '发送到图库'}">${sent ? PE_HOVER_ICONS.check : PE_HOVER_ICONS.gallery}</button>
        <button type="button" class="lb-rail-card__tool" data-pe-download="${id}" data-pe-filename="${escapeAttr(filename || '')}" title="下载" aria-label="下载">${PE_HOVER_ICONS.download}</button>
        <button type="button" class="lb-rail-card__tool" data-pe-ref="${id}" title="加入输入栏作参考图" aria-label="加入输入栏作参考图">${PE_HOVER_ICONS.ref}</button>
    </span>`;
}
async function _peSendToGallery(imageId, btn) {
    const id = Number(imageId || 0);
    if (!id) return;
    try {
        await postImageAction(`/api/images/${id}/send-to-gallery`, {hidden: false}, '发送到图库失败');
        if (window._lbCurrentDetail && Number(window._lbCurrentDetail.id) === id) {
            window._lbCurrentDetail.hiddenInGallery = 0;
        }
        if (Array.isArray(window._lbCurrentDetail && window._lbCurrentDetail.previewEdits)) {
            window._lbCurrentDetail.previewEdits.forEach((t) => { if (Number(_peResultImageId(t) || 0) === id) t.hiddenInGallery = 0; });
        }
        if (btn) { btn.classList.add('is-sent'); btn.title = '已在图库中'; }
        _peState.railSig = ''; _peState.railStructSig = '';
        showToast('已发送到图库');
        try { await loadImages(); } catch (_e) { /* 图库刷新失败不挡预览 */ }
        _peSyncRail();
    } catch (_e) { /* postImageAction 已 toast */ }
}
window._peSendToGallery = _peSendToGallery;

function _peHideStageLayers() {
    const box = document.getElementById('lb-gen-progress');
    const frame = document.getElementById('lb-frame');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    if (frame) frame.classList.remove('has-gen-progress');
    _peState.stageSig = '';
    const ec = document.getElementById('lb-edit-canvas');
    if (ec) ec.hidden = true;
    const bc = document.getElementById('lb-blur-canvas');
    if (bc) bc.hidden = true;
}

function _peSyncRouteContext() {
    const bar = window.MagpieInputBar;
    if (!bar || typeof bar.activeGenerationContext !== 'function') return;
    const ctx = bar.activeGenerationContext();
    if (!ctx || ctx.surface !== 'preview') return;
    const root = Number(window._lbCurrentId || 0);
    if (!root) return;
    bar.setPreviewEditSource(root, _peState.stageImageId || root);
}

function _peShowStageImage(imageId, taskId) {
    const id = Number(imageId || 0);
    if (!id) return;
    setLightboxAmbient(id, (window._lbCurrentDetail && window._lbCurrentDetail.dominant_color) || '');
    _peState.stageImageId = id;
    _peState.stageTaskId = taskId || null;
    _peState.manualStage = true;
    _peSyncRouteContext();
    /* 根因：左侧进度层 #lb-gen-progress 是绝对定位盖在图上方的，
       _peRenderStage 每秒同步时会把它重新显示，点击换图后立刻被盖回去，
       看起来像“点击右侧原图卡左侧不切换”。用户手动点任意右侧图时，
       本次预览就切到手动浏览态：撤掉进度盖层，并让后续同步不再回盖；
       只有新任务真正开始/完成时才由 _peSyncRail 解除手动态。 */
    _peHideStageLayers();
    if (window._lbCompareOpen && typeof exitLightboxCompare === 'function') {
        exitLightboxCompare({restoreBlur: false});
    }
    const lbImg = document.getElementById('lb-img');
    if (lbImg) {
        /* 原图直读磁盘：直接挂 /api/file 原图，不走缩略图、不做离屏预载换图，
           避免多一轮服务端缩放和第二次解码（那正是上次改完反而更慢的原因）。 */
        const seq = ++_peState.stageSeq;
        lbImg.onload = () => { if (_peState.stageSeq === seq) _peOnStageLoaded(lbImg); };
        lbImg.onerror = () => {};
        lbImg.style.background = '#333';
        lbImg.removeAttribute('data-loaded-id');
        lbImg.removeAttribute('data-full-id');
        lbImg.src = `/api/file/${id}`;
        if (lbImg.complete && lbImg.naturalWidth) _peOnStageLoaded(lbImg);
        /* 切图后把模糊画笔同步到新图（惰性初始化，只登记不建画布），
           避免它还留着上一张图的缓冲，下次启用时画错图。 */
        if (window.MagpieBlurTool && window.MagpieBlurTool.open) {
            try { window.MagpieBlurTool.open(id, lbImg, window._lbImgMeta || {}); } catch (_e) {}
        }
        if (window.MagpieCropTool && window.MagpieCropTool.open) {
            try { window.MagpieCropTool.open(id, lbImg, window._lbImgMeta || {}); } catch (_e) {}
        }
        /* 右侧切图只换了大图显示：局部编辑器仍绑着最初打开的那张，
           不在这里同步的话，在生成图上框选提交仍会把最初原图发给后端。
           setStageImage 只更新编辑器的当前图 ID / 尺寸并清掉旧选区。 */
        if (window.MagpieLightboxEdit && window.MagpieLightboxEdit.setStageImage) {
            try { window.MagpieLightboxEdit.setStageImage(id, lbImg); } catch (_e) {}
        }
    }
    const titleEl = document.getElementById('lb-title');
    const detail = window._lbCurrentDetail || {};
    if (titleEl && detail && Number(detail.id) === id && detail.filename) {
        titleEl.textContent = detail.filename;
    }
    _peMarkStageCard();
    markLightboxThumb(false);
}
window._peShowStageImage = _peShowStageImage;

function _peMarkStageCard() {
    const list = document.getElementById('lb-rail-list');
    if (!list) return;
    const curImg = _peState.stageImageId ? String(_peState.stageImageId) : '';
    const curTask = _peState.stageTaskId || '';
    list.querySelectorAll('[data-pe-img]').forEach((card) => {
        const imgId = card.getAttribute('data-pe-img') || '';
        const taskId = card.getAttribute('data-pe-task') || '';
        const active = (!!curTask && taskId === curTask) || imgId === curImg;
        card.classList.toggle('is-stage-active', active);
    });
}

/** 原地推进右侧卡里已渲染的进度环（不整卡重建，避免闪烁/丢交互）。 */
function _pePatchRailProgress(all) {
    const pc = window.MagpieProgressCard;
    if (!pc || typeof pc.patchCard !== 'function') return;
    const list = document.getElementById('lb-rail-list');
    if (!list) return;
    const byId = {};
    (all || []).forEach((t) => { byId[t.id] = t; });
    list.querySelectorAll('[data-pe-task]').forEach((card) => {
        const task = byId[card.getAttribute('data-pe-task')];
        if (!task) return;
        const node = card.querySelector('.cgc');
        if (node) pc.patchCard(node, _peNormalizedTask(task));
    });
}

function _peBindRailActions() {
    const pc = window.MagpieProgressCard;
    const list = document.getElementById('lb-rail-list');
    if (!list || !pc || typeof pc.bindActions !== 'function') return;
    list.querySelectorAll('.lb-rail-card__progress .cgc').forEach((node) => {
        if (node.dataset && node.dataset.peBound === '1') return;
        if (node.dataset) node.dataset.peBound = '1';
        pc.bindActions(node, {
            retry: (taskId) => {
                const q = window.MagpieTaskQueue;
                if (q && q.retryTask) q.retryTask(taskId);
            },
            // 右侧失败卡的「关闭」要关的是右侧这张卡，不是图库网格的卡。
            dismiss: (taskId) => { _peDismissPreviewTask(taskId); },
        });
    });
}

/** 结构签名：任务、状态、阶段、进度模式或结果变了就要重建整卡，
 * 仅仅百分比在变时才原地推进进度环（patchCard 不会把脉冲环变成百分比环）。 */
function _peStructSig(all) {
    const tp = window.MagpieTaskProgress;
    return all.map((t) => {
        const p = _peDisplayProgress(t);
        const mode = tp && typeof tp.resolveProgressMode === 'function'
            ? tp.resolveProgressMode(t, p) : '';
        const phase = tp && typeof tp.resolvePhase === 'function' ? tp.resolvePhase(t) : '';
        const sz = _peTaskSize(t);
        const ratio = sz ? `${sz.w}x${sz.h}` : '';
        return [t.id, t.status, phase, mode, ratio, _peResultImageId(t) || '', t.error || '',
                (t.prompt || ''), _peTaskRefs(t).length, t.hiddenInGallery || 0,
                t.resultDeleted ? 'deleted' : ''].join(':');
    }).join('|');
}

/** 左侧大图上的生成任务进度图：取这张原图最新一个进行中的预览任务。 */
function _peRenderStage(live) {
    const box = document.getElementById('lb-gen-progress');
    const frame = document.getElementById('lb-frame');
    if (!box) return;
    const pc = window.MagpieProgressCard;
    const active = live.filter((t) => t.status === 'pending' || t.status === 'processing');
    /* 手动浏览态：用户已点右侧某张图在左侧看图，不要再用进度层盖回去。
       新任务提交（_peRegister）会清掉该态重新显示进度。 */
    if (_peState.manualStage && active.length) {
        _peHideStageLayers();
        return;
    }
    const cur = active[0] || null;
    if (!cur || !pc || typeof pc.renderCard !== 'function') {
        box.hidden = true;
        box.innerHTML = '';
        if (frame) frame.classList.remove('has-gen-progress');
        _peState.stageSig = '';
        return;
    }
    // 结构签名只看任务、状态与进度模式：百分比每秒都在变，只原地推进进度环；
    // 模式变了（脉冲→百分比、排队→生成）必须整卡重建，否则圆环永远不对。
    const tp = window.MagpieTaskProgress;
    const mode = tp && typeof tp.resolveProgressMode === 'function'
        ? tp.resolveProgressMode(cur, _peDisplayProgress(cur)) : '';
    const sz = _peTaskSize(cur);
    const sig = [cur.id, cur.status, mode, sz ? `${sz.w}x${sz.h}` : ''].join('|');
    if (frame) frame.classList.add('has-gen-progress');
    box.hidden = false;
    const node = box.querySelector('[data-cgc-card]');
    if (sig !== _peState.stageSig || !node) {
        _peState.stageSig = sig;
        box.innerHTML = pc.renderCard(_peNormalizedTask(cur));
        if (typeof pc.bindActions === 'function') {
            pc.bindActions(box, {
                retry: (taskId) => {
                    const q = window.MagpieTaskQueue;
                    if (q && q.retryTask) q.retryTask(taskId);
                },
                // 左侧舞台失败卡的「关闭」同样要关预览记录本身，不然会走
                // 进度卡默认的网格 dismiss：右侧卡纹丝不动，看着像没反应。
                dismiss: (taskId) => { _peDismissPreviewTask(taskId); },
            });
        }
    } else if (typeof pc.patchCard === 'function') {
        pc.patchCard(node, _peNormalizedTask(cur));
    }
}

/** 任务刚从生成中变为已完成时，左侧大图自动切换到新图（仅本次会话内发生的完成）。 */
function _peAutoSwitchCompleted(all) {
    let switched = false;
    (all || []).forEach((t) => {
        const prev = _peState.prevStatus[t.id];
        const doneId = _peResultImageId(t);
        /* 用户手动选中过右侧任意一张图（包括第一张原图）后，不再自动切到
           新生成图——否则手动选择会被最后一张生成图盖回去。 */
        if (t.status === 'completed' && doneId && prev && prev !== 'completed'
            && !_peState.manualStage) {
            _peState.manualStage = false;
            _peShowStageImage(doneId, t.id);
            switched = true;
        }
        _peState.prevStatus[t.id] = t.status || '';
    });
    return switched;
}

function _peSyncRail() {
    const lb = document.getElementById('lightbox');
    const railList = document.getElementById('lb-rail-list');
    if (!lb || !lb.classList.contains('open') || !_peState.previewOpen || !railList) return;
    const detail = window._lbCurrentDetail || {};
    const sourceId = Number(detail.id || window._lbCurrentId || 0);
    if (!sourceId) return;
    const persisted = (Array.isArray(detail.previewEdits) ? detail.previewEdits : [])
        .filter((t) => !_peDismissed[String(t.id)]);
    const liveAll = _peLiveTasks(sourceId)
        .filter((t) => !_peDismissed[String(t.id)]);
    // 同一任务既在队列实时列表里、又在打开预览时的详情快照里时，
    // 必须以队列实时数据为准；继续用快照会让右侧进度永远停在打开那一刻，
    // 和左侧大图（只看实时任务）对不上。
    const liveById = {};
    liveAll.forEach((t) => { liveById[t.id] = t; });
    const mergedPersisted = persisted.map((t) => {
        // 队列里正在跑/刚结束的任务可能被队列保留上限淘汰，淘汰后回退到快照里的最终状态。
        const live = liveById[t.id];
        if (live) {
            // 实时任务上通常没有 hiddenInGallery，从快照补上，否则悬浮的
            // 「发送到图库」按钮状态会误判为已在图库。
            if (live.hiddenInGallery == null && t.hiddenInGallery != null) {
                return Object.assign({}, live, {hiddenInGallery: t.hiddenInGallery, filename: live.filename || t.filename || ''});
            }
            if (!live.filename && t.filename) return Object.assign({}, live, {filename: t.filename});
            return live;
        }
        return t;
    });
    const mergedIds = {};
    mergedPersisted.forEach((t) => { mergedIds[t.id] = true; });
    const extraLive = liveAll.filter((t) => !mergedIds[t.id]).slice().reverse();
    const all = mergedPersisted.concat(extraLive);
    _peAutoSwitchCompleted(all);
    _peRenderStage(liveAll.length ? liveAll : all);
    _peSyncTimerFor(all);
    const sig = all.map((t) => [t.id, t.status, _peResultImageId(t) || '', t.error || '', _peDisplayProgress(t)].join(':')).join('|');
    const structSig = _peStructSig(all);
    if (sig === _peState.railSig && structSig === _peState.railStructSig && railList.children.length) {
        _pePatchRailProgress(all);
        _peBindRailActions();
        _peSyncTimerFor(all);
        return;
    }
    // 进度值在变但结构没变时只原地推进进度环，不整卡重建。
    if (structSig === _peState.railStructSig && railList.children.length
        && all.length === railList.querySelectorAll('[data-pe-task]').length) {
        _pePatchRailProgress(all);
        _peState.railSig = sig;
        _peBindRailActions();
        _peSyncTimerFor(all);
        return;
    }
    _peState.railStructSig = structSig;
    _peState.railSig = sig;
    const base = (detail && detail.id) ? renderLightboxRail(detail, sourceId) : '';
    railList.innerHTML = base + all.map((t) => _peCardHtml(t)).join('');
    // 列表整段重建，正在悬停的缩略图已经不在文档里了：收起大图预览。
    if (_refHoverPreview.anchor && !_refHoverPreview.anchor.isConnected) _refHoverPreview.hide();
    _peBindRailActions();
    _peMarkStageCard();
    _peSyncTimerFor(all);
    if (_peState.scrollRailBottom) {
        _peState.scrollRailBottom = false;
        _peScrollRailToBottom();
    }
}

function _peSyncTimerFor(all) {
    const lb = document.getElementById('lightbox');
    const open = !!(lb && lb.classList.contains('open'));
    const detail = window._lbCurrentDetail || {};
    const sourceId = Number(detail.id || window._lbCurrentId || 0);
    const list = Array.isArray(all) ? all : _peLiveTasks(sourceId);
    const hasActive = open && !!sourceId && list.some(
        (t) => t.status === 'pending' || t.status === 'processing');
    if (hasActive && !_peState.timer) {
        _peState.timer = setInterval(_peSyncRail, 1000);
    } else if (!hasActive && _peState.timer) {
        clearInterval(_peState.timer);
        _peState.timer = null;
    }
}

function _peSyncTimer() {
    _peSyncTimerFor(null);
}

function _peResetForImage(img, id) {
    window._lbCurrentDetail = img || null;
    /* 必须先更新当前图片 ID 再同步：否则重进预览时 _peSyncRail 还按
       上一张图（或首次打开时的空 ID）过滤实时任务，生成中的记录
       全部被挡在右侧列表之外，看起来像「退出再进来就没了」。 */
    window._lbCurrentId = id;
    _peState.railSig = '';
    _peState.railStructSig = '';
    _peState.stageSig = '';
    /* 进预览默认选中图库里看见的那张（封面）：详情带回的 cover_image_id
       就是封面，选中它而不是最初原图；没有封面时退回原图。 */
    const coverId = Number((img && img.cover_image_id) || 0) || Number(id);
    _peState.stageImageId = coverId;
    _peState.stageTaskId = null;
    ((img && img.previewEdits) || []).forEach((t) => {
        if (t && Number(_peResultImageId(t) || 0) === coverId) _peState.stageTaskId = t.id;
    });
    _peState.manualStage = coverId !== Number(id);
    /* 用打开时的快照状态预填 prevStatus：已完成的旧记录不会触发自动切图，
       只有在本次会话里真正从生成中走到完成的任务才会切左侧大图。 */
    _peState.scrollRailBottom = true;
    _peState.prevStatus = {};
    ((img && img.previewEdits) || []).forEach((t) => {
        if (t && t.id) _peState.prevStatus[t.id] = t.status || '';
    });
    _peSyncRail();
    _peSyncTimer();
    /* The live queue pushes task changes via onTasksChanged; a forced
       refresh here duplicated that request on every preview open and
       re-rendered the rail while the details were still arriving. */
    if (window.MagpieTaskQueue && typeof window.MagpieTaskQueue.refreshIfStale === 'function') {
        try { window.MagpieTaskQueue.refreshIfStale(); } catch (_e) { /* noop */ }
    }
}

function _peHideStage() {
    const box = document.getElementById('lb-gen-progress');
    const frame = document.getElementById('lb-frame');
    if (box) { box.hidden = true; box.innerHTML = ''; }
    if (frame) frame.classList.remove('has-gen-progress');
    _peState.stageSig = '';
    _peState.railSig = '';
    _peState.railStructSig = '';
    _peState.stageImageId = null;
    _peState.stageTaskId = null;
    _peState.manualStage = false;
    /* The preview is gone: drop the stale current-image id so no later
       gallery code can mistake it for an open preview of that picture. */
    window._lbCurrentId = null;
    _peState.previewOpen = false;
    if (_peState.timer) { clearInterval(_peState.timer); _peState.timer = null; }
}

/** 局部编辑提交成功后登记：把返回的任务放进队列状态并留在预览里看进度。 */
function _peRegister(result, sourceId) {
    if (!result) return;
    const tasks = (result.tasks && result.tasks.length ? result.tasks : (result.task ? [result.task] : []));
    const src = Number(sourceId || result.sourceImageId || window._lbCurrentId || 0);
    const q = window.MagpieTaskQueue;
    let hadActive = false;
    _peState.manualStage = false;
    tasks.forEach((task) => {
        if (!task || !task.id) return;
        if (!task.params) task.params = {};
        if (!task.params.generationContext) {
            task.params.generationContext = {
                surface: 'preview',
                previewSourceImageId: src,
                previewStageImageId: Number(_peState.stageImageId || src),
                originImageId: src,
            };
        }
        if (!task.params.previewEdit) task.params.previewEdit = true;
        if (!task.params.sourceImageId) task.params.sourceImageId = src;
        /* 记下提交时的状态：之后它真正完成时自动切图逻辑才知道发生了状态跃迁 */
        _peState.prevStatus[task.id] = task.status || 'pending';
        if (task.status === 'pending' || task.status === 'processing') hadActive = true;
        if (q && q.state && Array.isArray(q.state.tasks)
            && !q.state.tasks.some((t) => t.id === task.id)) {
            q.state.tasks.unshift(task);
            // Keep the queue index in step — batch-canvas sync reads the
            // raw ``taskIndex`` map.
            if (q.state.taskIndex && typeof q.state.taskIndex.set === 'function') {
                q.state.taskIndex.set(task.id, task);
            }
        }
    });
    if (q && typeof q.render === 'function' && tasks.length) { try { q.render(); } catch (_e) { /* 队列面板不在当前页签时忽略 */ } }
    /* 发送后右侧自动跳到最下面：新任务卡在列表末尾，登记时先置位，
       _peSyncRail 重建列表后滚到底；若结构签名未变提前返回，也在这里兜底滚一次。 */
    _peState.scrollRailBottom = true;
    _peSyncRail();
    _peScrollRailToBottom();
    _peSyncTimer();
    if (hadActive) showToast('已加入队列，正在预览里生成，结果会出现在右侧生成信息');
}

function _peInit() {
    if (_peState.bound) return;
    _peState.bound = true;
    /* 生成信息滚动条：平时不显示，仅快速滑动时短暂亮起，停下约半秒后自动隐藏。
       按相邻两次滚动事件的速度判断是否算「快速滑动」，慢滚不亮。 */
    const railListEl = document.getElementById('lb-rail-list');
    if (railListEl) {
        let lastTop = railListEl.scrollTop, lastAt = 0, hideTimer = null;
        railListEl.addEventListener('scroll', () => {
            const now = performance.now();
            const dt = lastAt ? (now - lastAt) : 0;
            const velocity = dt > 0 ? Math.abs(railListEl.scrollTop - lastTop) / dt : 0;
            lastTop = railListEl.scrollTop; lastAt = now;
            if (velocity > 0.8) railListEl.classList.add('is-scrolling');
            if (hideTimer) clearTimeout(hideTimer);
            hideTimer = setTimeout(() => railListEl.classList.remove('is-scrolling'), 500);
        }, { passive: true });
    }
    const q = window.MagpieTaskQueue;
    if (q && typeof q.onTasksChanged === 'function') {
        q.onTasksChanged(() => { _peSyncRail(); _peSyncTimer(); });
    }
    /* 右侧图点击走事件委托：railList 会被反复 innerHTML 重建，
       绑在按钮上的内联 onclick 在某些情况下不触发（例如脚本加载顺序
       或重建时机），委托到 document 上始终有效。 */
    if (!window._peRailDelegated) {
        window._peRailDelegated = true;
        document.addEventListener('click', (event) => {
            /* 失败卡顶部的「×」和卡内进度卡的「关闭」都走同一条关闭路径。
               进度卡按钮是后绑的 addEventListener，卡片被 innerHTML 重建/
               状态翻转后可能漏绑或绑到旧节点上；这里在捕获阶段按
               data-pe-dismiss-task / data-cgc-action=dismiss 统一拦截，
               只认预览卡（#lb-rail-list 与左侧舞台），不影响图库网格的卡。 */
            const dismissBtn = event.target && event.target.closest
                ? event.target.closest('[data-pe-dismiss-task]') : null;
            if (dismissBtn) {
                event.preventDefault();
                event.stopPropagation();
                _peDismissPreviewTask(dismissBtn.getAttribute('data-pe-dismiss-task') || '');
                return;
            }
            const cgcDismiss = event.target && event.target.closest
                ? event.target.closest('[data-cgc-action="dismiss"]') : null;
            if (cgcDismiss) {
                const inPreview = cgcDismiss.closest('#lb-rail-list, #lb-gen-progress');
                if (inPreview) {
                    event.preventDefault();
                    event.stopPropagation();
                    _peDismissPreviewTask(cgcDismiss.getAttribute('data-cgc-id') || cgcDismiss.dataset.cgcId || '');
                    return;
                }
            }
                const tool = event.target && event.target.closest
                    ? event.target.closest('[data-pe-gallery],[data-pe-download],[data-pe-ref],[data-pe-retry-task],[data-pe-regen]') : null;
            if (tool && tool.hasAttribute('data-pe-gallery-slot') &&
                typeof window.MagpiePromptPresets?.openGallerySlot === 'function') {
                window.MagpiePromptPresets.openGallerySlot(tool.getAttribute('data-pe-gallery-slot'));
                event.preventDefault();
                event.stopPropagation();
                return;
            }
            if (tool) {
                event.preventDefault();
                event.stopPropagation();
                const regenId = Number(tool.getAttribute('data-pe-regen') || 0);
                if (regenId) {
                    regenerateImage(regenId, {editInPreview: true}).catch(() => {});
                    return;
                }
                const promptCard = tool.closest('.lb-rail-card__prompt');
                if (promptCard) promptCard.classList.toggle('is-open');
                const retryId = Number(tool.getAttribute('data-pe-retry-task') || 0);
                if (retryId) {
                    const q = window.MagpieTaskQueue;
                    if (q && typeof q.retryTask === 'function') q.retryTask(retryId);
                    return;
                }
                const tid = Number(tool.getAttribute('data-pe-gallery') || tool.getAttribute('data-pe-download') || tool.getAttribute('data-pe-ref') || 0);
                if (tool.hasAttribute('data-pe-gallery')) {
                    if (!tool.classList.contains('is-sent')) _peSendToGallery(tid, tool);
                } else if (tool.hasAttribute('data-pe-download')) {
                    downloadImage(tid, tool.getAttribute('data-pe-filename') || ('image-' + tid));
                } else if (tool.hasAttribute('data-pe-ref')) {
                    fillImageToInputBar(tid, {fromPreview: true})
                        .then(() => focusPreviewComposer())
                        .catch(() => {});
                }
                return;
            }
            const btn = event.target && event.target.closest
                ? event.target.closest('[data-pe-show]') : null;
            if (!btn) return;
            event.preventDefault();
            event.stopPropagation();
            _peShowStageImage(Number(btn.getAttribute('data-pe-show') || 0),
                btn.getAttribute('data-pe-show-task') || null);
            /* 点选右侧任意一张图（包括第一张原图）就立即把它记为图库第一张预览图，
               不等点「完成」关闭预览才保存——避免自动切图/关闭时序把手动选择盖回去。 */
            try { _peSaveStageAsGalleryCover(); } catch (_e) {}
        }, true);
        /* 提速：鼠标悬停右侧图卡时提前预载其原图，点下去换图基本是缓存命中、瞬间切换。 */
        let __railHoverTimer = null;
        document.addEventListener('mouseover', (event) => {
            const btn = event.target && event.target.closest
                ? event.target.closest('[data-pe-show]') : null;
            if (!btn) return;
            const id = Number(btn.getAttribute('data-pe-show') || 0);
            if (!id) return;
            clearTimeout(__railHoverTimer);
            __railHoverTimer = setTimeout(() => _pePreloadFull(id), 80);
        }, true);
    }
}

window.MagpiePreviewEdits = {
    register: _peRegister,
    sync: _peSyncRail,
    resetForImage: _peResetForImage,
    hideStage: _peHideStage,
    invalidateDetails: function (id) {
        if (id) _peState.detailCache.delete(Number(id));
        else _peState.detailCache.clear();
    },
    init: _peInit,
};

/**
 * Toggle the generation rail and remember the choice.
 *
 * The picture column is the point of the preview, so a user who wants the
 * whole width keeps it — the preference outlives a single picture.
 */
const LB_RAIL_KEY = 'magpie.lightbox.rail';

function setLightboxRail(open, remeasure) {
    const rail = document.getElementById('lb-info-rail');
    const lb = document.getElementById('lightbox');
    const toggle = document.getElementById('lb-rail-toggle');
    if (open === undefined || open === null) {
        open = !(rail && !rail.hidden);
    }
    if (rail) rail.hidden = !open;
    if (lb) lb.classList.toggle('rail-open', open);
    if (toggle) toggle.classList.toggle('is-active', open);
    try { localStorage.setItem(LB_RAIL_KEY, open ? '1' : '0'); } catch (_e) { /* private mode */ }
    /* The picture box changed width, and the Flow overlay measures its
       frame — without a re-measure the selection frame drifts. Only when
       the user flips the switch: opening a picture refreshes on its own. */
    const sync = () => {
        syncEditComposerWidth();
        syncEditComposerLayout();
    };
    if (remeasure && window.MagpieLightboxEdit) {
        setTimeout(() => {
            try { MagpieLightboxEdit.refresh(); } catch (_e) {}
            /* The picture column just changed width — the edit composer is
               as wide as the picture, so it has to follow. */
            sync();
            requestAnimationFrame(sync);
        }, 0);
    } else if (remeasure && window._lbLayersOpen) {
        requestAnimationFrame(sync);
    }
}

function lightboxRailOpen() {
    try {
        return localStorage.getItem(LB_RAIL_KEY) !== '0';
    } catch (_e) {
        return true;
    }
}

/** Copy the prompt of a rail card or the generation block. */
async function copyRailPrompt(btn) {
    const prompt = btn.getAttribute('data-prompt')
        || (btn.closest('.lb-gen__prompt-wrap')
            ? (btn.closest('.lb-gen__prompt-wrap').querySelector('.lb-gen__prompt')?.getAttribute('title') || '')
            : '');
    if (!prompt.trim()) return;
    const ok = await copyText(prompt);
    if (!ok) {
        showToast('复制失败，请手动选择提示词文本');
        return;
    }
    btn.classList.add('is-done');
    const label = btn.querySelector('span');
    if (label) label.textContent = '已复制';
    setTimeout(() => {
        btn.classList.remove('is-done');
        if (label) label.textContent = '复制';
    }, 1600);
}

/**
 * The pictures the lightbox can walk through, in the order the grid shows
 * them. Only the arrow keys use it now — the edge arrows and the history
 * rail were removed from the preview.
 */
function lightboxSequence() {
    // 批量画布模式下走画布自己的结果序列（见 previewSourceHost）；
    // 图库里仍是网格的数据集。
    const host = previewSourceHost();
    const source = host && typeof host.items === 'function'
        ? (host.items() || [])
        : (GalleryState.images || []);
    return source
        .map((img) => Number(img && img.id))
        .filter((n) => Number.isFinite(n) && n > 0);
}

function lightboxNeighbours(id) {
    const seq = lightboxSequence();
    const index = seq.indexOf(Number(id));
    if (index < 0) return {prev: null, next: null};
    return {
        prev: index > 0 ? seq[index - 1] : null,
        next: index < seq.length - 1 ? seq[index + 1] : null,
    };
}


/**
 * Exit the lightbox layer workbench and return to the normal preview bar.
 * ``restoreBlur`` re-opens blur/crop on the current picture when leaving the
 * layer mode by hand; switching pictures or closing the lightbox skips it.
 */
function exitLightboxLayers(options) {
    const opts = options || {};
    const lbStage = document.getElementById('lb-stage');
    const lightbox = document.getElementById('lightbox');
    const wasOpen = !!window._lbLayersOpen;
    const frame = document.getElementById('lb-frame');
    const before = wasOpen && frame && frame.getBoundingClientRect ? frame.getBoundingClientRect() : null;
    if (lbStage && window.MagpieLayerPreview) {
        window.MagpieLayerPreview.destroy(lbStage);
    }
    window._lbLayersOpen = false;
    const layerRail = document.getElementById('lb-layer-rail');
    if (layerRail) layerRail.hidden = true;
    const layerBar = document.getElementById('lb-bottom-layers');
    if (layerBar) layerBar.hidden = true;
    if (lightbox) lightbox.classList.remove('lb-layer-dock-mode');
    clearEditComposerLayout();
    if (before) flipPicture(before);
    if (!wasOpen && !opts.force) return;
    if (!opts.keepDefaultHidden) {
        const defBar = document.getElementById('lb-bottom-default');
        if (defBar) defBar.hidden = false;
    }
    if (opts.restoreBlur !== false) {
        const id = window._lbCurrentId;
        const img = document.getElementById('lb-img');
        if (img && id && (window.MagpieBlurTool || window.MagpieCropTool)) {
            const cur = window._lbImgMeta || {};
            if (window.MagpieBlurTool) MagpieBlurTool.open(id, img, cur);
            if (window.MagpieCropTool) MagpieCropTool.open(id, img, cur);
        }
    }
    if (window.MagpieLayerPreview && typeof window.MagpieLayerPreview.refreshFit === 'function') {
        window.MagpieLayerPreview.refreshFit(document.getElementById('lb-stage'));
    }
}

/** Enter the layer workbench, or queue a split if the picture isn't layered yet. */
function enterLightboxLayers(id, btn) {
    const lbStage = document.getElementById('lb-stage');
    const layers = window._lbCurrentLayers;
    if (!lbStage) return;
    if (!layers || layers.length < 2 || !window.MagpieLayerPreview) {
        if (window._lbCompareOpen) exitLightboxCompare({restoreBlur: false});
        return decomposeImageLayers(id, btn || document.getElementById('lb-enter-layers'));
    }
    if (window._lbCompareOpen) exitLightboxCompare({restoreBlur: false, keepDefaultHidden: true});
    if (window.MagpieLightboxEdit && typeof window.MagpieLightboxEdit.setEditMode === 'function') {
        window.MagpieLightboxEdit.setEditMode(false);
    }
    if (window.MagpieLightboxEdit && typeof window.MagpieLightboxEdit.exitBlurEditMode === 'function') {
        window.MagpieLightboxEdit.exitBlurEditMode();
    }
    if (window.MagpieBlurTool) MagpieBlurTool.close();
    if (window.MagpieCropTool) MagpieCropTool.close();
    const defBar = document.getElementById('lb-bottom-default');
    const layerBar = document.getElementById('lb-bottom-layers');
    const layerRail = document.getElementById('lb-layer-rail');
    const lightbox = document.getElementById('lightbox');
    const railBody = document.getElementById('lb-layer-rail-body');
    const frame = document.getElementById('lb-frame');
    const before = frame && frame.getBoundingClientRect ? frame.getBoundingClientRect() : null;
    const entry = btn && btn.getBoundingClientRect ? btn.getBoundingClientRect() : null;
    if (defBar) defBar.hidden = true;
    if (layerBar) layerBar.hidden = false;
    if (layerRail) layerRail.hidden = false;
    if (lightbox) lightbox.classList.add('lb-layer-dock-mode');
    /* dock 入口动画已移除，避免变形 */
    watchEditComposerCenter();
    syncEditComposerLayout();
    syncEditComposerWidth();
    requestAnimationFrame(() => {
        syncEditComposerLayout();
        followEditComposer(300);
        if (window.MagpieLayerPreview && typeof window.MagpieLayerPreview.refreshFit === 'function') {
            window.MagpieLayerPreview.refreshFit(lbStage);
        }
    });
    const meta = window._lbImgMeta || {};
    const lbImg = document.getElementById('lb-img');
    const bgLayer = layers.find(l => l && l.role === 'background') || layers[0] || {};
    window.MagpieLayerPreview.mount(lbStage, layers, {
        dockEl: railBody,
        /* 图层列表由底部横条承载；drawer: false 只阻止自动建空的
           aside.lp-drawer，不能传 list: false（那会连图层卡片一起关掉）。 */
        drawer: false,
        canvasWidth: meta.width || (lbImg && lbImg.naturalWidth) || bgLayer.width || 0,
        canvasHeight: meta.height || (lbImg && lbImg.naturalHeight) || bgLayer.height || 0,
        sourceImageId: bgLayer.sourceImageId || null,
        onCopyLayer: (layer) => copyLayerBlob(layer),
        onResplit: (splitBtn) => decomposeImageLayers(id, splitBtn),
        onExport: async () => {
            const r = await fetch('/api/images/' + id + '/layers/compose', {method: 'POST'});
            if (!r.ok) {
                const data = await r.json().catch(() => ({}));
                throw new Error(data.detail || ('HTTP ' + r.status));
            }
            const blob = await r.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url; a.download = 'layers-' + id + '.png';
            document.body.appendChild(a); a.click(); a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 4000);
            showToast('合成图已导出');
        },
        onSaveLibrary: async () => {
            const r = await fetch('/api/images/' + id + '/layers/compose?save=1', {method: 'POST'});
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.detail || ('HTTP ' + r.status));
            showToast('合成图已存回图库');
            if (typeof refreshGallery === 'function') await refreshGallery();
            /* The saved composite is a new picture: jump to it so the
               user sees what was written instead of staying on the
               source layer group. */
            if (data && data.imageId) openLightbox(data.imageId);
            return data;
        },
        onSaveState: async (stateLayers) => {
            const r = await fetch('/api/images/' + id + '/layers/state', {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({layers: stateLayers}),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.detail || data.error || ('HTTP ' + r.status));
            if (Array.isArray(data.layers)) window._lbCurrentLayers = data.layers;
            showToast('图层状态已保存');
            return data;
        },
        onSaveOffsets: async (offsets) => {
            const r = await fetch('/api/images/' + id + '/layers/offsets', {
                method: 'POST', headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({offsets}),
            });
            const data = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(data.detail || data.error || ('HTTP ' + r.status));
            if (Array.isArray(data.layers)) window._lbCurrentLayers = data.layers;
            showToast('对齐已保存');
            return data;
        },
    });
    /* Mount replaced the stage content: measure the settled dock / picture
       boxes once more, then run the FLIP from the pre-entry picture box. */
    syncEditComposerLayout();
    if (window.MagpieLayerPreview && typeof window.MagpieLayerPreview.refreshFit === 'function') {
        window.MagpieLayerPreview.refreshFit(lbStage);
    }
    if (before) flipPicture(before);
    window._lbLayersOpen = true;
}

window.MagpieLightboxLayers = {
    enter: enterLightboxLayers,
    exit: exitLightboxLayers,
    isOpen: () => !!window._lbLayersOpen,
};

/* ── Bottom-image compare (底图 vs 生成图左右滑杆) ────────────────────────
   Vendored <img-comparison-slider> (sneas, MIT) mounted over the stage:
   slot=first is the bottom image (selected from generation.refs), slot=second is the
   picture currently on the stage. Mirrors the layer workbench's enter/exit
   so Esc, arrow keys, picture switches and close all unwind it cleanly. */

function _lbCompareRefsList() {
    if (Array.isArray(window._lbCompareRefs) && window._lbCompareRefs.length) {
        return window._lbCompareRefs;
    }
    return window._lbCompareRef ? [window._lbCompareRef] : [];
}

function _lbCompareCleanName(raw) {
    let name = String(raw || '').trim();
    if (!name) return '';
    /* 参考图名字偶尔存的是百分号编码过的文件名，直接显示会像乱码。 */
    try { name = decodeURIComponent(name); } catch (_e) { /* 不是编码串就原样用 */ }
    return name.replace(/\s+/g, ' ');
}

function _lbCompareBaseName(index) {
    const refs = _lbCompareRefsList();
    const ref = refs[index];
    const name = ref ? _lbCompareCleanName(ref.name) : '';
    return name || ('参考图 ' + (index + 1));
}

function _lbCompareBaseLabelText() {
    /* 标签只放短计数（底图 2/3）：完整文件名常带编码/长路径，塞进左上角
       小标签必然显得像乱码，可读性也差 —— 全名放在 title/aria 里。 */
    const index = Number(window._lbCompareRefIndex || 0);
    const total = _lbCompareRefsList().length;
    return total > 1 ? ('底图 ' + (index + 1) + '/' + total) : '底图';
}

/* 切换底图先用服务端缩略图（w=1200，WebP 远小于原图）秒换，原图随后
   在后台预载完成后无缝升级 —— 原图动辄数 MB，逐张等它加载完才换会
   显得极慢。file/url 类参考没有缩略接口，直接用全图地址。 */
function _lbCompareFastUrl(ref) {
    const kind = ref && ref.kind;
    const value = String((ref && ref.value) || '');
    if (kind === 'id' && value) {
        return '/api/thumb/' + encodeURIComponent(value) + '?w=1200';
    }
    return generationRefFullUrl(ref);
}

function _lbComparePreloadRefs() {
    _lbCompareRefsList().forEach((ref) => {
        const url = _lbCompareFastUrl(ref);
        if (!url) return;
        const im = new Image();
        im.decoding = 'async';
        im.src = url;
    });
}

function _lbCompareBaseButton() {
    const stage = document.getElementById('lb-stage');
    return stage ? stage.querySelector('button.lb-compare-label--before') : null;
}

function _lbCompareSyncBaseLabel() {
    const btn = _lbCompareBaseButton();
    if (!btn) return;
    const index = Number(window._lbCompareRefIndex || 0);
    const name = _lbCompareBaseName(index);
    btn.textContent = _lbCompareBaseLabelText();
    btn.title = '更换底图：' + name;
    btn.setAttribute('aria-label', '更换底图，当前底图 ' + name);
    btn.setAttribute('aria-expanded', window._lbComparePickerOpen ? 'true' : 'false');
}

function _lbCompareClosePicker(options) {
    const opts = options || {};
    if (window._lbComparePickerOutsideHandler) {
        document.removeEventListener('pointerdown', window._lbComparePickerOutsideHandler, true);
        window._lbComparePickerOutsideHandler = null;
    }
    document.querySelectorAll('.lb-compare-picker').forEach(el => el.remove());
    window._lbComparePickerOpen = false;
    _lbCompareSyncBaseLabel();
    if (opts.keepFocus !== false) {
        const btn = _lbCompareBaseButton();
        if (btn) btn.focus({preventScroll: true});
    }
}

function _lbCompareTogglePicker() {
    if (window._lbComparePickerOpen) {
        _lbCompareClosePicker();
        return;
    }
    _lbCompareOpenPicker();
}

function _lbCompareOpenPicker() {
    const lbStage = document.getElementById('lb-stage');
    const refs = _lbCompareRefsList();
    if (!lbStage || !window._lbCompareOpen || refs.length <= 1) return;
    _lbCompareClosePicker({keepFocus: false});
    const currentIndex = Number(window._lbCompareRefIndex || 0);
    const picker = document.createElement('div');
    picker.className = 'lb-compare-picker';
    picker.setAttribute('role', 'dialog');
    picker.setAttribute('aria-label', '选择底图');
    picker.innerHTML = refs.map((ref, index) => {
        const url = generationRefUrl(ref);
        const name = _lbCompareBaseName(index);
        const dims = ref && ref.width && ref.height ? (ref.width + '×' + ref.height) : '';
        const thumb = url
            ? `<img src="${escapeAttr(url)}" alt="" loading="lazy" draggable="false">`
            : `<span class="lb-compare-picker__missing">无图</span>`;
        return `<button type="button" class="lb-compare-picker__item${index === currentIndex ? ' is-current' : ''}" data-compare-base-index="${index}" title="${escapeAttr(name)}" aria-label="${escapeAttr(name)}">${thumb}<span class="lb-compare-picker__name">${escapeHtml(name)}</span>${dims ? `<span class="lb-compare-picker__meta">${escapeHtml(dims)}</span>` : ''}</button>`;
    }).join('');
    picker.addEventListener('click', (event) => {
        const item = event.target.closest('[data-compare-base-index]');
        if (!item) return;
        event.stopPropagation();
        _lbCompareSetBase(Number(item.getAttribute('data-compare-base-index')));
    });
    lbStage.appendChild(picker);
    window._lbComparePickerOpen = true;
    _lbCompareSyncBaseLabel();
    window._lbComparePickerOutsideHandler = (event) => {
        const target = event.target;
        if (target && (picker.contains(target) || (btnContainsCompareBase(target)))) return;
        _lbCompareClosePicker({keepFocus: false});
    };
    document.addEventListener('pointerdown', window._lbComparePickerOutsideHandler, true);
    const firstItem = picker.querySelector('[data-compare-base-index]');
    if (firstItem) firstItem.focus({preventScroll: true});
}

function btnContainsCompareBase(target) {
    const btn = _lbCompareBaseButton();
    return !!(btn && target && btn.contains(target));
}

function _lbCompareSetBase(index) {
    const refs = _lbCompareRefsList();
    const nextIndex = Number(index);
    if (!Number.isInteger(nextIndex) || nextIndex < 0 || nextIndex >= refs.length) return false;
    const ref = refs[nextIndex];
    const fastUrl = _lbCompareFastUrl(ref);
    const fullUrl = generationRefFullUrl(ref);
    if (!fastUrl && !fullUrl) {
        showToast('底图加载失败');
        return false;
    }
    if (nextIndex === Number(window._lbCompareRefIndex || 0)) {
        _lbCompareClosePicker({keepFocus: false});
        const slider = _lbCompareSlider();
        if (slider) slider.focus({preventScroll: true});
        return true;
    }
    const seq = ++_lbCompareSetSeqCounter;
    window._lbCompareRefIndex = nextIndex;
    window._lbCompareRef = ref;
    _lbCompareClosePicker({keepFocus: false});
    _lbCompareSyncBaseLabel();
    const slider = _lbCompareSlider();
    const first = slider ? slider.querySelector('img[slot="first"]') : null;
    if (first) {
        first.alt = _lbCompareBaseName(nextIndex);
        /* 先换缩略图即时显示，加载失败时再回退原图地址重试一次。 */
        const prevOnerror = first.onerror;
        first.onerror = () => {
            first.onerror = prevOnerror;
            if (seq === _lbCompareSetSeqCounter && fullUrl && first.src !== fullUrl) {
                first.src = fullUrl;
            } else {
                showToast('底图加载失败');
            }
        };
        first.src = fastUrl || fullUrl;
    }
    /* 后台预载原图并无缝升级（同为 first 的 src 重新指派）；用户连点
       多张时 seq 保证只有最后一次生效，过时结果直接丢弃。 */
    if (fullUrl && fullUrl !== fastUrl) {
        const preloader = new Image();
        preloader.onload = () => {
            if (seq !== _lbCompareSetSeqCounter || !window._lbCompareOpen) return;
            const s2 = _lbCompareSlider();
            const f2 = s2 ? s2.querySelector('img[slot="first"]') : null;
            if (f2 && f2.src !== fullUrl) {
                const prev = f2.onerror;
                f2.onerror = () => { f2.onerror = prev; };
                f2.src = fullUrl;
            }
        };
        preloader.onerror = () => { /* 缩略图已显示，原图升级失败不打扰 */ };
        preloader.src = fullUrl;
    }
    _lbCompareSizeSlider();
    if (slider) slider.focus({preventScroll: true});
    return true;
}
let _lbCompareSetSeqCounter = 0;

function _lbCompareSlider() {
    const stage = document.getElementById('lb-stage');
    return stage ? stage.querySelector('img-comparison-slider._lb-compare-slider') : null;
}

function _lbCompareSizeSlider() {
    const slider = _lbCompareSlider();
    const lbImg = document.getElementById('lb-img');
    const stage = document.getElementById('lb-stage');
    if (!slider || !lbImg) return;
    const rect = lbImg.getBoundingClientRect();
    if (rect.width && rect.height) {
        slider.style.width = rect.width + 'px';
        slider.style.height = rect.height + 'px';
        /* The slider is absolutely positioned over the hidden stage picture;
           align it to the picture's box inside the (possibly larger) stage. */
        if (stage) {
            const srect = stage.getBoundingClientRect();
            slider.style.left = (rect.left - srect.left) + 'px';
            slider.style.top = (rect.top - srect.top) + 'px';
        }
        /* The component's "second" (generated) slot wrapper has no definite
           height, so height:100% on that <img> would fall back to intrinsic;
           pin both slotted images to the box explicitly. object-fit:cover
           (gallery.css) then fills it without stretching. */
        slider.querySelectorAll('img[slot="first"], img[slot="second"]').forEach(el => {
            el.style.width = rect.width + 'px';
            el.style.height = rect.height + 'px';
        });
    }
}

/** Exit compare mode and return to the normal preview bar. */
function exitLightboxCompare(options) {
    const opts = options || {};
    const lbStage = document.getElementById('lb-stage');
    const lightbox = document.getElementById('lightbox');
    const wasOpen = !!window._lbCompareOpen;
    const frame = document.getElementById('lb-frame');
    const before = wasOpen && frame && frame.getBoundingClientRect ? frame.getBoundingClientRect() : null;
    _lbCompareClosePicker({keepFocus: false});
    if (lbStage) {
        const slider = lbStage.querySelector('img-comparison-slider._lb-compare-slider');
        if (slider) slider.remove();
        lbStage.querySelectorAll('.lb-compare-label').forEach(el => el.remove());
        lbStage.classList.remove('lb-compare-host');
        if (window._lbCompareResizeHandler) {
            window.removeEventListener('resize', window._lbCompareResizeHandler);
            window._lbCompareResizeHandler = null;
        }
    }
    /* Restore the stage picture + canvases hidden on enter. */
    const lbImg = document.getElementById('lb-img');
    if (lbImg) lbImg.style.visibility = '';
    ['lb-edit-canvas', 'lb-blur-canvas'].forEach(id => {
        const c = document.getElementById(id);
        if (c) c.style.visibility = '';
    });
    window._lbCompareOpen = false;
    const compareBar = document.getElementById('lb-bottom-compare');
    if (compareBar) compareBar.hidden = true;
    if (lightbox) lightbox.classList.remove('lb-compare-dock-mode');
    /* Only show the default bar back if no other mode claimed the bottom
       bar in the meantime (we are being exited from inside enter-layers /
       enter-edit which hide it again right after). */
    if (!opts.keepDefaultHidden) {
        const defBar = document.getElementById('lb-bottom-default');
        if (defBar && wasOpen) defBar.hidden = false;
    }
    if (before) flipPicture(before);
    if (!wasOpen && !opts.force) return;
    if (opts.restoreBlur !== false) {
        const id = window._lbCurrentId;
        const img = document.getElementById('lb-img');
        if (img && id && (window.MagpieBlurTool || window.MagpieCropTool)) {
            const cur = window._lbImgMeta || {};
            if (window.MagpieBlurTool) MagpieBlurTool.open(id, img, cur);
            if (window.MagpieCropTool) MagpieCropTool.open(id, img, cur);
        }
    }
}

/** Enter compare mode: current generated picture vs the selected reference. */
function enterLightboxCompare() {
    const lbStage = document.getElementById('lb-stage');
    const lbImg = document.getElementById('lb-img');
    const lightbox = document.getElementById('lightbox');
    if (!lbStage || !lbImg || window._lbCompareOpen) return;
    const compareRefs = _lbCompareRefsList();
    if (!(window._lbCompareRefIndex >= 0 && window._lbCompareRefIndex < compareRefs.length)) {
        window._lbCompareRefIndex = 0;
    }
    const ref = compareRefs.length ? compareRefs[window._lbCompareRefIndex] : (window._lbCompareRef || null);
    window._lbCompareRef = ref;
    const bottomUrl = ref ? generationRefFullUrl(ref) : '';
    if (!bottomUrl) {
        showToast('这张图没有底图记录（导入图或纯文生图）');
        return;
    }
    if (!window.customElements || !customElements.get('img-comparison-slider')) {
        showToast('对比组件未能加载');
        return;
    }
    /* Mutual exclusion: leave edit / blur / layers first. keepDefaultHidden
       because we are about to hide the default bar ourselves. */
    if (window.MagpieLightboxEdit && typeof window.MagpieLightboxEdit.setEditMode === 'function') {
        window.MagpieLightboxEdit.setEditMode(false);
    }
    if (window.MagpieLightboxEdit && typeof window.MagpieLightboxEdit.exitBlurEditMode === 'function') {
        window.MagpieLightboxEdit.exitBlurEditMode();
    }
    if (window.MagpieBlurTool) MagpieBlurTool.close();
    if (window.MagpieCropTool) MagpieCropTool.close();
    exitLightboxLayers({restoreBlur: false, keepDefaultHidden: true});
    const info = document.getElementById('lb-info-popover');
    if (info) setLightboxInfoPopover(false);
    const toolRail = document.getElementById('lb-tool-rail');
    if (toolRail) toolRail.hidden = true;

    const genUrl = lbImg.currentSrc || lbImg.src
        || ('/api/file/' + encodeURIComponent(String(_peState.stageImageId || window._lbCurrentId || '')));
    const rect = lbImg.getBoundingClientRect();

    const slider = document.createElement('img-comparison-slider');
    slider.className = '_lb-compare-slider';
    slider.setAttribute('value', '50');
    slider.setAttribute('keyboard', 'enabled');
    slider.tabIndex = 0;
    slider.setAttribute('aria-label', '底图与生成图对比，左右拖动滑杆');
    const first = document.createElement('img');
    first.slot = 'first';
    first.alt = '底图';
    first.draggable = false;
    first.src = bottomUrl;
    first.onerror = () => showToast('底图加载失败');
    const second = document.createElement('img');
    second.slot = 'second';
    second.alt = '生成图';
    second.draggable = false;
    second.src = genUrl;
    slider.appendChild(first);
    slider.appendChild(second);
    if (rect.width && rect.height) {
        slider.style.width = rect.width + 'px';
        slider.style.height = rect.height + 'px';
    }
    lbStage.appendChild(slider);
    lbStage.classList.add('lb-compare-host');
    lbImg.style.visibility = 'hidden';
    ['lb-edit-canvas', 'lb-blur-canvas'].forEach(id => {
        const c = document.getElementById(id);
        if (c) c.style.visibility = 'hidden';
    });

    const afterLabel = document.createElement('span');
    afterLabel.className = 'lb-compare-label lb-compare-label--after';
    afterLabel.textContent = '生成图';
    afterLabel.setAttribute('aria-hidden', 'true');
    lbStage.appendChild(afterLabel);

    const baseLabel = document.createElement('button');
    baseLabel.type = 'button';
    baseLabel.className = 'lb-compare-label lb-compare-label--before';
    if (compareRefs.length > 1) {
        baseLabel.classList.add('is-pickable');
        baseLabel.setAttribute('aria-haspopup', 'dialog');
        baseLabel.setAttribute('aria-expanded', 'false');
        baseLabel.addEventListener('click', (event) => {
            event.stopPropagation();
            _lbCompareTogglePicker();
        });
        baseLabel.addEventListener('pointerdown', (event) => event.stopPropagation());
    } else {
        baseLabel.disabled = true;
        baseLabel.setAttribute('aria-hidden', 'true');
    }
    lbStage.appendChild(baseLabel);
    _lbCompareSyncBaseLabel();

    const defBar = document.getElementById('lb-bottom-default');
    const compareBar = document.getElementById('lb-bottom-compare');
    if (defBar) defBar.hidden = true;
    if (compareBar) compareBar.hidden = false;
    if (lightbox) lightbox.classList.add('lb-compare-dock-mode');
    window._lbCompareOpen = true;
    /* The vendored component measures itself with a ResizeObserver, but its
       box is driven by the stage picture's rendered size, which changes on
       window resize / composer layout — re-sync our explicit px size. */
    window._lbCompareResizeHandler = _lbCompareSizeSlider;
    window.addEventListener('resize', window._lbCompareResizeHandler);
    requestAnimationFrame(_lbCompareSizeSlider);
    slider.focus({preventScroll: true});
    /* 进入对比就把其余参考图的缩略图预载好，后续切换基本即时。 */
    _lbComparePreloadRefs();
}

window.MagpieLightboxCompare = {
    enter: enterLightboxCompare,
    exit: exitLightboxCompare,
    isOpen: () => !!window._lbCompareOpen,
    setBase: _lbCompareSetBase,
    openPicker: _lbCompareOpenPicker,
    closePicker: _lbCompareClosePicker,
    togglePicker: _lbCompareTogglePicker,
};

async function decomposeImageLayers(id, btn) {
    const dialog = window.MagpieDialog;
    if (dialog && typeof dialog.confirm === 'function') {
        const yes = await dialog.confirm('确定要拆分图层吗？', {
            body: '将使用当前模型把这张图片拆分为多个图层，任务入队后会在后台生成；完成后可在图库中查看分层结果。是否继续？',
            okText: '确定分层',
            cancelText: '取消',
        });
        if (!yes) return;
    }
    const bar = window.MagpieInputBar;
    const model = (bar && bar.state && bar.state.model) || '';
    const oldText = btn ? btn.textContent : '';
    const originalDisabled = btn ? btn.disabled : false;
    if (btn) { btn.disabled = true; btn.textContent = '已入队…'; }
    // The decomposed picture lands in the project folder the user is
    // looking at; if none is open, fall back to the source picture's
    // folder (the backend also applies that fallback itself).
    const meta = window._lbImgMeta || {};
    const folderId = (typeof currentFilter !== 'undefined' && currentFilter.folder_id) || meta.folder_id || null;
    const reqBody = {};
    if (model) reqBody.model = model;
    if (folderId != null) reqBody.folderId = folderId;
    try {
        const r = await fetch(`/api/images/${id}/layers/decompose`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(reqBody),
        });
        const payload = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(payload.error || payload.detail || ('HTTP ' + r.status));
        showToast('拆分任务已入队，完成后刷新图库即可看到分层图');
        if (btn) btn.textContent = '拆分中…';
    } catch (err) {
        showToast('拆分失败：' + err.message);
        if (btn) { btn.disabled = originalDisabled; btn.textContent = oldText || '拆分图层'; }
    }
}

/* 点「完成」回图库前，把右侧当前选中的大图记为这张原图的图库预览封面：
   选中生成图，图库第一张就显示那张生成图；选中第一张原图，图库第一张
   就显示原图本身。原图也必须写成显式封面——写 0 的话后端会回退到
   “最新一层生成结果”，选中原图点完成后图库又跳回最后一张生成图。
   必须在 hideStage 清掉 stageImageId 之前调用（同步捕获 id），
   返回的 Promise 由 closeLightbox 等待后再刷新图库，避免竞态读到旧封面。 */
function _peSaveStageAsGalleryCover(options) {
    const sourceId = Number(window._lbCurrentId
        || (window._lbCurrentDetail && window._lbCurrentDetail.id) || 0);
    const stageId = Number(_peState.stageImageId || 0);
    if (!sourceId || !stageId || Number(_peState.coverSkipSource) === sourceId) return Promise.resolve();
    if (options && options.flush && _peState.coverSavePending) return _peState.coverSavePending;
    const saveSeq = ++_peState.coverSaveSeq;
    if (_peState.coverSavePending) {
        try { _peState.coverSavePending.cancel(); } catch (_e) {}
    }
    const cover = stageId;
    const delay = options && options.flush ? 0 : 140;
    const pending = new Promise((resolve) => {
        setTimeout(async () => {
            if (_peState.coverSaveSeq !== saveSeq) { resolve(); return; }
            try {
                const res = await postImageAction(`/api/images/${sourceId}/preview-cover`, {coverImageId: cover}, '保存图库预览图失败');
                await res.json().catch(() => ({}));
                if (window._lbCurrentDetail && Number(window._lbCurrentDetail.id) === sourceId) {
                    window._lbCurrentDetail.cover_image_id = cover;
                }
            } catch (_e) {}
            if (_peState.coverSavePending === pending) _peState.coverSavePending = null;
            resolve();
        }, delay);
    });
    pending.cancel = () => {
        if (_peState.coverSavePending === pending) _peState.coverSavePending = null;
    };
    _peState.coverSavePending = pending;
    return pending;
}

async function closeLightbox(options) {
    const lightbox = document.getElementById('lightbox');
    if (!lightbox || !lightbox.classList.contains('open')) return;
    const closeSeq = ++_peState.openSeq;
    _peState.stageSeq++;
    _peState.previewOpen = false;
    GalleryState.activeImageId = null;
    lightbox.classList.remove('open');
    if (typeof _refHoverPreview !== 'undefined') _refHoverPreview.hide();
    const retry = document.getElementById('lb-load-retry');
    if (retry) retry.hidden = true;
    // Hand the stage back to the plain <img>...</img> and blur canvas.
    exitLightboxLayers({restoreBlur: false});
    exitLightboxCompare({restoreBlur: false});
    // The info popover, the tool rail and the Flow editor never leak into
    // the next picture.
    const info = document.getElementById('lb-info-popover');
    if (info) setLightboxInfoPopover(false);
    const toolRail = document.getElementById('lb-tool-rail');
    if (toolRail) toolRail.hidden = true;
    setLightboxAmbient(0);
    if (window.MagpieLightboxEdit) MagpieLightboxEdit.close();
    if (options && options.skipCoverSave) {
        _peState.coverSkipSource = Number(window._lbCurrentId || 0);
        if (_peState.coverSavePending) {
            try { _peState.coverSavePending.cancel(); } catch (_e) {}
        }
    }
    /* Cover saving stays debounced and fire-and-forget. Waiting for the
       POST here made the preview feel stuck on close and delayed the next
       open; refreshGallery() runs immediately below. */
    if (!(options && options.skipCoverSave)) {
        try { _peSaveStageAsGalleryCover(); } catch (_e) {}
    }
    if (_peState.openSeq !== closeSeq) return;
    _peHideStage();
    // The blur brush gives the canvas back to the picture.
    if (window.MagpieBlurTool) MagpieBlurTool.close();
    if (window.MagpieCropTool) MagpieCropTool.close();
    // The composer comes back to the bottom of the page.
    showComposerAfterPreview();
    const returnFocus = _peState.returnFocus;
    _peState.returnFocus = null;
    // 关闭预览时还回焦点，但不要因为聚焦把祖先滚动容器甩到别处。
    if (returnFocus && typeof returnFocus.focus === 'function' && returnFocus.isConnected) {
        try { returnFocus.focus({ preventScroll: true }); } catch (_e) {
            try { returnFocus.focus(); } catch (_e2) {}
        }
    }
    /* 图库里关闭预览要刷新网格（评分 / 备注 / 删除都可能改了数据）。
       批量画布模式下图库网格根本看不见，refreshGallery() 会把页码重置、
       整页重拉一遍，反而打断画布：让画布自己决定关灯箱后做什么。 */
    const openedInBatch = _peState.openSourceView === 'batch';
    const host = openedInBatch
        ? (_peState.openSourceHost || previewSourceHost())
        : null;
    _peState.openSourceView = null;
    _peState.openSourceHost = null;
    if (openedInBatch) {
        if (host && typeof host.onClosed === 'function') host.onClosed();
    } else if (typeof refreshGallery === 'function') {
        // 原地刷新：页码和滚动位置都保留，退出预览不会跳回顶部。
        refreshGallery({ keepView: true });
    }
}
/* ── Lightbox chrome (top bar, history rail, arrows, info popover) ───── */

/** The lightbox's current picture id — kept for the top-bar actions. */
function lightboxCurrentId() {
    const open = window._lbCurrentId;
    return open === undefined || open === null ? null : open;
}

/** Keep the ⓘ menu beside its trigger, inside the viewport. */
function positionLightboxInfoPopover() {
    const btn = document.getElementById('lb-info-btn');
    const pop = document.getElementById('lb-info-popover');
    if (!btn || !pop || pop.hidden) return;
    const a = btn.getBoundingClientRect();
    const b = pop.getBoundingClientRect();
    const gap = 8;
    const maxLeft = Math.max(8, window.innerWidth - b.width - 8);
    const left = Math.min(maxLeft, Math.max(8, a.right - b.width));
    const below = a.bottom + gap;
    const above = a.top - b.height - gap;
    const top = below + b.height <= window.innerHeight - 8 || above < 8
        ? below : Math.max(8, above);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
}

function setLightboxInfoPopover(open) {
    const btn = document.getElementById('lb-info-btn');
    const pop = document.getElementById('lb-info-popover');
    if (!btn || !pop) return;
    pop.hidden = !open;
    btn.classList.toggle('is-active', !!open);
    btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) positionLightboxInfoPopover();
}

function bindLightboxChrome() {
    const lb = document.getElementById('lightbox');
    if (!lb || lb.getAttribute('data-chrome-bound')) return;
    lb.setAttribute('data-chrome-bound', '1');

    const thumbs = document.getElementById('lb-thumbstrip');
    if (thumbs) {
        let thumbHoverTimer = null;
        const step = (delta) => {
            if (lightboxEditLocked()) return;
            const track = document.getElementById('lb-thumbstrip-track');
            if (!track) return;
            const active = track.querySelector('[data-lb-thumb-id].is-active');
            const buttons = Array.from(track.querySelectorAll('[data-lb-thumb-id]'));
            const index = active ? buttons.indexOf(active) : -1;
            const next = buttons[index + delta];
            if (next) openLightbox(Number(next.dataset.lbThumbId || 0));
        };
        const prev = document.getElementById('lb-thumb-prev');
        const next = document.getElementById('lb-thumb-next');
        if (prev) prev.addEventListener('click', (event) => { event.stopPropagation(); step(-1); });
        if (next) next.addEventListener('click', (event) => { event.stopPropagation(); step(1); });
        thumbs.addEventListener('click', (event) => {
            const btn = event.target && event.target.closest
                ? event.target.closest('[data-lb-thumb-id]') : null;
            if (!btn || lightboxEditLocked()) return;
            const id = Number(btn.dataset.lbThumbId || 0);
            if (id) openLightbox(id);
        });
        thumbs.addEventListener('mouseover', (event) => {
            const btn = event.target && event.target.closest
                ? event.target.closest('[data-lb-thumb-id]') : null;
            if (!btn) return;
            clearTimeout(thumbHoverTimer);
            thumbHoverTimer = setTimeout(() => {
                const src = btn.dataset.lbThumbSrc || '';
                const m = src.match(/\/api\/thumb\/(\d+)/);
                if (m && typeof window._pePreloadImage === 'function') window._pePreloadImage(m[1]);
            }, 80);
        });
    }

    const back = document.getElementById('lb-back');
    if (back) back.addEventListener('click', () => {
        const editState = window.MagpieLightboxEdit && MagpieLightboxEdit.state;
        if (editState && (editState.editMode || editState.blurMode)) {
            if (window.MagpieLightboxEdit.close) MagpieLightboxEdit.close();
        } else {
            closeLightbox();
        }
    });

    const done = document.getElementById('lb-done');
    if (done) done.addEventListener('click', closeLightbox);

    const enterLayers = document.getElementById('lb-enter-layers');
    if (enterLayers) enterLayers.addEventListener('click', (event) => {
        event.stopPropagation();
        enterLightboxLayers(lightboxCurrentId(), enterLayers);
    });
    const exitLayers = document.getElementById('lb-exit-layers');
    if (exitLayers) exitLayers.addEventListener('click', (event) => {
        event.stopPropagation();
        exitLightboxLayers();
    });
    const enterCompare = document.getElementById('lb-enter-compare');
    if (enterCompare) enterCompare.addEventListener('click', (event) => {
        event.stopPropagation();
        enterLightboxCompare();
    });
    const exitCompare = document.getElementById('lb-exit-compare');
    if (exitCompare) exitCompare.addEventListener('click', (event) => {
        event.stopPropagation();
        exitLightboxCompare();
    });

    const fav = document.getElementById('lb-favorite');
    if (fav) fav.addEventListener('click', () => {
        const id = lightboxCurrentId();
        if (id === null) return;
        fav.classList.toggle('is-on');
        rateImage(id, fav.classList.contains('is-on') ? 5 : 0);
    });

    const copyRef = document.getElementById('lb-copy-ref');
    if (copyRef) copyRef.addEventListener('click', () => {
        const id = lightboxCurrentId();
        if (id !== null) copyImageToAgent(id);
    });

    /* The generation rail: the top-bar panel icon flips it, and the choice
       is remembered. */
    const railToggle = document.getElementById('lb-rail-toggle');
    if (railToggle) railToggle.addEventListener('click', () => setLightboxRail(null, true));

    const download = document.getElementById('lb-download');
    if (download) download.addEventListener('click', () => {
        const id = lightboxCurrentId();
        if (id === null) return;
        const title = document.getElementById('lb-title');
        downloadImage(id, (title && title.textContent) || ('image-' + id));
    });

    const del = document.getElementById('lb-delete');
    if (del) del.addEventListener('click', () => {
        const id = lightboxCurrentId();
        if (id !== null) showDeleteImageConfirm(id);
    });

    const infoBtn = document.getElementById('lb-info-btn');
    const infoPop = document.getElementById('lb-info-popover');
    if (infoBtn && infoPop) {
        infoBtn.setAttribute('aria-haspopup', 'dialog');
        infoBtn.setAttribute('aria-expanded', 'false');
        infoBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            setLightboxInfoPopover(infoPop.hidden);
        });
    }
    const infoClose = document.getElementById('lb-info-close');
    if (infoClose) infoClose.addEventListener('click', (e) => {
        e.stopPropagation();
        setLightboxInfoPopover(false);
    });
    /* 参考图缩略图的悬停大图预览（rail 卡和 ⓘ 面板里的都走这一条）：
       和输入栏参考图 chip 的悬停预览一致，鼠标移上去浮出原图大图。
       rail 会被反复重建，所以委托在 document 上，只绑一次。 */
    if (!window._lbRefHoverBound) {
        window._lbRefHoverBound = true;
        document.addEventListener('mouseover', (event) => {
            const anchor = event.target && event.target.closest
                ? event.target.closest('[data-ref-fill]') : null;
            const lb = document.getElementById('lightbox');
            if (!anchor || !lb || !lb.classList.contains('open')) {
                _refHoverPreview.hide();
                return;
            }
            // 在同一个锚点内部移动（缩略图 -> img）不重算。
            if (_refHoverPreview.anchor === anchor) return;
            let ref = null;
            try { ref = JSON.parse(anchor.getAttribute('data-ref-fill') || 'null'); } catch (_err) {}
            _refHoverPreview.show(anchor, _refLargeUrl(ref));
        });
        document.addEventListener('mouseout', (event) => {
            const anchor = event.target && event.target.closest
                ? event.target.closest('[data-ref-fill]') : null;
            if (!anchor || anchor !== _refHoverPreview.anchor) return;
            // relatedTarget 还在同一张缩略图里时不算移出。
            if (event.relatedTarget && anchor.contains(event.relatedTarget)) return;
            _refHoverPreview.hide();
        });
        // rail 滚动 / 窗口变化时锚点位置就变了，预览直接收起，避免悬在错位的地方。
        document.addEventListener('scroll', () => _refHoverPreview.hide(), true);
        window.addEventListener('resize', () => _refHoverPreview.hide());
    }

    document.addEventListener('click', (event) => {
        const target = event.target && event.target.closest
            ? event.target.closest('[data-ref-fill]') : null;
        if (target) {
            // Keep the rail card's click from closing the info popover,
            // but don't block other handlers: this action is a fill, not a
            // modal dismissal.
            event.preventDefault();
            _refHoverPreview.hide();
            let ref = null;
            try { ref = JSON.parse(target.getAttribute('data-ref-fill') || 'null'); } catch (_err) {}
            const name = ref && ref.name ? ref.name : (target.getAttribute('title') || '参考图');
            showPreviewComposerForRef(ref, name);
            return;
        }
        if (!infoPop || infoPop.hidden) return;
        const btn = document.getElementById('lb-info-btn');
        if (infoPop.contains(event.target) || (btn && btn.contains(event.target))) return;
        const copyBtn = event.target && event.target.closest
            ? event.target.closest('.lb-gen__copy, .lb-rail-card__copy, [data-prompt]') : null;
        if (copyBtn) {
            if (copyBtn.classList.contains('lb-gen__copy')) copyGenerationPrompt(copyBtn);
            else copyRailPrompt(copyBtn);
            return;
        }
        setLightboxInfoPopover(false);
    });
    window.addEventListener('resize', positionLightboxInfoPopover);

    /* Arrow keys walk the current gallery result set while the preview is
       open. Escape is handled by the single document-level handler below. */
    document.addEventListener('keydown', (e) => {
        if (!lb.classList.contains('open')) return;
        if (window.MagpieLightboxEdit && (MagpieLightboxEdit.state.editMode || MagpieLightboxEdit.state.blurMode)) return;
        /* 对比中左右键挪滑杆而不是切图（滑杆本身也处理键盘聚焦时的方向键，
           这里拦在文档层保证未聚焦/部分浏览器下也不切图）。 */
        if (window._lbCompareOpen && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
            const slider = _lbCompareSlider();
            const active = document.activeElement;
            const inField = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
            if (slider && !inField) {
                e.preventDefault();
                const step = e.key === 'ArrowLeft' ? -2 : 2;
                slider.value = Math.max(0, Math.min(100, Number(slider.value || 50) + step));
                return;
            }
        }
        const active = document.activeElement;
        if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) return;
        const id = lightboxCurrentId();
        if (id === null) return;
        if (e.key === 'ArrowLeft') {
            const nb = lightboxNeighbours(id);
            if (nb.prev !== null) { e.preventDefault(); openLightbox(nb.prev); }
        } else if (e.key === 'ArrowRight') {
            const nb = lightboxNeighbours(id);
            if (nb.next !== null) { e.preventDefault(); openLightbox(nb.next); }
        }
    });
}


/* ── Generation provenance (prompt + reference images) ───────────────── */

/**
 * The URL a stored reference image is served from.
 *
 * A gallery reference (`kind: 'id'`) is served through the thumbnail
 * endpoint, a reference that was uploaded with the request (`kind: 'file'`)
 * lives in the library's `refs` folder, and a remote reference
 * (`kind: 'url'`) keeps its own URL.
 */
function generationRefUrl(ref) {
    const kind = ref && ref.kind;
    const value = String((ref && ref.value) || '');
    if (!value) return '';
    if (kind === 'id') return '/api/thumb/' + encodeURIComponent(value) + '?w=480';
    if (kind === 'file') return '/api/generation-ref/' + encodeURIComponent(value);
    return value;
}

/**
 * Full-size variant of generationRefUrl for the lightbox compare slider:
 * a gallery reference is served from the original-file endpoint instead
 * of the thumbnail one; file/url references are already full-size.
 */
function generationRefFullUrl(ref) {
    const kind = ref && ref.kind;
    const value = String((ref && ref.value) || '');
    if (!value) return '';
    if (kind === 'id') return '/api/file/' + encodeURIComponent(value);
    if (kind === 'file') return '/api/generation-ref/' + encodeURIComponent(value);
    return value;
}

/**
 * The generation block of the lightbox sidebar.
 *
 * An image that was not produced by a model (imported from disk) has no
 * provenance, so nothing is rendered for it.
 */
function renderGenerationInfo(generation) {
    if (!generation) return '';
    const prompt = (generation.prompt || '').trim();
    const refs = Array.isArray(generation.refs) ? generation.refs : [];
    const model = (generation.model || '').trim();
    const provider = (generation.provider || '').trim();
    if (!prompt && !refs.length && !model) return '';

    const meta = [provider, model].filter(Boolean).join(' · ');
    const refCards = refs.map((ref, index) => {
        const url = generationRefUrl(ref);
        const name = (ref.name || '').trim() || `参考图 ${index + 1}`;
        const dims = ref.width && ref.height ? `${ref.width}×${ref.height}` : '';
        const inner = url
            ? `<img src="${escapeAttr(url)}" alt="${escapeAttr(name)}" loading="lazy"
                    onerror="this.parentElement.classList.add('lb-ref--broken')">`
            : `<span class="lb-ref__missing">无法显示</span>`;
        return `<figure class="lb-ref">
            <div class="lb-ref__img lb-ref-fill" title="点击填入预览输入栏：${escapeAttr(name)}" role="button" tabindex="0" ${_refFillAttrs(ref, name)}>${inner}</div>
            <figcaption class="lb-ref__name" title="${escapeAttr(name)}">${escapeHtml(name)}${dims ? `<span class="lb-ref__dims">${dims}</span>` : ''}</figcaption>
        </figure>`;
    }).join('');

    return `<section class="lb-gen">
        <div class="field-label"><strong>生成信息</strong><span>${meta ? escapeHtml(meta) : ''}</span></div>
        ${prompt ? `<div class="lb-gen__prompt-wrap">
            <div class="lb-gen__prompt-head">
                <span class="lb-gen__prompt-label">提示词</span>
                <button                         class="lb-gen__copy" type="button"
                        data-prompt="${escapeAttr(prompt)}"
                        title="复制提示词" aria-label="复制提示词">${COPY_ICON}</button>
            </div>
            <div class="lb-gen__prompt" title="${escapeAttr(prompt)}">${escapeHtml(prompt)}</div>
        </div>` : ''}
        ${refs.length ? `<div class="lb-gen__refs">${refCards}</div>` : ''}
    </section>`;
}

/**
 * The icons of the generation block's copy button.
 *
 * The gallery draws its icons inline (stroke based, ``currentColor``) rather
 * than through an icon font, so the two states are plain SVG snippets that
 * the button swaps between.
 */
const COPY_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
    'stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<rect x="9" y="9" width="12" height="12" rx="2.5"/>' +
    '<path d="M6 15H5a2 2 0 01-2-2V5a2 2 0 012-2h8a2 2 0 012 2v1"/></svg>';
const CHECK_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
    'stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M20 6L9 17l-5-5"/></svg>';
/* 队列里「以当前提示词再次生成」用的是一枚刷新箭头 —— 这里保持一致。 */
const REGEN_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" ' +
    'stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/></svg>';

/**
 * Copy the prompt of the generation block to the clipboard.
 *
 * The full prompt is kept in the ``title`` attribute of the prompt box (it is
 * clipped to a scrollable box), so the button reads it from there instead of
 * carrying a second copy of the text around.
 */
async function copyGenerationPrompt(btn) {
    const wrap = btn.closest('.lb-gen__prompt-wrap');
    const promptEl = wrap && wrap.querySelector('.lb-gen__prompt');
    const prompt = promptEl ? (promptEl.getAttribute('title') || promptEl.textContent || '') : '';
    if (!prompt.trim()) return;
    const ok = await copyText(prompt);
    if (!ok) {
        showToast('复制失败，请手动选择提示词文本');
        return;
    }
    btn.innerHTML = CHECK_ICON;
    btn.classList.add('is-done');
    btn.title = '已复制';
    setTimeout(() => {
        btn.innerHTML = COPY_ICON;
        btn.classList.remove('is-done');
        btn.title = '复制提示词';
    }, 1600);
}

function lightboxBlankClick(e) {
    /* Blank space inside the preview must never leave the preview. The
       only explicit ways back to the gallery are the top-bar 返回 / 完成
       buttons (other feature flows such as delete or apply still close it
       on their own). In edit mode a blank click only drops the selection. */
    const t = e.target;
    if (t.id === 'lightbox' || t.id === 'lb-main' || t.id === 'lb-viewport'
        || t.id === 'lb-stage-anchor' || t.classList.contains('lb-frame')) {
        if (window.MagpieLightboxEdit && MagpieLightboxEdit.state.editMode) {
            MagpieLightboxEdit.clearSelection();
        }
    }
}
document.getElementById('lightbox').addEventListener('click', lightboxBlankClick);
bindLightboxChrome();

/* A mutation that failed has to say so.

   The four calls below used to ignore the answer entirely: a 500 (the
   disk is full, the database is locked) left the UI showing the *old*
   value, the edit looked saved, and the user never learned that their
   change was lost. ``res.ok`` is checked and a failure raises a toast. */
async function postImageAction(url, payload, errorMessage) {
    let res;
    try {
        res = await fetch(url, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(payload),
        });
    } catch (err) {
        showToast(errorMessage + '（网络错误）');
        throw err;
    }
    if (!res.ok) {
        let detail = '';
        try {
            const body = await res.json();
            detail = body.detail || body.error || '';
        } catch (err) { /* the body was not JSON */ }
        showToast(errorMessage + (detail ? '：' + detail : ''));
        throw new Error(detail || errorMessage);
    }
    return res;
}

async function tagImage(id,tag) {
    await postImageAction(`/api/images/${id}/tag`, {tag}, '标签保存失败');
    await openLightbox(id, {refreshDetails: true});
}
async function untagImage(id,tag) {
    await postImageAction(`/api/images/${id}/untag`, {tag}, '标签删除失败');
    await openLightbox(id, {refreshDetails: true});
}
async function rateImage(id,rating) {
    await postImageAction(`/api/images/${id}/rate`, {rating}, '评分保存失败');
    await openLightbox(id, {refreshDetails: true});
}
async function noteImage(id,note) {
    await postImageAction(`/api/images/${id}/note`, {note}, '备注保存失败');
}

/* ── 图库置顶 ─────────────────────────────────────────────────────
   按文件夹置顶多张：写入 images.pinned_at，列表排序会把这批图提到
   当前视图最前面。置顶后回到第 1 页重拉网格，这样立刻能看到图片跳到
   第一位；取消置顶则让它回落到原排序位置。 */
const PIN_ON_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z"/></svg>';
const PIN_OFF_ICON = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M15 9.34V6h1a2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/></svg>';

async function toggleImagePin(id, currentlyPinned) {
    const pinned = !currentlyPinned;
    try {
        await postImageAction(`/api/images/${id}/pin`, {pinned}, '置顶操作失败');
    } catch (err) {
        return;
    }
    // 置顶后必须看得到结果：回第 1 页并回到顶部重新拉网格。
    // 取消置顶同样回到第 1 页，位置变化才直观。
    currentPage = 1;
    resetGalleryScroll();
    await loadImages();
    showToast(pinned ? '已置顶到当前文件夹最前' : '已取消置顶');
}

/* The 「×」 of a tag chip.

   The chip used to carry an inline ``onclick="untagImage(1,'…')"``, and
   the tag was written into that JavaScript literal raw — a tag holding
   a quote broke out of the literal and ran as code. The tag now travels
   in a ``data-`` attribute (escaped as an attribute) and the click is
   handled here. */
document.addEventListener('click', function (e) {
    const btn = e.target.closest ? e.target.closest('[data-untag]') : null;
    if (!btn) return;
    e.preventDefault();
    e.stopPropagation();
    const id = btn.getAttribute('data-image-id');
    const tag = btn.getAttribute('data-untag');
    if (!id || tag === null) return;
    untagImage(Number(id), tag).catch(() => {});
});

async function openTagManager() {
    const tags = await fetchJSON('/api/tags');
    const panel = document.getElementById('folder-panel');
    panel.innerHTML = `
        <div class="panel-head">
            <div>
                <div class="panel-title">标签</div>
                <div class="panel-subtitle">${tags.length} 个标签</div>
            </div>
            <button class="panel-close" onclick="closeFolderPanel()">×</button>
        </div>
        <div class="panel-section tag-manager">
            ${tags.length ? `
            <input type="search" class="tag-manager-search" placeholder="搜索标签…" />
            <div class="tag-manager-list" id="tag-manager-list">
                ${tags.map(t => `
                <div class="tag-row" data-tag="${escapeAttr(t.name)}" data-count="${t.count}">
                    <div class="tag-row-main">
                        <strong>${escapeHtml(t.name)}</strong>
                        <span>${t.count} 张图片</span>
                    </div>
                    <button class="panel-mini-btn" onclick="showRenameTagForm(this)">重命名</button>
                    <button class="panel-mini-btn danger" onclick="showDeleteTagConfirm(this)">删除</button>
                </div>
            `).join('')}
            </div>` : '<div class="panel-help">暂无标签。</div>'}
        </div>
    `;
    panel.classList.add('open');

    // 搜索框过滤标签行。
    //
    // 以前这个面板把**所有**标签平铺在一个 div 里 —— 标签一多，
    // 想找一个标签只能长列表里硬翻。搜索框把它变成敲两个字的事。
    const search = panel.querySelector('.tag-manager-search');
    if (search) {
        search.addEventListener('input', () => {
            const needle = search.value.trim().toLowerCase();
            panel.querySelectorAll('#tag-manager-list .tag-row').forEach(row => {
                const name = (row.dataset.tag || '').toLowerCase();
                row.style.display = !needle || name.indexOf(needle) !== -1 ? '' : 'none';
            });
        });
        search.focus();
    }
}

function tagRowSummary(name, count) {
    return `
        <div class="tag-row-main">
            <strong>${escapeHtml(name)}</strong>
            <span>${count} 张图片</span>
        </div>
    `;
}

function setTagRowMessage(row, message, isError=false) {
    let messageEl = row.querySelector('.tag-row-message');
    if (!messageEl) {
        messageEl = document.createElement('div');
        messageEl.className = 'tag-row-message';
        row.appendChild(messageEl);
    }
    messageEl.classList.toggle('error', isError);
    messageEl.textContent = message;
}

function showRenameTagForm(button) {
    const row = button.closest('.tag-row');
    const oldName = row.dataset.tag;
    const count = row.dataset.count;
    row.classList.add('editing');
    row.innerHTML = `
        ${tagRowSummary(oldName, count)}
        <input class="tag-row-input" value="${escapeAttr(oldName)}" onkeydown="if(event.key==='Enter'){saveTagRename(this);}else if(event.key==='Escape'){openTagManager();}">
        <button class="panel-mini-btn" onclick="saveTagRename(this)">保存</button>
        <button class="panel-mini-btn" onclick="openTagManager()">取消</button>
    `;
    row.querySelector('.tag-row-input')?.focus();
}

async function saveTagRename(control) {
    const row = control.closest('.tag-row');
    const oldName = row.dataset.tag;
    const input = row.querySelector('.tag-row-input');
    const next = input.value.trim();
    if (!next) {
        setTagRowMessage(row, '标签名称不能为空', true);
        input.focus();
        return;
    }
    if (next.toLowerCase() === oldName) {
        openTagManager();
        return;
    }
    const r = await fetch('/api/tags/rename', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({old_name:oldName, new_name:next})
    });
    if (!r.ok) {
        setTagRowMessage(row, (await r.json().catch(()=>({detail:'重命名失败'}))).detail, true);
        return;
    }
    if (currentFilter.tag === oldName) currentFilter.tag = next.trim().toLowerCase();
    await loadTags();
    await loadImages();
    openTagManager();
}

function showDeleteTagConfirm(button) {
    const row = button.closest('.tag-row');
    const name = row.dataset.tag;
    const count = row.dataset.count;
    row.classList.add('confirming');
    row.innerHTML = `
        ${tagRowSummary(name, count)}
        <div class="tag-row-confirm">从 ${count} 张图片中移除此标签？</div>
        <button class="panel-mini-btn danger" onclick="deleteTag(this)">删除</button>
        <button class="panel-mini-btn" onclick="openTagManager()">取消</button>
    `;
}

async function deleteTag(button) {
    const row = button.closest('.tag-row');
    const name = row.dataset.tag;
    const r = await fetch('/api/tags/delete', {
        method:'POST',
        headers:{'Content-Type':'application/json'},
        body:JSON.stringify({name})
    });
    if (!r.ok) {
        setTagRowMessage(row, (await r.json().catch(()=>({detail:'删除失败'}))).detail, true);
        return;
    }
    if (currentFilter.tag === name) currentFilter.tag = null;
    await loadTags();
    await loadImages();
    openTagManager();
}

async function renameImage(id,filename) {
    const clean = filename.trim();
    if (!clean) { showToast('文件名不能为空'); return; }
    const r = await fetch(`/api/images/${id}/rename`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({filename:clean})});
    if (!r.ok) {
        const d = await r.json().catch(()=>({detail:'重命名失败'}));
        showToast(d.detail || '重命名失败');
        return;
    }
    await r.json();
    showToast('已重命名图片');
    await refreshGallery();
}
function showDeleteImageConfirm(id) {
    const area = document.getElementById('image-delete-area');
    if (!area) return;
    const originalHtml = area.innerHTML;
    area.innerHTML = `
        <div class="inline-confirm danger">
            <div class="inline-confirm-copy">从 Magpie 中移除此图片？文件将保留在磁盘上。</div>
            <div class="inline-confirm-actions">
                <button class="panel-mini-btn danger" onclick="deleteImage(${id})">删除</button>
                <button class="panel-mini-btn" onclick="window.__cancelLightboxDelete(this)">取消</button>
            </div>
        </div>
    `;
    area._cancelDelete = () => { area.innerHTML = originalHtml; };
}

window.__cancelLightboxDelete = function (btn) {
    const area = document.getElementById('image-delete-area');
    if (area && typeof area._cancelDelete === 'function') area._cancelDelete();
};

async function deleteImage(id) {
    const res = await fetch(`/api/images/${id}`, {method: 'DELETE'});
    if (!res.ok) {
        // The picture is still in the library — the lightbox must stay
        // open so the user does not think it is gone.
        let message = '删除失败';
        try {
            const body = await res.json();
            if (body && body.error) message = body.error;
        } catch (err) {
            // The body was not JSON — the generic message stands.
        }
        showToast(message);
        return;
    }
    closeLightbox({skipCoverSave: true});
    // The deleted picture may have been the cover of its project, so the
    // workspace has to be refreshed together with the grid.
    refreshGallery();
}

/**
 * The delete action on a gallery card.
 *
 * The card's action row only has room for a few small pills, so the
 * confirmation is done in place: the button turns into a "确认删除 /
 * 取消" pair instead of opening a modal. The file stays on the disk —
 * the same behaviour as the delete button in the lightbox.
 */
function askCardDelete(id, btn) {
    if (!btn || btn.dataset.confirming === '1') return;
    btn.dataset.confirming = '1';
    // The inline handler is kept so that it can be restored when the
    // confirmation is cancelled.
    const originalOnclick = btn.getAttribute('onclick') || '';
    const originalLabel = btn.innerHTML;
    btn.innerHTML = '确认删除';
    btn.classList.add('is-confirming');
    btn.setAttribute('onclick', `event.stopPropagation();confirmCardDelete(${id}, this);`);

    const cancel = document.createElement('button');
    cancel.className = 'card-action-btn';
    cancel.textContent = '取消';
    cancel.onclick = (e) => {
        e.stopPropagation();
        btn.innerHTML = originalLabel;
        btn.classList.remove('is-confirming');
        delete btn.dataset.confirming;
        btn.setAttribute('onclick', originalOnclick);
        cancel.remove();
    };

    btn.insertAdjacentElement('afterend', cancel);
}

/**
 * The second click of the card delete confirmation.
 */
async function confirmCardDelete(id, btn) {
    if (btn) btn.disabled = true;
    try {
        const res = await fetch(`/api/images/${id}`, {method: 'DELETE'});
        if (!res.ok) throw new Error('HTTP ' + res.status);
        // Keep the lightbox sequence consistent before the async refresh;
        // otherwise the deleted image could still be reached with the
        // arrow keys in the short window before the gallery reloads.
        GalleryState.images = GalleryState.images.filter(
            (img) => Number(img && img.id) !== Number(id));
        showToast('已删除图片');
        // The picture may have been the cover of its project, so the
        // workspace has to be refreshed together with the grid.
        refreshGallery();
    } catch (err) {
        console.warn('Failed to delete image:', err);
        if (btn) btn.disabled = false;
        showToast('删除失败，请重试');
    }
}
async function copyImageToAgent(id) {
    const img = await fetchJSON('/api/images/'+id);
    const text = `[#${img.id}] ${img.filename}  ${img.tags.length>0?'#'+img.tags.join(' #'):''}  ${starsFor(img.rating)}`;
    const ok = await copyText(text.trim());
    if (ok) showToast('已复制引用');
    else showToast('手动复制：', text.trim());
}

/**
 * Fill the AI composer with this image: attach it as a reference image.
 *
 * The reference image itself is what the provider receives, so the prompt
 * is left untouched — the gallery reference (`[#id] filename`) would only
 * be noise for the model. The file name stays available as the chip's
 * tooltip (hover the thumbnail in the strip).
 */
async function fillImageToInputBar(id, options) {
    const bar = window.MagpieInputBar;
    if (!bar || typeof bar.addRefById !== 'function') {
        showToast('输入栏尚未就绪');
        return;
    }
    const img = await fetchJSON('/api/images/'+id);
    /* 从图库卡片加入参考图时清掉残留预览会话；从预览右栏加入时则是
       预览里的显式操作，保留会话，避免下一次在预览里发送被当成图库任务。 */
    if (!(options && options.fromPreview)
        && typeof bar.clearPreviewEditSource === 'function') {
        bar.clearPreviewEditSource();
    }
    const refStatus = bar.addRefById(img.id, img.filename, img.width, img.height);
    if (refStatus === 'full') return;   // addRefById already warned about the model's cap
    if (refStatus === 'duplicate') {
        showToast('该图片已在输入栏中');
        return;
    }
    showToast('已作为参考图填入输入栏');
}

/**
 * 「再来一次」—— 用这张图的提示词再生成一次。
 *
 * 这与工作区队列里的「以当前提示词再次生成」是**同一个逻辑**：服务端
 * 重建出同样的回填数据（提示词 / 模型 / 参考图 / 参数），浏览器把它交给
 * 输入栏，用户确认后发送。
 *
 * 区别只有一个：队列按 task id 取数据，图库按图片 id 取数据。
 *
 * ``options.editInPreview`` —— 在大图预览里点的时候不要再退回图库：预览
 * 底部的「编辑」直接就着这张图展开成输入栏（edit mode），参数填进去，
 * 用户改完就在原地发送。
 */
async function regenerateImage(id, options) {
    const bar = window.MagpieInputBar;
    if (!bar || typeof bar.prefill !== 'function') {
        showToast('输入栏尚未就绪');
        return;
    }
    let res;
    try {
        res = await fetchJSON('/api/images/' + id + '/prefill');
    } catch (err) {
        showToast('读取图片生成参数失败');
        return;
    }
    const payload = res && res.prefill;
    if (!payload) {
        showToast('这张图没有可复用的生成参数');
        return;
    }

    const lb = document.getElementById('lightbox');
    const edit = window.MagpieLightboxEdit;
    const inPreview = !!(options && options.editInPreview)
        && lb && lb.classList.contains('open') && edit;

    bar.prefill(payload);
    const inPreviewEdit = inPreview && edit && edit.state && edit.state.editMode;
    if (!inPreviewEdit && typeof bar.clearPreviewEditSource === 'function') {
        bar.clearPreviewEditSource();
    }

    if (inPreview) {
        focusPreviewComposer();
        showToast('已填入预览输入栏，确认后发送');
        return;
    }

    /* 预览已关 / 从网格里点的时候：输入栏平时在页面底部，本来就看得见。 */
    if (options && options.closePreview && typeof closeLightbox === 'function') {
        closeLightbox();
    }
    showToast('已回填到底部输入框，请手动发送');
}

/**
 * 把这张图挂到右侧的图库助手上，准备提问。
 *
 * 助手面板是第三栏而不是浮层，所以「引用」之后图片会停在右栏输入框
 * 上方，等用户补一句问题再发出去 —— 图片本身会随消息一起发到后端，
 * 模型能直接看到它。
 */
async function referenceImageToChat(id, options) {
    const silent = !!(options && options.silent);
    const chat = window.MagpieChat;
    if (!chat || typeof chat.reference !== 'function') {
        showToast('图库助手尚未就绪');
        return;
    }
    let filename = '';
    try {
        const img = await fetchJSON('/api/images/' + id);
        filename = img.filename || '';
    } catch (err) {
        // 拿不到文件名也不该拦住引用 —— id 本身够用了。
    }
    chat.reference({
        id: id,
        title: filename || `#${id}`,
        url: '/api/thumb/' + id + '?w=300',
    });
    if (silent) return;
    showToast('已引用 #' + id + ' 到图库助手');
}

async function copyImageBlob(id) {
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
        window.open('/api/file/' + id, '_blank');
        showToast('此处不支持剪贴板图片复制。已在新标签页打开图片。');
        return;
    }
    try {
        const item = await imageClipboardItem('/api/file/' + id);
        await navigator.clipboard.write([item]);
        showToast('已复制图片');
    } catch(e) {
        window.open('/api/file/' + id, '_blank');
        showToast('图片复制被浏览器阻止。已在新标签页打开图片。');
    }
}

async function copyLayerBlob(layer) {
    const src = layer && layer.imageId ? '/api/file/' + layer.imageId : (layer && layer.url) || '';
    if (!src) throw new Error('图层没有图片');
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
        window.open(src, '_blank');
        showToast('此处不支持剪贴板。已打开该层图片。');
        return;
    }
    try {
        const item = await imageClipboardItem(src);
        await navigator.clipboard.write([item]);
        showToast('已复制图层：' + (layer.name || ''));
    } catch (e) {
        window.open(src, '_blank');
        showToast('复制被浏览器阻止，已打开该层图片。');
    }
}

async function imageClipboardItem(src) {
    try {
        const r = await fetch(src);
        const blob = await r.blob();
        if (blob.type === 'image/png') {
            return new ClipboardItem({'image/png': blob});
        }
    } catch(e) {}
    const png = await imageToPngBlob(src);
    return new ClipboardItem({'image/png': png});
}

function imageToPngBlob(src) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => {
            const canvas = document.createElement('canvas');
            canvas.width = image.naturalWidth;
            canvas.height = image.naturalHeight;
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0);
            canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('No blob')), 'image/png');
        };
        image.onerror = reject;
        image.src = src;
    });
}

async function moveToFolder(id,folderId) {
    if (folderId==='') return;
    const fid = folderId==='null'?null:parseInt(folderId);
    await fetch(`/api/images/${id}/move`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({folder_id:fid})});
    // Moving changes the cover of the source and of the target project.
    _peInvalidateFolderOptions();
    const inPreview = document.getElementById('lightbox')?.classList.contains('open')
        && Number(window._lbCurrentId) === Number(id);
    refreshGallery();
    if (inPreview) await openLightbox(id, {refreshDetails: true});
    showToast('已移动到文件空间');
}

/* Escape has exactly one owner: this document-level handler. The lightbox
   chrome listener only handles the arrow keys. */
document.addEventListener('keydown', e => {
    if (!e.defaultPrevented && e.key === 'Escape') {
        const lightbox = document.getElementById('lightbox');
        if (!lightbox || !lightbox.classList.contains('open')) {
            // No preview: Escape only closes the filter sub-bar.
            setOpenSubbar(null);
        } else {
            /* 图层模式里 Esc 先由图层组件清选区（它调 stopPropagation），
               选区已空时这里退出图层模式；否则走正常关灯箱。 */
            const stage = document.getElementById('lb-stage');
            const layerState = stage && stage.__magpieLayerPreview;
            if (window._lbComparePickerOpen) {
                _lbCompareClosePicker();
            } else if (window._lbCompareOpen) {
                exitLightboxCompare();
            } else if (window._lbLayersOpen && layerState && !layerState.selection.length) {
                exitLightboxLayers();
            } else {
                closeLightbox();
            }
        }
    }
});
document.addEventListener('click', e => {
    const wrap = document.getElementById('color-filter');
    if (wrap && !wrap.contains(e.target)) closeColorFilterMenu();
    const fwrap = document.getElementById('format-filter');
    if (fwrap && !fwrap.contains(e.target)) fwrap.classList.remove('open');
});

document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'b') {
        const target = e.target;
        if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return;
        e.preventDefault();
        toggleWorkspaceSidebar();
    }
});

// ⌘, / Ctrl+, opens the API configuration panel (OpenTu settings shortcut).
document.addEventListener('keydown', e => {
    if ((e.metaKey || e.ctrlKey) && e.key === ',') {
        e.preventDefault();
        if (typeof window.openApiConfigModal === 'function') window.openApiConfigModal();
    }
});
// The boot sequence. ``refreshFolderViews()`` fills the workspace sidebar
// and the folder overview from a single request — calling
// ``loadWorkspaceProjects()`` next to ``loadStats()`` would fetch the same
// payload twice and repaint the sidebar an extra time.
//
// ``checkUpdate()`` is called before the file is fully parsed — the
// ``CHECK_FOR_UPDATES`` constant it reads lives further down, and a
// ``const`` that has not been initialized yet is in its temporal dead
// zone. The constant is therefore declared up here, next to the other
// module-level constants.
loadStats(); loadTags(); checkUpdate(); refreshFolderViews(); initWorkspaceSidebar();

/**
 * Bring the interface back to the state it was in before the reload.
 *
 * The workspace sidebar tab, the open project and the filters are all
 * restored, so a refresh no longer throws the user back to "所有图片".
 *
 * The restore waits for ``DOMContentLoaded`` — the task queue module
 * registers its own listener on the same event, and it must be up
 * before the queue tab is activated.
 */
function restoreUiState() {
    restoreWorkspaceTab();
    restoreGalleryView();
}

/**
 * Hand the gallery grid over to the masonry layout.
 *
 * The layout has to know the grid's width before it can place the
 * cards, so it waits for the DOM to be ready. It also re-lays the grid
 * out when the window is resized — the column count depends on the
 * width, so a resize changes the number of cards per row.
 */
function initMasonry() {
    /* The grid's own event listeners are bound **once** — the cards come
       and go, the grid does not. */
    bindGridEvents();
    if (!window.MagpieMasonry) return;
    const grid = document.getElementById('grid');
    if (!grid) return;
    window.MagpieMasonry.attach(grid);

    let resizeTimer = null;
    window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
            window.MagpieMasonry.schedule(grid);
        }, 120);
    });

    /* A tab in the background gets no frames, so a ``ResizeObserver``
       there stays quiet and the layout keeps the width of the last
       visible state. Coming back to the tab re-lays-out the grid. */
    document.addEventListener('visibilitychange', () => {
        if (!document.hidden) window.MagpieMasonry.schedule(grid);
    });
}

if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', restoreUiState);
    document.addEventListener('DOMContentLoaded', initMasonry);
    document.addEventListener('DOMContentLoaded', () => {
        if (window.MagpiePreviewEdits) window.MagpiePreviewEdits.init();
    });
} else {
    restoreUiState();
    initMasonry();
    if (window.MagpiePreviewEdits) window.MagpiePreviewEdits.init();
}

async function checkUpdate() {
    if (!CHECK_FOR_UPDATES) return;
    try {
        const appVersionMeta = document.querySelector('meta[name="app-version"]');
        if (!appVersionMeta) return;
        const currentVersion = appVersionMeta.content;
        if (!currentVersion || currentVersion.includes('{{')) return;

        const res = await fetch('https://pypi.org/pypi/magpie-mcp/json');
        if (!res.ok) return;
        const data = await res.json();
        const latestVersion = data.info.version;

        const cmpVersions = (a, b) => {
            const pa = a.split('.');
            const pb = b.split('.');
            for (let i = 0; i < 3; i++) {
                const na = Number(pa[i]);
                const nb = Number(pb[i]);
                if (na > nb) return 1;
                if (nb > na) return -1;
                if (!isNaN(na) && isNaN(nb)) return 1;
                if (isNaN(na) && !isNaN(nb)) return -1;
            }
            return 0;
        };

        if (latestVersion && cmpVersions(latestVersion, currentVersion) > 0) {
            const btn = document.getElementById('update-btn');
            if (btn) {
                btn.style.display = 'flex';
                btn.title = `有可用更新：${latestVersion}（当前：${currentVersion}）`;
            }
        }
    } catch (e) {
        console.warn('Failed to check for updates:', e);
    }
}

// The backend reports the state of the library: the timestamp of the
// last import, the number of pictures and the id of the newest one.
//
// All three are watched. The task queue, the MCP tools and the folder
// watchdog all write to the library, and not every one of them bumps the
// import timestamp — the id and the count catch those, and the
// timestamp catches a picture that took the place of another one.
let _lastTs = 0;
let _lastTotal = -1;
let _lastMaxId = -1;
// Poll interval backs off while nothing changes: a quiet library should
// not cost a request every 5 s forever. Any change snaps it back to the
// fast interval.
const LIBRARY_POLL_FAST_MS = 5000;
const LIBRARY_POLL_MAX_MS = 15000;
let _libraryPollDelay = LIBRARY_POLL_FAST_MS;
let _libraryPollTimer = null;

function scheduleLibraryPoll() {
    if (_libraryPollTimer) clearTimeout(_libraryPollTimer);
    _libraryPollTimer = setTimeout(pollLibraryOnce, _libraryPollDelay);
}

async function pollLibraryOnce() {
    try {
        const r = await fetch('/api/last-import');
        const d = await r.json();
        // The first poll only records the state — it must not trigger a
        // refresh for a library that was already there.
        const known = _lastTs > 0 || _lastTotal >= 0 || _lastMaxId >= 0;
        const changed = known && (
            (d.ts > _lastTs)
            || (typeof d.total === 'number' && d.total !== _lastTotal)
            || (typeof d.max_id === 'number' && d.max_id !== _lastMaxId)
        );
        if (changed) {
            currentPage = 1;
            refreshGallery();
        }
        _lastTs = d.ts;
        if (typeof d.total === 'number') _lastTotal = d.total;
        if (typeof d.max_id === 'number') _lastMaxId = d.max_id;
        // Something changed (or this was the first poll) → keep watching
        // closely; a quiet library backs off up to LIBRARY_POLL_MAX_MS.
        _libraryPollDelay = (changed || !known)
            ? LIBRARY_POLL_FAST_MS
            : Math.min(Math.max(_libraryPollDelay * 2, LIBRARY_POLL_FAST_MS), LIBRARY_POLL_MAX_MS);
    } catch(e) {
        _libraryPollDelay = Math.min(Math.max(_libraryPollDelay * 2, LIBRARY_POLL_FAST_MS), LIBRARY_POLL_MAX_MS);
    }
    scheduleLibraryPoll();
}
scheduleLibraryPoll();

// Folder view
let currentView = 'grid';

// Fetch the folder list at most once per refresh cycle. Concurrent
// callers share the same request instead of firing one each.
//
// The promise is kept around until the *next* refresh asks for a fresh
// copy. Clearing it as soon as the response arrives would let a second
// caller that starts a moment later fire another request — and a refresh
// that follows an upload has to see the picture that was just uploaded,
// not the state from before it.
function fetchFolderPreview(force = false) {
    if (force || !folderPreviewPromise) {
        folderPreviewPromise = fetchJSON('/api/folders-preview')
            .then(data => {
                folderPreviewData = data || [];
                return folderPreviewData;
            })
            .catch(e => {
                // Keep the previous data — the folders still exist, only
                // the counters and covers are unknown for now.
                console.warn('Failed to load the folder list:', e);
                return folderPreviewData;
            });
    }
    return folderPreviewPromise;
}

/**
 * Refresh the two views that are built from the folder list: the folder
 * overview grid and the workspace sidebar.
 *
 * Both read the same payload, so the request is made once and shared.
 */
async function refreshFolderViews() {
    // A refresh asks the server for the current state — the cached copy
    // would still show the picture from before the upload.
    const data = await fetchFolderPreview(true);
    // The sidebar and the overview show the same folders — hand the
    // already-fetched data over instead of asking for it a second time.
    wsProjects = data;
    // The folder list carries the picture count of every folder — keep
    // the count of the open project up to date, so the counter next to
    // the title reflects a picture that was just imported.
    if (currentFilter.folder_id) {
        const cur = data.find(f => f.id === currentFilter.folder_id);
        if (cur && typeof cur.count === 'number') {
            window._lastFolderCount = cur.count;
            updateHeaderCount();
        }
    }
    await loadMasterCovers();
    renderWorkspaceProjects();
    renderWorkspaceStatus();
    // The data is already here — passing it along keeps this to a single
    // request per refresh.
    await renderFolders(data);
}

// Render the folder overview grid from the given payload.
async function renderFolders(data) {
    const grid = document.getElementById('folder-grid');
    if (!grid) return;
    const createCard = `
        <div class="create-folder-card" onclick="newFolder()">
            <div style="width:42px;height:42px;border-radius:14px;border:1px solid var(--border);display:grid;place-items:center;background:var(--surface);font-size:24px;color:var(--text);">+</div>
            <div style="font-weight:650;color:var(--text);">新建文件夹</div>
            <div style="font-size:12px;max-width:220px;">创建一个文件空间来整理图片引用。</div>
        </div>`;
    if (data.length === 0) {
        grid.innerHTML = createCard;
        return;
    }
    grid.innerHTML = createCard + data.map(f => {
        const covers = (f.cover_ids || (f.cover_id ? [f.cover_id] : [])).slice(0, 3);
        // The cover tile is 132px wide, so a 320px thumbnail is already
        // sharp on a 2x screen. It used to point at /api/file/, i.e. the
        // full-size original, which meant downloading a multi-megabyte
        // picture just to paint a small square.
        const coverHtml = covers.length === 0
            ? `<div class="folder-cover"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"><path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/></svg></div>`
            : `<div class="folder-cover" style="background-image:url(/api/thumb/${covers[0]}?w=320);background-color:${escapeAttr(f.cover_color||'transparent')};"></div>`;
        const subText = f.updated_at ? `更新于 ${formatRelativeTime(f.updated_at)}` : f.description;
        return `
        <div class="folder-card" onclick="openFolderImages(${f.id})" title="${escapeAttr(f.description||'')}">
            ${coverHtml}
            <div class="folder-body">
                <div class="folder-name">${escapeHtml(f.name)}</div>
                <div class="folder-desc">${escapeHtml(subText)}</div>
                <span class="folder-count">${f.count} 张图片</span>
            </div>
            <div class="folder-actions">
                <button class="action-btn dim" style="font-size:11px;" onclick="event.stopPropagation();copyFolderRefs(${f.id},'${escapeAttrJs(f.name)}')">复制引用</button>
                <button class="action-btn dim" style="font-size:11px;" onclick="event.stopPropagation();openFolderPanel(${f.id})">管理</button>
            </div>
        </div>`;
    }).join('');
}

// Fetch the folder list and render the overview grid.
//
// The sidebar is NOT refreshed here — it is refreshed together with this
// grid by ``refreshFolderViews()``, which shares the one request between
// the two views.
async function loadFolders(force = false) {
    /* 强制刷新意味着文件夹刚被增删改：预览里缓存的下拉选项也一起失效。 */
    if (force) _peInvalidateFolderOptions();
    const data = await fetchFolderPreview(force);
    await renderFolders(data);
}

function formatRelativeTime(ts) {
    try {
        const date = new Date(ts);
        const diff = Date.now() - date.getTime();
        const m = 60 * 1000, h = 60 * m, d = 24 * h;
        if (diff < m) return '刚刚';
        if (diff < h) return `${Math.floor(diff / m)} 分钟前`;
        if (diff < d) return `${Math.floor(diff / h)} 小时前`;
        if (diff < 7 * d) return `${Math.floor(diff / d)} 天前`;
        return date.toLocaleDateString();
    } catch (e) { return ts; }
}

function setActiveTab(viewName) {
    // back-compat shim — the view toggle was removed, so this no longer
    // switches views. It must NOT touch `currentView`: `openFolderImages()`
    // sets 'folder-images' and a blanket assignment here used to clobber it
    // with 'folders', which hid the batch action bar in select mode.
}

/**
 * The one place that decides which main view is visible.
 *
 * The three views are siblings in the DOM (grid, folder overview, batch
 * canvas), so exactly one of them is shown at a time. They used to be
 * toggled with ``style.display`` in six different functions while other
 * modules (masonry, the progress cards) only looked at the ``hidden``
 * class — so a view hidden with ``display: none`` still looked visible to
 * them. Now the class is the single source of truth and the inline style
 * is left to the stylesheet.
 */
function applyGalleryView(view) {
    GalleryState.view = view;
    currentView = view;
    syncViewSwitch(view);
    // 工作区模式跟着视图走 —— 任何路径（顶部切换、左侧项目卡、
    // 文件夹卡、助手按钮）进出批量画布，助手的自动同步总开关都不会失步。
    if (window.MagpieGalleryContext
        && typeof window.MagpieGalleryContext.setWorkspaceMode === 'function') {
        window.MagpieGalleryContext.setWorkspaceMode(
            view === 'batch' ? 'batch' : 'gallery');
    }
    const grid = document.getElementById('grid');
    const folderGrid = document.getElementById('folder-grid');
    const batch = document.getElementById('batchCanvas');

    const showGrid = view === 'grid' || view === 'folder-images';
    if (grid) {
        grid.classList.toggle('hidden', !showGrid);
        grid.style.display = '';
    }
    if (folderGrid) {
        folderGrid.classList.toggle('hidden', view !== 'folders');
        folderGrid.style.display = '';
    }
    if (batch) {
        batch.classList.toggle('hidden', view !== 'batch');
        batch.style.display = '';
    }
}

function showAllImages() {
    currentFilter.folder_id = null;
    window._lastFolderName = null;
    window._lastFolderCount = null;
    currentPage = 1;
    resetGalleryScroll();
    applyGalleryView('grid');
    hideBatchCanvas();
    setActiveTab('all');
    closeFolderPanel();
    clearSelection();
    renderTopActionBar();
    saveGalleryView();
    // The master library is not a project — the composer falls back to the
    // unfiled library.
    publishGalleryContext(null, '');
    // Back to the library total.
    updateHeaderCount();
    loadImages();
}

function showFiles() {
    currentFilter.folder_id = null;
    window._lastFolderName = null;
    window._lastFolderCount = null;
    currentPage = 1;
    resetGalleryScroll();
    applyGalleryView('folders');
    hideBatchCanvas();
    setActiveTab('files');
    clearSelection();
    renderTopActionBar();
    saveGalleryView();
    // The folder overview is not a project either.
    publishGalleryContext(null, '');
    // No project is open — the counter shows the library total again.
    updateHeaderCount();
    // The overview is a fresh look at the folders — it asks the server
    // instead of reusing the cached copy, so a picture that was imported
    // while another view was open shows up right away.
    loadFolders(true);
}

/**
 * Hide the batch canvas and clear the view switch's active state.
 *
 * The batch canvas is a *sibling* of the grid, not a filter on it — so
 * every path that leaves the batch view has to hide it, or the grid and
 * the canvas end up stacked on top of each other.
 */
function hideBatchCanvas() {
    // The canvas is just one of the three sibling views. applyGalleryView()
    // is the single source of truth; this helper only makes sure a stale
    // inline display from an older call path cannot override the class.
    applyGalleryView(GalleryState.view === 'batch' ? 'grid' : GalleryState.view);
    const canvas = document.getElementById('batchCanvas');
    if (canvas) canvas.style.display = '';
    syncViewSwitch(GalleryState.view);
    // 离开批量画布 —— 底部那条 AI 输入栏重新露出来。
    setComposerHiddenForBatch(false);
}

/**
 * Mark the active view in the view switch.
 */
function syncViewSwitch(view) {
    const host = document.getElementById('viewSwitch');
    if (!host) return;
    // 文件夹概览 / 项目下的图片仍属于「图库」这一侧，
    // 顶部两个按钮里「图库」保持高亮；只有画布时「批量画布」高亮。
    host.querySelectorAll('.view-btn').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.view === 'batch'
            ? view === 'batch' : view !== 'batch');
    });
}

/**
 * 切换图库视图。
 *
 * 'batch' 是批量生图画布 —— 它不是图库，是编排台，所以切过去时
 * 图库的筛选条、统计行全部让位，画布自己管自己的界面。
 *
 * ── 项目上下文在切换中**保持不变** ─────────────────────────────
 *
 * 批量画布跟图库是**平级的两张桌子**，不是图库的一个筛选态。
 * 用户在项目 A 里切进画布，助手和画布都要知道「现在是项目 A」——
 * 生成的图、助手提取的图都得落进 A，而不是散在「所有图片」里。
 *
 * 所以这里**不再清空**项目上下文（以前是 ``publishGalleryContext(null)``）。
 * 反过来，切回来的时候回到进画布前那个项目 —— 见
 * ``batchReturnFolderId``。
 */
function setGalleryView(view) {
    if (view === 'batch') {
        // 记下**进画布时所在的项目** —— 切回去时要回到这里。
        //
        // 只在「从图库切进来」时记一次：已经在画布里再切一次
        // （助手自动跳转、面板按钮），不能把已经记下的那个冲掉。
        if (currentView !== 'batch') {
            batchReturnFolderId = currentFilter.folder_id || null;
            batchReturnFolderName = window._lastFolderName || '';
            // 存下来 —— 刷新页面后用户还在画布里，切回去时得知道
            // 该回哪个项目。
            if (UIState) {
                UIState.write(BATCH_RETURN_FOLDER_KEY, batchReturnFolderId);
            }
            // 从图库切进画布：画布从顶部开始。
            resetGalleryScroll();
        }
        applyGalleryView('batch');
        // 进画布时清掉图库的选择模式与已选图片 —— 隐藏网格上的
        // 「全选 / 删除」绝不能作用在用户看不见的图上。
        clearSelection();
        setOpenSubbar(null);
        currentPage = 1;
        syncViewSwitch('batch');
        // 项目上下文**保持不变** —— 助手和画布都要用它决定图落哪儿。
        publishGalleryContext(currentFilter.folder_id, window._lastFolderName);
        // 「我现在在批量画布里」这件事也得记下来 —— 刷新页面后要回到
        // 这里，而不是莫名其妙掉回图库。
        //
        // ``currentFilter.folder_id`` 存的是**进画布时所在的项目**，
        // 刷新后据此恢复项目上下文。
        saveGalleryView();
        // 切进批量画布 = 进入批量画布模式。自动同步的总开关。
        if (window.MagpieGalleryContext) {
            window.MagpieGalleryContext.setWorkspaceMode('batch');
        }
        // 批量画布模式下**不显示**底部那条 AI 输入栏 —— 画布自己管
        // 输入（提示词由图库助手写），输入栏跟画布抢地方。
        setComposerHiddenForBatch(true);
        if (window.MagpieBatchCanvas) window.MagpieBatchCanvas.open();
        return;
    }

    // 其它视图一律回到普通模式 —— 助手那边立刻停止自动绑定。
    if (window.MagpieGalleryContext) {
        window.MagpieGalleryContext.setWorkspaceMode('gallery');
    }
    // 离开批量画布 —— 底部输入栏重新露出来。
    setComposerHiddenForBatch(false);

    // 回到图库 / 文件视图
    if (view === 'folders') { showFiles(); return; }

    // 从批量画布切回图库 → 回到**进画布时那个项目**。
    //
    // 用户在项目 A 里整理素材，切进画布生成了一批图，切回来却看到
    // 「所有图片」—— 那批图淹没在几百张图里，等于白干。
    //
    // 内存里的那个可能是刷新后丢的（``currentFilter.folder_id``
    // 重置了），所以持久化的那份才是兜底。
    const returnFolder = batchReturnFolderId
        || (UIState ? UIState.read(BATCH_RETURN_FOLDER_KEY, null) : null);
    if (currentView === 'batch' && returnFolder) {
        openFolderImages(returnFolder);
        return;
    }

    showAllImages();
}

const origSetFilter = setFilter;
setFilter = function(key,val) {
    if (key==='folder_id') {
        openFolderImages(val);
        return;
    }
    origSetFilter(key,val);
};

async function openFolderImages(fid) {
    applyGalleryView('folder-images');
    currentFilter.folder_id = fid ? parseInt(fid) : null;
    currentFilter.tag = null;
    currentFilter.rating = null;
    currentPage = 1;
    resetGalleryScroll();
    document.getElementById('search').value = '';
    syncClearSearchBtn();
    hideBatchCanvas();
    // The folder name is already shown in the header title + count pill,
    // so the legacy "文件夹 · xxx" breadcrumb row is not rendered.
    setActiveTab('files');
    saveGalleryView();
    // The name of the project comes from the folder list.
    const folders = await fetchJSON('/api/folder-options');
    const f = folders.find(x => x.id === parseInt(fid));
    window._lastFolderName = f ? f.name : '文件夹';
    // The size of the project.
    //
    // It is taken from the folder preview and NOT from the folder list
    // above: the list only carries the count on servers that know about
    // it, while the preview has the size of every folder since the
    // beginning. The sidebar already holds that list, so the cached
    // copy is used — the server is only asked when the project is not
    // in it.
    window._lastFolderCount = null;
    const preview = (wsProjects && wsProjects.length)
        ? wsProjects
        : await fetchFolderPreview(true);
    const pf = (preview || []).find(x => x.id === parseInt(fid));
    if (pf && typeof pf.count === 'number') {
        window._lastFolderCount = pf.count;
    }
    document.getElementById('crumb-title').textContent = f ? f.name : '文件夹';
    updateHeaderCount();
    // The composer puts everything it takes in into the project that is
    // open — a reference image uploaded through it and the pictures it
    // generates both belong here.
    publishGalleryContext(currentFilter.folder_id, window._lastFolderName);
    loadImages();
}

/**
 * 取一个项目的名字（文件夹列表里才有）。
 *
 * 拿不到就返回空串 —— 项目名只是显示用的，拿不到不该挡住流程。
 */
async function resolveFolderName(fid) {
    if (!fid) return '';
    try {
        const folders = await fetchJSON('/api/folder-options');
        const found = folders.find((x) => x.id === parseInt(fid));
        return found ? found.name : '';
    } catch (err) {
        return '';
    }
}

/**
 * Tell the rest of the page which project the user is looking at.
 *
 * The AI composer reads it to decide where a reference image it uploads
 * and the pictures it generates land. The master library ("所有图片") has
 * no project, so the context is cleared and the pictures go into the
 * unfiled library.
 */
function publishGalleryContext(folderId, folderName) {
    const context = window.MagpieGalleryContext;
    if (!context) return;
    if (folderId === null || folderId === undefined) {
        context.clearFolder();
    } else {
        context.setFolder(folderId, folderName || '');
    }
    // 同步给 Pixso 插件：插件回存画布图层时默认进入主图库当前项目文件夹。
    fetch('/api/pixso-bridge/folder-context', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folderId: folderId === null || folderId === undefined ? null : folderId, folderName: folderName || '' }),
    }).catch(() => {});
}

async function copyFolderRefs(fid, fname) {
    const data = await fetchJSON('/api/images?folder_id='+fid+'&per_page=200');
    const ids = data.images.map(img=>img.id);
    let text = `${fname} (${ids.length}): ` + ids.slice(0,30).map(id=>`[#${id}]`).join(' ');
    if (ids.length > 30) text += ` +${ids.length-30} more`;
    const ok = await copyText(text);
    if (ok) showToast('已复制文件夹引用');
    else showToast('手动复制：', text);
}

async function openFolderPanel(fid) {
    // The overview already holds this list (``refreshFolderViews``
    // fills ``wsProjects`` from ``/api/folders-preview``); only ask the
    // server again when nothing is cached yet.
    const folders = (wsProjects && wsProjects.length)
        ? wsProjects
        : await fetchJSON('/api/folders-preview');
    const folder = folders.find(f => f.id === fid);
    if (!folder) return showToast('未找到文件夹');
    const options = (await fetchJSON('/api/folder-options'))
        .filter(f => f.id !== fid)
        .map(f => `<option value="${f.id === null ? 'null' : f.id}">${escapeText(f.name)}</option>`)
        .join('');
    const panel = document.getElementById('folder-panel');
    panel.innerHTML = `
        <div class="panel-head">
            <div>
                <div class="panel-title">${escapeHtml(folder.name)}</div>
                <div class="panel-subtitle">${folder.count} 张图片 · ${escapeText(folder.description||'')}</div>
            </div>
            <button class="panel-close" onclick="closeFolderPanel()">×</button>
        </div>
        <div class="panel-section">
            <div class="panel-label">重命名</div>
            <input class="panel-input" id="folder-name-input" value="${escapeAttr(folder.name)}">
            <button class="action-btn" onclick="saveFolderName(${folder.id})">保存名称</button>
        </div>
        <div class="panel-section">
            <div class="panel-label">合并</div>
            <div class="panel-help">将文件空间中的所有图片移动到其他目标位置，然后删除此文件空间。图片文件不会被删除。</div>
            <select class="panel-select" id="folder-merge-target">${options}</select>
            <button class="action-btn dim" onclick="showMergeFolderConfirm(${folder.id})">合并到目标位置</button>
            <div id="folder-merge-confirm"></div>
        </div>
        <div class="panel-section danger-box">
            <div class="panel-label">删除</div>
            <select class="panel-select" id="folder-delete-mode" onchange="updateFolderDeleteWarning('${escapeAttrJs(folder.name)}', ${folder.count})">
                <option value="folder">仅删除文件夹</option>
                <option value="records">删除文件夹和图片记录</option>
                <option value="files">删除文件夹、图片记录和磁盘上的文件</option>
            </select>
            <div class="danger-copy" id="folder-delete-warning"></div>
            <input class="panel-input" id="folder-delete-confirm" placeholder="仅在磁盘删除时需要">
            <button class="action-btn danger" onclick="showDeleteFolderConfirm(${folder.id}, '${escapeAttrJs(folder.name)}')">Delete</button>
            <div id="folder-delete-inline-confirm"></div>
        </div>
    `;
    panel.classList.add('open');
    updateFolderDeleteWarning(folder.name, folder.count);
}

function closeFolderPanel() {
    document.getElementById('folder-panel').classList.remove('open');
}

async function saveFolderName(fid) {
    const input = document.getElementById('folder-name-input');
    const name = input.value.trim();
    if (!name) return showToast('文件夹名称不能为空');
    const r = await fetch(`/api/folders/${fid}/rename`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
    if (!r.ok) return showToast((await r.json().catch(()=>({detail:'重命名失败'}))).detail);
    showToast('已重命名文件夹');
    refreshFolderViews(); loadStats();
    openFolderPanel(fid);
}

function showMergeFolderConfirm(fid) {
    const raw = document.getElementById('folder-merge-target').value;
    const label = document.getElementById('folder-merge-target').selectedOptions[0]?.textContent || '目标位置';
    const box = document.getElementById('folder-merge-confirm');
    box.innerHTML = `
        <div class="inline-confirm">
            <div class="inline-confirm-copy">合并到"${escapeHtml(label)}"？这将移动所有图片并删除当前文件空间。文件不会被删除。</div>
            <div class="inline-confirm-actions">
                <button class="panel-mini-btn" onclick="mergeFolderFromPanel(${fid}, '${escapeAttrJs(raw)}')">合并</button>
                <button class="panel-mini-btn" onclick="document.getElementById('folder-merge-confirm').innerHTML=''">取消</button>
            </div>
        </div>
    `;
}

async function mergeFolderFromPanel(fid, rawValue=null) {
    const raw = rawValue ?? document.getElementById('folder-merge-target').value;
    let target = null;
    if (raw !== 'null' && raw !== null && raw !== undefined && raw !== '') {
        target = parseInt(raw, 10);
        // A broken value must not be sent to the server — ``NaN`` would
        // be serialised as ``null`` and the merge would silently land in
        // 「未分类」 instead of the folder the user picked.
        if (!Number.isFinite(target)) {
            showToast('合并目标无效，请重新选择');
            return;
        }
    }
    const r = await fetch(`/api/folders/${fid}/merge`, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({target_id:target})});
    if (!r.ok) return showToast((await r.json().catch(()=>({detail:'合并失败'}))).detail);
    const d = await r.json();
    showToast(`已合并 ${d.moved} 张图片`);
    if (currentFilter.folder_id === fid) clearFolderFilter();
    closeFolderPanel();
    refreshFolderViews(); loadStats(); loadImages();
}

function updateFolderDeleteWarning(name, count) {
    const mode = document.getElementById('folder-delete-mode').value;
    const warning = document.getElementById('folder-delete-warning');
    const confirmInput = document.getElementById('folder-delete-confirm');
    if (mode === 'folder') {
        warning.textContent = `${count} 张图片将保留在图库中并变为未分类。文件不会被删除。`;
        confirmInput.style.display = 'none';
        confirmInput.value = '';
    } else if (mode === 'records') {
        warning.textContent = `${count} 条图片记录将从 Magpie 中移除。文件保留在磁盘上，但图库条目被删除。`;
        confirmInput.style.display = 'none';
        confirmInput.value = '';
    } else {
        warning.textContent = `警告：${count} 条图片记录及其管理的/引用的文件将在可能的情况下从磁盘删除。输入文件夹名称以确认。`;
        confirmInput.style.display = '';
        confirmInput.placeholder = `输入 "${name}" 以确认`;
    }
}

function showDeleteFolderConfirm(fid, name) {
    const mode = document.getElementById('folder-delete-mode').value;
    const deleteImages = mode !== 'folder';
    const deleteFiles = mode === 'files';
    const box = document.getElementById('folder-delete-inline-confirm');
    if (deleteFiles && document.getElementById('folder-delete-confirm').value !== name) {
        box.innerHTML = '<div class="tag-row-message error">输入文件夹名称以确认磁盘删除。</div>';
        return;
    }
    const detail = deleteFiles ? '这将删除图片记录并在可能的情况下从磁盘删除文件。这无法从 Magpie 撤销。' :
        deleteImages ? '这将从 Magpie 中删除图片记录。文件保留在磁盘上。' :
        '这仅删除文件夹。图片变为未分类。';
    box.innerHTML = `
        <div class="inline-confirm danger">
            <div class="inline-confirm-copy">删除"${escapeHtml(name)}"？ ${detail}</div>
            <div class="inline-confirm-actions">
                <button class="panel-mini-btn danger" onclick="deleteFolderFromPanel(${fid})">删除</button>
                <button class="panel-mini-btn" onclick="document.getElementById('folder-delete-inline-confirm').innerHTML=''">取消</button>
            </div>
        </div>
    `;
}

async function deleteFolderFromPanel(fid) {
    const mode = document.getElementById('folder-delete-mode').value;
    const deleteImages = mode !== 'folder';
    const deleteFiles = mode === 'files';
    const params = new URLSearchParams({delete_images:String(deleteImages), delete_files:String(deleteFiles)});
    const r = await fetch(`/api/folders/${fid}?` + params, {method:'DELETE'});
    if (!r.ok) return showToast((await r.json().catch(()=>({detail:'删除失败'}))).detail);
    const d = await r.json();
    showToast(deleteImages ? `已删除文件夹和 ${d.affected} 条图片记录` : `已删除文件夹；${d.affected} 张图片变为未分类`);
    if (currentFilter.folder_id === fid) clearFolderFilter();
    closeFolderPanel();
    refreshFolderViews(); loadStats(); loadImages();
}

function newFolder() {
    const panel = document.getElementById('folder-panel');
    panel.innerHTML = `
        <div class="panel-head">
            <div>
                <div class="panel-title">新建文件空间</div>
                <div class="panel-subtitle">创建一个文件夹来整理图片引用。</div>
            </div>
            <button class="panel-close" onclick="closeFolderPanel()">×</button>
        </div>
        <div class="panel-section">
            <div class="panel-label">名称</div>
            <input class="panel-input" id="new-folder-name" placeholder="文件夹名称"
                   onkeydown="if(event.key==='Enter'){event.preventDefault();createFolderFromPanel();}">
            <div class="panel-help">您可以从图片详情面板或导入时在文件夹内将图片移动到此文件空间。</div>
            <button class="action-btn" id="create-folder-button" onclick="createFolderFromPanel()">创建文件空间</button>
        </div>
    `;
    panel.classList.add('open');
    setTimeout(()=>document.getElementById('new-folder-name')?.focus(), 0);
}

async function createFolderFromPanel() {
    if (creatingFolder) return;
    const input = document.getElementById('new-folder-name');
    const button = document.getElementById('create-folder-button');
    const name = input.value.trim();
    if (!name) { input.focus(); return showToast('文件夹名称不能为空'); }
    creatingFolder = true;
    if (button) { button.disabled = true; button.textContent = '创建中...'; }
    try {
        const r = await fetch('/api/folders', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({name})});
        if (!r.ok) return showToast((await r.json().catch(()=>({detail:'创建失败'}))).detail);
        const folder = await r.json();
        showToast('已创建文件空间');
        refreshFolderViews();
        loadStats();
        openFolderPanel(folder.id);
    } finally {
        creatingFolder = false;
        if (button) { button.disabled = false; button.textContent = '创建文件空间'; }
    }
}

function downloadImage(id, filename) {
    const a = document.createElement('a');
    a.href = '/api/file/' + id + '?download=1';
    a.download = filename;
    a.click();
}

async function showFile(id) {
    const r = await fetch(`/api/images/${id}/show-file`, {method:'POST'});
    if (r.ok) {
        showToast('已打开文件位置');
        return;
    }
    const d = await r.json().catch(()=>({detail:'此处无法显示文件位置'}));
    showToast(d.detail || '此处无法显示文件位置');
}

async function copyColor(color) {
    const ok = await copyText(color);
    showToast(ok ? `已复制 ${color}` : '手动复制：', color);
}

function clearFolderFilter() {
    currentFilter.folder_id = null;
    window._lastFolderName = null;
    window._lastFolderCount = null;
    currentPage = 1;
    showFiles();
}

function showToast(msg, copyText) {
    let t = document.getElementById('toast');
    if (!t) {
        t = document.createElement('div');
        t.id = 'toast'; t.className = 'toast';
        document.body.appendChild(t);
    }
    // The message is **text**, never markup — it may carry a server error
    // message that came straight from an API response, and that message
    // must not be able to inject nodes into the page.
    t.textContent = '';
    const line = document.createElement('div');
    line.textContent = String(msg == null ? '' : msg);
    t.appendChild(line);
    if (copyText) {
        const area = document.createElement('textarea');
        area.setAttribute('readonly', '');
        area.style.marginTop = '6px';
        area.style.width = '100%';
        area.style.minHeight = '60px';
        area.style.background = 'rgba(255,255,255,.12)';
        area.style.border = '1px solid rgba(255,255,255,.16)';
        area.style.borderRadius = '10px';
        area.style.color = '#fff';
        area.style.fontSize = '11px';
        area.style.padding = '6px';
        area.style.resize = 'none';
        area.style.fontFamily = 'monospace';
        area.onclick = function () { this.select(); };
        area.value = String(copyText);
        t.appendChild(area);
        const hint = document.createElement('small');
        hint.textContent = 'Click to select all, then Ctrl+C';
        t.appendChild(hint);
    }
    t.classList.add('show');
    setTimeout(()=>t.classList.remove('show'), 8000);
}

async function copyText(text) {
    try {
        if (navigator.clipboard && window.isSecureContext) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch(e) {}
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.setAttribute('readonly', '');
        ta.style.position = 'fixed';
        ta.style.left = '-9999px';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        document.body.removeChild(ta);
        return ok;
    } catch(e) {
        return false;
    }
}

// ── Select mode ─────────────────────────────────────────────────
let selectMode = false;
let selectedIds = new Set();
let allSelectActive = false;
let selectAllLoading = false;

function toggleSelectMode() {
    selectMode = !selectMode;
    const btn = document.getElementById('select-mode-btn');
    if (btn) {
        btn.classList.toggle('active', selectMode);
        btn.textContent = selectMode ? '退出选择模式' : '进入选择模式';
    }
    const toggleBtn = document.getElementById('subbar-btn-select');
    if (toggleBtn) toggleBtn.classList.toggle('selecting', selectMode);
    // mark/unmark grid cards
    document.querySelectorAll('#grid .card').forEach(c => c.classList.toggle('select-mode', selectMode));
    if (!selectMode) clearSelection();
    renderTopActionBar();
}

function toggleImageSelect(id) {
    if (!selectMode) return;
    allSelectActive = false;
    if (selectedIds.has(id)) selectedIds.delete(id);
    else selectedIds.add(id);
    updateSelectionUI();
    renderTopActionBar();
}

function clearSelection() {
    selectedIds.clear();
    allSelectActive = false;
    updateSelectionUI();
    renderTopActionBar();
}

async function toggleSelectAll() {
    if (!selectMode || selectAllLoading) return;
    if (allSelectActive) { clearSelection(); return; }
    selectAllLoading = true;
    renderTopActionBar();
    try {
        const data = await fetchJSON('/api/image-ids?'+activeFilterParams());
        selectedIds = new Set(data.ids);
        allSelectActive = true;
        updateSelectionUI();
    } catch(e) {
        const code = (e && e.message) || '';
        showToast(code === '404'
            ? '全选失败：服务器版本较旧，请重启 Magpie 后再试'
            : '全选失败：' + code + '，请重试');
    } finally {
        selectAllLoading = false;
        renderTopActionBar();
    }
}

// Owns the select-action chips inside the 选择 subbar.
function renderTopActionBar() {
    const bar = document.getElementById('top-action-bar');
    const btn = document.getElementById('select-all-btn');
    if (!bar || !btn) return;
    const active = selectMode && currentView !== 'folders'
        && currentView !== 'batch';
    bar.classList.toggle('active', active);
    btn.disabled = selectAllLoading || !active;
    btn.classList.toggle('active', allSelectActive);
    btn.textContent = selectAllLoading ? '加载中…' : (allSelectActive ? '取消全选' : '全选');
    btn.title = allSelectActive
        ? `已全选 ${selectedIds.size} 项`
        : (activeFilterParams().toString()
            ? '全选当前筛选结果'
            : '全选所有图片');
    // Batch actions only make sense while a selection exists
    bar.querySelectorAll('.chip[data-batch]').forEach(c => {
        c.disabled = !active || selectedIds.size === 0;
    });
}

function updateSelectionUI() {
    const count = document.getElementById('selected-count');
    if (count) count.textContent = '已选择 ' + selectedIds.size + ' 项';
    document.querySelectorAll('#grid .card').forEach(card => {
        const imgId = parseInt(card.dataset.imgId);
        card.classList.toggle('selected', selectedIds.has(imgId));
    });
    if (selectedIds.size === 0) clearSelectedDeleteConfirm();
    renderTopActionBar();
}

async function copySelectedRefs() {
    if (selectedIds.size === 0) return;
    const ids = [...selectedIds].slice(0, 30);
    const details = await Promise.all(ids.map(id => fetchJSON('/api/images/' + id)));
    const text = details.map(img => `[#${img.id}] ${img.filename}  ${img.tags.length>0?'#'+img.tags.join(' #'):''}  ${starsFor(img.rating)}`).join('\n');
    const ok = await copyText(text.trim());
    if (ok) showToast('已复制引用');
    else showToast('手动复制：', text.trim());
}

/**
 * 把选中的图片全部引用到右侧的图库助手。
 *
 * 单张引用走 ``referenceImageToChat``；这里是批量版本 —— 每一张都
 * 挂到助手的输入框上（助手那边是累加的，所以多张会并排显示），
 * 然后用户补一句问题一起发出去。
 */
async function referenceSelectedToChat() {
    if (selectedIds.size === 0) return;
    const chat = window.MagpieChat;
    if (!chat || typeof chat.reference !== 'function') {
        showToast('图库助手尚未就绪');
        return;
    }
    const ids = [...selectedIds];
    for (const id of ids) {
        await referenceImageToChat(id, { silent: true });
    }
    showToast(`已引用 ${ids.length} 张图到图库助手`);
}

async function copySelectedImages() {
    if (selectedIds.size === 0) return;
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
        const urls = [...selectedIds].map(id => window.location.origin + '/api/file/' + id).join('\n');
        const ok = await copyText(urls);
        showToast(ok ? '图片剪贴板不可用。已改为复制图片 URL。' : '手动复制：', urls);
        return;
    }
    const ids = [...selectedIds].slice(0, 8);
    showToast(`正在准备 ${ids.length} 张图片...`);
    try {
        if (ids.length === 1) {
            const item = await imageClipboardItem('/api/file/' + ids[0]);
            await navigator.clipboard.write([item]);
            showToast('已复制图片');
            return;
        }
        const board = await selectedImagesBoardBlob(ids);
        await navigator.clipboard.write([new ClipboardItem({'image/png': board})]);
        const suffix = selectedIds.size > ids.length ? ` (${ids.length} / ${selectedIds.size})` : '';
        showToast(`已复制图片拼图${suffix}`);
    } catch(e) {
        const urls = ids.map(id => window.location.origin + '/api/file/' + id).join('\n');
        const ok = await copyText(urls);
        showToast(ok ? '图片复制被阻止。已改为复制图片 URL。' : '手动复制：', urls);
    }
}

async function rateSelectedImages() {
    if (selectedIds.size === 0) return;
    const panel = document.getElementById('folder-panel');
    panel.innerHTML = `
        <div class="panel-head">
            <div>
                <div class="panel-title">为所选评分</div>
                <div class="panel-subtitle">${selectedIds.size} 张所选图片</div>
            </div>
            <button class="panel-close" onclick="closeFolderPanel()">×</button>
        </div>
        <div class="panel-section">
            <div class="panel-label">评分</div>
            <select class="panel-select" id="bulk-rating">
                <option value="5">★★★★★</option>
                <option value="4">★★★★</option>
                <option value="3">★★★</option>
                <option value="2">★★</option>
                <option value="1">★</option>
                <option value="0">清除评分</option>
            </select>
            <button class="action-btn" onclick="applySelectedRating()">应用评分</button>
        </div>
    `;
    panel.classList.add('open');
}

async function applySelectedRating() {
    const rating = parseInt(document.getElementById('bulk-rating').value, 10);
    const ids = [...selectedIds];
    for (const id of ids) {
        await fetch(`/api/images/${id}/rate`,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({rating})});
    }
    showToast(`已为 ${ids.length} 张图片评分`);
    closeFolderPanel();
    currentPage = 1;
    loadImages();
}

async function moveSelectedImages() {
    if (selectedIds.size === 0) return;
    const panel = document.getElementById('folder-panel');
    const folders = await fetchJSON('/api/folder-options');
    const folderOptions = folders.map(f => {
        const value = f.id === null ? 'null' : String(f.id);
        const label = f.id === null ? '未分类（移出文件夹）' : escapeHtml(f.name);
        return `<option value="${value}">${label}</option>`;
    }).join('');
    panel.innerHTML = `
        <div class="panel-head">
            <div>
                <div class="panel-title">移动到文件夹</div>
                <div class="panel-subtitle">已选 ${selectedIds.size} 张图片</div>
            </div>
            <button class="panel-close" onclick="closeFolderPanel()">×</button>
        </div>
        <div class="panel-section">
            <div class="panel-label">目标文件夹</div>
            <select class="panel-select" id="bulk-target-folder">${folderOptions}</select>
            <button class="action-btn" onclick="applySelectedMove()">移动到此处</button>
        </div>
        <div class="panel-section">
            <div class="panel-label">或新建文件夹</div>
            <input class="panel-input" id="bulk-new-folder-name"
                   placeholder="新文件夹名称"
                   onkeydown="if(event.key==='Enter'){event.preventDefault();createFolderAndMove();}">
            <button class="action-btn" id="bulk-create-folder-btn" onclick="createFolderAndMove()">创建并移动</button>
        </div>
    `;
    panel.classList.add('open');
}

async function applySelectedMove() {
    const raw = document.getElementById('bulk-target-folder').value;
    if (raw === '' || raw === undefined) return showToast('请先选择目标文件夹');
    const folderId = raw === 'null' ? null : parseInt(raw, 10);
    const ids = [...selectedIds];
    if (!ids.length) return;
    const r = await fetch('/api/images/batch-move', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ ids, folder_id: folderId })
    });
    if (!r.ok) {
        const err = await r.json().catch(() => ({}));
        return showToast('移动失败：' + (err.detail || r.status));
    }
    const data = await r.json();
    const label = folderId === null ? '未分类' : document.querySelector('#bulk-target-folder option:checked')?.textContent || '文件夹';
    showToast(`已将 ${data.moved || ids.length} 张移动到「${label}」`);
    closeFolderPanel();
    clearSelection();
    currentPage = 1;
    // The covers of the source and the target project have changed.
    refreshGallery();
}

async function createFolderAndMove() {
    const input = document.getElementById('bulk-new-folder-name');
    const button = document.getElementById('bulk-create-folder-btn');
    const name = (input?.value || '').trim();
    if (!name) return showToast('请输入文件夹名称');
    if (button) button.disabled = true;
    let folder;
    try {
        const r = await fetch('/api/folders', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({ name })
        });
        if (!r.ok) {
            const err = await r.json().catch(() => ({}));
            throw new Error(err.detail || `HTTP ${r.status}`);
        }
        folder = await r.json();
    } catch (e) {
        if (button) button.disabled = false;
        return showToast('创建文件夹失败：' + e.message);
    }
    const ids = [...selectedIds];
    const mv = await fetch('/api/images/batch-move', {
        method: 'POST',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({ ids, folder_id: folder.id })
    });
    if (button) button.disabled = false;
    if (!mv.ok) {
        const err = await mv.json().catch(() => ({}));
        return showToast('移动失败：' + (err.detail || mv.status));
    }
    const data = await mv.json();
    showToast(`已创建「${folder.name}」并移入 ${data.moved || ids.length} 张`);
    closeFolderPanel();
    clearSelection();
    currentPage = 1;
    // A new project was created and images were moved into it — the
    // project list and its covers have to be fetched again.
    refreshGallery();
}

function clearSelectedDeleteConfirm() {
    document.getElementById('selected-delete-confirm')?.remove();
}

function showSelectedDeleteConfirm() {
    if (selectedIds.size === 0) return;
    clearSelectedDeleteConfirm();
    const label = `${selectedIds.size} 张所选图片`;
    const bar = document.getElementById('top-action-bar');
    let box = document.getElementById('selected-delete-confirm');
    if (box) { box.remove(); box = null; }
    box = document.createElement('div');
    box.id = 'selected-delete-confirm';
    box.className = 'selected-delete-confirm';
    box.innerHTML = `
        <span>删除 ${label}？</span>
        <label class="inline-check"><input type="checkbox" id="selected-delete-files"> 同时删除磁盘上的文件</label>
        <button class="panel-mini-btn danger" onclick="deleteSelectedImages()">删除</button>
        <button class="panel-mini-btn" onclick="clearSelectedDeleteConfirm()">取消</button>
    `;
    bar.appendChild(box);
}

async function deleteSelectedImages() {
    if (selectedIds.size === 0) return;
    const deleteFiles = !!document.getElementById('selected-delete-files')?.checked;
    const ids = [...selectedIds];
    const r = await fetch('/api/images/batch-delete', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({ids, delete_files:deleteFiles})});
    if (!r.ok) return showToast('删除失败');
    const d = await r.json();
    selectedIds.clear();
    updateSelectionUI();
    currentPage = 1;
    refreshGallery();
    showToast(`已删除 ${d.deleted} 张图片`);
}

async function selectedImagesBoardBlob(ids) {
    const images = await Promise.all(ids.map(id => loadImageElement('/api/file/' + id)));
    const columns = ids.length <= 2 ? ids.length : ids.length <= 4 ? 2 : 3;
    const rows = Math.ceil(ids.length / columns);
    const tile = 360;
    const gap = 16;
    const pad = 18;
    const canvas = document.createElement('canvas');
    canvas.width = columns * tile + (columns - 1) * gap + pad * 2;
    canvas.height = rows * tile + (rows - 1) * gap + pad * 2;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#fcfcfc';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    images.forEach((image, i) => {
        const col = i % columns;
        const row = Math.floor(i / columns);
        const x = pad + col * (tile + gap);
        const y = pad + row * (tile + gap);
        drawContainedImage(ctx, image, x, y, tile, tile);
        drawRefBadge(ctx, `[#${ids[i]}]`, x + 12, y + tile - 42);
    });
    return new Promise((resolve, reject) => canvas.toBlob(blob => blob ? resolve(blob) : reject(new Error('No board blob')), 'image/png'));
}

function loadImageElement(src) {
    return new Promise((resolve, reject) => {
        const image = new Image();
        image.onload = () => resolve(image);
        image.onerror = reject;
        image.src = src;
    });
}

function drawContainedImage(ctx, image, x, y, w, h) {
    const scale = Math.min(w / image.naturalWidth, h / image.naturalHeight);
    const dw = image.naturalWidth * scale;
    const dh = image.naturalHeight * scale;
    const dx = x + (w - dw) / 2;
    const dy = y + (h - dh) / 2;
    ctx.save();
    roundedRect(ctx, x, y, w, h, 22);
    ctx.clip();
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(x, y, w, h);
    ctx.drawImage(image, dx, dy, dw, dh);
    ctx.restore();
}

function drawRefBadge(ctx, label, x, y) {
    ctx.save();
    ctx.font = '600 18px Inter, system-ui, sans-serif';
    const metrics = ctx.measureText(label);
    const width = Math.ceil(metrics.width) + 24;
    const height = 30;
    roundedRect(ctx, x, y, width, height, 15);
    ctx.fillStyle = 'rgba(31,31,29,.82)';
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, x + 12, y + height / 2 + 1);
    ctx.restore();
}

function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, ch => ({
        '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'
    }[ch]));
}

function escapeAttr(text) {
    return escapeHtml(text).replace(/`/g, '&#96;');
}

function escapeJs(text) {
    return String(text).replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/\n/g, '\\n').replace(/\r/g, '');
}

/* A string that goes into a single-quoted JS literal **inside** an
   HTML attribute — ``onclick="untagImage(1,'…')"``.

   The order matters, and both steps are needed:

   1. The JavaScript escaping runs **first**: a quote becomes ``\\'`` and
      a backslash becomes ``\\\\``.
   2. The HTML escaping runs **second**, and it leaves ``'`` alone —
      the attribute is double-quoted, so a quote is harmless there, and
      turning it into ``&#39;`` would be decoded back to a quote by the
      HTML parser and break the JS literal right after the fact.

   Escaping the HTML first (``escapeHtml``) does not work: it turns
   ``'`` into ``&#39;``, the HTML parser decodes that back to ``'``,
   and the JavaScript literal ends up broken — or worse, terminated
   early. */
function escapeAttrJs(text) {
    return escapeJs(String(text))
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/* A tag / note / filename that is written into the markup as text.

   The tags and the notes are user data, and they used to go into the
   markup raw — a tag of ``<img src=x onerror=…>`` was executed by the
   gallery. Everything that ends up as *text* in the markup has to go
   through here. */
/* The stars of a rating.

   ``'★'.repeat(n)`` throws a RangeError when ``n`` is negative or not
   an integer — a rating that came back out of the localStorage filter
   (which accepts any finite number) or out of an older database row
   would break the whole panel. The rating is clamped here instead. */
function starsFor(rating) {
    const n = Math.max(0, Math.min(5, Math.round(Number(rating) || 0)));
    return '★'.repeat(n);
}

function escapeText(text) {
    return escapeHtml(text);
}

function roundedRect(ctx, x, y, w, h, r) {
    const radius = Math.min(r, w / 2, h / 2);
    ctx.beginPath();
    ctx.moveTo(x + radius, y);
    ctx.arcTo(x + w, y, x + w, y + h, radius);
    ctx.arcTo(x + w, y + h, x, y + h, radius);
    ctx.arcTo(x, y + h, x, y, radius);
    ctx.arcTo(x, y, x + w, y, radius);
    ctx.closePath();
}

// ═══════════════════════════════════════════════════════════════
// WORKSPACE SIDEBAR
// ═══════════════════════════════════════════════════════════════

// The sidebar is refreshed by ``refreshFolderViews()``, which fetches the
// folder list and the master covers once and hands them to both the
// sidebar and the folder overview.

// Cover thumbnails for the "所有图片" master library card
async function loadMasterCovers() {
    try {
        const data = await fetchJSON('/api/images?per_page=3&sort=newest');
        wsMasterCovers = (data.images || []).map(i => i.id);
    } catch (e) {
        // Same as above — the old covers stay in place.
        console.warn('Failed to load the master library covers:', e);
    }
}

function renderWorkspaceStatus() {
    const el = document.getElementById('wsStatusCount');
    if (!el) return;
    const total = wsProjects.reduce((sum, p) => sum + (p.count || 0), 0);
    el.textContent = `${wsProjects.length} 项目 · ${total} 张`;
}

function renderWorkspaceProjects() {
    const list = document.getElementById('wsProjectList');
    if (!list) return;
    const input = document.getElementById('wsProjectSearch');
    const query = (input?.value || '').trim().toLowerCase();

  // The sidebar shows one of the two lists: the projects that are still in
  // progress, or the ones that were archived. The counts on the switcher
  // are global — they do not change with the search box.
  const activeProjects = wsProjects.filter(p => !p.archived);
  const archivedProjects = wsProjects.filter(p => p.archived);

  const isArchivedView = wsProjectFilter === 'archived';
  const projects = (isArchivedView ? archivedProjects : activeProjects)
      .filter(p => p.name.toLowerCase().includes(query));
  const activeId = currentFilter.folder_id;

  // The master library ("所有图片") always lives at the top of the project list
  const masterActive = !activeId && currentView !== 'folders';
  const masterTotal = (window._lastStats && window._lastStats.total) || 0;
  // Fall back to the project covers when the master covers could not be
  // loaded. The old fallback took a single project's single cover, which
  // collapsed all three thumbnails onto the same picture.
  const projectCovers = [];
  wsProjects.forEach(p => {
    const ids = (p.cover_ids && p.cover_ids.length ? p.cover_ids : (p.cover_id ? [p.cover_id] : []));
    ids.forEach(id => { if (!projectCovers.includes(id)) projectCovers.push(id); });
  });
  const masterCover = (wsMasterCovers && wsMasterCovers.length)
    ? wsMasterCovers
    : projectCovers.slice(0, 3);

  let masterCoverHtml;
  if (masterCover.length) {
      const front = masterCover[0];
      const back1 = masterCover[1] || front;
      const back2 = masterCover[2] || back1;
      masterCoverHtml = `
            <div class="ws-bento-cover">
                <img class="bento-large" src="/api/thumb/${front}?w=520" alt="" loading="lazy">
                <div class="bento-stack">
                    <img src="/api/thumb/${back1}?w=200" alt="" loading="lazy">
                    <img src="/api/thumb/${back2}?w=200" alt="" loading="lazy">
                </div>
                <div class="ws-bento-vignette"></div>
                <span class="ws-bento-count">ALL · ${masterTotal} 张</span>
            </div>`;
  } else {
      masterCoverHtml = `<div class="ws-bento-cover"><div class="ws-bento-empty" style="grid-column:1 / -1;">空图库</div></div>`;
  }

  const masterCard = `
    <div class="ws-project-card ws-master-card group${masterActive ? ' active' : ''}" data-fid="all" onclick="openWorkspaceMaster()">
        ${masterCoverHtml}
        <div class="ws-project-foot">
            <div class="ws-project-lead">
                <div class="ws-project-icon">
                    <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M4 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2V6zM14 6a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2V6zM4 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2H6a2 2 0 01-2-2v-2zM14 16a2 2 0 012-2h2a2 2 0 012 2v2a2 2 0 01-2 2h-2a2 2 0 01-2-2v-2z"/>
                    </svg>
                </div>
                <div class="ws-project-info">
                    <div class="ws-project-name"><span class="ws-project-name-text">所有图片</span></div>
                    <div class="ws-project-meta">全局视觉资产主库 · 实时同步</div>
                </div>
            </div>
            ${masterActive ? `<span class="ws-project-status"><span class="dot"></span><span>当前</span></span>` : ''}
        </div>
    </div>`;

  // The master library ("所有图片") always stays at the top of the project
  // list — switching to the archived list only swaps the projects below it,
  // the master card and the "主图库" heading stay where they are.
  const masterHeading = `
      <div class="ws-project-group-title"><span>主图库</span><span class="font-mono">MASTER</span></div>
      ${masterCard}`;

  // The archived list is a separate list — the same heading row carries the
  // switcher, and the archived projects are rendered in their own style.
  if (isArchivedView) {
    // The density switcher only makes sense for the archived list, so it is
    // rendered together with it.
    const densityToolbar = `
        <div class="ws-archived-toolbar">
            <span class="ws-archived-hint">归档项目不占日常列表，素材仍保留</span>
            <div class="ws-density" title="切换归档卡片显示密度">
                <button class="ws-density-btn${wsArchivedDensity === 'compact' ? ' active' : ''}" data-density="compact" onclick="setArchivedCardDensity('compact')">紧凑</button>
                <button class="ws-density-btn${wsArchivedDensity === 'card' ? ' active' : ''}" data-density="card" onclick="setArchivedCardDensity('card')">大图</button>
            </div>
        </div>`;

    if (projects.length === 0) {
      list.innerHTML = `
        ${masterHeading}
        ${renderProjectFilterTabs(activeProjects.length, archivedProjects.length)}
        ${densityToolbar}
        <div class="ws-empty">${query ? '未找到匹配的归档项目' : '还没有归档的项目'}</div>`;
      return;
    }
    list.innerHTML = `
        ${masterHeading}
        ${renderProjectFilterTabs(activeProjects.length, archivedProjects.length)}
        ${densityToolbar}
        ` + projects.map(p => wsArchivedDensity === 'card'
            ? renderArchivedCardCard(p, activeId)
            : renderArchivedCompactCard(p, activeId)).join('');
    return;
  }

  if (projects.length === 0) {
    list.innerHTML = `
        ${masterHeading}
        ${renderProjectFilterTabs(activeProjects.length, archivedProjects.length)}
        <div class="ws-empty">${query ? '未找到匹配的项目' : '还没有项目，点击上方按钮创建'}</div>`;
    return;
  }

  list.innerHTML = `
      ${masterHeading}
      ${renderProjectFilterTabs(activeProjects.length, archivedProjects.length)}
      ` + projects.map(p => {
        const isActive = String(activeId) === String(p.id);
        const coverIds = (p.cover_ids && p.cover_ids.length ? p.cover_ids : (p.cover_id ? [p.cover_id] : [])).slice(0, 3);
        const front = coverIds[0];
        const stack = coverIds.slice(1, 3);

        let coverHtml;
        if (front) {
            const back1 = stack[0] || front;
            const back2 = stack[1] || stack[0] || front;
            coverHtml = `
                <div class="ws-bento-cover">
                    <img class="bento-large" src="/api/thumb/${front}?w=520" alt="" loading="lazy">
                    <div class="bento-stack">
                        <img src="/api/thumb/${back1}?w=200" alt="" loading="lazy">
                        <img src="/api/thumb/${back2}?w=200" alt="" loading="lazy">
                    </div>
                    <div class="ws-bento-vignette"></div>
                    <span class="ws-bento-count">${p.count || 0} 张</span>
                </div>`;
        } else {
            coverHtml = `
                <div class="ws-bento-cover">
                    <div class="ws-bento-empty" style="grid-column:1 / -1;">空文件夹</div>
                </div>`;
        }

        const sub = p.updated_at
            ? `更新于 ${formatRelativeTime(p.updated_at)}`
            : (p.count > 0 ? `${p.count} 张图片${p.top_tags && p.top_tags.length ? ' · #' + p.top_tags.slice(0, 2).join(' #') : ''}` : '空项目 · 0 张图片');

        return `
        <div class="ws-project-card group${isActive ? ' active' : ''}" data-fid="${p.id}" onclick="openWorkspaceProject(${p.id})">
            ${coverHtml}
            <div class="ws-project-foot">
                <div class="ws-project-lead">
                    <div class="ws-project-icon">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/>
                        </svg>
                    </div>
                    <div class="ws-project-info">
                        <div class="ws-project-name"><span class="ws-project-name-text">${escapeHtml(p.name)}</span></div>
                        <div class="ws-project-meta">${escapeHtml(sub)}</div>
                    </div>
                </div>
                ${isActive ? `<span class="ws-project-status ws-hide-on-hover"><span class="dot"></span><span>当前</span></span>` : ''}
                <div class="ws-project-actions">
                    <button class="ws-project-action" title="归档项目" onclick="event.stopPropagation();archiveWorkspaceProject(${p.id})">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4"/>
                        </svg>
                    </button>
                    <button class="ws-project-action" title="重命名" onclick="event.stopPropagation();renameWorkspaceProject(${p.id})">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"/>
                        </svg>
                    </button>
                    <button class="ws-project-action danger" title="移除项目" onclick="event.stopPropagation();deleteWorkspaceProject(${p.id})">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"/>
                        </svg>
                    </button>
                </div>
            </div>
        </div>`;
    }).join('');
}

// ── 项目归档：视图与操作 ────────────────────────────────────────

/**
 * 紧凑的归档卡片 —— 一行，显示缩略图、名称和张数。
 */
function renderArchivedCompactCard(p, activeId) {
    const isActive = String(activeId) === String(p.id);
    const cover = (p.cover_ids && p.cover_ids.length ? p.cover_ids : (p.cover_id ? [p.cover_id] : []))[0];
    const thumb = cover
        // The thumbnail endpoint rejects a width below 160, so the smallest
        // allowed size is requested here — CSS scales it down to the 32px
        // slot. Asking for 120 would answer with a 422 and leave the box
        // empty.
        //
        // ``onerror`` covers the other failure mode: a picture that was
        // deleted from disk leaves a broken thumbnail. The placeholder icon
        // takes its place instead of an empty box.
        ? `<div class="ws-archived-thumb"><img src="/api/thumb/${cover}?w=160" alt="" loading="lazy"
                 onerror="this.style.display='none';this.parentElement.classList.add('ws-archived-thumb--empty')"></div>`
        : `<div class="ws-archived-thumb ws-archived-thumb--empty"></div>`;
    return `
        <div class="ws-archived-card${isActive ? ' active' : ''}" data-fid="${p.id}" onclick="openWorkspaceProject(${p.id})">
            <div class="ws-archived-lead">
                ${thumb}
                <div class="ws-archived-info">
                    <div class="ws-archived-name">${escapeHtml(p.name)}</div>
                    <div class="ws-archived-meta">${p.count || 0} 张 · 归档于 ${escapeHtml(formatArchivedAt(p.archived_at))}</div>
                </div>
            </div>
            <div class="ws-archived-actions">
                <button class="ws-restore-btn" title="恢复项目" onclick="event.stopPropagation();restoreWorkspaceProject(${p.id})">
                    <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"/>
                    </svg>
                    <span>恢复</span>
                </button>
            </div>
        </div>`;
}

/**
 * 大图的归档卡片 —— 沿用项目卡片的 Bento 封面。
 */
function renderArchivedCardCard(p, activeId) {
    const isActive = String(activeId) === String(p.id);
    const coverIds = (p.cover_ids && p.cover_ids.length ? p.cover_ids : (p.cover_id ? [p.cover_id] : [])).slice(0, 3);
    const front = coverIds[0];
    const stack = coverIds.slice(1, 3);

    let coverHtml;
    if (front) {
        const back1 = stack[0] || front;
        const back2 = stack[1] || stack[0] || front;
        coverHtml = `
            <div class="ws-bento-cover">
                <img class="bento-large" src="/api/thumb/${front}?w=520" alt="" loading="lazy">
                <div class="bento-stack">
                    <img src="/api/thumb/${back1}?w=200" alt="" loading="lazy">
                    <img src="/api/thumb/${back2}?w=200" alt="" loading="lazy">
                </div>
                <div class="ws-bento-vignette"></div>
                <span class="ws-bento-count">${p.count || 0} 张</span>
            </div>`;
    } else {
        coverHtml = `<div class="ws-bento-cover"><div class="ws-bento-empty" style="grid-column:1 / -1;">空文件夹</div></div>`;
    }

    return `
        <div class="ws-project-card group${isActive ? ' active' : ''}" data-fid="${p.id}" onclick="openWorkspaceProject(${p.id})">
            ${coverHtml}
            <div class="ws-project-foot">
                <div class="ws-project-lead">
                    <div class="ws-project-icon">
                        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 7v10a2 2 0 002 2h14a2 2 0 002-2V9a2 2 0 00-2-2h-6l-2-2H5a2 2 0 00-2 2z"/>
                        </svg>
                    </div>
                    <div class="ws-project-info">
                        <div class="ws-project-name"><span class="ws-project-name-text">${escapeHtml(p.name)}</span></div>
                        <div class="ws-project-meta">归档于 ${escapeHtml(formatArchivedAt(p.archived_at))}</div>
                    </div>
                </div>
                <div class="ws-project-actions">
                    <button class="ws-project-action" title="恢复项目" onclick="event.stopPropagation();restoreWorkspaceProject(${p.id})">
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
                            <path d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"/>
                        </svg>
                    </button>
                </div>
            </div>
        </div>`;
}

/**
 * 归档时间 —— 显示成「今天 / 3 天前 / 具体日期」。
 */
function formatArchivedAt(stamp) {
    if (!stamp) return '未知时间';
    try {
        const date = new Date(String(stamp).replace(' ', 'T'));
        if (isNaN(date.getTime())) return String(stamp);
        const diff = Date.now() - date.getTime();
        const m = 60 * 1000, h = 60 * m, d = 24 * h;
        if (diff < m) return '刚刚';
        if (diff < h) return `${Math.floor(diff / m)} 分钟前`;
        if (diff < d) return `${Math.floor(diff / h)} 小时前`;
        if (diff < 30 * d) return `${Math.floor(diff / d)} 天前`;
        return date.toLocaleDateString();
    } catch (e) {
        return String(stamp);
    }
}

/**
 * 「项目文件夹」那一行 —— 左边是标题，右边是「进行中 / 已归档」切换器。
 *
 * 切换器就放在这一行里，所以它和主图库那一行是同一层级的东西，
 * 不需要额外占一行。
 */
function renderProjectFilterTabs(activeCount, archivedCount) {
    const isArchived = wsProjectFilter === 'archived';
    return `
        <div class="ws-project-group-title ws-project-group-title--filter">
            <span>项目文件夹</span>
            <div class="ws-segmented" id="wsProjectFilterTabs">
                <button class="ws-segmented-btn${isArchived ? '' : ' active'}" data-filter="active"
                        onclick="switchWorkspaceProjectFilter('active')">
                    <span>进行中</span>
                    <span class="ws-segmented-count">${activeCount}</span>
                </button>
                <button class="ws-segmented-btn${isArchived ? ' active' : ''}" data-filter="archived"
                        onclick="switchWorkspaceProjectFilter('archived')">
                    <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                        <path d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4"/>
                    </svg>
                    <span>已归档</span>
                    <span class="ws-segmented-count">${archivedCount}</span>
                </button>
            </div>
        </div>`;
}

/**
 * 切换「进行中 / 已归档」。
 */
function switchWorkspaceProjectFilter(filter) {
    if (filter !== 'active' && filter !== 'archived') return;
    wsProjectFilter = filter;
    renderWorkspaceProjects();
}

/**
 * 切换归档卡片的显示密度。
 */
function setArchivedCardDensity(density) {
    if (density !== 'compact' && density !== 'card') return;
    wsArchivedDensity = density;
    document.querySelectorAll('.ws-density-btn').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.density === density);
    });
    renderWorkspaceProjects();
}

/**
 * 归档一个项目。
 */
async function archiveWorkspaceProject(fid) {
    const id = Number(fid);
    const project = wsProjects.find(p => Number(p.id) === id);
    if (!project) return;
    const ok = await postJson(`/api/folders/${id}/archive`, {archived: true});
    if (!ok) return;
    await refreshFolderViews();
    showUndoToast(`已归档「${project.name}」`, async () => {
        await postJson(`/api/folders/${id}/archive`, {archived: false});
        await refreshFolderViews();
    });
}

/**
 * 恢复一个归档项目。
 */
async function restoreWorkspaceProject(fid) {
    const id = Number(fid);
    const project = wsProjects.find(p => Number(p.id) === id);
    if (!project) return;
    const ok = await postJson(`/api/folders/${id}/archive`, {archived: false});
    if (!ok) return;
    await refreshFolderViews();
    showUndoToast(`已恢复「${project.name}」`, async () => {
        await postJson(`/api/folders/${id}/archive`, {archived: true});
        await refreshFolderViews();
    });
}

/**
 * POST JSON，失败时给出提示并返回 false。
 */
async function postJson(url, body) {
    try {
        const r = await fetch(url, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(body)
        });
        if (!r.ok) {
            const detail = await r.json().catch(() => ({}));
            showToast(detail.detail || '操作失败');
            return false;
        }
        return true;
    } catch (e) {
        showToast('操作失败');
        return false;
    }
}

/**
 * 带「撤销」的提示条。
 *
 * 归档是一个容易点错的操作，所以给一次反悔的机会 —— 撤销按钮把项目
 * 恢复到操作之前的状态。
 */
function showUndoToast(msg, onUndo) {
    let t = document.getElementById('undo-toast');
    if (!t) {
        t = document.createElement('div');
        t.id = 'undo-toast';
        t.className = 'undo-toast';
        document.body.appendChild(t);
    }
    t.innerHTML = `<span class="undo-toast-text"></span><button class="undo-toast-btn">撤销</button>`;
    t.querySelector('.undo-toast-text').textContent = msg;
    let timer = null;
    const close = () => {
        t.classList.remove('show');
        if (timer) clearTimeout(timer);
    };
    t.querySelector('.undo-toast-btn').onclick = async () => {
        close();
        if (onUndo) await onUndo();
    };
    t.classList.add('show');
    if (timer) clearTimeout(timer);
    timer = setTimeout(close, 6000);
}

function switchWorkspaceTab(tab) {
    wsActiveTab = tab;
    document.querySelectorAll('.ws-tab').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.tab === tab);
    });
    document.querySelectorAll('.ws-panel').forEach(panel => {
        panel.classList.toggle('hidden', panel.dataset.panel !== tab);
    });
    // Remember the tab, so a reload brings the user back to the panel
    // they were working in (OpenTu ProjectDrawer.tsx:134-141).
    saveWorkspaceTab(tab);
    // Refresh the AI task queue when its tab becomes visible. The event
    // stream keeps the list current, so a full reload is only needed when
    // the stream is down (or when the archive view is opened).
    if (tab === 'queue' && window.MagpieTaskQueue) {
        window.MagpieTaskQueue.onTabVisible();
    }
    // The 诊断 tab aggregates the last few days of tasks, so it is
    // fetched when the tab is opened — not every time the sidebar is
    // switched to another tab. The panel keeps its own state, so a
    // second visit reuses what it already has.
    if (tab === 'diagnostics' && window.MagpieTaskDiagnostics) {
        window.MagpieTaskDiagnostics.load();
    }
    if (tab === 'styles' && window.MagpieStyleLibrary) {
        window.MagpieStyleLibrary.renderPanel();
    }
}

/**
 * Write the active workspace tab to the storage.
 */
function saveWorkspaceTab(tab) {
    if (!UIState || WS_TABS.indexOf(tab) < 0) return;
    UIState.write(WS_TAB_KEY, tab);
}

/**
 * The tab the workspace sidebar was left on.
 *
 * A tab that no longer exists (an older build, a renamed panel) falls
 * back to the project list.
 */
function readWorkspaceTab() {
    if (!UIState) return 'projects';
    const stored = UIState.read(WS_TAB_KEY, 'projects');
    if (stored === 'roles') return 'styles';
    return WS_TABS.indexOf(stored) >= 0 ? stored : 'projects';
}

/**
 * Bring the workspace sidebar back to the tab it was on.
 *
 * The markup starts on the project tab, so the panels and the tab
 * buttons have to be switched over when the stored tab is another one.
 */
function restoreWorkspaceTab() {
    let tab = readWorkspaceTab();
    // 老存值 roles（已改名的占位页签）映射到 styles，不丢用户页签状态
    if (tab === 'roles') tab = 'styles';
    if (tab === 'projects') return;
    switchWorkspaceTab(tab);
}

// ── The gallery view ───────────────────────────────────────────

/**
 * Remember the gallery view — which project is open, what the user
 * searched for and which filters are on.
 *
 * A reload used to drop all of it and land on "所有图片", which lost
 * the project the user was working in.
 */
function saveGalleryView(options) {
    if (!UIState) return;
    // 在批量视图里刷新页面，只是恢复画布 —— 不要用空白筛选条件
    // 把用户之前在图库里存的筛选 / 排序永久覆盖掉。
    if (currentView === 'batch' && !(options && options.force)) return;
    const search = document.getElementById('search');
    UIState.write(GALLERY_VIEW_KEY, {
        view: currentView,
        folderId: currentFilter.folder_id,
        tag: currentFilter.tag,
        rating: currentFilter.rating,
        format: currentFilter.format,
        color: currentFilter.color,
        sort: currentFilter.sort,
        search: search ? search.value.trim() : '',
    });
}

/**
 * The stored gallery view.
 *
 * The stored value comes from an older build, so every field is
 * checked before it is used — an unknown view falls back to the grid.
 */
function readGalleryView() {
    const fallback = {
        view: 'grid',
        folderId: null,
        tag: null,
        rating: null,
        format: null,
        color: null,
        sort: 'newest',
        search: '',
    };
    if (!UIState) return fallback;
    const stored = UIState.readObject(GALLERY_VIEW_KEY, {
        view: 'string',
        folderId: UIState.optionalNumber,
        tag: UIState.optionalString,
        rating: UIState.optionalNumber,
        format: UIState.optionalString,
        color: UIState.optionalString,
        sort: 'string',
        search: 'string',
    }, fallback);
    if (GALLERY_VIEWS.indexOf(stored.view) < 0) stored.view = 'grid';
    return stored;
}

/**
 * Bring the gallery back to the view the user was looking at.
 */
function restoreGalleryView() {
    const stored = readGalleryView();

    if (stored.view === 'folders') {
        showFiles();
        return;
    }

    // The batch canvas is restored like any other view — the canvas
    // remembers its own id in the UI state, so the user comes back to
    // the canvas they were working on.
    //
    // 「进画布时所在的项目」也要恢复 —— 刷新后 ``currentFilter``
    // 已经清空了，切回图库时得知道回哪个项目。
    if (stored.view === 'batch') {
        // 两个来源都留着：``batch.returnFolderId`` 是专门记这个的，
        // ``stored.folderId`` 是图库视图里存的项目 —— 两者本该一样，
        // 哪个在用哪个。
        const remembered = UIState
            ? UIState.read(BATCH_RETURN_FOLDER_KEY, null)
            : null;
        batchReturnFolderId = (remembered !== null && remembered !== undefined)
            ? remembered
            : stored.folderId;
        // 项目 id 要**先**填进 ``currentFilter`` —— 下面
        // ``setGalleryView('batch')`` 会用它发布项目上下文，也会把它
        // 存进视图状态（下次刷新还得靠它）。
        if (batchReturnFolderId) {
            currentFilter.folder_id = parseInt(batchReturnFolderId);
        }
        // 项目名要现取（文件夹列表里才有）—— 不然先以空名字发布一次
        // 上下文，助手的「当前项目」会闪成默认值、还多发一轮请求。
        if (batchReturnFolderId) {
            const known = (wsProjects || []).find(
                (x) => String(x.id) === String(batchReturnFolderId));
            if (known && known.name) {
                batchReturnFolderName = known.name;
                window._lastFolderName = known.name;
            }
        }
    // ``currentView/GalleryState.view`` is set to batch first —
    // ``setGalleryView`` checks it to decide whether this is the first
    // entry into the canvas, so the remembered project is not clobbered.
    applyGalleryView('batch');
    setGalleryView('batch');
        // 项目名要现取（文件夹列表里才有）—— 助手面板上的「当前项目」
        // 标签显示的就是它。
        if (batchReturnFolderId) {
            resolveFolderName(batchReturnFolderId).then(async (name) => {
                batchReturnFolderName = name || '';
                window._lastFolderName = batchReturnFolderName;
                publishGalleryContext(batchReturnFolderId, batchReturnFolderName);
                // 项目数量也跟着恢复 —— 标题旁边的计数别停在 0。
                const preview = (wsProjects && wsProjects.length)
                    ? wsProjects
                    : await fetchFolderPreview(true);
                const pf = (preview || []).find(
                    (x) => x.id === parseInt(batchReturnFolderId));
                if (pf && typeof pf.count === 'number') {
                    window._lastFolderCount = pf.count;
                    updateHeaderCount();
                }
                // 侧边栏的项目卡要高亮 —— 当前项目得看得出来。
                renderWorkspaceProjects();
            });
        }
        return;
    }

    if (stored.view === 'folder-images' && stored.folderId !== null) {
        // The folder name is fetched from the API, so the view is
        // restored asynchronously — the images load with it.
        // ``openFolderImages()`` clears the search box on its own, so the
        // query is put back once the folder has been opened.
        openFolderImages(stored.folderId).then(() => {
            const search = document.getElementById('search');
            if (search && stored.search) {
                search.value = stored.search;
                syncClearSearchBtn();
                loadImages();
            }
        });
        return;
    }

    currentFilter.sort = stored.sort || 'newest';

    // The search box lives in the markup, so it is restored here.
    const search = document.getElementById('search');
    if (search && stored.search) {
        search.value = stored.search;
    }
    syncClearSearchBtn();

    applyGalleryView('grid');
    syncFilterUI();
    renderTagBar();
    renderFormatFilter();
    renderColorFilter();
    renderTopActionBar();
    // The plain grid is the master library — no project is open.
    publishGalleryContext(null, '');
    window._lastFolderCount = null;
    updateHeaderCount();
    loadImages();
}

function applyWorkspaceCollapsed(collapsed) {
    const sidebar = document.getElementById('wsSidebar');
    const expandBtn = document.getElementById('wsExpandBtn');
    GalleryState.workspaceCollapsed = !!collapsed;
    wsCollapsed = !!collapsed;
    if (sidebar) sidebar.classList.toggle('hidden', wsCollapsed);
    if (expandBtn) expandBtn.classList.toggle('hidden', !wsCollapsed);
    document.body.classList.toggle('ws-collapsed', wsCollapsed);
    if (UIState) UIState.write(WS_COLLAPSED_KEY, wsCollapsed);
}

function toggleWorkspaceSidebar() {
    applyWorkspaceCollapsed(!wsCollapsed);
}

function initWorkspaceSidebar() {
    if (!document.getElementById('wsSidebar')) return;
    let stored = null;
    if (UIState) {
        try {
            stored = UIState.read(WS_COLLAPSED_KEY, null);
        } catch (_e) { /* private mode / corrupt state */ }
    }
    if (typeof stored !== 'boolean') {
        stored = !!(window.matchMedia && window.matchMedia('(max-width: 860px)').matches);
    }
    applyWorkspaceCollapsed(stored);
}

function openWorkspaceProject(fid) {
    openFolderImages(fid);
    renderWorkspaceProjects();
}
// Clicking the "所有图片" master card returns to the global library
function openWorkspaceMaster() {
    showAllImages();
    renderWorkspaceProjects();
}

function renameWorkspaceProject(fid) {
    const card = document.querySelector(`.ws-project-card[data-fid="${fid}"]`);
    const proj = wsProjects.find(p => p.id === fid);
    if (!card || !proj) return;
    if (card.dataset.editing === '1') return;
    card.dataset.editing = '1';
    const nameEl = card.querySelector('.ws-project-name-text');
    if (!nameEl) return;
    const original = proj.name;

    nameEl.innerHTML = `<input class="ws-rename-input" value="${escapeAttr(original)}" maxlength="60">`;
    const input = nameEl.querySelector('input');
    input.focus();
    input.select();

    const commit = async (save) => {
        const value = (input.value || '').trim();
        card.dataset.editing = '0';
        if (!save || !value || value === original) {
            nameEl.textContent = original;
            return;
        }
        const r = await fetch(`/api/folders/${fid}/rename`, {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({name: value})
        });
        if (!r.ok) {
            nameEl.textContent = original;
            return showToast((await r.json().catch(() => ({detail: '重命名失败'}))).detail);
        }
        showToast('已重命名项目');
        await refreshFolderViews();
    };

    input.addEventListener('keydown', e => {
        e.stopPropagation();
        if (e.key === 'Enter') { e.preventDefault(); commit(true); }
        if (e.key === 'Escape') { e.preventDefault(); commit(false); }
    });
    input.addEventListener('blur', () => commit(true));
    input.addEventListener('click', e => e.stopPropagation());
}

function deleteWorkspaceProject(fid) {
    const proj = wsProjects.find(p => p.id === fid);
    const card = document.querySelector(`.ws-project-card[data-fid="${fid}"]`);
    if (!proj || !card) return;

    if (card.dataset.confirming !== '1') {
        card.dataset.confirming = '1';
        const actions = card.querySelector('.ws-project-actions');
        if (!actions) return;
        actions.innerHTML = `
            <span class="ws-confirm-text">移除？</span>
            <button class="ws-project-action danger" title="确认移除" onclick="event.stopPropagation();deleteWorkspaceProject(${fid})">✓</button>
            <button class="ws-project-action" title="取消" onclick="event.stopPropagation();cancelWorkspaceDelete(${fid})">✕</button>`;
        return;
    }

    fetch(`/api/folders/${fid}?delete_images=false&delete_files=false`, {method: 'DELETE'})
        .then(async r => {
            if (!r.ok) return showToast((await r.json().catch(() => ({detail: '删除失败'}))).detail);
            showToast('项目已移除');
            if (String(currentFilter.folder_id) === String(fid)) {
                currentFilter.folder_id = null;
                currentPage = 1;
                showAllImages();
            }
            return refreshFolderViews().then(() => {
                loadStats();
                loadImages();
            });
        });
}

function cancelWorkspaceDelete(fid) {
    const card = document.querySelector(`.ws-project-card[data-fid="${fid}"]`);
    if (!card) return;
    card.dataset.confirming = '0';
    renderWorkspaceProjects();
}

function openNewProjectModal() {
    const modal = document.getElementById('wsNewProjectModal');
    if (!modal) return;
    document.getElementById('wsNewProjectName').value = '';
    modal.classList.remove('hidden');
    setTimeout(() => document.getElementById('wsNewProjectName')?.focus(), 30);
}

function closeNewProjectModal(event) {
    const modal = document.getElementById('wsNewProjectModal');
    if (!modal) return;
    if (event && event.target !== modal) return;
    modal.classList.add('hidden');
}

async function createNewProject() {
    const input = document.getElementById('wsNewProjectName');
    const button = document.getElementById('wsCreateProjectBtn');
    const name = (input?.value || '').trim();
    if (!name) {
        input?.focus();
        return showToast('项目名称不能为空');
    }
    if (button) { button.disabled = true; button.textContent = '创建中...'; }
    try {
        const r = await fetch('/api/folders', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify({name})
        });
        if (!r.ok) return showToast((await r.json().catch(() => ({detail: '创建失败'}))).detail);
        closeNewProjectModal();
        showToast(`已创建项目「${name}」`);
        await refreshFolderViews();
        loadStats();
    } finally {
        if (button) { button.disabled = false; button.textContent = '创建项目'; }
    }
}

// The workspace sidebar is refreshed together with the folder overview
// by ``refreshFolderViews()`` — both are built from the same payload, so
// a single request serves both views. There is no wrapper around
// ``loadFolders()`` here: it used to pull ``/api/folders-preview`` a
// second time for the sidebar, which meant two requests per refresh.

const _origShowAllImages = showAllImages;
showAllImages = function() {
    _origShowAllImages.apply(this, arguments);
    renderWorkspaceProjects();
};

// Drag-and-drop upload
const dropZone = document.createElement('div');
dropZone.id = 'drop-zone';
dropZone.innerHTML = '<div class="drop-inner">拖拽图片到这里导入</div>';
document.body.appendChild(dropZone);

const importStatus = document.createElement('div');
importStatus.id = 'import-status';
importStatus.className = 'import-status';
importStatus.innerHTML = `
    <div class="import-status-head">
        <strong id="import-status-title">导入中</strong>
        <span id="import-status-count">0/0</span>
    </div>
    <div class="import-progress"><div id="import-progress-bar"></div></div>
    <div class="import-status-detail" id="import-status-detail">准备文件中...</div>
`;
document.body.appendChild(importStatus);

let activeImportPoll = null;
function setImportStatus({title='导入中', count='', detail='', percent=0, visible=true}) {
    importStatus.classList.toggle('show', visible);
    document.getElementById('import-status-title').textContent = title;
    document.getElementById('import-status-count').textContent = count;
    document.getElementById('import-status-detail').textContent = detail;
    document.getElementById('import-progress-bar').style.width = `${Math.max(0, Math.min(100, percent))}%`;
}

async function pollImportJob(jobId) {
    if (activeImportPoll) clearInterval(activeImportPoll);
    activeImportPoll = setInterval(async () => {
        try {
            const job = await fetchJSON(`/api/import-jobs/${jobId}`);
            const total = job.total || 0;
            const processed = job.processed || 0;
            const percent = total ? Math.round((processed / total) * 100) : 0;
            const finished = job.status === 'done' || job.status === 'error';
            setImportStatus({
                title: job.status === 'error' ? '导入失败' : finished ? '导入完成' : '导入中',
                count: `${processed}/${total}`,
                detail: job.status === 'error' ? (job.error || '导入失败') : `已导入 ${job.imported || 0} 张，跳过 ${job.skipped || 0} 张`,
                percent: finished && job.status !== 'error' ? 100 : percent,
                visible: true,
            });
            if (finished) {
                clearInterval(activeImportPoll);
                activeImportPoll = null;
                currentPage = 1;
                // Imported pictures become the cover of the master library
                // and of their project — the workspace has to be refetched.
                refreshGallery();
                setTimeout(() => importStatus.classList.remove('show'), job.status === 'error' ? 6000 : 1800);
            }
        } catch (err) {
            clearInterval(activeImportPoll);
            activeImportPoll = null;
            setImportStatus({title:'导入失败', count:'', detail:String(err.message || err), percent:0, visible:true});
        }
    }, 700);
}

const SUPPORTED_IMAGE_EXTENSIONS = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'tiff', 'tif', 'svg', 'ico', 'heic', 'heif', 'avif'
]);

function extensionFromMime(type) {
    const mime = (type || '').toLowerCase();
    if (mime === 'image/jpeg') return 'jpg';
    if (mime === 'image/svg+xml') return 'svg';
    if (mime.startsWith('image/')) return mime.slice(6).split('+')[0] || 'png';
    return 'png';
}

function timestampName() {
    const d = new Date();
    const pad = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}${pad(d.getMonth()+1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function namedClipboardFile(file, index) {
    if (file.name) return file;
    const ext = extensionFromMime(file.type);
    return new File([file], `pasted-${timestampName()}${index ? '-' + (index + 1) : ''}.${ext}`, {type:file.type || `image/${ext}`});
}

function supportedImageFiles(files) {
    return Array.from(files).filter(file => {
        const ext = (file.name.split('.').pop() || '').toLowerCase();
        return SUPPORTED_IMAGE_EXTENSIONS.has(ext);
    });
}

function clipboardImageFiles(e) {
    const items = Array.from(e.clipboardData?.items || []);
    return items
        .filter(item => item.kind === 'file' && item.type && item.type.toLowerCase().startsWith('image/'))
        .map(item => item.getAsFile())
        .filter(Boolean)
        .map(namedClipboardFile);
}

async function startImport(files) {
    if (!files.length) return;
    const imageFiles = supportedImageFiles(files);
    const skipped = files.length - imageFiles.length;
    if (!imageFiles.length) {
        setImportStatus({
            title:'仅支持图片',
            count:'',
            detail:'Magpie 目前仅支持导入图片文件。',
            percent:0,
            visible:true,
        });
        setTimeout(() => importStatus.classList.remove('show'), 3600);
        return;
    }
    const form = new FormData();
    for (const f of imageFiles) form.append('files', f);
    let url = '/api/upload-files';
    if (currentFilter.folder_id) url += '?folder_id=' + currentFilter.folder_id;
    const label = currentFilter.folder_id ? '文件夹' : '图库';
    const skippedDetail = skipped ? ` 已跳过 ${skipped} 个非图片文件。` : '';
    setImportStatus({title:'上传中', count:`0/${imageFiles.length}`, detail:`正在添加到 ${label}...${skippedDetail}`, percent:8, visible:true});
    try {
        const r = await fetch(url, {method:'POST', body:form});
        const d = await r.json();
        if (!r.ok) throw new Error(d.error || d.detail || '导入失败');
        setImportStatus({title:'导入已排队', count:`0/${d.total}`, detail:'正在后台分析图片...', percent:12, visible:true});
        pollImportJob(d.id);
    } catch (err) {
        setImportStatus({title:'导入失败', count:'', detail:String(err.message || err), percent:0, visible:true});
        setTimeout(() => importStatus.classList.remove('show'), 6000);
    }
}

let dragCounter = 0;
function isExternalFileDrag(e) {
    return !internalImageDrag && Array.from(e.dataTransfer?.types || []).includes('Files');
}
document.addEventListener('dragenter',e=>{
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
    dragCounter++;
    dropZone.style.display='flex';
});
document.addEventListener('dragover',e=>{
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
});
document.addEventListener('dragleave',e=>{
    if (internalImageDrag) return;
    dragCounter--;
    if(dragCounter<=0){dragCounter=0;dropZone.style.display='none';}
});
document.addEventListener('drop',e=>{
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
});
dropZone.addEventListener('dragover',e=>{
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
});
dropZone.addEventListener('drop',async e=>{
    if (!isExternalFileDrag(e)) return;
    e.preventDefault();
    dropZone.style.display='none';dragCounter=0;
    const files = e.dataTransfer.files;
    startImport(files);
});

document.addEventListener('paste', e => {
    // 画布有自己的图片粘贴入口，同一张图只导入一次。
    if (e.defaultPrevented || currentView === 'batch') return;
    const target = e.target;
    if (target?.closest?.('input, textarea, [contenteditable="true"]')) return;
    const files = clipboardImageFiles(e);
    if (!files.length) return;
    e.preventDefault();
    startImport(files);
});

let signatureBuffer = '';
document.addEventListener('keydown', e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const key = e.key.toLowerCase();
    if (!/^[a-z]$/.test(key)) return;
    signatureBuffer = (signatureBuffer + key).slice(-6);
    if (signatureBuffer === 'magpie') {
        showToast(MAGPIE_SIGNATURE);
        signatureBuffer = '';
    }
});
