/* ══════════════════════════════════════════════════════════════════════
   预览实时高斯模糊画笔 (blur-tool.js)

   图库的图片预览（lightbox）右侧栏有一个「工具组」，这里实现的是其中
   的两个工具：

     - 模糊画笔：在左边的大图上按住左键涂抹，涂过的地方被高斯模糊
     - 橡皮擦  ：在已经涂过的地方涂抹，把模糊擦掉、恢复清晰原图

   实现方式跟 Photoshop 的图层很像，所以效果是「非破坏性」的：

     底图 ──────────────────────────────┐
                                       ├─► 合成结果 ─► 画布
     高斯模糊层 ── 被「涂抹蒙版」裁剪 ───┘

   几个关键点：

     * 涂抹蒙版不是像素快照，而是一串「笔触」。每笔记下工具、半径、
       硬度、浓度和经过的点。蒙版由笔触回放重绘，所以撤销 / 重做只是
       回放笔触 —— 内存恒定，几百笔也不会撑爆内存；而且撤销之后拖动
       「模糊强度」滑杆，已经涂过的区域还是会实时跟着变。

     * 模糊源（高斯模糊层）按当前强度实时重算。强度变了只需要重算
       模糊源再重新合成，蒙版一个像素都不会动。

     * 工作分辨率长边上限 1600px。4096×4096 的原图如果按原尺寸开四层
       画布，几百 MB 内存就没了；工作分辨率下处理，导出时再放大回原
       尺寸。

   对外只暴露一个对象：window.MagpieBlurTool
   ══════════════════════════════════════════════════════════════════════ */
