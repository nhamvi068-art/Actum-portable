/* Layer workbench — one composite picture, draggable layers, and a
   collapsible layer drawer or a horizontal bottom dock.

   mount(stageEl, layers, options) replaces the stage content with the
   composite stack and fills a control panel: options.dockEl for a bottom
   toolbar under the lightbox picture, options.drawerEl for an external side
   drawer, or an auto-created drawer when neither is given.
   destroy() restores the original children and empties the control panel.

   Layout: side drawer on the left / picture in the middle for drawer hosts;
   picture in the middle / horizontal toolbar below for dockEl.

   Modes: 'all' (composite, default), 'solo' (others dimmed), 'isolate'
   (only the selection, over a checkerboard) and 'explode' (3D
   perspective stack).

   Interactions:
   * drag a hotspot (or the selected layer picture) to move the selected
     layer; the offset snaps to the original position within 0.8% and
     purple guide lines show while snapped. Double-click a layer to put
     it back.
   * drag a list row onto another row to restack the layers.
   * Shift+arrow keys nudge the selected layer.
   * undo / redo (Ctrl/Cmd+Z, Ctrl/Cmd+Shift+Z) covers offsets, opacity,
     visibility, lock, order and selection.
   * hold 对比原图 to show the original composite; cycle the canvas
     backdrop between checkerboard, light and dark.
   * no zoom: the picture always fits the stage. */
(function (global) {
    'use strict';

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return {'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'}[c];
        });
    }

    function layerSrc(layer) {
        if (layer && layer.imageId) return '/api/file/' + encodeURIComponent(layer.imageId);
        return (layer && layer.url) || '';
    }
    function thumbSrc(layer) {
        if (layer && layer.imageId) return '/api/thumb/' + encodeURIComponent(layer.imageId) + '?w=160';
        return (layer && layer.url) || '';
    }
    function pct(n) { return (Math.max(-1, Math.min(1, Number(n) || 0)) * 100).toFixed(3) + '%'; }

    /* The stable identity of a layer: the server's key when present,
       else derived from what the layer is. Never the array index. */
    function layerKey(layer, i) {
        if (layer && layer.key) return String(layer.key);
        if (layer && layer.imageId) return 'id:' + layer.imageId;
        if (layer && layer.layerFile) return 'file:' + layer.layerFile;
        return 'pos:' + i;
    }

    function rect4(v) {
        if (!Array.isArray(v) || v.length !== 4) return null;
        var r = [Number(v[0]), Number(v[1]), Number(v[2]), Number(v[3])];
        if (r.some(function (n) { return !isFinite(n); }) || r[2] <= 0 || r[3] <= 0) return null;
        return r;
    }
    /* Where the whole layer image sits on the canvas ([x,y,w,h] 0..1).
       The server computes this once (magpie/layers.py); the frontend only
       reads it so the two can never disagree. */
    function placementOf(layer) {
        return rect4(layer && layer.placement) || [0, 0, 1, 1];
    }
    /* The visible content region on the canvas (hotspot rect). */
    function contentOf(layer, i) {
        var bb = rect4(layer && layer.bbox);
        if (bb) return bb;
        var p = placementOf(layer), crop = rect4(layer && layer.crop);
        if (crop) return [p[0] + crop[0] * p[2], p[1] + crop[1] * p[3], crop[2] * p[2], crop[3] * p[3]];
        return p;
    }
    /* The background is the layer the server marked as filling the
       canvas, never simply the first row. */
    function backgroundOf(layers) {
        for (var i = 0; i < layers.length; i++) {
            if (layers[i] && layers[i].role === 'background') return layers[i];
        }
        return layers[0] || {};
    }

    var EYE_ON = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7S1 12 1 12z"/><circle cx="12" cy="12" r="3"/></svg>';
    var EYE_OFF = '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M17.94 17.94A10.6 10.6 0 0 1 12 19c-7 0-11-7-11-7a17.6 17.6 0 0 1 4.06-4.94M9.9 4.24A9.4 9.4 0 0 1 12 4c7 0 11 8 11 8a17.7 17.7 0 0 1-2.16 3.19M14.12 14.12A3 3 0 1 1 9.88 9.88"/><line x1="2" y1="2" x2="22" y2="22"/></svg>';
    var LOCK_ON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>';
    var LOCK_OFF = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.5-1.9"/></svg>';
    var UNDO_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 14l-4-4 4-4m-4 4h11a4 4 0 0 1 0 8h-1"/></svg>';
    var REDO_ICON = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 14l4-4-4-4m4 4H8a4 4 0 0 0 0 8h1"/></svg>';

    var SNAP = 0.008; /* 0.8% of the canvas snaps to the original position */

    function mount(stageEl, layers, options) {
        options = options || {};
        if (!stageEl || !Array.isArray(layers) || layers.length < 2) return null;
        destroy(stageEl);

        var sorted = layers.slice().sort(function (a, b) {
            return (Number(a.zIndex) || 0) - (Number(b.zIndex) || 0);
        });
        var original = Array.prototype.slice.call(stageEl.childNodes);

        var externalDrawer = options.drawerEl || null;
        var externalDock = options.dockEl || null;
        var isDock = !!externalDock;
        var panelEl = isDock ? externalDock : externalDrawer;
        if (panelEl) {
            panelEl.innerHTML = '';
            panelEl.classList.remove('is-collapsed');
        }
        /* An externally docked panel is opened by its host, not by the
           component's own toggle. */
        var canToggle = !panelEl;

        var state = {
            el: stageEl, original: original, layers: sorted,
            selected: -1, anchor: -1, selection: [], hovered: -1, mode: options.mode || 'all',
            hidden: sorted.map(function (l) { return !!(l && l.hidden); }),
            locked: sorted.map(function (l) { return !!(l && l.locked); }),
            offsets: sorted.map(function (l) {
                var o = l && l.offset;
                return (Array.isArray(o) && o.length === 2)
                    ? { x: Number(o[0]) || 0, y: Number(o[1]) || 0 } : { x: 0, y: 0 };
            }),
            opacities: sorted.map(function (l) {
                var o = l && l.opacity;
                return (typeof o === 'number' && isFinite(o)) ? Math.max(0, Math.min(1, o)) : 1;
            }),
            scales: sorted.map(function (l) {
                var s = l && l.scale;
                return (Array.isArray(s) && s.length === 2 && isFinite(Number(s[0])) && isFinite(Number(s[1])))
                    ? { x: Number(s[0]) || 1, y: Number(s[1]) || 1 } : { x: 1, y: 1 };
            }),
            rotations: sorted.map(function (l) {
                var r = l && l.rotation;
                return (typeof r === 'number' && isFinite(r)) ? r : 0;
            }),
            sourceImg: null,
            imgs: [], hotspots: [], listItems: [], listEl: null, root: null, infoEl: null,
            drawer: externalDrawer, dock: externalDock, isDock: isDock,
            ownsDrawer: false, drawerOpen: options.drawer !== false,
            backdrop: 'checker', compare: false,
            depth: 64, pitch: 20, yaw: 22,
            history: [], historyIdx: -1, dirty: false,
            drag: null, orbit: null, listDrag: -1, keyHandler: null,
        };

        function idxOf(layer) { return sorted.indexOf(layer); }

        var root = document.createElement('div');
        root.className = 'lp-root';

        /* ── Drawer ─────────────────────────────────────────────── */
        var drawer = externalDrawer;
        if (!drawer && options.drawer !== false && options.list !== false) {
            drawer = document.createElement('aside');
            drawer.className = 'lp-drawer';
            state.ownsDrawer = true;
        }
        state.drawer = drawer;

        var stageCol = document.createElement('div');
        stageCol.className = 'lp-stage-col';

        var stack = document.createElement('div');
        stack.className = 'lp-stack lp-bg-checker';        /* The stack is the canvas: pin its aspect ratio to the background
           picture so percentage placements line up at any size. */
        var bgLayer = backgroundOf(sorted);
        var canvasW = Number(options.canvasWidth || bgLayer.width) || 0;
        var canvasH = Number(options.canvasHeight || bgLayer.height) || 0;
        if ((!canvasW || !canvasH) && stageEl.querySelector) {
            var origImg = stageEl.querySelector('img');
            if (origImg) {
                canvasW = canvasW || origImg.naturalWidth || 0;
                canvasH = canvasH || origImg.naturalHeight || 0;
            }
        }
        /* Fit the composite stack inside the available stage height while
           preserving the picture's exact aspect ratio. Setting BOTH width
           and max-height lets CSS clamp the height alone and squash the
           image; setting height alone and letting aspect-ratio derive the
           width always keeps the original proportions. */
        function fitStack() {
            if (!canvasW || !canvasH) return;
            var availH = parseFloat(getComputedStyle(document.documentElement)
                .getPropertyValue('--lb-edit-stage-h')) || 0;
            var maxW = Math.max(160, window.innerWidth - (stageEl.classList.contains('lp-host') ? 140 : 48));
            var hostH = availH || (stageEl.classList.contains('lp-host')
                ? Math.max(240, window.innerHeight - 250)
                : Math.round(window.innerHeight * 0.82));
            var fitH = Math.min(hostH, maxW * (canvasH / canvasW));
            stack.style.height = Math.floor(fitH) + 'px';
            stack.style.width = 'auto';
            stack.style.maxHeight = 'none';
        }
        if (canvasW > 0 && canvasH > 0) {
            stack.style.aspectRatio = canvasW + ' / ' + canvasH;
            fitStack();
            state.fitStack = fitStack;
        }
        var _sourceId = options.sourceImageId || (bgLayer && bgLayer.sourceImageId) || null;
        if (_sourceId) {
            var _srcImg = document.createElement('img');
            _srcImg.className = 'lp-layer lp-source';
            _srcImg.alt = '原图';
            _srcImg.draggable = false;
            _srcImg.style.left = '0%'; _srcImg.style.top = '0%';
            _srcImg.style.width = '100%'; _srcImg.style.height = '100%';
            _srcImg.style.zIndex = '0';
            _srcImg.src = '/api/file/' + encodeURIComponent(_sourceId);
            stack.appendChild(_srcImg);
            state.sourceImg = _srcImg;
        }
        sorted.forEach(function (layer, i) {
            var img = document.createElement('img');
            img.className = 'lp-layer';
            img.alt = layer.name || '';
            img.draggable = false;
            img.setAttribute('data-layer-index', String(i));
            img.addEventListener('pointerdown', function (ev) { startDrag(ev, layer, img); });
            img.addEventListener('dblclick', function () { resetOffset(layer, true); });
            stack.appendChild(img);
            state.imgs.push(img);

            var content = contentOf(layer, i);
            if (Array.isArray(content) && content.length === 4) {
                var hs = document.createElement('button');
                hs.type = 'button';
                hs.className = 'lp-hotspot';
                hs.style.width = pct(content[2]);
                hs.style.height = pct(content[3]);
                hs.style.left = pct(content[0]);
                hs.style.top = pct(content[1]);
                hs.title = (layer.name || ('图层 ' + i)) + ' · 拖动移动，双击复位';
                hs.setAttribute('aria-label', layer.name || ('图层 ' + i));
                hs.__layer = layer;
                hs.addEventListener('pointerdown', function (ev) { startDrag(ev, layer, hs); });
                hs.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    /* The picture never changes the selection: layers are
                       picked in the layer list. */
                });
                hs.addEventListener('dblclick', function (ev) {
                    ev.stopPropagation();
                    resetOffset(layer, true);
                });
                hs.addEventListener('mouseenter', function () { hover(idxOf(layer)); });
                hs.addEventListener('mouseleave', function () { hover(-1); });
                hs.addEventListener('focus', function () { hover(idxOf(layer)); });
                hs.addEventListener('blur', function () { hover(-1); });
                hs.addEventListener('dblclick', function (ev) {
                    if (state.mode !== 'explode') return;
                    ev.stopPropagation();
                    ev.preventDefault();
                });
                stack.appendChild(hs);
                state.hotspots[i] = hs;
            } else {
                state.hotspots[i] = null;
            }
            var src = layerSrc(layer);
            if (src) img.src = src;
            if (layer && layer.missing) {
                /* A cut-out that failed to download keeps its slot: show
                   a labelled placeholder instead of an empty picture. */
                img.classList.add('is-missing');
                img.alt = (layer.name || ('图层 ' + i)) + '（下载失败）';
                img.removeAttribute('src');
                var badge = document.createElement('span');
                badge.className = 'lp-layer__missing';
                badge.textContent = (layer.name || ('图层 ' + i)) + ' · 未下载';
                stack.appendChild(badge);
                state.missingBadges = state.missingBadges || [];
                state.missingBadges[i] = badge;
            }
        });

        /* Snap guides + selection info live over the picture. */
        var snapV = document.createElement('div');
        snapV.className = 'lp-snap-v';
        var snapH = document.createElement('div');
        snapH.className = 'lp-snap-h';
        stack.appendChild(snapV);
        stack.appendChild(snapH);

        var info = document.createElement('div');
        info.className = 'lp-info';
        info.hidden = true;
        stack.appendChild(info);
        state.infoEl = info;

        /* Photoshop-style free transform box around the selected layer:
           eight scale handles, a rotation handle and a move surface. */
        var tf = document.createElement('div');
        tf.className = 'lp-transform';
        tf.hidden = true;
        var HANDLES = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
        HANDLES.forEach(function (dir) {
            var h = document.createElement('span');
            h.className = 'lp-transform__handle lp-transform__handle--' + dir;
            h.setAttribute('data-handle', dir);
            h.addEventListener('pointerdown', function (ev) { startTransform(ev, dir); });
            tf.appendChild(h);
        });
        var rot = document.createElement('span');
        rot.className = 'lp-transform__handle lp-transform__handle--rotate';
        rot.setAttribute('data-handle', 'rotate');
        rot.title = '旋转';
        rot.addEventListener('pointerdown', function (ev) { startTransform(ev, 'rotate'); });
        tf.appendChild(rot);
        stack.appendChild(tf);
        state.tf = tf;

        /* Compare overlay: the original picture on top of the working
           stack while 对比原图 is held. */
        var compareImg = document.createElement('img');
        compareImg.className = 'lp-compare-source';
        compareImg.alt = '原图';
        compareImg.draggable = false;
        if (_sourceId) compareImg.src = '/api/file/' + encodeURIComponent(_sourceId);
        stack.appendChild(compareImg);
        state.compareImg = compareImg;

        stageCol.appendChild(stack);
        state.stack = stack;

        /* In 3D explode mode the stage is a camera: dragging anywhere on
           the background orbits the perspective stack. */
        stageCol.addEventListener('pointerdown', startOrbit);
        stageCol.addEventListener('dblclick', function (ev) {
            if (state.mode !== 'explode') return;
            if (ev.target && ev.target.closest && ev.target.closest('.lp-transform__handle')) return;
            resetCamera();
        });

        /* ── Toolbar under the picture (drawer hosts only) ───────── */
        var toolbar = null, compareBtn = null, backdropBtn = null, toggleBtn = null;
        if (!isDock) {
            toolbar = document.createElement('div');
            toolbar.className = 'lp-toolbar';
            toolbar.innerHTML =
                '<button type="button" class="lp-compare" title="按住查看原始合成图">按住对比原图</button>' +
                '<button type="button" class="lp-backdrop" title="切换透明画布底色">' +
                  '<span class="lp-backdrop__dot"></span><span class="lp-backdrop__label">棋盘格</span>' +
                '</button>' +
                (drawer && canToggle ? '<button type="button" class="lp-drawer-toggle" title="展开 / 收起图层栏 (L)">图层栏</button>' : '');
            stageCol.appendChild(toolbar);
            compareBtn = toolbar.querySelector('.lp-compare');
            backdropBtn = toolbar.querySelector('.lp-backdrop');
            toggleBtn = toolbar.querySelector('.lp-drawer-toggle');
        }
        if (!isDock && compareBtn) {
            function setCompare(on) {
                state.compare = !!on;
                root.classList.toggle('is-comparing', state.compare);
                compareBtn.classList.toggle('is-on', state.compare);
                if (!state.sourceImg) {
                    if (state.compare) {
                        state._compareBackup = {
                            offsets: state.offsets.map(function (o) { return { x: o.x, y: o.y }; }),
                            scales: state.scales.map(function (s) { return { x: s.x, y: s.y }; }),
                            rotations: state.rotations.slice(),
                        };
                        state.offsets = state.offsets.map(function () { return { x: 0, y: 0 }; });
                        state.scales = state.scales.map(function () { return { x: 1, y: 1 }; });
                        state.rotations = state.rotations.map(function () { return 0; });
                        sorted.forEach(function (_l, i) { layoutLayer(i); });
                    } else if (state._compareBackup) {
                        state.offsets = state._compareBackup.offsets;
                        state.scales = state._compareBackup.scales;
                        state.rotations = state._compareBackup.rotations;
                        state._compareBackup = null;
                        sorted.forEach(function (_l, i) { layoutLayer(i); });
                    }
                }
            }
            compareBtn.addEventListener('pointerdown', function (ev) { ev.preventDefault(); setCompare(true); });
            compareBtn.addEventListener('pointerup', function () { setCompare(false); });
            compareBtn.addEventListener('pointerleave', function () { setCompare(false); });
            compareBtn.addEventListener('pointercancel', function () { setCompare(false); });
        }
        if (!isDock && backdropBtn) backdropBtn.addEventListener('click', cycleBackdrop);

        /* Dock hosts put 对比原图 / 底色 in the bottom dock itself instead. */
        function bindCompare(btn) {
            if (!btn) return;
            function setCompare(on) {
                state.compare = !!on;
                root.classList.toggle('is-comparing', state.compare);
                btn.classList.toggle('is-on', state.compare);
                if (!state.sourceImg) {
                    if (state.compare) {
                        state._compareBackup = {
                            offsets: state.offsets.map(function (o) { return { x: o.x, y: o.y }; }),
                            scales: state.scales.map(function (s) { return { x: s.x, y: s.y }; }),
                            rotations: state.rotations.slice(),
                        };
                        state.offsets = state.offsets.map(function () { return { x: 0, y: 0 }; });
                        state.scales = state.scales.map(function () { return { x: 1, y: 1 }; });
                        state.rotations = state.rotations.map(function () { return 0; });
                        sorted.forEach(function (_l, i) { layoutLayer(i); });
                    } else if (state._compareBackup) {
                        state.offsets = state._compareBackup.offsets;
                        state.scales = state._compareBackup.scales;
                        state.rotations = state._compareBackup.rotations;
                        state._compareBackup = null;
                        sorted.forEach(function (_l, i) { layoutLayer(i); });
                    }
                }
            }
            btn.addEventListener('pointerdown', function (ev) { ev.preventDefault(); setCompare(true); });
            btn.addEventListener('pointerup', function () { setCompare(false); });
            btn.addEventListener('pointerleave', function () { setCompare(false); });
            btn.addEventListener('pointercancel', function () { setCompare(false); });
        }
        function bindBackdrop(btn) {
            if (!btn) return;
            btn.addEventListener('click', cycleBackdrop);
        }

        if (drawer) {
            if (state.ownsDrawer) root.appendChild(drawer);
            if (toggleBtn) toggleBtn.addEventListener('click', function () { toggleDrawer(); });
        }
        root.appendChild(stageCol);

        if (isDock && externalDock) {
            externalDock.innerHTML =
                '<div class="layer-dock blur-dock">' +
                  '<div class="blur-dock__row layer-dock__strip-row">' +
                    '<span class="blur-dock__label layer-dock__count">图层 · ' + sorted.length + '</span>' +
                    '<div class="lp-strip" id="lp-strip" role="listbox" aria-label="图层列表"></div>' +
                  '</div>' +
                  '<div class="blur-dock__row blur-dock__row--params layer-dock__controls">' +
                    '<div class="lb-bottom-seg blur-dock__seg layer-dock__modes" role="group" aria-label="预览模式">' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn" data-lp-mode="all" title="显示合成后的整图">全部</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn" data-lp-mode="isolate" title="只显示选中图层">仅此层</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn" data-lp-mode="solo" title="突出选中图层，其余图层减弱">Solo</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn" data-lp-mode="explode" title="3D 透视拆解">3D</button>' +
                    '</div>' +
                    '<span class="blur-dock__divider"></span>' +
                    '<div class="layer-dock__actions">' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-undo" title="撤销 (Ctrl+Z)" disabled>' + UNDO_ICON + '</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-redo" title="重做 (Ctrl+Shift+Z)" disabled>' + REDO_ICON + '</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-compare" title="按住查看原始合成图">按住对比原图</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-backdrop" title="切换透明画布底色">' +
                        '<span class="lp-backdrop__dot"></span><span class="lp-backdrop__label">棋盘格</span>' +
                      '</button>' +
                    '</div>' +
                    '<div class="blur-dock__field lp-camera-depth" title="拖动调整 3D 图层间距">' +
                      '<span class="blur-dock__label">深度</span>' +
                      '<input type="range" class="blur-dock__range lp-depth" min="0" max="100" value="50" aria-label="3D 图层深度">' +
                      '<span class="blur-dock__val lp-depth__val">50%</span>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-camera-reset" title="复位 3D 视角">视角复位</button>' +
                    '</div>' +
                    '<span class="layer-dock__spacer"></span>' +
                    '<div class="blur-dock__field layer-dock__prop">' +
                      '<span class="blur-dock__label lp-props__name">未选择图层</span>' +
                      '<input type="range" class="blur-dock__range lp-props__opacity" min="0" max="100" value="100" aria-label="选中图层不透明度">' +
                      '<span class="blur-dock__val lp-props__val">100%</span>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-props__reset" title="复位该层偏移与不透明度">复位</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-props__export" title="导出该层透明 PNG">导出 PNG</button>' +
                    '</div>' +
                  '</div>' +
                  '<div class="blur-dock__row blur-dock__row--actions layer-dock__foot">' +
                    '<span class="blur-dock__hint">Ctrl/⌘ 点击加选 · Shift 连选 · 拖动换序 · 双击仅此层</span>' +
                    '<div class="blur-dock__actions">' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-save" title="保存全部图层状态">保存对齐</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-export" title="导出合成后的整图">导出合成图</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-save-library" title="把合成图存回图库">存回图库</button>' +
                      '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-reset-all" title="复位全部偏移">重置全部</button>' +
                      (typeof options.onResplit === 'function'
                        ? '<button type="button" class="lb-seg-btn blur-dock__seg-btn lp-resplit" title="重新拆分图层">重新拆分</button>'
                        : '') +
                    '</div>' +
                  '</div>' +
                '</div>';
        }

        /* ── Panel content ─────────────────────────────────────── */
        var panel = isDock ? externalDock : drawer;
        var drawerEls = {};
        if (panel) {
            if (!isDock) {
                panel.innerHTML =
                    '<div class="lp-drawer__head">' +
                      '<div class="lp-drawer__title-row">' +
                        '<span class="lp-list__title">图层 · ' + sorted.length + '</span>' +
                        '<span class="lp-actions">' +
                          '<button type="button" class="lp-undo" title="撤销 (Ctrl+Z)" disabled>' + UNDO_ICON + '</button>' +
                          '<button type="button" class="lp-redo" title="重做 (Ctrl+Shift+Z)" disabled>' + REDO_ICON + '</button>' +
                          '<button type="button" class="lp-collapse" title="收起图层栏 (L)">‹</button>' +
                        '</span>' +
                      '</div>' +
                      '<span class="lp-modes" role="group" aria-label="预览模式">' +
                        '<button type="button" data-lp-mode="all" title="显示合成后的整图">全部</button>' +
                        '<button type="button" data-lp-mode="isolate" title="只显示选中图层">仅此层</button>' +
                        '<button type="button" data-lp-mode="solo" title="突出选中图层，其余图层减弱">Solo</button>' +
                        '<button type="button" data-lp-mode="explode" title="3D 透视拆解">3D</button>' +
                      '</span>' +
                    '</div>' +
                    '<div class="lp-list" role="listbox" aria-label="图层列表"></div>' +
                    '<div class="lp-props">' +
                      '<div class="lp-props__head"><span class="lp-props__name">未选择图层</span>' +
                        '<span class="lp-props__ops">' +
                          '<button type="button" class="lp-props__reset" title="复位该层偏移与不透明度">复位</button>' +
                          '<button type="button" class="lp-props__export" title="导出该层透明 PNG">导出 PNG</button>' +
                        '</span>' +
                      '</div>' +
                      '<label class="lp-props__row"><span>不透明</span>' +
                        '<input type="range" class="lp-opacity lp-props__opacity" min="0" max="100" value="100" aria-label="选中图层不透明度">' +
                        '<span class="lp-props__val">100%</span>' +
                      '</label>' +
                    '</div>' +
                    '<div class="lp-drawer__foot">' +
                      '<button type="button" class="lp-save" title="保存全部图层状态">保存对齐</button>' +
                      '<button type="button" class="lp-export" title="导出合成后的整图">导出合成图</button>' +
                      '<button type="button" class="lp-save-library" title="把合成图存回图库">存回图库</button>' +
                      '<button type="button" class="lp-reset-all" title="复位全部偏移">重置全部</button>' +
                    '</div>';
            }
            drawerEls.undo = panel.querySelector('.lp-undo');
            drawerEls.redo = panel.querySelector('.lp-redo');
            drawerEls.save = panel.querySelector('.lp-save');
            drawerEls.export = panel.querySelector('.lp-export');
            drawerEls.saveLibrary = panel.querySelector('.lp-save-library');
            drawerEls.resetAll = panel.querySelector('.lp-reset-all');
            drawerEls.resplit = panel.querySelector('.lp-resplit');
            drawerEls.propsName = panel.querySelector('.lp-props__name');
            drawerEls.propsOpacity = panel.querySelector('.lp-props__opacity');
            drawerEls.propsVal = panel.querySelector('.lp-props__val');
            drawerEls.propsReset = panel.querySelector('.lp-props__reset');
            drawerEls.propsExport = panel.querySelector('.lp-props__export');
            drawerEls.count = panel.querySelector('.lp-list__title');
            drawerEls.collapse = panel.querySelector('.lp-collapse');
            drawerEls.compare = panel.querySelector('.lp-compare');
            drawerEls.backdrop = panel.querySelector('.lp-backdrop');
            drawerEls.depth = panel.querySelector('.lp-depth');
            drawerEls.depthVal = panel.querySelector('.lp-depth__val');
            drawerEls.depthField = panel.querySelector('.lp-camera-depth');
            drawerEls.cameraReset = panel.querySelector('.lp-camera-reset');

            if (isDock) {
                bindCompare(drawerEls.compare);
                bindBackdrop(drawerEls.backdrop);
            }
            if (drawerEls.depth) {
                drawerEls.depth.addEventListener('input', function () {
                    state.depth = Math.round(Number(drawerEls.depth.value) || 0);
                    apply();
                });
            }
            if (drawerEls.cameraReset) drawerEls.cameraReset.addEventListener('click', resetCamera);
            if (drawerEls.resplit) drawerEls.resplit.addEventListener('click', function (ev) {
                ev.stopPropagation();
                Promise.resolve(options.onResplit(drawerEls.resplit)).catch(function () {});
            });

            if (drawerEls.undo) drawerEls.undo.addEventListener('click', undo);
            if (drawerEls.redo) drawerEls.redo.addEventListener('click', redo);
            if (drawerEls.collapse) {
                if (!state.ownsDrawer) drawerEls.collapse.hidden = true;
                else drawerEls.collapse.addEventListener('click', function () { toggleDrawer(false); });
            }
            panel.querySelectorAll('[data-lp-mode]').forEach(function (btn) {
                btn.addEventListener('click', function () {
                    state.mode = btn.getAttribute('data-lp-mode');
                    apply();
                });
            });
            if (drawerEls.save) drawerEls.save.addEventListener('click', function (ev) {
                ev.stopPropagation();
                if (typeof options.onSaveState === 'function') {
                    Promise.resolve(options.onSaveState(currentState())).then(function () {
                        state.dirty = false;
                        drawerEls.save.textContent = '已保存';
                        setTimeout(function () { drawerEls.save.textContent = '保存对齐'; }, 1200);
                        syncChrome();
                    }).catch(function () { drawerEls.save.textContent = '保存失败'; });
                    return;
                }
                var offsets = {};
                state.offsets.forEach(function (o, i) { offsets[layerKey(sorted[i], i)] = [o.x, o.y]; });
                if (typeof options.onSaveOffsets === 'function') {
                    Promise.resolve(options.onSaveOffsets(offsets)).then(function () {
                        state.dirty = false;
                        drawerEls.save.textContent = '已保存';
                        setTimeout(function () { drawerEls.save.textContent = '保存对齐'; }, 1200);
                        syncChrome();
                    }).catch(function () { drawerEls.save.textContent = '保存失败'; });
                }
            });
            /* Export runs the save first: the picture on disk must be the
               one the user sees, never a stale state. */
            function saveThen(what) {
                var saving = typeof options.onSaveState === 'function'
                    ? Promise.resolve(options.onSaveState(currentState()))
                    : Promise.resolve();
                return saving.then(function () {
                    state.dirty = false;
                    syncChrome();
                    return what === 'library'
                        ? options.onSaveLibrary && options.onSaveLibrary()
                        : options.onExport && options.onExport();
                });
            }
            /* One button at a time: the label says what is happening while
               it runs and what happened right after, so a click is never
               silent. The button is disabled meanwhile to stop a second
               export from stacking on the first. */
            function runButton(btn, busy, ok, fail, work) {
                if (!btn || btn.disabled) return;
                var idle = btn.getAttribute('data-idle-label') || btn.textContent;
                btn.setAttribute('data-idle-label', idle);
                btn.disabled = true;
                btn.textContent = busy;
                Promise.resolve().then(work).then(function () {
                    btn.textContent = ok;
                }, function () {
                    btn.textContent = fail;
                }).then(function () {
                    setTimeout(function () {
                        btn.textContent = idle;
                        btn.disabled = false;
                    }, 1500);
                });
            }
            if (drawerEls.export) drawerEls.export.addEventListener('click', function (ev) {
                ev.stopPropagation();
                runButton(drawerEls.export, '导出中…', '已导出', '导出失败',
                    function () { return saveThen('download'); });
            });
            if (drawerEls.saveLibrary) drawerEls.saveLibrary.addEventListener('click', function (ev) {
                ev.stopPropagation();
                runButton(drawerEls.saveLibrary, '存回中…', '已存回', '保存失败',
                    function () { return saveThen('library'); });
            });
            if (drawerEls.resetAll) drawerEls.resetAll.addEventListener('click', function (ev) {
                ev.stopPropagation();
                state.offsets = state.offsets.map(function () { return { x: 0, y: 0 }; });
                state.opacities = state.opacities.map(function () { return 1; });
                state.scales = state.scales.map(function () { return { x: 1, y: 1 }; });
                state.rotations = state.rotations.map(function () { return 0; });
                sorted.forEach(function (_l, i) { layoutLayer(i); });
                pushHistory();
                apply();
            });
            if (drawerEls.propsOpacity) {
                drawerEls.propsOpacity.addEventListener('input', function () {
                    var at = state.selected;
                    if (at < 0) return;
                    state.opacities[at] = Number(drawerEls.propsOpacity.value) / 100;
                    if (drawerEls.propsVal) drawerEls.propsVal.textContent = drawerEls.propsOpacity.value + '%';
                    apply();
                });
                drawerEls.propsOpacity.addEventListener('change', function () { pushHistory(); });
            }
            if (drawerEls.propsReset) drawerEls.propsReset.addEventListener('click', function () {
                var at = state.selected;
                if (at < 0) return;
                state.offsets[at] = { x: 0, y: 0 };
                state.opacities[at] = 1;
                state.scales[at] = { x: 1, y: 1 };
                state.rotations[at] = 0;
                state.selection.forEach(function (k) {
                    if (k === at) return;
                    state.offsets[k] = { x: 0, y: 0 };
                    state.scales[k] = { x: 1, y: 1 };
                    state.rotations[k] = 0;
                    layoutLayer(k);
                });
                layoutLayer(at);
                pushHistory();
                apply();
            });
            if (drawerEls.propsExport) drawerEls.propsExport.addEventListener('click', function () {
                var at = state.selected;
                if (at < 0) return;
                var layer = sorted[at];
                if (typeof options.onCopyLayer === 'function') {
                    Promise.resolve(options.onCopyLayer(layer)).catch(function () {});
                    return;
                }
                var a = document.createElement('a');
                a.href = layerSrc(layer);
                a.download = (layer.name || ('layer-' + at)) + '.png';
                document.body.appendChild(a); a.click(); a.remove();
            });
        }

        /* ── Dragging a layer over the picture ─────────────────── */
        function startDrag(ev, layer, target) {
            if (ev.button !== undefined && ev.button !== 0) return;
            if (state.mode === 'explode') return;
            var i = idxOf(layer);
            if (i < 0) return;
            /* The picture never changes the selection: a layer is picked
               in the layer list. Pressing an unselected (or locked)
               layer here does nothing, a selected one can be moved. */
            if (state.locked[i] || state.selection.indexOf(i) < 0) return;
            var rect = stack.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            state.drag = {
                layer: layer, target: target,
                startX: ev.clientX, startY: ev.clientY,
                baseX: state.offsets[i].x, baseY: state.offsets[i].y,
                others: state.selection.filter(function (k) { return k !== i; }).map(function (k) {
                    return { i: k, x: state.offsets[k].x, y: state.offsets[k].y };
                }),
                rectW: rect.width, rectH: rect.height,
                moved: false,
            };
            state.justDragged = false;
            try { target.setPointerCapture(ev.pointerId); } catch (e) { /* noop */ }
            target.classList.add('is-dragging');
            target.addEventListener('pointermove', onDragMove);
            target.addEventListener('pointerup', onDragEnd);
            target.addEventListener('pointercancel', onDragEnd);
            if (ev.type === 'pointerdown') ev.preventDefault();
        }
        function onDragMove(ev) {
            var d = state.drag;
            if (!d) return;
            var dx = (ev.clientX - d.startX) / d.rectW;
            var dy = (ev.clientY - d.startY) / d.rectH;
            if (Math.abs(ev.clientX - d.startX) + Math.abs(ev.clientY - d.startY) > 3) d.moved = true;
            if (!d.moved) return;
            var i = idxOf(d.layer);
            var nx = clampOff(d.baseX + dx), ny = clampOff(d.baseY + dy);
            var nearX = Math.abs(nx) <= SNAP, nearY = Math.abs(ny) <= SNAP;
            if (nearX) nx = 0;
            if (nearY) ny = 0;
            snapV.classList.toggle('is-active', nearX);
            snapH.classList.toggle('is-active', nearY);
            state.offsets[i].x = nx;
            state.offsets[i].y = ny;
            layoutLayer(i);
            // the whole selection moves together, snapped as one
            d.others.forEach(function (o) {
                state.offsets[o.i].x = clampOff(o.x + (nx - d.baseX));
                state.offsets[o.i].y = clampOff(o.y + (ny - d.baseY));
                layoutLayer(o.i);
            });
            if (state.infoEl) {
                state.infoEl.hidden = false;
                state.infoEl.textContent = (d.layer.name || ('图层 ' + i)) +
                    ' · X:' + Math.round(nx * 100) + '% Y:' + Math.round(ny * 100) + '%' +
                    ((nearX || nearY) ? ' · 已对齐原位' : '');
            }
        }
        function onDragEnd(ev) {
            var d = state.drag;
            if (!d) return;
            d.target.classList.remove('is-dragging');
            d.target.removeEventListener('pointermove', onDragMove);
            d.target.removeEventListener('pointerup', onDragEnd);
            d.target.removeEventListener('pointercancel', onDragEnd);
            snapV.classList.remove('is-active');
            snapH.classList.remove('is-active');
            state.justDragged = d.moved;
            if (d.moved) {
                pushHistory();
                setTimeout(function () { state.justDragged = false; }, 50);
            }
            state.drag = null;
            apply();
        }
        function clampOff(v) { return Math.max(-1, Math.min(1, v)); }
        function resetOffset(layer, record) {
            var i = idxOf(layer);
            if (i < 0) return;
            if (state.locked[i]) return;
            state.offsets[i] = { x: 0, y: 0 };
            state.scales[i] = { x: 1, y: 1 };
            state.rotations[i] = 0;
            layoutLayer(i);
            if (record) pushHistory();
            if (state.selected === i) apply();
        }
        state.saveOffsets = function () {
            var offsets = {};
            state.offsets.forEach(function (o, i) { offsets[layerKey(sorted[i], i)] = [o.x, o.y]; });
            if (typeof options.onSaveOffsets === 'function') return options.onSaveOffsets(offsets);
            return Promise.resolve(offsets);
        };
        /* The whole editable state of the group, in stacking order.
           Saved by key so a restack can never move edits between
           layers. */
        function currentState() {
            return sorted.map(function (layer, i) {
                return {
                    key: layerKey(layer, i),
                    zIndex: i,
                    name: layer.name || '',
                    offset: [state.offsets[i].x, state.offsets[i].y],
                    scale: [state.scales[i].x, state.scales[i].y],
                    rotation: state.rotations[i] || 0,
                    opacity: state.opacities[i] == null ? 1 : state.opacities[i],
                    hidden: !!state.hidden[i],
                    locked: !!state.locked[i],
                };
            });
        }
        state.currentState = currentState;
        state.resetOffset = function (i) {
            if (sorted[i]) resetOffset(sorted[i], true);
        };

        /* Position one layer at its native placement; the user offset
           (drag / nudge) shifts both picture and hotspot together. */
        function layoutLayer(i) {
            var layer = sorted[i];
            var off = state.offsets[i];
            var p = placementOf(layer);
            var img = state.imgs[i];
            if (img) {
                img.style.left = pct(p[0] + off.x);
                img.style.top = pct(p[1] + off.y);
                img.style.width = pct(p[2]);
                img.style.height = pct(p[3]);
                img.style.transform = layerTransform(i);
                img.classList.toggle('is-moved', !!(off.x || off.y));
            }
            var hs = state.hotspots[i];
            var c = contentOf(layer, i);
            if (hs && Array.isArray(c) && c.length === 4) {
                hs.style.left = pct(c[0] + off.x);
                hs.style.top = pct(c[1] + off.y);
                hs.style.width = pct(c[2]);
                hs.style.height = pct(c[3]);
            }
            var badge = state.missingBadges && state.missingBadges[i];
            if (badge && Array.isArray(c) && c.length === 4) {
                badge.style.left = pct(c[0] + off.x + c[2] / 2);
                badge.style.top = pct(c[1] + off.y + c[3] / 2);
            }
            if (state.tf && state.selection.indexOf(i) >= 0) layoutTransform();
        }
        state.layoutLayer = layoutLayer;

        /* Scale + rotation of one layer (the 3D offset only in explode). */
        function layerTransform(i) {
            var s = state.scales[i] || { x: 1, y: 1 };
            var t = '';
            if (state.mode === 'explode') {
                var step = 12 + (state.depth / 100) * 116;
                var z = (i - (sorted.length - 1) / 2) * step;
                if (state.selection.indexOf(i) >= 0) z += 26;
                t = 'translateZ(' + z.toFixed(1) + 'px) ';
            }
            return t + 'rotate(' + (state.rotations[i] || 0) + 'deg) scale(' + s.x + ',' + s.y + ')';
        }

        /* ── Google Flow-style 3D camera orbit ───────────────────── */
        var DEFAULT_PITCH = 20, DEFAULT_YAW = 22;
        function setCamera(pitch, yaw) {
            state.pitch = Math.max(-55, Math.min(65, pitch));
            state.yaw = Math.max(-60, Math.min(60, yaw));
            stack.style.setProperty('--lp-pitch', state.pitch.toFixed(1) + 'deg');
            stack.style.setProperty('--lp-yaw', state.yaw.toFixed(1) + 'deg');
        }
        function resetCamera() {
            setCamera(DEFAULT_PITCH, DEFAULT_YAW);
        }
        state.resetCamera = resetCamera;

        function startOrbit(ev) {
            if (state.mode !== 'explode') return;
            if (ev.button !== undefined && ev.button !== 0) return;
            if (ev.target && ev.target.closest && ev.target.closest('.layer-dock, .lp-transform__handle')) return;
            state.orbit = { x: ev.clientX, y: ev.clientY, pitch: state.pitch, yaw: state.yaw };
            root.classList.add('is-orbiting');
            try { stageCol.setPointerCapture(ev.pointerId); } catch (e) { /* noop */ }
            stageCol.addEventListener('pointermove', onOrbitMove);
            stageCol.addEventListener('pointerup', onOrbitEnd);
            stageCol.addEventListener('pointercancel', onOrbitEnd);
            if (ev.type === 'pointerdown') ev.preventDefault();
        }
        function onOrbitMove(ev) {
            var o = state.orbit;
            if (!o) return;
            setCamera(o.pitch - (ev.clientY - o.y) * 0.28, o.yaw + (ev.clientX - o.x) * 0.32);
        }
        function onOrbitEnd() {
            if (!state.orbit) return;
            state.orbit = null;
            root.classList.remove('is-orbiting');
            stageCol.removeEventListener('pointermove', onOrbitMove);
            stageCol.removeEventListener('pointerup', onOrbitEnd);
            stageCol.removeEventListener('pointercancel', onOrbitEnd);
        }

        /* The free-transform frame hugs the selected layer's content:
           scaled by the layer's scale and rotated with it. */
        /* Union box of the selected layers, in canvas coordinates. */
        function groupBounds(indices) {
            var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
            indices.forEach(function (i) {
                var c = contentOf(sorted[i], i);
                if (!Array.isArray(c) || c.length !== 4) return;
                var o = state.offsets[i], s = state.scales[i] || { x: 1, y: 1 };
                var w = c[2] * s.x, h = c[3] * s.y;
                var cx = c[0] + o.x + c[2] / 2, cy = c[1] + o.y + c[3] / 2;
                x0 = Math.min(x0, cx - w / 2); y0 = Math.min(y0, cy - h / 2);
                x1 = Math.max(x1, cx + w / 2); y1 = Math.max(y1, cy + h / 2);
            });
            if (!isFinite(x0)) return null;
            return { x: x0, y: y0, w: x1 - x0, h: y1 - y0, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2 };
        }

        function layoutTransform() {
            var tf = state.tf;
            if (!tf) return;
            var sel = state.selection.filter(function (i) { return !state.hidden[i]; });
            if (!sel.length || state.mode === 'explode') { tf.hidden = true; return; }
            var b = groupBounds(sel);
            if (!b || b.w <= 0 || b.h <= 0) { tf.hidden = true; return; }
            tf.hidden = false;
            tf.style.left = pct(b.x);
            tf.style.top = pct(b.y);
            tf.style.width = pct(b.w);
            tf.style.height = pct(b.h);
            tf.style.transform = 'rotate(' + (sel.length === 1 ? (state.rotations[sel[0]] || 0) : 0) + 'deg)';
            tf.style.setProperty('--lb-rot', (sel.length === 1 ? (state.rotations[sel[0]] || 0) : 0) + 'deg');
            tf.classList.toggle('is-locked', sel.every(function (i) { return state.locked[i]; }));
        }
        state.layoutTransform = layoutTransform;

        /* Photoshop-style free transform: corner/edge handles scale, the
           handle above rotates. With several layers selected the frame is
           their union box and every layer transforms around its centre.
           One history entry per gesture. */
        function startTransform(ev, dir) {
            var sel = state.selection.filter(function (i) { return !state.locked[i]; });
            if (!sel.length || state.mode === 'explode' || state.compare) return;
            ev.preventDefault();
            ev.stopPropagation();
            var rect = stack.getBoundingClientRect();
            if (!rect.width || !rect.height) return;
            var b = groupBounds(sel);
            if (!b) return;
            var cx = rect.left + b.cx * rect.width;
            var cy = rect.top + b.cy * rect.height;
            var startX = ev.clientX, startY = ev.clientY;
            var startAngle = Math.atan2(startY - cy, startX - cx) * 180 / Math.PI;
            var signX = dir.indexOf('e') >= 0 ? 1 : dir.indexOf('w') >= 0 ? -1 : 0;
            var signY = dir.indexOf('s') >= 0 ? 1 : dir.indexOf('n') >= 0 ? -1 : 0;
            var gx = b.cx, gy = b.cy;
            var base = sel.map(function (i) {
                var c = contentOf(sorted[i], i);
                return {
                    i: i,
                    s: { x: state.scales[i].x, y: state.scales[i].y },
                    r: state.rotations[i] || 0,
                    cx: c[0] + state.offsets[i].x + c[2] / 2,
                    cy: c[1] + state.offsets[i].y + c[3] / 2,
                    hx: c[0] + c[2] / 2,
                    hy: c[1] + c[3] / 2,
                };
            });
            function clampScale(v) { return Math.max(0.1, Math.min(4, v)); }
            function onMove(e) {
                if (dir === 'rotate') {
                    var angle = Math.atan2(e.clientY - cy, e.clientX - cx) * 180 / Math.PI;
                    var theta = angle - startAngle;
                    var rad = theta * Math.PI / 180, cos = Math.cos(rad), sin = Math.sin(rad);
                    base.forEach(function (p) {
                        var vx = p.cx - gx, vy = p.cy - gy;
                        var nx = gx + vx * cos - vy * sin;
                        var ny = gy + vx * sin + vy * cos;
                        state.offsets[p.i] = { x: nx - p.hx, y: ny - p.hy };
                        state.rotations[p.i] = Math.round((p.r + theta) * 10) / 10;
                        layoutLayer(p.i);
                    });
                } else {
                    var dx = (e.clientX - startX) / rect.width;
                    var dy = (e.clientY - startY) / rect.height;
                    var fx = 1, fy = 1;
                    if (signX && b.w > 0) fx = Math.max(0.05, (b.w + signX * dx) / b.w);
                    if (signY && b.h > 0) fy = Math.max(0.05, (b.h + signY * dy) / b.h);
                    if (e.shiftKey) { var f = Math.max(fx, fy); fx = f; fy = f; }
                    base.forEach(function (p) {
                        var nx = gx + (p.cx - gx) * fx;
                        var ny = gy + (p.cy - gy) * fy;
                        state.offsets[p.i] = { x: nx - p.hx, y: ny - p.hy };
                        state.scales[p.i] = { x: clampScale(p.s.x * fx), y: clampScale(p.s.y * fy) };
                        layoutLayer(p.i);
                    });
                }
                if (state.infoEl) {
                    state.infoEl.hidden = false;
                    var prim = base[0];
                    state.infoEl.textContent = (sel.length > 1 ? sel.length + ' 个图层 · ' : '') +
                        Math.round(state.scales[prim.i].x * 100) + '% × ' +
                        Math.round(state.scales[prim.i].y * 100) + '% · ' +
                        Math.round(state.rotations[prim.i]) + '°';
                }
            }
            function onUp() {
                document.removeEventListener('pointermove', onMove);
                document.removeEventListener('pointerup', onUp);
                document.removeEventListener('pointercancel', onUp);
                pushHistory();
                apply();
            }
            document.addEventListener('pointermove', onMove);
            document.addEventListener('pointerup', onUp);
            document.addEventListener('pointercancel', onUp);
        }

        function refreshOrder() {
            sorted.forEach(function (layer, p) {
                var img = state.imgs[p];
                if (img) {
                    img.style.zIndex = String(p + 1);
                    img.setAttribute('data-layer-index', String(p));
                }
                var hs = state.hotspots[p];
                if (hs) {
                    hs.style.zIndex = String(100 + p);
                }
                var item = state.listItems[p];
                if (item) {
                    var badge = item.querySelector('.lp-item__badge');
                    if (badge) badge.textContent = String(p + 1);
                    if (state.listEl) state.listEl.insertBefore(item, state.listEl.querySelector('.lp-list__foot'));
                }
                layoutLayer(p);
            });
        }
        state.refreshOrder = refreshOrder;

        /* Move the layer at `from` so it ends up at `to` in the stack. */
        function restack(from, to) {
            if (from < 0 || to < 0 || from === to) return;
            function moveIn(arr, f, t) {
                var v = arr.splice(f, 1)[0];
                arr.splice(t, 0, v);
                return arr;
            }
            moveIn(sorted, from, to);
            moveIn(state.imgs, from, to);
            moveIn(state.hotspots, from, to);
            moveIn(state.listItems, from, to);
            moveIn(state.hidden, from, to);
            moveIn(state.locked, from, to);
            moveIn(state.offsets, from, to);
            moveIn(state.opacities, from, to);
            moveIn(state.scales, from, to);
            moveIn(state.rotations, from, to);
            refreshOrder();
            pushHistory();
            apply();
        }
        state.restack = restack;

        /* ── History ───────────────────────────────────────────── */
        function snapshot() {
            return {
                order: sorted.slice(),
                offsets: state.offsets.map(function (o) { return { x: o.x, y: o.y }; }),
                opacities: state.opacities.slice(),
                scales: state.scales.map(function (s) { return { x: s.x, y: s.y }; }),
                rotations: state.rotations.slice(),
                hidden: state.hidden.slice(),
                locked: state.locked.slice(),
                selected: state.selected,
                selection: state.selection.slice(),
                anchor: state.anchor,
            };
        }
        function pushHistory() {
            state.history = state.history.slice(0, state.historyIdx + 1);
            state.history.push(snapshot());
            if (state.history.length > 30) state.history.shift();
            state.historyIdx = state.history.length - 1;
            state.dirty = true;
            syncChrome();
        }
        state.pushHistory = pushHistory;

        function reorderTo(order) {
            var idx = order.map(function (l) { return sorted.indexOf(l); });
            function pick(arr) { return idx.map(function (i) { return arr[i]; }); }
            sorted = pick(sorted);
            state.imgs = pick(state.imgs);
            state.hotspots = pick(state.hotspots);
            state.listItems = pick(state.listItems);
            state.hidden = pick(state.hidden);
            state.locked = pick(state.locked);
            state.offsets = pick(state.offsets);
            state.opacities = pick(state.opacities);
            state.scales = pick(state.scales);
            state.rotations = pick(state.rotations);
        }
        function restore(entry) {
            if (!entry) return;
            reorderTo(entry.order);
            state.offsets = entry.offsets.map(function (o) { return { x: o.x, y: o.y }; });
            state.opacities = entry.opacities.slice();
            state.scales = (entry.scales || []).map(function (s) { return { x: s.x, y: s.y }; });
            state.rotations = (entry.rotations || []).slice();
            state.hidden = entry.hidden.slice();
            state.locked = entry.locked.slice();
            state.selected = entry.selected;
            state.selection = (entry.selection || []).slice();
            state.anchor = entry.anchor == null ? -1 : entry.anchor;
            refreshOrder();
            sorted.forEach(function (_l, i) { layoutLayer(i); });
            apply();
        }
        function undo() {
            if (state.historyIdx <= 0) return;
            state.historyIdx--;
            restore(state.history[state.historyIdx]);
            state.dirty = true;
            syncChrome();
        }
        function redo() {
            if (state.historyIdx >= state.history.length - 1) return;
            state.historyIdx++;
            restore(state.history[state.historyIdx]);
            state.dirty = true;
            syncChrome();
        }
        state.undo = undo;
        state.redo = redo;

        /* ── Layer list ───────────────────────────────────────── */
        var list = panel ? panel.querySelector(isDock ? '.lp-strip' : '.lp-list') : null;
        if (list && options.list !== false) {
            sorted.forEach(function (layer, i) {
                var item = document.createElement('div');
                item.className = 'lp-item';
                item.setAttribute('role', 'option');
                item.setAttribute('aria-selected', 'false');
                item.tabIndex = 0;
                item.draggable = true;
                item.title = (layer.name || ('图层 ' + i)) + ' · 可拖动调整叠放顺序';
                item.innerHTML =
                    '<span class="lp-item__badge">' + (i + 1) + '</span>' +
                    '<span class="lp-item__thumb">' + (layer.missing
                        ? '<span class="lp-item__missing" title="该层下载失败">缺失</span>'
                        : '<img src="' + esc(thumbSrc(layer)) + '" alt="" loading="lazy">') + '</span>' +
                    '<span class="lp-item__main">' +
                      '<input class="lp-item__name" value="' + esc(layer.name || ('图层 ' + i)) + '" aria-label="图层名称">' +
                      '<span class="lp-item__sub">' +
                        '<span class="lp-item__state"></span>' +
                        '<span class="lp-item__offset"></span>' +
                      '</span>' +
                    '</span>';
                var ops = document.createElement('span');
                ops.className = 'lp-item__ops';
                var solo = document.createElement('button');
                solo.type = 'button';
                solo.className = 'lp-solo';
                solo.textContent = 'S';
                solo.title = '独显此层 (Solo)';
                solo.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
                solo.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    var at = idxOf(layer);
                    state.mode = (state.mode === 'solo' && state.selected === at) ? 'all' : 'solo';
                    state.selected = at;
                    apply();
                });
                var lock = document.createElement('button');
                lock.type = 'button';
                lock.className = 'lp-lock';
                lock.innerHTML = LOCK_OFF;
                lock.title = '锁定位置';
                lock.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
                lock.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    var at = idxOf(layer);
                    state.locked[at] = !state.locked[at];
                    pushHistory();
                    apply();
                });
                var eye = document.createElement('button');
                eye.type = 'button';
                eye.className = 'lp-eye';
                eye.innerHTML = EYE_ON;
                eye.title = '隐藏这一层';
                eye.setAttribute('aria-label', '切换图层可见性');
                eye.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
                eye.addEventListener('click', function (ev) {
                    ev.stopPropagation();
                    var at = idxOf(layer);
                    state.hidden[at] = !state.hidden[at];
                    pushHistory();
                    apply();
                });
                ops.appendChild(solo);
                ops.appendChild(lock);
                ops.appendChild(eye);
                item.appendChild(ops);
                item.__eye = eye;
                item.__lock = lock;
                var copyIcon = document.createElement('button');
                copyIcon.type = 'button';
                copyIcon.className = 'lp-copy';
                copyIcon.title = '复制该层到剪贴板';
                copyIcon.innerHTML = '<svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
                ops.insertBefore(copyIcon, solo);

                var nameInput = item.querySelector('.lp-item__name');
                if (nameInput) {
                    nameInput.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
                    nameInput.addEventListener('click', function (ev) { ev.stopPropagation(); });
                    nameInput.addEventListener('change', function () {
                        layer.name = nameInput.value.trim() || layer.name;
                        var im = state.imgs[idxOf(layer)]; if (im) im.alt = layer.name;
                        pushHistory();
                    });
                }
                var copyBtn = item.querySelector('.lp-copy');
                if (copyBtn) {
                    copyBtn.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
                    copyBtn.addEventListener('click', function (ev) {
                        ev.stopPropagation();
                        var at = idxOf(layer);
                        if (typeof options.onCopyLayer === 'function') {
                            Promise.resolve(options.onCopyLayer(layer, at)).catch(function () {});
                        } else {
                            var a = document.createElement('a');
                            a.href = layerSrc(layer); a.download = (layer.name || ('layer-' + at)) + '.png';
                            document.body.appendChild(a); a.click(); a.remove();
                        }
                    });
                }
                var resetBtn = item.querySelector('.lp-reset');
                if (resetBtn) {
                    resetBtn.addEventListener('pointerdown', function (ev) { ev.stopPropagation(); });
                    resetBtn.addEventListener('click', function (ev) {
                        ev.stopPropagation(); resetOffset(layer, true);
                    });
                }
                item.addEventListener('dblclick', function (ev) {
                    if (ev.target && (ev.target.tagName === 'INPUT' || ev.target.tagName === 'BUTTON')) return;
                    var at = idxOf(layer);
                    if (at < 0) return;
                    state.selected = at; state.mode = 'isolate'; apply();
                });
                item.__layer = layer;
                item.addEventListener('click', function (ev) {
                    if (state.justDragged) return;
                    selectAt(idxOf(layer), ev);
                });
                item.addEventListener('mouseenter', function () { hover(idxOf(layer)); });
                item.addEventListener('mouseleave', function () { hover(-1); });
                item.addEventListener('focus', function () { hover(idxOf(layer)); });
                item.addEventListener('blur', function () { hover(-1); });
                item.addEventListener('dragstart', function (ev) {
                    state.listDrag = idxOf(layer);
                    item.classList.add('is-dragging');
                    if (ev.dataTransfer) {
                        ev.dataTransfer.effectAllowed = 'move';
                        try { ev.dataTransfer.setData('text/plain', String(state.listDrag)); } catch (e) { /* noop */ }
                    }
                });
                item.addEventListener('dragend', function () {
                    item.classList.remove('is-dragging');
                    state.listItems.forEach(function (el) { el.classList.remove('is-drag-over', 'drop-before', 'drop-after'); });
                    state.listDrag = -1;
                });
                function isBeforeDrop(ev, el) {
                    var rect = el.getBoundingClientRect();
                    return isDock
                        ? ev.clientX < rect.left + rect.width / 2
                        : ev.clientY < rect.top + rect.height / 2;
                }
                item.addEventListener('dragover', function (ev) {
                    if (state.listDrag < 0) return;
                    ev.preventDefault();
                    if (ev.dataTransfer) ev.dataTransfer.dropEffect = 'move';
                    var before = isBeforeDrop(ev, item);
                    item.classList.toggle('drop-before', before);
                    item.classList.toggle('drop-after', !before);
                    item.classList.add('is-drag-over');
                });
                item.addEventListener('dragleave', function () {
                    item.classList.remove('is-drag-over', 'drop-before', 'drop-after');
                });
                item.addEventListener('drop', function (ev) {
                    ev.preventDefault();
                    var before = isBeforeDrop(ev, item);
                    item.classList.remove('is-drag-over', 'drop-before', 'drop-after');
                    var from = state.listDrag;
                    var to = idxOf(layer);
                    state.justDragged = true;
                    setTimeout(function () { state.justDragged = false; }, 50);
                    if (from >= 0 && to >= 0 && from !== to) {
                        // keep selection glued to its layers across the move
                        var selLayers = state.selection.map(function (k) { return sorted[k]; });
                        var hovLayer = state.hovered >= 0 ? sorted[state.hovered] : null;
                        var primLayer = state.selected >= 0 ? sorted[state.selected] : null;
                        restack(from, before ? to : Math.min(to + 1, sorted.length - 1));
                        state.selection = selLayers.map(idxOf).filter(function (k) { return k >= 0; });
                        state.selected = primLayer ? idxOf(primLayer) : -1;
                        state.anchor = state.selected;
                        state.hovered = hovLayer ? idxOf(hovLayer) : -1;
                        apply();
                    }
                });
                item.addEventListener('keydown', function (ev) {
                    var at = idxOf(layer);
                    if (ev.key === 'Enter' || ev.key === ' ') {
                        ev.preventDefault();
                        select(at, true);
                        state.listItems[at] && state.listItems[at].focus();
                    } else if (ev.altKey && (ev.key === 'ArrowDown' || ev.key === 'ArrowRight' ||
                             ev.key === 'ArrowUp' || ev.key === 'ArrowLeft')) {
                        ev.preventDefault();
                        moveFocus((ev.key === 'ArrowDown' || ev.key === 'ArrowRight') ? 1 : -1, at);
                    } else if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight' ||
                             ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') {
                        ev.preventDefault();
                        if (state.selection.indexOf(at) < 0) selectAt(at, { shiftKey: ev.shiftKey });
                        var step = ev.shiftKey ? 0.01 : 0.002;
                        var dx = (ev.key === 'ArrowRight') ? step : (ev.key === 'ArrowLeft') ? -step : 0;
                        var dy = (ev.key === 'ArrowDown') ? step : (ev.key === 'ArrowUp') ? -step : 0;
                        state.offsets[at].x = clampOff(state.offsets[at].x + dx);
                        state.offsets[at].y = clampOff(state.offsets[at].y + dy);
                        layoutLayer(at);
                        pushHistory();
                        apply();
                    }
                });
                list.appendChild(item);
                state.listItems.push(item);
            });
            if (!isDock) {
                var foot = document.createElement('div');
                foot.className = 'lp-list__foot';
                foot.textContent = 'Ctrl/⌘ 点击加选 · Shift 连选 · Ctrl/⌘+A 全选 · 拖动移动 · 双击复位';
                list.appendChild(foot);
            }
            state.listEl = list;
        }

        state.root = root;

        function hover(i) {
            state.hovered = i;
            apply();
        }
        state.hover = hover;

        function moveFocus(delta, from) {
            var next = from + delta;
            if (next < 0) next = 0;
            if (next >= sorted.length) next = sorted.length - 1;
            select(next);
            if (state.listItems[next]) state.listItems[next].focus();
        }

        function select(i, toggle) {
            if (toggle && state.selected === i) i = -1;
            state.selected = i;
            state.selection = i >= 0 ? [i] : [];
            state.anchor = i;
            apply(true);
        }
        state.select = select;

        /* PS-style list selection: plain click replaces, Ctrl/Cmd-click
           adds or removes one layer, Shift-click selects a range from the
           anchor. `at` < 0 clears the selection. */
        function selectAt(at, ev) {
            ev = ev || {};
            var multi = !!(ev.ctrlKey || ev.metaKey);
            var range = !!ev.shiftKey;
            if (at < 0) {
                state.selection = [];
                state.selected = -1;
                state.anchor = -1;
            } else if (range && state.anchor >= 0) {
                var lo = Math.min(state.anchor, at), hi = Math.max(state.anchor, at);
                var next = [];
                for (var k = lo; k <= hi; k++) next.push(k);
                state.selection = next;
                state.selected = at;
            } else if (multi) {
                var idx = state.selection.indexOf(at);
                if (idx >= 0) state.selection.splice(idx, 1);
                else state.selection.push(at);
                state.selection.sort(function (a, b) { return a - b; });
                state.selected = state.selection.indexOf(at) >= 0 ? at : (state.selection.length ? state.selection[state.selection.length - 1] : -1);
                state.anchor = at;
            } else {
                state.selection = [at];
                state.selected = at;
                state.anchor = at;
            }
            apply(true);
        }
        state.selectAt = selectAt;

        function toggleDrawer(force) {
            if (!state.drawer) return;
            var open = (typeof force === 'boolean') ? force : !state.drawerOpen;
            state.drawerOpen = open;
            state.drawer.classList.toggle('is-collapsed', !open);
            if (toggleBtn) toggleBtn.classList.toggle('is-on', open);
            if (drawerEls.collapse) drawerEls.collapse.title = open ? '收起图层栏 (L)' : '展开图层栏 (L)';
        }
        state.toggleDrawer = toggleDrawer;

        function cycleBackdrop() {
            var order = ['checker', 'light', 'dark'];
            var labels = { checker: '棋盘格', light: '浅灰底', dark: '深色底' };
            state.backdrop = order[(order.indexOf(state.backdrop) + 1) % order.length];
            stack.classList.remove('lp-bg-checker', 'lp-bg-light', 'lp-bg-dark');
            stack.classList.add('lp-bg-' + state.backdrop);
            if (backdropBtn) {
                var label = backdropBtn.querySelector('.lp-backdrop__label');
                if (label) label.textContent = labels[state.backdrop];
            }
        }
        state.cycleBackdrop = cycleBackdrop;

        function syncChrome() {
            if (drawerEls.undo) drawerEls.undo.disabled = state.historyIdx <= 0;
            if (drawerEls.redo) drawerEls.redo.disabled = state.historyIdx >= state.history.length - 1;
            if (drawerEls.save) drawerEls.save.classList.toggle('is-dirty', state.dirty);
        }

        function apply(scrollSel) {
            var sel = state.selected;
            var hov = state.hovered;
            var focus = sel >= 0 ? sel : hov;
            var inSel = function (i) { return state.selection.indexOf(i) >= 0; };
            var isolate = state.mode === 'isolate' && sel >= 0;
            var solo = state.mode === 'solo' && sel >= 0;
            var explode = state.mode === 'explode';
            root.classList.toggle('is-isolate', isolate);
            root.classList.toggle('has-selection', state.selection.length > 0);
            root.classList.toggle('is-explode', explode);
            stack.classList.toggle('is-exploded', explode);
            if (explode) setCamera(state.pitch, state.yaw);
            if (drawerEls.depthField) drawerEls.depthField.hidden = !explode;
            state.imgs.forEach(function (img, i) {
                var base = 1;
                if (state.hidden[i]) base = 0;
                else if (isolate) base = inSel(i) ? 1 : 0;
                else if (solo) base = inSel(i) ? 1 : 0.14;
                img.style.visibility = base === 0 ? 'hidden' : 'visible';
                img.style.opacity = String(base * (state.opacities[i] == null ? 1 : state.opacities[i]));
                img.style.transform = layerTransform(i);
                img.classList.toggle('is-selected', inSel(i));
                img.classList.toggle('is-hover', !state.selection.length && i === hov);
            });
            state.hotspots.forEach(function (hs, i) {
                if (!hs) return;
                hs.classList.toggle('is-selected', inSel(i));
                hs.classList.toggle('is-hover', !state.selection.length && i === hov);
                hs.classList.toggle('is-off', !!state.hidden[i]);
                hs.classList.toggle('is-dim', sel >= 0 && state.mode === 'solo' && !inSel(i));
                hs.classList.toggle('is-moved', !!(state.offsets[i].x || state.offsets[i].y));
            });
            state.listItems.forEach(function (item, i) {
                item.classList.toggle('is-selected', inSel(i));
                item.classList.toggle('is-hover', i === hov && !inSel(i));
                item.classList.toggle('is-hidden', !!state.hidden[i]);
                item.classList.toggle('is-locked', !!state.locked[i]);
                item.classList.toggle('is-moved', !!(state.offsets[i].x || state.offsets[i].y));
                item.setAttribute('aria-selected', i === sel ? 'true' : 'false');
                if (item.__eye) {
                    item.__eye.innerHTML = state.hidden[i] ? EYE_OFF : EYE_ON;
                    item.__eye.title = state.hidden[i] ? '显示这一层' : '隐藏这一层';
                }
                if (item.__lock) {
                    item.__lock.innerHTML = state.locked[i] ? LOCK_ON : LOCK_OFF;
                    item.__lock.title = state.locked[i] ? '解锁图层' : '锁定位置';
                }
                var offEl = item.querySelector('.lp-item__offset');
                if (offEl) {
                    var o = state.offsets[i];
                    offEl.textContent = (o.x || o.y)
                        ? '(' + Math.round(o.x * 100) + ',' + Math.round(o.y * 100) + ')' : '';
                }
                var stateEl = item.querySelector('.lp-item__state');
                if (stateEl) {
                    stateEl.textContent = state.hidden[i] ? '已隐藏'
                        : state.locked[i] ? '已锁定'
                        : Math.round((state.opacities[i] == null ? 1 : state.opacities[i]) * 100) + '%';
                }
            });
            if (panel) {
                panel.querySelectorAll('[data-lp-mode]').forEach(function (btn) {
                    var on = btn.getAttribute('data-lp-mode') === state.mode;
                    btn.classList.toggle('is-on', on);
                    btn.classList.toggle('is-active', on);
                });
            }
            if (drawerEls.propsName) {
                drawerEls.propsName.textContent = state.selection.length > 1
                    ? ('已选 ' + state.selection.length + ' 个图层')
                    : (sel >= 0 ? (sorted[sel].name || ('图层 ' + (sel + 1))) : '未选择图层');
            }
            if (drawerEls.propsOpacity) {
                var op = sel >= 0 ? Math.round((state.opacities[sel] == null ? 1 : state.opacities[sel]) * 100) : 100;
                if (document.activeElement !== drawerEls.propsOpacity) drawerEls.propsOpacity.value = String(op);
                if (drawerEls.propsVal) drawerEls.propsVal.textContent = op + '%';
            }
            if (drawerEls.depth) {
                if (document.activeElement !== drawerEls.depth) drawerEls.depth.value = String(state.depth);
                if (drawerEls.depthVal) drawerEls.depthVal.textContent = state.depth + '%';
            }
            if (explode && state.infoEl) {
                state.infoEl.hidden = true;
            } else if (state.infoEl) {
                if (sel >= 0 && !state.drag) {
                    var layer = sorted[sel];
                    var off = state.offsets[sel];
                    state.infoEl.textContent = (layer.name || ('图层 ' + sel)) +
                        ' · 第 ' + (sel + 1) + ' 层' +
                        ((off.x || off.y) ? ' · 已移动' : '') +
                        (state.mode === 'isolate' ? ' · 仅显示此层' : '');
                    state.infoEl.hidden = false;
                } else if (!state.drag) {
                    state.infoEl.hidden = true;
                }
            }
            if (state.tf) {
                if (state.selection.length && state.mode !== 'explode') layoutTransform(); else state.tf.hidden = true;
            }
            if (scrollSel && focus >= 0 && state.listItems[focus]) {
                try { state.listItems[focus].scrollIntoView(isDock ? { block: 'nearest', inline: 'nearest' } : { block: 'nearest' }); } catch (e) { /* noop */ }
            }
            syncChrome();
            if (typeof options.onSelect === 'function') {
                options.onSelect(sel >= 0 ? sorted[sel] : null, sel);
            }
        }
        state.apply = apply;

        /* ── Keyboard (scoped to the mounted workbench) ─────────── */
        state.keyHandler = function (ev) {
            if (!stageEl.isConnected) return;
            var t = ev.target;
            if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
            var mod = ev.ctrlKey || ev.metaKey;
            if (mod && ev.key.toLowerCase() === 'z') {
                ev.preventDefault();
                if (ev.shiftKey) redo(); else undo();
            } else if (mod && ev.key.toLowerCase() === 'a') {
                ev.preventDefault();
                state.selection = sorted.map(function (_l, i) { return i; });
                state.selected = state.selection.length ? state.selection[state.selection.length - 1] : -1;
                state.anchor = state.selection.length ? 0 : -1;
                apply();
            } else if (!mod && ev.key === 'Escape') {
                if (state.selection.length) {
                    ev.stopPropagation();
                    state.selection = [];
                    state.selected = -1;
                    state.anchor = -1;
                    apply();
                }
            } else if (!mod && ev.key.toLowerCase() === 'l') {
                if (state.drawer && state.ownsDrawer) { ev.preventDefault(); toggleDrawer(); }
            }
        };
        document.addEventListener('keydown', state.keyHandler);

        refreshOrder();
        stageEl.innerHTML = '';
        stageEl.appendChild(root);
        stageEl.classList.add('lp-host');
        if (drawer && state.drawerOpen) drawer.classList.remove('is-collapsed');
        stageEl.__magpieLayerPreview = state;
        pushHistory(); /* baseline snapshot: undo starts disabled */
        state.dirty = false;
        apply();
        return state;
    }

    function destroy(stageEl) {
        if (!stageEl || !stageEl.__magpieLayerPreview) return;
        var state = stageEl.__magpieLayerPreview;
        stageEl.__magpieLayerPreview = null;
        stageEl.classList.remove('lp-host');
        if (state.keyHandler) document.removeEventListener('keydown', state.keyHandler);
        if (state.orbit && stageCol) {
            stageCol.removeEventListener('pointermove', onOrbitMove);
            stageCol.removeEventListener('pointerup', onOrbitEnd);
            stageCol.removeEventListener('pointercancel', onOrbitEnd);
        }
        if (state.drawer) {
            state.drawer.innerHTML = '';
            state.drawer.classList.add('is-collapsed');
        }
        if (state.dock) state.dock.innerHTML = '';
        stageEl.innerHTML = '';
        state.original.forEach(function (node) { stageEl.appendChild(node); });
    }

    global.MagpieLayerPreview = {
        mount: mount,
        destroy: destroy,
        refreshFit: function (stageEl) {
            var state = stageEl && stageEl.__magpieLayerPreview;
            if (state && typeof state.fitStack === 'function') state.fitStack();
        },
    };
})(window);