(function (global) {
    'use strict';

    /* 工作分辨率的长边上限 */
    var WORK_MAX = 1600;
    /* 撤销栈最多保留多少笔 */
    var MAX_HISTORY = 40;
    /* 高斯半径相对画布长边的比例：强度 100% 时半径 = 长边 × 0.04 */
    var RADIUS_RATIO = 0.04;

    /* ══════════════════════════════════════════════════════════════════
       一、纯函数与小工具（这部分不碰 DOM，方便单测）
       ══════════════════════════════════════════════════════════════════ */

    function clamp(v, lo, hi) {
        v = Number(v);
        if (!isFinite(v)) return lo;
        return v < lo ? lo : (v > hi ? hi : v);
    }

    /**
     * 工作分辨率。
     *
     * 小图按原尺寸处理，大图把长边压到 WORK_MAX。
     */
    function computeWorkSize(natW, natH) {
        var w = Math.max(1, Math.round(natW || 0));
        var h = Math.max(1, Math.round(natH || 0));
        var scale = Math.min(1, WORK_MAX / Math.max(w, h));
        return {
            w: Math.max(1, Math.round(w * scale)),
            h: Math.max(1, Math.round(h * scale)),
        };
    }

    /**
     * 笔触浓度（0-100）换算成单个 dab 的不透明度。
     *
     * 单笔 dab 很淡，所以反复涂抹同一块地方会越来越模糊 —— 跟 PS 的
     * flow 一个道理。
     */
    function dabAlpha(flow) {
        return Math.min(1, Math.pow(clamp(flow, 0, 100) / 100, 1.35) * 0.45 + 0.04);
    }

    /**
     * 相邻两个 dab 之间的间距。
     *
     * 间距是半径的 18%，笔画才连续、不会断成一串珠子。
     */
    function stepForRadius(radius) {
        return Math.max(1, radius * 0.18);
    }

    /**
     * 落一个 dab：径向渐变的实心核 + 渐隐的外圈。
     *
     * hardness 决定实心核有多大（0 = 整颗笔刷都是渐变，100 = 几乎是一个
     * 硬圆盘）；橡皮用 destination-out 擦掉蒙版。
     */
    function dab(ctx, x, y, radius, hardness, flow, isErase) {
        var alpha = dabAlpha(flow);
        var inner = radius * (clamp(hardness, 0, 100) / 100) * 0.88;
        ctx.save();
        ctx.globalCompositeOperation = isErase ? 'destination-out' : 'source-over';
        var g = ctx.createRadialGradient(x, y, inner, x, y, radius);
        g.addColorStop(0, 'rgba(255,255,255,' + alpha + ')');
        g.addColorStop(0.65, 'rgba(255,255,255,' + (alpha * 0.55) + ')');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, radius, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
    }

    /**
     * 画一笔：从 (x1,y1) 到 (x2,y2)，沿途按步长插值逐个落 dab。
     *
     * 返回落了多少个 dab。
     */
    function strokeSegment(ctx, x1, y1, x2, y2, radius, hardness, flow, isErase) {
        if (!ctx || !(radius > 0)) return 0;
        var dist = Math.hypot(x2 - x1, y2 - y1);
        var steps = Math.ceil(dist / stepForRadius(radius));
        var count = 0;
        for (var i = 0; i <= steps; i++) {
            var t = steps === 0 ? 0 : i / steps;
            dab(ctx, x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, radius, hardness, flow, isErase);
            count++;
        }
        return count;
    }

    function cloneStroke(s) {
        var pts = new Array(s.pts.length);
        for (var i = 0; i < s.pts.length; i++) pts[i] = { x: s.pts[i].x, y: s.pts[i].y };
        return {
            mode: s.mode,
            r: s.r,
            hardness: s.hardness,
            flow: s.flow,
            pts: pts,
        };
    }

    function cloneStrokes(list) {
        var out = new Array(list.length);
        for (var i = 0; i < list.length; i++) out[i] = cloneStroke(list[i]);
        return out;
    }

    /* ══════════════════════════════════════════════════════════════════
       二、引擎状态
       ══════════════════════════════════════════════════════════════════ */

    var state = {
        ready: false,
        imageId: null,
        image: null,          // 原始 <img>（自然尺寸）
        natW: 0,
        natH: 0,
        work: { w: 0, h: 0 },

        base: null,           // 烘焙后的底图
        baseCtx: null,
        blurred: null,        // 高斯模糊层
        blurredCtx: null,
        mask: null,           // 涂抹蒙版
        maskCtx: null,
        temp: null,           // 合成用的中间层
        tempCtx: null,

        strokes: [],          // 还没合并的笔触
        undo: [],             // 撤销栈（笔触快照）
        redo: [],             // 重做栈
        strokeCount: 0,

        enabled: false,       // 工具面板默认收起
        menuOpen: false,      // 工具下拉菜单是否展开
        filename: '',
        folderId: null,       // 原图所在的文件夹（应用到图库时用）
        applying: false,      // 正在导入图库

        tool: 'blur',         // 当前工具（TOOL_LIST 里的 id）
        mode: 'paint',        // 当前笔刷模式（BRUSH_MODES 里的 id）
        strength: 60,
        brushSize: 64,
        hardness: 25,
        flow: 45,
        compare: false,
        dirty: false,         // 底图已经被合并过

        painting: false,
        lastPoint: null,
        rafId: 0,
        canvas: null,
        ctx: null,
        cursorEl: null,
        listenersBound: false,
        canvasListenersBound: false,
        /* 只是先登记图片、还没真正建画布缓冲（见 open 的惰性初始化） */
        pendingSetup: false,
        pendingKeepStrokes: false,
    };

    function makeCanvas(w, h) {
        var c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
    }

    /* ══════════════════════════════════════════════════════════════════
       三、工具组 UI（右侧栏）
       ══════════════════════════════════════════════════════════════════ */

    var TOOL_ICONS = {
        blur: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M12 2.7l5.7 5.7a8 8 0 1 1-11.4 0z"/></svg>',
        erase: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
            '<path d="M20 20H7L3 16c-1-1-1-3 0-4L13 2l9 9-2 9z"/><path d="M17 17L7 7"/></svg>',
    };

    /* ── 工具 ────────────────────────────────────────────────────────
       工具是一级：模糊画笔是一个工具，扩图之类以后也是同级的新工具。
       每个工具自己带一套参数面板。 */
    var TOOL_LIST = [
        { id: 'blur', label: '模糊画笔', title: '高斯模糊工具（快捷键 B）', icon: TOOL_ICONS.blur },
    ];

    /* ── 笔刷模式 ────────────────────────────────────────────────────
       笔刷是工具下面的二级：模糊画笔和橡皮擦都属于「模糊画笔」这个
       工具，只是作用在蒙版上的方式不一样。 */
    var BRUSH_MODES = [
        { id: 'paint', label: '模糊涂抹', title: '涂抹模糊（快捷键 B）', icon: TOOL_ICONS.blur },
        { id: 'erase', label: '橡皮擦', title: '擦除模糊（快捷键 E）', icon: TOOL_ICONS.erase },
    ];

    /* 每个工具挂哪套笔刷。加新工具时在这里登记。 */
    var TOOL_MODES = {
        blur: BRUSH_MODES,
    };

    function toolMeta(id) {
        for (var i = 0; i < TOOL_LIST.length; i++) {
            if (TOOL_LIST[i].id === id) return TOOL_LIST[i];
        }
        return TOOL_LIST[0];
    }

    function brushMeta(id) {
        for (var i = 0; i < BRUSH_MODES.length; i++) {
            if (BRUSH_MODES[i].id === id) return BRUSH_MODES[i];
        }
        return BRUSH_MODES[0];
    }

    function menuItem(tool) {
        return '<button type="button" class="lb-tool__item" data-tool="' + tool.id + '" title="' + tool.title + '">' +
            '<span class="lb-tool__item-icon">' + tool.icon + '</span>' +
            '<span class="lb-tool__item-text">' + tool.label + '</span>' +
            '<span class="lb-tool__item-check">✓</span>' +
            '</button>';
    }

    function modeItem(mode) {
        return '<button type="button" class="lb-seg-btn blur-dock__seg-btn" data-mode="' + mode.id + '" title="' + mode.title + '">' +
            '<span>' + mode.label + '</span></button>';
    }

    /**
     * 右侧栏里「工具组」这一块的 HTML。
     *
     * 顶上是一个工具下拉：点它弹出工具清单（模糊画笔、以后还有扩图…），
     * 挑一个工具才展开它的参数面板。面板里第一行是这个工具下的笔刷
     * 模式 —— 模糊画笔和橡皮擦都属于「模糊画笔」这个工具。
     *
     * gallery.js 把这一整块插在「生成信息」和「文件名」之间。
     */
    function sidebarHTML() {
        var modes = '';
        for (var m = 0; m < BRUSH_MODES.length; m++) modes += modeItem(BRUSH_MODES[m]);

        /* 横向长条 dock（放在图片下方）：模糊/橡皮切换、强度与大小、硬度与浓度、
           蒙版、撤销/重做/清空/对比/下载/复制/还原、应用到图库。
           不再有「微调」折叠区，也不再有底部横条的关闭按钮（退出走左侧竖栏 × 或 Esc）。 */
        return '' +
            '<section class="lb-tool" id="lb-tool-group">' +
            '  <div class="blur-dock">' +
            '    <div class="blur-dock__row blur-dock__row--params">' +
            '    <div class="lb-bottom-seg blur-dock__seg" id="lb-tool-modes">' +
            modes +
            '    </div>' +
            '    <div class="blur-dock__divider"></div>' +
            '    <div class="blur-dock__sliders">' +
            '      <div class="blur-dock__field">' +
            '        <span class="blur-dock__label">强度</span>' +
            '        <input type="range" class="blur-dock__range lb-tool__slider" id="lb-tool-strength" min="5" max="100" value="60">' +
            '        <span class="blur-dock__val" id="lb-tool-strength-value">60%</span>' +
            '      </div>' +
            '      <div class="blur-dock__field">' +
            '        <span class="blur-dock__label">大小</span>' +
            '        <input type="range" class="blur-dock__range lb-tool__slider" id="lb-tool-size" min="12" max="180" value="64">' +
            '        <span class="blur-dock__val" id="lb-tool-size-value">64px</span>' +
            '      </div>' +
            '      <div class="blur-dock__field">' +
            '        <span class="blur-dock__label">边缘硬度</span>' +
            '        <input type="range" class="blur-dock__range lb-tool__slider" id="lb-tool-hardness" min="0" max="100" value="25">' +
            '        <span class="blur-dock__val" id="lb-tool-hardness-value">25%</span>' +
            '      </div>' +
            '      <div class="blur-dock__field">' +
            '        <span class="blur-dock__label">笔触浓度</span>' +
            '        <input type="range" class="blur-dock__range lb-tool__slider" id="lb-tool-flow" min="15" max="100" value="45">' +
            '        <span class="blur-dock__val" id="lb-tool-flow-value">45%</span>' +
            '      </div>' +
            '    </div>' +
            '    </div>' +
            '    <div class="blur-dock__row blur-dock__row--actions">' +
            '    <span class="lb-tool__status blur-dock__hint" id="lb-tool-hint">● 反复涂抹可加深</span>' +
            '    <div class="blur-dock__actions">' +
            '      <button type="button" class="lb-icon-btn lb-icon-btn--sm blur-dock__icon-btn" id="lb-tool-undo" title="撤销" disabled>↶</button>' +
            '      <button type="button" class="lb-icon-btn lb-icon-btn--sm blur-dock__icon-btn" id="lb-tool-redo" title="重做" disabled>↷</button>' +
            '      <button type="button" class="lb-icon-btn lb-icon-btn--sm blur-dock__icon-btn" id="lb-tool-clear" title="清空" disabled>✕</button>' +
            '      <button type="button" class="lb-icon-btn lb-icon-btn--sm blur-dock__icon-btn" id="lb-tool-compare" title="按住对比原图">👁</button>' +
            '      <button type="button" class="lb-icon-btn lb-icon-btn--sm blur-dock__icon-btn" id="lb-tool-download" title="下载处理结果">↓</button>' +
            '      <button type="button" class="lb-pill-btn blur-dock__more" id="lb-tool-copy" title="复制处理后图片">复制</button>' +
            '      <button type="button" class="lb-pill-btn blur-dock__more" id="lb-tool-reset" title="还原原图" disabled>还原原图</button>' +
            '      <button type="button" class="lb-pill-btn lb-pill-btn--primary blur-dock__apply" id="lb-tool-apply" disabled>应用到图库</button>' +
            '    </div>' +
            '    </div>' +
            '  </div>' +
            '</section>';
    }

    function toast(msg) {
        if (typeof global.showToast === 'function') global.showToast(msg);
    }

    /* ══════════════════════════════════════════════════════════════════
       四、渲染
       ══════════════════════════════════════════════════════════════════ */

    /**
     * 高斯半径。
     *
     * 半径随画布尺寸缩放：强度 100% 时半径 = 画布长边 × 0.04，所以
     * 4096 的原图和 800 的缩略图看起来糊的程度一样。
     */
    function blurRadius(canvasSize) {
        return (clamp(state.strength, 0, 100) / 100) * RADIUS_RATIO * canvasSize;
    }

    /** 重新计算高斯模糊层。强度变了就调它。 */
    function updateBlurred() {
        if (!state.blurred) return;
        var w = state.work.w;
        var h = state.work.h;
        var ctx = state.blurredCtx;
        var radius = blurRadius(Math.max(w, h));
        ctx.save();
        ctx.filter = 'blur(' + radius.toFixed(2) + 'px)';
        ctx.clearRect(0, 0, w, h);
        /* 往外多画一圈，模糊之后边缘才不会出现半透明的暗边。 */
        ctx.drawImage(state.base, -radius, -radius, w + radius * 2, h + radius * 2);
        ctx.restore();
        ctx.filter = 'none';
    }

    /**
     * 把底图 + 被蒙版裁剪的模糊层合成到画布上。
     *
     * 蒙版裁剪用的是经典的 source-over → source-in 两步：先把蒙版画进
     * 临时层，再用 source-in 把模糊层「裁」到蒙版的形状里。
     */
    function renderNow() {
        if (!state.ctx || !state.base) return;
        var w = state.work.w;
        var h = state.work.h;
        var ctx = state.ctx;
        var temp = state.tempCtx;

        ctx.clearRect(0, 0, w, h);

        /* 对比原图：只画底图。 */
        if (state.compare) {
            ctx.drawImage(state.base, 0, 0);
            return;
        }

        ctx.drawImage(state.base, 0, 0);

        temp.clearRect(0, 0, w, h);
        temp.globalCompositeOperation = 'source-over';
        temp.drawImage(state.mask, 0, 0);
        temp.globalCompositeOperation = 'source-in';
        temp.drawImage(state.blurred, 0, 0);
        ctx.drawImage(state.temp, 0, 0);
    }

    /** 合并调度：强度、蒙版、笔触变化都走这里。 */
    function scheduleRender(needBlur) {
        if (state.rafId) return;
        state.rafId = requestAnimationFrame(function () {
            state.rafId = 0;
            if (needBlur) updateBlurred();
            renderNow();
        });
    }

    /* ══════════════════════════════════════════════════════════════════
       五、笔触
       ══════════════════════════════════════════════════════════════════ */

    function pushUndo() {
        state.undo.push(cloneStrokes(state.strokes));
        if (state.undo.length > MAX_HISTORY) state.undo.shift();
        state.redo.length = 0;
    }

    /** 用所有笔触重绘蒙版。蒙版里白色 = 模糊，透明 = 保持清晰。 */
    function rebuildMask() {
        if (!state.maskCtx) return;
        state.maskCtx.clearRect(0, 0, state.work.w, state.work.h);
        for (var i = 0; i < state.strokes.length; i++) {
            var s = state.strokes[i];
            var isErase = s.mode === 'erase';
            for (var p = 1; p < s.pts.length; p++) {
                strokeSegment(state.maskCtx,
                    s.pts[p - 1].x, s.pts[p - 1].y,
                    s.pts[p].x, s.pts[p].y,
                    s.r, s.hardness, s.flow, isErase);
            }
        }
    }

    function undo() {
        if (!state.undo.length) return;
        state.redo.push(cloneStrokes(state.strokes));
        state.strokes = state.undo.pop();
        state.strokeCount = Math.max(0, state.strokeCount - 1);
        rebuildMask();
        scheduleRender(false);
        updateUI();
        toast('已撤销上一笔涂抹');
    }

    function redo() {
        if (!state.redo.length) return;
        state.undo.push(cloneStrokes(state.strokes));
        state.strokes = state.redo.pop();
        state.strokeCount += 1;
        rebuildMask();
        scheduleRender(false);
        updateUI();
        toast('已重做涂抹');
    }

    function clearStrokes() {
        if (!state.strokes.length) return;
        state.strokes = [];
        state.undo.length = 0;
        state.redo.length = 0;
        state.strokeCount = 0;
        rebuildMask();
        scheduleRender(false);
        updateUI();
        toast('已清空所有涂抹');
    }

    /**
     * 「应用并合并图层」：把当前结果烘焙进底图，清掉笔触。
     *
     * 合并之后强度就固定住了 —— 跟 PS 合并图层一个道理。
     */
    function mergeLayers() {
        if (!state.strokes.length) return;
        renderNow();
        state.baseCtx.clearRect(0, 0, state.work.w, state.work.h);
        state.baseCtx.drawImage(state.canvas, 0, 0);
        state.strokes = [];
        state.undo.length = 0;
        state.redo.length = 0;
        state.strokeCount = 0;
        state.dirty = true;
        rebuildMask();
        updateBlurred();
        renderNow();
        updateUI();
        toast('已合并模糊图层，可开启新一轮涂抹');
    }

    /* ══════════════════════════════════════════════════════════════════
       六、指针交互
       ══════════════════════════════════════════════════════════════════ */

    /** 画布元素的显示盒。 */
    function stageRect() {
        if (!state.canvas || !state.canvas.getBoundingClientRect) {
            return { left: 0, top: 0, width: state.work.w, height: state.work.h };
        }
        return state.canvas.getBoundingClientRect();
    }

    /** 显示缩放 = 工作分辨率 / 显示盒宽度。 */
    function viewScale() {
        var rect = stageRect();
        if (!rect.width) return 1;
        return state.work.w / rect.width;
    }

    /** 屏幕坐标 → 工作分辨率坐标。 */
    function canvasPoint(clientX, clientY) {
        var rect = stageRect();
        var sx = rect.width ? state.work.w / rect.width : 1;
        var sy = rect.height ? state.work.h / rect.height : 1;
        return {
            x: (clientX - rect.left) * sx,
            y: (clientY - rect.top) * sy,
        };
    }

    /** 笔刷半径：显示尺寸的笔刷换算到工作分辨率。 */
    function brushRadius() {
        return (state.brushSize / 2) * viewScale();
    }

    function beginStroke(clientX, clientY) {
        if (!state.ready && !ensureSetup()) return;
        pushUndo();
        state.painting = true;
        var pt = canvasPoint(clientX, clientY);
        state.lastPoint = pt;
        state.strokes.push({
            mode: state.mode,
            r: brushRadius(),
            hardness: state.hardness,
            flow: state.flow,
            pts: [pt],
        });
        updateUI();
    }

    function extendStroke(clientX, clientY) {
        if (!state.painting) return;
        var stroke = state.strokes[state.strokes.length - 1];
        if (!stroke) return;
        var pt = canvasPoint(clientX, clientY);
        var prev = state.lastPoint || pt;
        /* 太近就不落 dab，省点力气。 */
        if (Math.hypot(pt.x - prev.x, pt.y - prev.y) < 0.75) return;
        stroke.pts.push(pt);
        state.lastPoint = pt;
        strokeSegment(state.maskCtx,
            prev.x, prev.y, pt.x, pt.y,
            stroke.r, stroke.hardness, stroke.flow, stroke.mode === 'erase');
        scheduleRender(false);
    }

    function endStroke() {
        if (!state.painting) return;
        state.painting = false;
        state.lastPoint = null;
        state.strokeCount += 1;
        updateUI();
    }

    /* 笔刷光标 */
    function ensureCursor() {
        if (state.cursorEl) return state.cursorEl;
        var el = document.createElement('div');
        el.className = 'lb-blur-cursor';
        el.id = 'lb-blur-cursor';
        el.innerHTML = '<span class="lb-blur-cursor__inner"></span>';
        if (document.body && document.body.appendChild) document.body.appendChild(el);
        state.cursorEl = el;
        return el;
    }

    function updateCursor(clientX, clientY) {
        var el = ensureCursor();
        var d = state.brushSize;
        el.style.width = d + 'px';
        el.style.height = d + 'px';
        el.style.left = clientX + 'px';
        el.style.top = clientY + 'px';
        /* 内圈按硬度缩放，一眼能看出笔刷是硬边还是软边。 */
        var inner = el.firstChild;
        if (inner) {
            inner.style.transform = 'scale(' + Math.max(0.15, (state.hardness / 100) * 0.88).toFixed(2) + ')';
            inner.style.border = '1px dashed ' + (state.mode === 'erase' ? 'rgba(251,191,36,0.75)' : 'rgba(255,255,255,0.6)');
        }
        el.style.borderColor = state.mode === 'erase' ? 'rgba(251,191,36,0.95)' : 'rgba(255,255,255,0.95)';
    }

    function hideCursor() {
        if (state.cursorEl) state.cursorEl.style.display = 'none';
    }

    /* ══════════════════════════════════════════════════════════════════
       七、载入 / 卸载
       ══════════════════════════════════════════════════════════════════ */

    function buildBuffers(img) {
        state.natW = img.naturalWidth || img.width || 0;
        state.natH = img.naturalHeight || img.height || 0;
        state.work = computeWorkSize(state.natW, state.natH);

        state.base = makeCanvas(state.work.w, state.work.h);
        state.baseCtx = state.base.getContext('2d');
        state.baseCtx.drawImage(img, 0, 0, state.work.w, state.work.h);

        state.blurred = makeCanvas(state.work.w, state.work.h);
        state.blurredCtx = state.blurred.getContext('2d');

        state.mask = makeCanvas(state.work.w, state.work.h);
        state.maskCtx = state.mask.getContext('2d');

        state.temp = makeCanvas(state.work.w, state.work.h);
        state.tempCtx = state.temp.getContext('2d');
    }

    /**
     * 打开（或重新打开）一张图片的工具组。
     *
     * 换图时所有状态都重来；同一张图重复打开（比如打完标签又调回预览），
     * 笔触留着。
     *
     * meta 里可以带上原图的文件名和文件夹 —— 「应用到图库」要用它们
     * 给新图起名、放进同一个文件夹。
     */
    function open(imageId, imgEl, meta) {
        var canvas = document.getElementById('lb-blur-canvas');
        state.canvas = canvas || null;
        var prevId = state.imageId;
        /* 同一张图再次打开（比如打完标签又调回预览）时，笔触留着。 */
        var keepStrokes = prevId === imageId;
        state.imageId = imageId;
        /* 换图的时候工具面板回到收起状态。 */
        if (!keepStrokes) state.enabled = false;
        if (meta) {
            if (meta.filename) state.filename = meta.filename;
            state.folderId = (meta.folder_id === undefined || meta.folder_id === null) ? null : meta.folder_id;
        }

        bindUI();
        bindCanvasEvents();

        if (!imgEl) return;

        /* 惰性初始化：打开/切换预览时只登记图片，不立即建四张画布做整图模糊。
           预览默认只是看图，模糊画布还隐藏着，每次切图都全量复制+高斯模糊
           纯属白烧 CPU，还会挤占浏览器对大图的解码/绘制。等用户真正启用
           模糊工具（setEnabled(true)）或第一次落笔时才 setup。 */
        state.image = imgEl;
        state.natW = imgEl.naturalWidth || imgEl.width || 0;
        state.natH = imgEl.naturalHeight || imgEl.height || 0;
        state.pendingSetup = true;
        state.pendingKeepStrokes = keepStrokes;
        state.ready = false;
        state.painting = false;
        if (!keepStrokes) {
            state.strokes = [];
            state.undo = [];
            state.redo = [];
            state.strokeCount = 0;
            state.dirty = false;
            state.base = null; state.baseCtx = null;
            state.blurred = null; state.blurredCtx = null;
            state.mask = null; state.maskCtx = null;
            state.temp = null; state.tempCtx = null;
            state.work = { w: 0, h: 0 };
        }
        if (state.canvas) state.canvas.hidden = true;
        updateUI();
    }

    /** 真正需要画笔时才建缓冲；图片尚未加载完则等其 load 后再建。 */
    function ensureSetup() {
        if (state.ready) return true;
        if (!state.pendingSetup || !state.image) return false;
        var imgEl = state.image;
        if (!imgEl.complete || !imgEl.naturalWidth) {
            var imageId = state.imageId;
            if (imgEl.addEventListener) {
                /* 同一个 <img> 会反复换图，每次都绑一个 load 监听；
                   回调里用 imageId 核对当前图，旧图的迟到事件会被忽略。 */
                imgEl.addEventListener('load', function handler() {
                    if (state.imageId === imageId && state.pendingSetup) {
                        setup(imageId, imgEl, state.pendingKeepStrokes);
                        if (state.enabled) setEnabled(true);
                    }
                });
            }
            return false;
        }
        setup(state.imageId, imgEl, state.pendingKeepStrokes);
        return state.ready;
    }

    function setup(imageId, imgEl, keepStrokes) {
        /* 换图的话，笔触、撤销栈、合并状态全部重来。 */
        var strokes = keepStrokes ? state.strokes : [];
        var undoStack = keepStrokes ? state.undo : [];
        var redoStack = keepStrokes ? state.redo : [];
        var strokeCount = keepStrokes ? state.strokeCount : 0;
        var dirty = keepStrokes ? state.dirty : false;
        /* 合并过的底图要留住 —— 重画一遍原图会把合并结果冲掉。 */
        var oldBase = (keepStrokes && dirty) ? state.base : null;

        state.image = imgEl;
        buildBuffers(imgEl);

        if (oldBase) {
            state.baseCtx.clearRect(0, 0, state.work.w, state.work.h);
            state.baseCtx.drawImage(oldBase, 0, 0, state.work.w, state.work.h);
        }

        state.strokes = strokes;
        state.undo = undoStack;
        state.redo = redoStack;
        state.strokeCount = strokeCount;
        state.dirty = dirty;

        if (!state.canvas) state.canvas = document.getElementById('lb-blur-canvas');
        if (state.canvas) {
            state.canvas.width = state.work.w;
            state.canvas.height = state.work.h;
            state.ctx = state.canvas.getContext('2d');
        }

        state.ready = true;
        state.pendingSetup = false;
        rebuildMask();
        updateBlurred();
        renderNow();
        updateUI();

        /* 工具面板默认是收着的 —— 大图上此时就是原图。 */
        setEnabled(state.enabled);
        setTool(state.tool);
        setMode(state.mode);
    }

    /** 关闭预览：停手、收笔刷光标。笔触留着，下次打开同一张图还在。 */
    function close() {
        state.ready = false;
        state.pendingSetup = false;
        state.painting = false;
        state.lastPoint = null;
        hideCursor();
        /* 工具面板回到收起状态 —— 下次打开预览时侧栏是干净的。 */
        state.enabled = false;
        state.menuOpen = false;
        setEnabled(false);
        closeMenu();
    }

    /* ══════════════════════════════════════════════════════════════════
       八、UI 绑定
       ══════════════════════════════════════════════════════════════════ */

    /**
     * 选工具（一级）。
     *
     * 工具是「模糊画笔」「扩图」这种量级的东西 —— 下拉菜单里选一个，
     * 下面就展开这个工具自己的面板。以后加新工具，只要往 TOOL_LIST
     * 里加一条、再给它写一套参数面板就行。
     */
    function setTool(tool) {
        var found = null;
        for (var i = 0; i < TOOL_LIST.length; i++) {
            if (TOOL_LIST[i].id === tool) { found = TOOL_LIST[i]; break; }
        }
        if (!found) return;
        state.tool = found.id;

        /* 下拉菜单里当前选中项打勾。 */
        var items = document.querySelectorAll ? document.querySelectorAll('#lb-tool-menu .lb-tool__item') : [];
        for (var j = 0; j < items.length; j++) {
            var isActive = items[j].getAttribute && items[j].getAttribute('data-tool') === found.id;
            if (items[j].classList) items[j].classList.toggle('is-active', !!isActive);
        }

        /* 下拉按钮上显示当前工具的名字和图标。 */
        var entryText = document.getElementById('lb-tool-entry-text');
        if (entryText) entryText.textContent = found.label;
        var entryIcon = document.getElementById('lb-tool-entry-icon');
        if (entryIcon) entryIcon.innerHTML = found.icon;

        /* 每个工具带自己的笔刷模式 —— 模糊画笔下面有模糊画笔和橡皮擦。 */
        renderModes();
    }

    /**
     * 选笔刷模式（二级）。
     *
     * 笔刷属于工具内部：模糊画笔和橡皮擦都是「模糊画笔」这个工具的
     * 涂抹方式，一个往蒙版里加模糊，一个从蒙版里擦掉模糊。
     */
    function setMode(mode) {
        var found = null;
        for (var i = 0; i < BRUSH_MODES.length; i++) {
            if (BRUSH_MODES[i].id === mode) { found = BRUSH_MODES[i]; break; }
        }
        if (!found) return;
        state.mode = found.id;

        var isErase = found.id === 'erase';

        var hint = document.getElementById('lb-tool-hint');
        if (hint) {
            hint.textContent = isErase ? '● 擦除模糊区域' : '● 反复涂抹可加深';
            hint.className = 'lb-tool__status' + (isErase ? ' is-erase' : '');
        }
        var text = document.getElementById('lb-blur-status-text');
        if (text) {
            text.textContent = isErase
                ? '橡皮擦：在图上涂抹可擦掉模糊，恢复清晰原图'
                : '高斯模糊画笔：在图上按住左键涂抹，拖动「模糊强度」实时调节';
        }

        var modes = document.querySelectorAll ? document.querySelectorAll('#lb-tool-modes .blur-dock__seg-btn') : [];
        for (var j = 0; j < modes.length; j++) {
            var isActive = modes[j].getAttribute && modes[j].getAttribute('data-mode') === found.id;
            if (modes[j].classList) modes[j].classList.toggle('is-active', !!isActive);
        }

        if (state.canvas && state.canvas.classList) state.canvas.classList.toggle('is-erase', isErase);
    }

    /**
     * 把当前工具下的笔刷模式画出来。
     *
     * 每个工具带自己的笔刷清单 —— 现在只有「模糊画笔」这一个工具，
     * 它下面有模糊画笔和橡皮擦。以后加「扩图」之类的工具时，在
     * TOOL_LIST 里加一条，再在 TOOL_MODES 里给它挂上笔刷就行。
     */
    function renderModes() {
        var box = document.getElementById('lb-tool-modes');
        if (!box) return;
        var modes = TOOL_MODES[state.tool] || BRUSH_MODES;
        var html = '';
        for (var i = 0; i < modes.length; i++) html += modeItem(modes[i]);
        box.innerHTML = html;
        setMode(state.mode);
    }

    /* ══════════════════════════════════════════════════════════════════
       七点五、面板的收起 / 展开
       ══════════════════════════════════════════════════════════════════ */

    /**
     * 打开或收起模糊工具面板。
     *
     * 工具组默认是收起来的 —— 侧栏只有一个工具下拉，大图上也就只是
     * 原图，不会挡住用户的正常浏览。从下拉里挑一个工具之后画布才接管
     * 指针事件，才可以涂抹。
     */
    function setEnabled(on) {
        state.enabled = !!on;
        /* 真启用画笔时才建画布缓冲（惰性初始化）。 */
        if (on && !state.ready) ensureSetup();

        var panel = document.getElementById('lb-tool-panel');
        if (panel) panel.hidden = !state.enabled;

        var entry = document.getElementById('lb-tool-entry');
        if (entry) entry.classList.toggle('is-open', state.enabled);

        var sub = document.getElementById('lb-tool-sub');
        if (sub) sub.textContent = state.enabled ? '涂抹后实时调强度' : '默认收起';

        var canvas = document.getElementById('lb-blur-canvas');
        if (canvas) {
            /* 收起的时候画布不接管事件，也不挡住原图。
               图片还没准备好之前不显示，免得闪一块白。 */
            if (canvas.style) canvas.style.pointerEvents = state.enabled ? 'auto' : 'none';
            canvas.hidden = !(state.enabled && state.ready);
        }

        var status = document.getElementById('lb-blur-status');
        if (status) status.hidden = !state.enabled;

        if (!state.enabled) {
            hideCursor();
            closeMenu();
        } else if (state.ready) {
            renderNow();
        }
    }

    function toggleEnabled() {
        setEnabled(!state.enabled);
    }

    /**
     * 展开 / 收起工具下拉菜单。
     */
    function openMenu(on) {
        state.menuOpen = !!on;
        var menu = document.getElementById('lb-tool-menu');
        if (menu) menu.hidden = !state.menuOpen;
        var entry = document.getElementById('lb-tool-entry');
        if (entry) {
            entry.classList.toggle('is-menu-open', state.menuOpen);
            if (entry.setAttribute) entry.setAttribute('aria-expanded', state.menuOpen ? 'true' : 'false');
        }
    }

    function closeMenu() {
        if (state.menuOpen) openMenu(false);
    }

    function setText(id, value) {
        var el = document.getElementById(id);
        if (el) el.textContent = value;
    }

    function updateUI() {
        setText('lb-tool-strength-value', state.strength + '%');
        setText('lb-tool-size-value', state.brushSize + 'px');
        setText('lb-tool-hardness-value', state.hardness + '%');
        setText('lb-tool-flow-value', state.flow + '%');

        /* 侧栏每次打开预览都会重建，所以滑杆和开关要按当前状态回填。 */
        syncRange('lb-tool-strength', state.strength);
        syncRange('lb-tool-size', state.brushSize);
        syncRange('lb-tool-hardness', state.hardness);
        syncRange('lb-tool-flow', state.flow);

        var undoBtn = document.getElementById('lb-tool-undo');
        var redoBtn = document.getElementById('lb-tool-redo');
        var clearBtn = document.getElementById('lb-tool-clear');
        var applyBtn = document.getElementById('lb-tool-apply');
        var resetBtn = document.getElementById('lb-tool-reset');
        if (undoBtn) undoBtn.disabled = !state.undo.length;
        if (redoBtn) redoBtn.disabled = !state.redo.length;
        if (clearBtn) clearBtn.disabled = !state.strokes.length;
        /* 没涂过东西的时候没什么好应用的。 */
        if (applyBtn) applyBtn.disabled = state.applying || (!state.strokes.length && !state.dirty);
        /* 还原只在真的改过图之后才有意义。 */
        if (resetBtn) resetBtn.disabled = !state.strokes.length && !state.dirty;

    }

    function onRange(id, apply) {
        var el = document.getElementById(id);
        if (!el || el.getAttribute('data-bound')) return;
        el.setAttribute('data-bound', '1');
        el.addEventListener('input', function () {
            apply(parseInt(el.value, 10) || 0);
            updateUI();
        });
    }

    function bindUI() {
        var group = document.getElementById('lb-tool-group');
        if (group && !group.getAttribute('data-bound')) {
            group.setAttribute('data-bound', '1');

            group.addEventListener('click', function (e) {
                /* 一级：下拉菜单里选工具。 */
                var toolBtn = e.target && e.target.closest ? e.target.closest('.lb-tool__item') : null;
                if (toolBtn) {
                    setTool(toolBtn.getAttribute('data-tool'));
                    closeMenu();
                    setEnabled(true);
                    return;
                }
                /* 二级：面板里选笔刷模式。 */
                var modeBtn = e.target && e.target.closest ? e.target.closest('.blur-dock__seg-btn, .lb-tool__mode') : null;
                if (modeBtn) {
                    setMode(modeBtn.getAttribute('data-mode'));
                }
            });

            /* 浮层里的「模糊画笔」入口 —— 点一下就该能涂，不必先进
               下拉菜单挑一次。这里只拦「点在下拉条本身」的情况：
               点箭头展开菜单，点文字开 / 关笔刷。 */
            var entryToggle = document.getElementById('lb-tool-entry');
            if (entryToggle && !entryToggle.getAttribute('data-entry-toggle-bound')) {
                entryToggle.setAttribute('data-entry-toggle-bound', '1');
                entryToggle.addEventListener('click', function (e) {
                    var arrow = e.target && e.target.closest ? e.target.closest('.lb-tool__entry-arrow') : null;
                    if (arrow) return;            // 交给上面的 openMenu
                    e.stopPropagation();
                    e.preventDefault();
                    toggleEnabled();
                    if (state.enabled) openMenu(false);
                });
            }

            var undoBtn = document.getElementById('lb-tool-undo');
            if (undoBtn) undoBtn.addEventListener('click', undo);
            var redoBtn = document.getElementById('lb-tool-redo');
            if (redoBtn) redoBtn.addEventListener('click', redo);
            var clearBtn = document.getElementById('lb-tool-clear');
            if (clearBtn) clearBtn.addEventListener('click', clearStrokes);

            var copyBtn = document.getElementById('lb-tool-copy');
            if (copyBtn) copyBtn.addEventListener('click', copyResult);
            var dlBtn = document.getElementById('lb-tool-download');
            if (dlBtn) dlBtn.addEventListener('click', downloadResult);
            var applyBtn = document.getElementById('lb-tool-apply');
            if (applyBtn) applyBtn.addEventListener('click', applyToGallery);
            var resetBtn = document.getElementById('lb-tool-reset');
            if (resetBtn) resetBtn.addEventListener('click', resetToOriginal);

            var compareBtn = document.getElementById('lb-tool-compare');
            if (compareBtn) {
                compareBtn.addEventListener('mousedown', function () { state.compare = true; scheduleRender(false); });
                compareBtn.addEventListener('mouseup', function () { state.compare = false; scheduleRender(false); });
                compareBtn.addEventListener('mouseleave', function () { state.compare = false; scheduleRender(false); });
            }
        }

        var entryBtn = document.getElementById('lb-tool-entry');
        if (entryBtn && !entryBtn.getAttribute('data-bound')) {
            entryBtn.setAttribute('data-bound', '1');
            /* 点 ▼ 展开工具清单；点名字直接开 / 关笔刷（下面的
               bindUI 里另挂了 toggle，这里只负责菜单）。 */
            entryBtn.addEventListener('click', function (e) {
                var arrow = e.target && e.target.closest ? e.target.closest('.lb-tool__entry-arrow') : null;
                if (!arrow) return;
                e.stopPropagation();
                openMenu(!state.menuOpen);
            });
        }

        /* 点菜单外面就把菜单收起来。 */
        if (!state.menuOutsideBound) {
            state.menuOutsideBound = true;
            document.addEventListener('click', function (e) {
                if (!state.menuOpen) return;
                var picker = document.getElementById('lb-tool-picker');
                if (picker && e.target && picker.contains && picker.contains(e.target)) return;
                closeMenu();
            });
        }

        onRange('lb-tool-strength', function (v) {
            state.strength = v;
            scheduleRender(true);
        });
        onRange('lb-tool-size', function (v) {
            state.brushSize = v;
            hideCursor();
        });
        onRange('lb-tool-hardness', function (v) {
            state.hardness = v;
        });
        onRange('lb-tool-flow', function (v) {
            state.flow = v;
        });

        setTool(state.tool);
        setMode(state.mode);
        updateUI();
    }

    /* ══════════════════════════════════════════════════════════════════
       九、导出
       ══════════════════════════════════════════════════════════════════ */

    /**
     * 导出用的画布：原尺寸。
     *
     * 底图在原图上画；模糊层是工作分辨率算好的（模糊本来就平滑，放大
     * 回去看不出差别），直接放大贴上去。
     */
    function buildExportCanvas() {
        if (!state.image || !state.natW) return null;
        var nw = state.natW;
        var nh = state.natH;
        var out = makeCanvas(nw, nh);
        var octx = out.getContext('2d');

        if (state.dirty) {
            octx.drawImage(state.base, 0, 0, nw, nh);
        } else {
            octx.drawImage(state.image, 0, 0, nw, nh);
        }

        if (state.strokes.length) {
            renderNow();
            var layer = makeCanvas(nw, nh);
            var lctx = layer.getContext('2d');
            lctx.drawImage(state.temp, 0, 0, nw, nh);
            octx.drawImage(layer, 0, 0);
        }
        return out;
    }

    function exportBlob(canvas) {
        return new Promise(function (resolve, reject) {
            canvas.toBlob(function (blob) {
                if (blob) resolve(blob);
                else reject(new Error('导出失败'));
            }, 'image/png');
        });
    }

    async function copyResult() {
        var canvas = buildExportCanvas();
        if (!canvas) return;
        try {
            var blob = await exportBlob(canvas);
            if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
                toast('此处不支持剪贴板图片复制');
                return;
            }
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
            toast('已复制处理后的图片');
        } catch (e) {
            toast('复制失败：' + (e && e.message ? e.message : '未知错误'));
        }
    }

    function downloadResult() {
        var canvas = buildExportCanvas();
        if (!canvas) return;
        var name = 'image-blurred.png';
        canvas.toBlob(function (blob) {
            if (!blob) {
                toast('导出失败');
                return;
            }
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = name;
            a.click();
            setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
            toast('已开始下载处理后的图片');
        }, 'image/png');
    }

    /**
     * 「还原原图」：丢掉所有笔触和合并结果，回到刚打开时的样子。
     */
    function resetToOriginal() {
        if (!state.image) return;
        state.strokes = [];
        state.undo.length = 0;
        state.redo.length = 0;
        state.strokeCount = 0;
        state.dirty = false;
        state.baseCtx.clearRect(0, 0, state.work.w, state.work.h);
        state.baseCtx.drawImage(state.image, 0, 0, state.work.w, state.work.h);
        rebuildMask();
        updateBlurred();
        renderNow();
        updateUI();
        toast('已还原为原图');
    }

    /**
     * 「应用到图库」：把处理后的图片作为一张新图存进图库。
     *
     * 走的是图库自己的导入接口（/api/upload-files），所以入库之后
     * 缩略图、主色、尺寸这些元数据都是现成的流程算的 —— 跟手动
     * 拖一张图进来完全一样。
     */
    async function applyToGallery() {
        if (state.applying) return;
        var canvas = buildExportCanvas();
        if (!canvas) {
            toast('还没有可应用的处理结果');
            return;
        }
        state.applying = true;
        updateUI();
        try {
            var blob = await exportBlob(canvas);
            var baseName = (state.filename || 'image').replace(/\.[^.]+$/, '') || 'image';
            var file = new File([blob], baseName + '-blurred.png', { type: 'image/png' });

            var form = new FormData();
            form.append('files', file);
            var url = '/api/upload-files';
            if (state.folderId) url += '?folder_id=' + state.folderId;

            var r = await fetch(url, { method: 'POST', body: form });
            var d = await r.json().catch(function () { return {}; });
            if (!r.ok) throw new Error(d.error || d.detail || '导入失败');

            toast('正在导入图库…');
            /* 导入是后台任务，等它跑完再刷新列表。 */
            await waitForImport(d.id);
            if (typeof global.refreshGallery === 'function') global.refreshGallery();
            toast('已应用到图库');
            /* 应用成功后直接退出预览、回到图库界面（closeLightbox 会顺带
               关画笔、收横条与竖栏并刷新列表）。 */
            if (typeof global.closeLightbox === 'function') global.closeLightbox();
        } catch (e) {
            toast('应用到图库失败：' + (e && e.message ? e.message : '未知错误'));
        } finally {
            state.applying = false;
            updateUI();
        }
    }

    /**
     * 等一次导入任务跑完。
     *
     * /api/upload-files 只是把文件排进队列，真正的入库在后台做，所以
     * 这里轮询到任务结束为止。
     */
    function waitForImport(jobId) {
        if (!jobId) return Promise.resolve();
        return new Promise(function (resolve, reject) {
            var tries = 0;
            var timer = setInterval(function () {
                tries += 1;
                fetch('/api/import-jobs/' + jobId).then(function (r) {
                    return r.json();
                }).then(function (job) {
                    if (job.status === 'done') {
                        clearInterval(timer);
                        resolve(job);
                    } else if (job.status === 'error') {
                        clearInterval(timer);
                        reject(new Error(job.error || '导入失败'));
                    } else if (tries > 300) {
                        clearInterval(timer);
                        reject(new Error('导入超时'));
                    }
                }).catch(function () {
                    /* 网络抖一下就再试，别急着报错。 */
                    if (tries > 300) {
                        clearInterval(timer);
                        reject(new Error('导入超时'));
                    }
                });
            }, 700);
        });
    }

    /* ══════════════════════════════════════════════════════════════════
       十、事件（一次性绑定）
       ══════════════════════════════════════════════════════════════════ */

    function bindCanvasEvents() {
        if (state.canvasListenersBound) return;
        state.canvasListenersBound = true;

        var canvas = document.getElementById('lb-blur-canvas');
        if (!canvas || !canvas.addEventListener) return;

        canvas.addEventListener('mousedown', function (e) {
            if (e.button !== 0) return;
            /* 别让这次点击冒到外层去把预览关掉。 */
            e.preventDefault();
            e.stopPropagation();
            beginStroke(e.clientX, e.clientY);
        });

        canvas.addEventListener('mousemove', function (e) {
            updateCursor(e.clientX, e.clientY);
            if (state.cursorEl) state.cursorEl.style.display = 'block';
            extendStroke(e.clientX, e.clientY);
        });

        canvas.addEventListener('mouseleave', function () {
            hideCursor();
            if (state.painting) endStroke();
        });

        canvas.addEventListener('touchstart', function (e) {
            e.preventDefault();
            var t = e.touches && e.touches[0];
            if (!t) return;
            beginStroke(t.clientX, t.clientY);
        }, { passive: false });

        canvas.addEventListener('touchmove', function (e) {
            e.preventDefault();
            var t = e.touches && e.touches[0];
            if (!t) return;
            extendStroke(t.clientX, t.clientY);
        }, { passive: false });

        canvas.addEventListener('touchend', function () {
            if (state.painting) endStroke();
        });

        /* 鼠标在画布外松开也要结束这一笔。 */
        document.addEventListener('mouseup', function () {
            if (state.painting) endStroke();
        });
    }

    function bindEvents() {
        if (state.listenersBound) return;
        state.listenersBound = true;

        document.addEventListener('keydown', function (e) {
            if (!state.ready && !state.pendingSetup) return;
            var t = e.target;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;

            var key = e.key ? e.key.toLowerCase() : '';
            if (key === 'b' && !(e.metaKey || e.ctrlKey)) {
                /* 按快捷键就等于打开工具 —— 面板收着的时候按 B 应该有反应。 */
                closeMenu();
                setTool('blur');
                setMode('paint');
                setEnabled(true);
            } else if (key === 'e' && !(e.metaKey || e.ctrlKey)) {
                closeMenu();
                setTool('blur');
                setMode('erase');
                setEnabled(true);
            } else if (e.key === '[') {
                state.brushSize = clamp(state.brushSize - 8, 12, 180);
                syncRange('lb-tool-size', state.brushSize);
                updateUI();
            } else if (e.key === ']') {
                state.brushSize = clamp(state.brushSize + 8, 12, 180);
                syncRange('lb-tool-size', state.brushSize);
                updateUI();
            } else if ((e.metaKey || e.ctrlKey) && key === 'z') {
                e.preventDefault();
                if (e.shiftKey) redo(); else undo();
            } else if (e.code === 'Space' && !e.repeat) {
                e.preventDefault();
                state.compare = true;
                scheduleRender(false);
            }
        });

        document.addEventListener('keyup', function (e) {
            if (e.code === 'Space' && state.compare) {
                state.compare = false;
                scheduleRender(false);
            }
        });
    }

    function syncRange(id, value) {
        var el = document.getElementById(id);
        if (el) el.value = value;
    }

    /* ══════════════════════════════════════════════════════════════════
       导出对象
       ══════════════════════════════════════════════════════════════════ */

    var api = {
        sidebarHTML: sidebarHTML,
        bindUI: bindUI,
        open: open,
        close: close,
        setTool: setTool,
        setMode: setMode,
        setEnabled: setEnabled,
        toggleEnabled: toggleEnabled,
        openMenu: openMenu,
        closeMenu: closeMenu,
        undo: undo,
        redo: redo,
        clearStrokes: clearStrokes,
        mergeLayers: mergeLayers,
        copyResult: copyResult,
        downloadResult: downloadResult,
        applyToGallery: applyToGallery,
        resetToOriginal: resetToOriginal,
        state: state,
        internals: {
            computeWorkSize: computeWorkSize,
            strokeSegment: strokeSegment,
            dabAlpha: dabAlpha,
            stepForRadius: stepForRadius,
            blurRadius: blurRadius,
            updateBlurred: updateBlurred,
            renderNow: renderNow,
            canvasPoint: canvasPoint,
            viewScale: viewScale,
            brushRadius: brushRadius,
            beginStroke: beginStroke,
            extendStroke: extendStroke,
            endStroke: endStroke,
            rebuildMask: rebuildMask,
            cloneStroke: cloneStroke,
            undo: undo,
            redo: redo,
            clearStrokes: clearStrokes,
            mergeLayers: mergeLayers,
        },
    };

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', function () {
                bindEvents();
                bindCanvasEvents();
            });
        } else {
            bindEvents();
            bindCanvasEvents();
        }
    }

    global.MagpieBlurTool = api;
})(typeof window !== 'undefined' ? window : this);
