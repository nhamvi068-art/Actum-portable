/* ══════════════════════════════════════════════════════════════════════
   Google Flow 风格的画面局部编辑器 (lightbox-edit.js)

   灯箱的大图上盖着一层编辑浮层，交互照 Google Flow 的「编辑画面」：
   悬停识别物体 → 点击选中 / 继续点加选 → 拖拽选框移动、四角缩放、
   右侧手柄旋转（±45° 吸附）→ 四页签浮层里挑一种改法（描述修改 /
   主体抠图 / 色彩风格 / 智能消除）→ 生成新画面。

   这里只管**选区与浮层**：
     * 物体从哪来：优先用图片的分层（每层的 bbox 就是热区），没有分层
       就只有自由框选；
     * 提交时把选区画成黑白蒙版（选区白、其余黑），交给
       ``POST /api/images/{id}/local-edit``，由后端挂到参考图的
       ``maskImage`` 上入队 —— 模型端的 /images/edits 会带着 mask；
     * 预览画在 #lb-edit-canvas 上（改色 / 抠图 / 消除 / 位移都有一版
       本地近似），不碰 #lb-img，也不碰模糊画笔的画布。

   对外只暴露 window.MagpieLightboxEdit。
   ══════════════════════════════════════════════════════════════════════ */
(function (global) {
    'use strict';

    /* 拖动判定阈值（屏幕像素）：低于它算点击，不算拖动。 */
    var CLICK_SLOP = 3;
    /* 旋转吸附：|角度| 小于它就是 0°，上限 ±45°。 */
    var ROTATE_SNAP = 2.2;
    var ROTATE_MAX = 45;
    /* 选框的最小尺寸（归一化）。 */
    var MIN_BOX = 0.06;

    var state = {
        open: false,
        imageId: null,
        rootImageId: null,
        imgEl: null,
        naturalW: 0,
        naturalH: 0,
        editMode: false,
        blurMode: false,         // 「编辑」工具模式（blur/crop 共用大伞），与智能识别互斥
        lbTool: 'blur',          // 当前编辑工具：'blur' | 'crop'（勿与识别模式 editTool 撞名）
        editTool: 'detect',      // 'detect' | 'marquee'
        hoveredObjectId: null,
        /* 当前选区：
           { objects:[{id,name,box}], origBox, box, rotation, isCustom,
             activeTab, subjectOp, tint, erased } */
        selection: null,
        /* 进行中的手势：{ mode:'move'|'resize'|'rotate'|'marquee', ... } */
        dragState: null,
        objects: [],
        stageW: 0,
        stageH: 0,
        model: '',
        generationParams: {},
        extraRefs: [],
        folderId: null,
        committing: false,
        onCommitted: null,
        keyBound: false,
        pointerBound: false,
        segmentStatus: 'idle',
        segmentSeq: 0,
        segmentCache: {},
        segmentError: '',
        segmentModel: '',
        segmentCount: 0,
        segmentReasoning: '',
        segmentLog: [],
        segmentStartedAt: 0,
        segmentElapsedMs: 0,
        thinkingOpen: false,
        segmentConfirmPending: false,
    };

    function el(id) { return document.getElementById(id); }
    function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }
    function cloneBox(b) { return { x: b.x, y: b.y, w: b.w, h: b.h }; }

    function toast(msg) {
        if (typeof global.showToast === 'function') global.showToast(msg);
    }

    /* ── 附加参考图（「+」按钮 / 粘贴）与生成参数 ────────────────────────
       上传、粘贴提取、模型张数上限全部复用输入栏（MagpieInputBar）的现成
       实现，避免在框选面板里再长第二份逻辑。 */

    function inputBar() { return global.MagpieInputBar || null; }

    /* 用输入栏当前的完整标量参数快照：1K/2K/4K、GPT 的分辨率、 Seedream
       档位等都在里面。用户选什么档位就按什么档位生成，不再只认 4K。 */
    function currentGenerationParams() {
        var fallback = state.generationParams || {};
        var bar = inputBar();
        var live = (bar && typeof bar.outgoingParams === 'function')
            ? bar.outgoingParams()
            : (((bar && bar.state && bar.state.params) || {}));
        var merged = {};
        Object.keys(fallback).forEach(function (key) { merged[key] = fallback[key]; });
        Object.keys(live || {}).forEach(function (key) {
            var value = live[key];
            if (value === null || value === undefined || value === '') return;
            if (typeof value === 'object') return;
            if (key === 'params' || key === 'sourceTaskId') return;
            merged[key] = value;
        });
        return merged;
    }

    /* 上游总图数含源图（及 move 的引导图），附加图上限按模型上限减 1 张源图算。 */
    function extraRefLimit() {
        var limit = 6;
        var bar = inputBar();
        try {
            if (bar && typeof bar.maxRefImages === 'function') {
                var n = Number(bar.maxRefImages());
                if (isFinite(n) && n > 0) limit = Math.floor(n);
            }
        } catch (e) { /* 用默认上限 */ }
        return Math.max(1, limit - 1);
    }

    /* ── 描述页签的「我的提示词」浮层 ───────────────────────────────────
       输入栏的浮层绑定在它自己的固定 DOM 上，没法直接搬进灯箱；这里复用
       同一份 MagpiePromptStore 与 prompt-list-panel 样式，选中后只回填
       正文。浮层挂在 body，避免被 #lb-edit-overlay 的 overflow:hidden
       裁掉，也不影响 dock 自身的定位。 */
    var myPromptPanel = null;
    var myPromptState = { group: 'history', keyword: '' };

    function myPromptStore() { return global.MagpiePromptStore || null; }

    function escapeHtml(value) {
        return String(value === null || value === undefined ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function myPromptRecords(group, keyword) {
        var store = myPromptStore();
        if (!store) return [];
        var records = group === 'favorite'
            ? (typeof store.activeFavorites === 'function'
                ? store.activeFavorites()
                : store.favorites())
            : store.list('image');
        var seen = Object.create(null);
        var key = String(keyword || '').trim().toLowerCase();
        return (records || []).filter(function (record) {
            if (!record || !record.content || seen[record.content]) return false;
            if (record.category && record.category !== 'image') return false;
            if (key && String(record.content).toLowerCase().indexOf(key) < 0) return false;
            seen[record.content] = true;
            return true;
        });
    }

    function myPromptTime(value) {
        if (!value) return '';
        var then = new Date(value);
        if (isNaN(then.getTime())) return '';
        var diff = Date.now() - then.getTime();
        if (diff < 0) diff = 0;
        if (diff < 60000) return '刚刚';
        if (diff < 3600000) return Math.floor(diff / 60000) + ' 分钟前';
        if (diff < 86400000) return Math.floor(diff / 3600000) + ' 小时前';
        return (then.getMonth() + 1) + '月' + then.getDate() + '日';
    }

    function hideMyPromptHover() {
        var bar = inputBar();
        if (bar && typeof bar.hidePromptHover === 'function') bar.hidePromptHover();
    }

    function bindMyPromptHover(list) {
        var bar = inputBar();
        /* The shared hover card is created once. It only asks whether the
           preview is open when it is first created, so a card that was
           already used in the gallery would stay light in the lightbox.
           Keep its preview class in sync with the body state. */
        if (bar && typeof bar.syncPromptHoverTheme === 'function') {
            bar.syncPromptHoverTheme();
        }
        if (bar && typeof bar.bindPromptHoverCard === 'function' && list) {
            bar.bindPromptHoverCard(list);
        }
    }

    function myPromptRowsHtml(records) {
        if (!records.length) {
            var searching = !!myPromptState.keyword.trim();
            var title = searching
                ? '未找到匹配的提示词'
                : (myPromptState.group === 'favorite' ? '暂无收藏的提示词' : '暂无历史提示词');
            var hint = searching
                ? '换个关键词试试'
                : (myPromptState.group === 'favorite'
                    ? '在历史提示词上点爱心即可收藏'
                    : '发送过的生图指令会自动保存在这里');
            return '<div class="prompt-list-panel__empty">' +
                '<div class="prompt-list-panel__empty-title">' + escapeHtml(title) + '</div>' +
                '<div class="prompt-list-panel__empty-hint">' + escapeHtml(hint) + '</div>' +
                '</div>';
        }
        return records.map(function (record) {
            return '<div class="prompt-row" data-lb-prompt-row="' + escapeHtml(record.id) + '"' +
                ' data-aib-prompt="' + escapeHtml(record.content) + '"' +
                (record.title ? ' data-aib-prompt-title="' + escapeHtml(record.title) + '"' : '') +
                (record.cover ? ' data-aib-prompt-cover="' + escapeHtml(record.cover) + '"' : '') +
                '><div class="prompt-row__main">' +
                (record.cover
                    ? '<span class="prompt-row__cover"><img src="' + escapeHtml(record.cover) +
                      '" alt="" loading="lazy" /></span>'
                    : '') +
                (record.title
                    ? '<span class="prompt-row__text prompt-row__text--titled" title="' +
                      escapeHtml(record.content) + '">' + escapeHtml(record.title) + '</span>' +
                      '<span class="prompt-row__preview" title="' + escapeHtml(record.content) +
                      '">' + escapeHtml(record.content) + '</span>'
                    : '<span class="prompt-row__text" title="' + escapeHtml(record.content) +
                      '">' + escapeHtml(record.content) + '</span>') +
                '</div><div class="prompt-row__side"><span class="prompt-row__meta">' +
                escapeHtml(myPromptTime(record.createdAt)) + '</span></div></div>';
        }).join('');
    }

    function myPromptTabHtml(key, label) {
        var count = myPromptRecords(key, '').length;
        return '<button type="button" class="prompt-panel-tab' +
            (myPromptState.group === key ? ' prompt-panel-tab--active' : '') +
            '" data-lb-prompt-tab="' + key + '">' +
            '<span class="prompt-panel-tab__label">' + label + '</span>' +
            '<span class="prompt-panel-tab__count">' + count + '</span></button>';
    }

    function renderMyPromptPanel() {
        if (!myPromptPanel || !myPromptPanel.layer) return;
        var records = myPromptRecords(myPromptState.group, myPromptState.keyword);
        myPromptPanel.layer.innerHTML =
            '<div class="prompt-list-panel lb-my-prompt-panel" role="dialog" aria-label="我的提示词">' +
            '<div class="prompt-list-panel__header">' +
            '<div class="prompt-list-panel__heading">' +
            '<span class="prompt-list-panel__title">我的提示词</span>' +
            '<span class="prompt-list-panel__count">' + records.length + '</span>' +
            '</div><div class="prompt-list-panel__heading-actions">' +
            '<button type="button" class="prompt-list-panel__close" data-lb-prompt-close ' +
            'aria-label="关闭" title="关闭">✕</button></div></div>' +
            '<div class="prompt-panel-tabs">' +
            myPromptTabHtml('history', '历史提示词') +
            myPromptTabHtml('favorite', '我的收藏') +
            '</div><div class="prompt-panel-search">' +
            '<input type="text" class="prompt-panel-search__input" id="lbMyPromptSearch" ' +
            'value="' + escapeHtml(myPromptState.keyword) + '" ' +
            'placeholder="搜索提示词..." autocomplete="off" />' +
            '</div><div class="prompt-list-panel__list" id="lbMyPromptList">' +
            myPromptRowsHtml(records) + '</div>' +
            '<div class="prompt-list-panel__footer">' +
            '<span class="prompt-list-panel__hint">点击词条填入局部修改输入框</span>' +
            '</div></div>';
        bindMyPromptHover(myPromptPanel.layer.querySelector('#lbMyPromptList'));
        positionMyPromptPanel();
    }

    function refreshMyPromptList() {
        if (!myPromptPanel || !myPromptPanel.layer) return;
        hideMyPromptHover();
        var list = myPromptPanel.layer.querySelector('#lbMyPromptList');
        if (list) list.innerHTML = myPromptRowsHtml(myPromptRecords(myPromptState.group, myPromptState.keyword));
        var count = myPromptPanel.layer.querySelector('.prompt-list-panel__count');
        if (count) count.textContent = String(myPromptRecords(myPromptState.group, '').length);
        bindMyPromptHover(list);
        positionMyPromptPanel();
    }

    function positionMyPromptPanel() {
        if (!myPromptPanel || !myPromptPanel.layer) return;
        var panel = myPromptPanel.layer.querySelector('.prompt-list-panel');
        var anchor = myPromptPanel.anchor;
        if (!panel || !anchor || !anchor.isConnected) return;
        var rect = anchor.getBoundingClientRect();
        var panelRect = panel.getBoundingClientRect();
        var offset = 8;
        var padding = 8;
        var top = rect.bottom + offset;
        if (top + panelRect.height > global.innerHeight - padding) {
            top = rect.top - panelRect.height - offset;
        }
        if (top < padding) top = padding;
        var left = rect.right - panelRect.width;
        if (left < padding) left = padding;
        if (left + panelRect.width > global.innerWidth - padding) {
            left = global.innerWidth - padding - panelRect.width;
        }
        myPromptPanel.layer.style.left = left + 'px';
        myPromptPanel.layer.style.top = top + 'px';
    }

    function closeMyPromptPanel() {
        if (!myPromptPanel) return;
        var panel = myPromptPanel;
        myPromptPanel = null;
        hideMyPromptHover();
        if (panel.unsubscribe) panel.unsubscribe();
        if (panel.onDocMouseDown) document.removeEventListener('mousedown', panel.onDocMouseDown);
        if (panel.onKeyDown) document.removeEventListener('keydown', panel.onKeyDown);
        if (panel.onResize) global.removeEventListener('resize', panel.onResize);
        if (panel.layer && panel.layer.parentNode) panel.layer.parentNode.removeChild(panel.layer);
        var anchor = panel.anchor;
        if (anchor) anchor.setAttribute('aria-expanded', 'false');
    }

    function openMyPromptPanel(anchor) {
        if (myPromptPanel && myPromptPanel.anchor === anchor) {
            closeMyPromptPanel();
            return;
        }
        closeMyPromptPanel();
        if (!anchor) return;
        var store = myPromptStore();
        if (!store) {
            toast('我的提示词暂不可用');
            return;
        }
        myPromptState.group = 'history';
        myPromptState.keyword = '';
        var layer = document.createElement('div');
        layer.className = 'lb-my-prompt-layer prompt-history-popover--lightbox-dark';
        document.body.appendChild(layer);
        anchor.setAttribute('aria-expanded', 'true');
        myPromptPanel = { layer: layer, anchor: anchor };

        function onLayerClick(event) {
            var tab = event.target && event.target.closest
                ? event.target.closest('[data-lb-prompt-tab]') : null;
            if (tab) {
                event.stopPropagation();
                myPromptState.group = tab.getAttribute('data-lb-prompt-tab');
                renderMyPromptPanel();
                return;
            }
            if (event.target && event.target.closest &&
                event.target.closest('[data-lb-prompt-close]')) {
                event.stopPropagation();
                closeMyPromptPanel();
                return;
            }
            var row = event.target && event.target.closest
                ? event.target.closest('[data-lb-prompt-row]') : null;
            if (!row) return;
            event.stopPropagation();
            var record = store.all().find(function (item) {
                return String(item.id) === row.getAttribute('data-lb-prompt-row');
            });
            if (!record || !record.content) return;
            var input = el('lb-prompt-input');
            if (input) {
                input.value = record.content;
                input.focus();
                try { input.setSelectionRange(input.value.length, input.value.length); } catch (e) { /* noop */ }
            }
            closeMyPromptPanel();
        }

        function onLayerInput(event) {
            if (!event.target || event.target.id !== 'lbMyPromptSearch') return;
            myPromptState.keyword = event.target.value;
            refreshMyPromptList();
        }

        function onLayerKeyDown(event) {
            if (event.key !== 'Escape') return;
            event.preventDefault();
            event.stopPropagation();
            closeMyPromptPanel();
        }

        function onDocMouseDown(event) {
            if (layer.contains(event.target) || anchor === event.target ||
                anchor.contains(event.target)) return;
            closeMyPromptPanel();
        }

        function onResize() { positionMyPromptPanel(); }

        layer.addEventListener('click', onLayerClick);
        layer.addEventListener('input', onLayerInput);
        layer.addEventListener('keydown', onLayerKeyDown);
        document.addEventListener('mousedown', onDocMouseDown);
        global.addEventListener('resize', onResize);
        myPromptPanel.onDocMouseDown = onDocMouseDown;
        myPromptPanel.onKeyDown = onLayerKeyDown;
        myPromptPanel.onResize = onResize;
        if (typeof store.onChange === 'function') {
            myPromptPanel.unsubscribe = store.onChange(function () {
                if (myPromptPanel && myPromptPanel.layer === layer) refreshMyPromptList();
            });
        }
        renderMyPromptPanel();
        var search = layer.querySelector('#lbMyPromptSearch');
        if (search) search.focus();
    }

    function renderExtraRefs() {
        var strip = el('lb-ref-strip');
        if (!strip) return;
        var refs = state.extraRefs || [];
        strip.innerHTML = '';
        strip.hidden = !refs.length;
        refs.forEach(function (ref, index) {
            var chip = document.createElement('span');
            chip.className = 'lb-ref-chip' + (ref.pending ? ' is-pending' : '');
            chip.title = ref.name || '参考图';
            var img = document.createElement('img');
            img.alt = '参考图 ' + (index + 1);
            img.src = ref.url || ref.thumbUrl || '';
            chip.appendChild(img);
            var num = document.createElement('span');
            num.className = 'lb-ref-chip__num';
            num.textContent = String(index + 1);
            chip.appendChild(num);
            var del = document.createElement('button');
            del.type = 'button';
            del.className = 'lb-ref-chip__del';
            del.setAttribute('data-ref-index', String(index));
            del.title = '移除这张参考图';
            del.setAttribute('aria-label', '移除这张参考图');
            del.textContent = '×';
            chip.appendChild(del);
            strip.appendChild(chip);
        });
    }

    function settleExtraRef(entry, settled) {
        var idx = (state.extraRefs || []).indexOf(entry);
        if (idx < 0) return;
        if (settled) state.extraRefs[idx] = settled;
        else state.extraRefs.splice(idx, 1);
        renderExtraRefs();
    }

    function addExtraRefFiles(files) {
        var list = Array.prototype.slice.call(files || []);
        if (!list.length) return;
        var bar = inputBar();
        var maxBytes = (bar && bar.REF_MAX_IMAGE_BYTES) || 25 * 1024 * 1024;
        var threshold = (bar && bar.REF_COMPRESSION_THRESHOLD_BYTES) || 10 * 1024 * 1024;
        var keepOriginal = false;
        try {
            keepOriginal = !!(bar && typeof bar.keepOriginalEnabled === 'function' && bar.keepOriginalEnabled());
        } catch (e) { keepOriginal = false; }
        list.forEach(function (file) {
            if (!file || !file.type || file.type.indexOf('image/') !== 0) {
                toast('仅支持图片参考图');
                return;
            }
            if (file.size > maxBytes) {
                toast('图片不能超过 25MB');
                return;
            }
            if ((state.extraRefs || []).length >= extraRefLimit()) {
                toast('当前模型最多附加 ' + extraRefLimit() + ' 张参考图');
                return;
            }
            var entry = {
                pending: true,
                name: file.name || '参考图',
                thumbUrl: URL.createObjectURL(file),
            };
            state.extraRefs.push(entry);
            renderExtraRefs();
            var prepare = (!keepOriginal && file.size > threshold && bar &&
                    typeof bar.compressImageBlob === 'function')
                ? bar.compressImageBlob(file, 5).then(function (r) { return r.blob; })
                : Promise.resolve(file);
            prepare.then(function (blob) {
                var uploaded = (bar && typeof bar.uploadReferenceToLibrary === 'function')
                    ? bar.uploadReferenceToLibrary(blob, file.name)
                    : Promise.resolve(null);
                return uploaded.then(function (imported) {
                    if (imported && imported.id) {
                        settleExtraRef(entry, {
                            kind: 'id',
                            value: String(imported.id),
                            name: imported.name || file.name,
                            url: '/api/thumb/' + encodeURIComponent(imported.id) + '?w=160',
                        });
                        return;
                    }
                    if (bar && typeof bar.attachReferenceAsDataUrl === 'function') {
                        return bar.attachReferenceAsDataUrl(blob, file.name).then(function (ref) {
                            settleExtraRef(entry, {
                                kind: 'url',
                                value: ref.url || ref.value,
                                name: ref.name || file.name,
                                url: ref.url || ref.value,
                            });
                        });
                    }
                    settleExtraRef(entry, null);
                });
            }).catch(function () {
                settleExtraRef(entry, null);
                toast('参考图读取失败');
            });
        });
    }

    function usableExtraRefs() {
        return (state.extraRefs || []).filter(function (r) {
            return r && !r.pending && r.value;
        }).map(function (r) {
            return { kind: r.kind || 'id', value: r.value, name: r.name || '' };
        });
    }

    /* ══════════════════════════════════════════════════════════════════
       一、几何
       ══════════════════════════════════════════════════════════════════ */

    /* 多个物体合并成一个外接框。 */
    function computeUnionBox(objects) {
        var minX = 1, minY = 1, maxX = 0, maxY = 0;
        objects.forEach(function (obj) {
            minX = Math.min(minX, obj.box.x);
            minY = Math.min(minY, obj.box.y);
            maxX = Math.max(maxX, obj.box.x + obj.box.w);
            maxY = Math.max(maxY, obj.box.y + obj.box.h);
        });
        return {
            x: clamp(minX, 0.01, 0.94),
            y: clamp(minY, 0.01, 0.94),
            w: clamp(maxX - minX, MIN_BOX, 0.98),
            h: clamp(maxY - minY, MIN_BOX, 0.98),
        };
    }

    /* 选区是否被移动 / 缩放 / 旋转过 —— 决定显示「完成 ×」还是四页签。 */
    function isBoxTransformed(sel) {
        if (!sel) return false;
        var ob = sel.origBox || sel.box;
        var dx = Math.abs(sel.box.x - ob.x);
        var dy = Math.abs(sel.box.y - ob.y);
        var dw = Math.abs(sel.box.w - ob.w);
        var dh = Math.abs(sel.box.h - ob.h);
        var dr = Math.abs(sel.rotation || 0);
        return dx > 0.004 || dy > 0.004 || dw > 0.004 || dh > 0.004 || dr > 0.6;
    }

    /* 旋转后的四角（像素坐标）—— 原位虚框到新位置的四条连线用它。 */
    function getRotatedCornersPx(box, rotationDeg, stageW, stageH) {
        var cx = (box.x + box.w / 2) * stageW;
        var cy = (box.y + box.h / 2) * stageH;
        var hw = (box.w * stageW) / 2;
        var hh = (box.h * stageH) / 2;
        var rad = ((rotationDeg || 0) * Math.PI) / 180;
        var cos = Math.cos(rad);
        var sin = Math.sin(rad);
        return [
            { x: -hw, y: -hh }, { x: hw, y: -hh },
            { x: hw, y: hh }, { x: -hw, y: hh },
        ].map(function (pt) {
            return { x: cx + pt.x * cos - pt.y * sin, y: cy + pt.x * sin + pt.y * cos };
        });
    }

    /* 指针位置 → 归一化坐标（相对图片盒）。 */
    function pointerPoint(clientX, clientY) {
        var rect = pictureRect();
        return {
            x: clamp((clientX - rect.left) / (rect.width || 1), 0, 1),
            y: clamp((clientY - rect.top) / (rect.height || 1), 0, 1),
            px: clientX - rect.left,
            py: clientY - rect.top,
            rect: rect,
        };
    }

    /* 图片在屏幕上的实际盒 —— 浮层要严格贴住它，不能用 frame 的盒：
       图片是 object-fit: contain，四周可能有留白。 */
    function pictureRect() {
        var img = state.imgEl;
        var fallback = el('lb-edit-overlay').getBoundingClientRect();
        if (!img || !img.getBoundingClientRect) return fallback;
        var box = img.getBoundingClientRect();
        if (!box.width || !box.height) return fallback;
        return box;
    }

    /* 让浮层（以及两块画布）的盒与图片完全重合。 */
    function syncOverlayToPicture() {
        var overlay = el('lb-edit-overlay');
        var frame = el('lb-frame');
        if (!overlay || !frame) return;
        var pic = pictureRect();
        var own = frame.getBoundingClientRect();
        if (!pic.width || !own.width) return;
        var same = Math.abs(pic.left - own.left) < 0.6
            && Math.abs(pic.top - own.top) < 0.6
            && Math.abs(pic.width - own.width) < 0.6
            && Math.abs(pic.height - own.height) < 0.6;
        if (same) {
            frame.style.width = '';
            frame.style.height = '';
            overlay.style.inset = '';
            overlay.style.left = '';
            overlay.style.top = '';
            overlay.style.width = '';
            overlay.style.height = '';
            return;
        }
        frame.style.width = pic.width + 'px';
        frame.style.height = pic.height + 'px';
        overlay.style.inset = 'auto';
        overlay.style.left = (pic.left - own.left) + 'px';
        overlay.style.top = (pic.top - own.top) + 'px';
        overlay.style.width = pic.width + 'px';
        overlay.style.height = pic.height + 'px';
    }

    function polygonArea(poly) {
        if (!poly || poly.length < 3) return 0;
        var s = 0;
        for (var i = 0; i < poly.length; i++) {
            var a = poly[i], b = poly[(i + 1) % poly.length];
            s += a[0] * b[1] - b[0] * a[1];
        }
        return Math.abs(s / 2);
    }
    function pointInPolygon(nx, ny, poly) {
        var inside = false;
        for (var i = 0, j = poly.length - 1; i < poly.length; j = i++) {
            var xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
            if (((yi > ny) !== (yj > ny)) && (nx < (xj - xi) * (ny - yi) / (yj - yi) + xi)) inside = !inside;
        }
        return inside;
    }
    function objectArea(o) {
        if (o && o.polygon && o.polygon.length >= 3) return polygonArea(o.polygon);
        return o ? o.box.w * o.box.h : 0;
    }
    function objectHit(o, nx, ny) {
        if (o.polygon && o.polygon.length >= 3) return pointInPolygon(nx, ny, o.polygon);
        return nx >= o.box.x && nx <= o.box.x + o.box.w && ny >= o.box.y && ny <= o.box.y + o.box.h;
    }

    /* 命中哪个物体：优先小的，嵌套的物体才好点。有轮廓看轮廓，没有看矩形。 */
    function findObjectAt(nx, ny) {
        var hits = state.objects.filter(function (o) { return objectHit(o, nx, ny); });
        if (!hits.length) return null;
        hits.sort(function (a, b) { return objectArea(a) - objectArea(b); });
        return hits[0];
    }

    function selectionName(sel) {
        if (!sel || !sel.objects.length) return '';
        return sel.objects.map(function (o) { return o.name; }).join('、');
    }

    /* 点是否落在当前选区里（自由框选里区分「拖已有框」和「拉新框」）。 */
    function pointInSelection(sel, nx, ny) {
        if (!sel || !sel.box) return false;
        return nx >= sel.box.x && nx <= sel.box.x + sel.box.w
            && ny >= sel.box.y && ny <= sel.box.y + sel.box.h;
    }

    /* ══════════════════════════════════════════════════════════════════
       二、浮层渲染
       ══════════════════════════════════════════════════════════════════ */

    function renderOverlay() {
        syncDetectScanning();
        var overlay = el('lb-edit-overlay');
        if (!overlay) return;
        if (!state.editMode) {
            overlay.hidden = true;
            hidePreview();
            return;
        }
        overlay.hidden = false;
        overlay.classList.toggle('is-marquee', state.editTool === 'marquee');
        renderThinking();

        syncOverlayToPicture();
        var rect = pictureRect();
        state.stageW = rect.width || 960;
        state.stageH = rect.height || 540;

        var sel = state.selection;
        var dragging = !!state.dragState;

        /* 1. 没选区、且在智能识别模式 → 物体中心冒一个小圆点。 */
        var hotspots = el('lb-hotspots');
        if (hotspots) {
            hotspots.innerHTML = '';
            if (!sel && state.editTool === 'detect') {
                state.objects.forEach(function (obj) {
                    /* 正在悬停的物体改用 Flow 磨砂框高亮，不再叠那个中心圆点。 */
                    if (state.hoveredObjectId === obj.id) return;
                    var dot = document.createElement('i');
                    dot.className = 'lb-hotspot';
                    dot.style.left = ((obj.box.x + obj.box.w / 2) * 100) + '%';
                    dot.style.top = ((obj.box.y + obj.box.h / 2) * 100) + '%';
                    hotspots.appendChild(dot);
                });
            }
        }

        /* 2. 悬停的物体 → 磨砂卡片 + 居中的名字胶囊。 */
        var hovered = (!dragging && state.editTool === 'detect' && state.hoveredObjectId)
            ? state.objects.filter(function (o) { return o.id === state.hoveredObjectId; })[0]
            : null;
        var alreadySelected = hovered && sel && sel.objects.some(function (o) {
            return o.id === hovered.id;
        });
        var hoverBox = el('lb-hover-box');
        var hoverPill = el('lb-hover-pill');
        if (hoverBox) {
            var showHover = !!hovered && !alreadySelected;
            hoverBox.hidden = !showHover;
            if (showHover) {
                hoverBox.style.left = (hovered.box.x * 100) + '%';
                hoverBox.style.top = (hovered.box.y * 100) + '%';
                hoverBox.style.width = (hovered.box.w * 100) + '%';
                hoverBox.style.height = (hovered.box.h * 100) + '%';
                if (hoverPill) hoverPill.textContent = hovered.name;
            }
        }

        // 悬停态照 Flow：优先显示磨砂圆角框（hoverBox），中心不留圆点。
        // 多边形轮廓只在选中/多选时用，悬停不再画描边顶掉矩形框。
        var hoverPolySvg = el('lb-hover-polygon');
        if (hoverPolySvg) {
            hoverPolySvg.hidden = true;
            hoverPolySvg.innerHTML = '';
        }
        var ghosts = el('lb-ghosts');
        var ghostPolySvg = el('lb-ghost-polygon');
        var bbox = el('lb-bbox');
        var trail = el('lb-trail-lines');
        var origBoxEl = el('lb-orig-box');
        var movePill = el('lb-move-pill');
        var dock = el('lb-dock');
        var hint = el('lb-edit-hint');

        /* 3. 没有选区：藏掉选框、轨迹、完成胶囊与四页签。 */
        if (!sel) {
            if (ghosts) ghosts.innerHTML = '';
            var _gs = el('lb-ghost-polygon'); if (_gs) { _gs.innerHTML = ''; _gs.hidden = true; }
            var _hs = el('lb-hover-polygon'); if (_hs) { _hs.innerHTML = ''; _hs.hidden = true; }
            if (bbox) bbox.hidden = true;
            if (origBoxEl) origBoxEl.hidden = true;
            if (trail) { trail.hidden = true; trail.innerHTML = ''; }
            if (movePill) movePill.hidden = true;
            if (dock) dock.hidden = true;
            if (hint) hint.hidden = false;
            hidePreview();
            return;
        }

        if (hint) hint.hidden = true;

        var box = sel.box;
        var custom = !!sel.isCustom;
        var transformed = isBoxTransformed(sel);
        var moved = transformed;
        var visualBox = { x: box.x, y: box.y, w: box.w, h: box.h };
        var visualRotation = custom && !transformed ? 0 : (sel.rotation || 0);

        /* 4. 多选且没动过 → 每个物体自己的发光轮廓。有轮廓画多边形，否则矩形 ghost。 */
        if (ghosts) {
            ghosts.innerHTML = '';
            if (ghostPolySvg) { ghostPolySvg.innerHTML = ''; ghostPolySvg.hidden = true; }
            if (sel.objects.length > 1 && !moved) {
                if (ghostPolySvg) ghostPolySvg.setAttribute('viewBox', '0 0 ' + state.stageW + ' ' + state.stageH);
                sel.objects.forEach(function (obj) {
                    if (obj.polygon && obj.polygon.length >= 3 && ghostPolySvg) {
                        ghostPolySvg.hidden = false;
                        var pts = obj.polygon.map(function (pt) { return (pt[0] * state.stageW).toFixed(1) + ',' + (pt[1] * state.stageH).toFixed(1); }).join(' ');
                        ghostPolySvg.innerHTML += '<polygon points="' + pts + '" fill="rgba(255,255,255,.10)" stroke="rgba(255,255,255,.9)" stroke-width="1.8" stroke-linejoin="round"/>';
                        return;
                    }
                    var ghost = document.createElement('i');
                    ghost.className = 'lb-ghost';
                    ghost.style.left = (obj.box.x * 100) + '%';
                    ghost.style.top = (obj.box.y * 100) + '%';
                    ghost.style.width = (obj.box.w * 100) + '%';
                    ghost.style.height = (obj.box.h * 100) + '%';
                    ghosts.appendChild(ghost);
                });
            }
        }

        /* 5. 变换框（Flow 选中态：顶部深色名称标签，照悬停胶囊的样子）。 */
        if (bbox) {
            bbox.hidden = false;
            bbox.style.left = (visualBox.x * 100) + '%';
            bbox.style.top = (visualBox.y * 100) + '%';
            bbox.style.width = (visualBox.w * 100) + '%';
            bbox.style.height = (visualBox.h * 100) + '%';
            bbox.style.transform = 'rotate(' + visualRotation + 'deg)';
            bbox.style.setProperty('--lb-rot', visualRotation + 'deg');
            /* 光带位置按旋转角度实时算：-45°→120%、0°→50%、+45°→-20%，拖动中实时跟随 */
            var glarePos = 50 - (visualRotation / 45) * 70;
            bbox.style.setProperty('--lb-gp', glarePos + '%');
            if (origBoxEl) origBoxEl.style.setProperty('--lb-gp', glarePos + '%');
            var multiIdle = sel.objects.length > 1 && !moved;
            bbox.classList.toggle('is-multi-idle', multiIdle);
            /* 旋转后 / 拖动旋转时：框面斜向高光（Flow 的表面闪光），见 gallery.css */
            bbox.classList.toggle('is-rotated', Math.abs(visualRotation) > 0.6);
            bbox.classList.toggle('is-dragging', !!(state.dragState && state.dragState.mode === 'rotate'));
            if (origBoxEl) {
                origBoxEl.classList.toggle('is-rotated', Math.abs(visualRotation) > 0.6);
                origBoxEl.classList.toggle('is-dragging', !!(state.dragState && state.dragState.mode === 'rotate'));
            }
            var bboxLabel = el('lb-bbox-label');
            if (bboxLabel) {
                var labelName = selectionName(sel);
                bboxLabel.textContent = labelName;
                bboxLabel.hidden = !labelName || multiIdle;
                bboxLabel.title = labelName;
            }
            orientRotateHandle(visualBox, multiIdle, visualRotation);
        }

        /* 6. 位移 / 旋转后：照 Flow —— 原位白实线圆角框 + 原角到新角四角连线。
           原位框走独立 HTML 层（百分比定位）不走 SVG，避免 viewBox 缩放导致旋转后原框不显示；SVG 只画四条连线。 */
        if (origBoxEl) {
            if (moved && sel.origBox) {
                origBoxEl.hidden = false;
                origBoxEl.style.left = (sel.origBox.x * 100) + '%';
                origBoxEl.style.top = (sel.origBox.y * 100) + '%';
                origBoxEl.style.width = (sel.origBox.w * 100) + '%';
                origBoxEl.style.height = (sel.origBox.h * 100) + '%';
            } else {
                origBoxEl.hidden = true;
            }
        }
        if (trail) {
            if (moved && sel.origBox && origBoxEl && bbox) {
                trail.hidden = false;
                trail.innerHTML = '';
                /* 端点直接按两个框的实际页面矩形算（相对连线层的坐标）：
                   原框取矩形四角，新框取未旋转矩形四角绕其中心旋转后的角点。
                   与屏幕上看到的框边严丝合缝，不用估算的浮层宽高。 */
                var tRect = trail.getBoundingClientRect();
                var oRect = origBoxEl.getBoundingClientRect();
                var bRect = bbox.getBoundingClientRect();
                var rot = ((visualRotation || 0) * Math.PI) / 180;
                var cosR = Math.cos(rot), sinR = Math.sin(rot);
                var ncx = bRect.left + bRect.width / 2 - tRect.left;
                var ncy = bRect.top + bRect.height / 2 - tRect.top;
                var nbW = bbox.offsetWidth, nbH = bbox.offsetHeight;
                var signs = [[-1, -1], [1, -1], [1, 1], [-1, 1]];
                var diag = Math.SQRT1_2;
                var oR = Math.min(26, oRect.width / 2, oRect.height / 2);
                var nR = Math.min(26, nbW / 2, nbH / 2);
                signs.forEach(function (sgn, i) {
                    var sx = sgn[0], sy = sgn[1];
                    /* 端点取圆角弧 45° 处：圆心在距角 radius 处，沿对角线向角外 radius */
                    var ocx = oRect.left - tRect.left + (sx < 0 ? oR : oRect.width - oR);
                    var ocy = oRect.top - tRect.top + (sy < 0 ? oR : oRect.height - oR);
                    var ox = ocx + sx * oR * diag;
                    var oy = ocy + sy * oR * diag;
                    var lx = sx * (nbW / 2 - nR) + sx * nR * diag;
                    var ly = sy * (nbH / 2 - nR) + sy * nR * diag;
                    var nx = ncx + lx * cosR - ly * sinR;
                    var ny = ncy + lx * sinR + ly * cosR;
                    var dx = nx - ox, dy = ny - oy;
                    var len = Math.hypot(dx, dy);
                    if (len < 1) return;
                    var line = document.createElement('i');
                    line.className = 'lb-trail-line';
                    line.style.left = ox + 'px';
                    line.style.top = (oy - 0.75) + 'px';
                    line.style.width = len + 'px';
                    line.style.transform = 'rotate(' + (Math.atan2(dy, dx) * 180 / Math.PI) + 'deg)';
                    trail.appendChild(line);
                });
            } else {
                trail.hidden = true;
                trail.innerHTML = '';
            }
        }

        /* 7. 位置：位移过 → 「完成 ×」；否则 → 四页签浮层。 */
        var centerX = (visualBox.x + visualBox.w / 2) * state.stageW;
        var bottomY = (visualBox.y + visualBox.h) * state.stageH;
        var topY = visualBox.y * state.stageH;

        if (moved) {
            /* 位移过 → dock 收起，只留胶囊：点胶囊即按拖放结果以 move 提交生成。
               位移前已在描述框填的补充说明保留在输入框里，commitMove 提交时拼进 prompt。 */
            if (dock) dock.hidden = true;
            if (movePill) {
                movePill.hidden = false;
                var confirmBtn = el('lb-confirm-move');
                if (confirmBtn) {
                    var __m = moveMeta(sel);
                    confirmBtn.textContent = '完成 ' + __m.scalePercent + '% · 生成';
                }
                var pillW = movePill.offsetWidth || 150;
                var leftPx = clamp(centerX - pillW / 2, 12, state.stageW - pillW - 12);
                var above = bottomY + 56 > state.stageH && topY > 56;
                var topPx = above ? topY - 52 : Math.min(bottomY + 12, state.stageH - 48);
                movePill.style.left = leftPx + 'px';
                movePill.style.top = topPx + 'px';
            }
        } else {
            if (movePill) movePill.hidden = true;
            if (dock) {
                dock.hidden = false;
                syncDockContents(sel);
                placeDock(centerX, bottomY, topY, sel);
            }
        }

        renderPreview();
    }

    /* 旋转手柄照 Flow 默认挂顶部正中（细线连白方块）；贴顶部边缘时改挂侧边，
       贴右边缘改挂左侧，避免超出画布。 */
    function orientRotateHandle(box, multiIdle, rotationDeg) {
        var anchor = el('lb-bbox-rotate-anchor');
        if (!anchor) return;
        anchor.classList.remove('is-left', 'is-top');
        var visual = cloneBox(box);
        if (Math.abs(rotationDeg || 0) > 0.6) {
            /* 旋转后按四个实际角点的屏幕位置决定手柄挂在哪条边，避免
               手柄仍在视觉框外悬空或和框线交叉。 */
            var corners = [
                { x: visual.x - visual.w / 2, y: visual.y - visual.h / 2 },
                { x: visual.x + visual.w / 2, y: visual.y - visual.h / 2 },
                { x: visual.x + visual.w / 2, y: visual.y + visual.h / 2 },
                { x: visual.x - visual.w / 2, y: visual.y + visual.h / 2 },
            ];
            var rad = (rotationDeg * Math.PI) / 180;
            var cosR = Math.cos(rad), sinR = Math.sin(rad);
            corners.forEach(function (p) {
                var dx = p.x * cosR - p.y * sinR;
                var dy = p.x * sinR + p.y * cosR;
                p.x = visual.x + visual.w / 2 + dx;
                p.y = visual.y + visual.h / 2 + dy;
            });
            var minY = Math.min.apply(null, corners.map(function (p) { return p.y; }));
            var maxX = Math.max.apply(null, corners.map(function (p) { return p.x; }));
            var topCount = corners.filter(function (p) { return p.y <= minY + 0.02; }).length;
            if (topCount >= 2) anchor.classList.add('is-top');
            else if (maxX > 0.88) anchor.classList.add('is-left');
            return;
        }
        if (box.y < 0.10) {
            if (box.x + box.w > 0.88) anchor.classList.add('is-left');
            // 否则保持默认右侧挂法（无类名）
        } else {
            anchor.classList.add('is-top');
        }
    }

    /* 四页签里的内容（高亮、占位文字、消除摘要）。 */
    function syncDockContents(sel) {
        var dock = el('lb-dock');
        if (!dock) return;

        dock.querySelectorAll('[data-flow-tab]').forEach(function (btn) {
            btn.classList.toggle('is-on', btn.getAttribute('data-flow-tab') === sel.activeTab);
        });
        dock.querySelectorAll('.lb-dock-panel').forEach(function (panel) {
            panel.hidden = panel.id !== ('lb-panel-' + sel.activeTab);
        });

        var count = sel.objects.length;
        var input = el('lb-prompt-input');
        var erase = el('lb-erase-summary');
        if (count > 1) {
            if (input) input.placeholder = '描述对 ' + count + ' 个已选物体的修改';
            if (erase) erase.textContent = '将智能消除 ' + count + ' 个已选物体并补全背景';
        } else {
            var name = sel.objects[0] ? sel.objects[0].name : '已选区域';
            if (input) input.placeholder = '描述对「' + name + '」的修改';
            if (erase) erase.textContent = '将智能消除「' + name + '」并补全背景';
        }

        dock.querySelectorAll('[data-subject-op]').forEach(function (btn) {
            btn.classList.toggle('is-on', sel.subjectOp === btn.getAttribute('data-subject-op'));
        });
        var subjectConfirm = el('lb-subject-confirm');
        if (subjectConfirm) {
            var ready = !!sel.subjectOp && sel.subjectOp !== 'none';
            subjectConfirm.classList.toggle('is-ready', ready);
        }

        var palette = selectionPalette(sel);
        dock.querySelectorAll('[data-palette-color]').forEach(function (btn) {
            btn.classList.toggle('is-on', !!palette && palette.primary === normalizeHexColor(btn.getAttribute('data-palette-color')));
        });
        var hex = el('lb-palette-hex');
        var picker = el('lb-palette-picker');
        var reset = el('lb-palette-reset');
        if (hex) hex.textContent = palette ? palette.primary : '未选颜色';
        if (picker && palette) picker.value = palette.primary;
        if (reset) reset.classList.toggle('is-on', !palette);
        var confirmBtn = el('lb-palette-confirm');
        if (confirmBtn) confirmBtn.classList.toggle('is-ready', !!palette);
    }

    /* 浮层贴在选框下方；下面放不下就翻到上方（Flow 对底部物体的处理）。 */
    function placeDock(centerX, bottomY, topY, sel) {
        var dock = el('lb-dock');
        if (!dock) return;
        var dockW = Math.min(430, state.stageW - 24);
        dock.style.width = dockW + 'px';
        var estH = sel.activeTab === 'subject' ? 272
            : sel.activeTab === 'palette' ? 215
            : sel.activeTab === 'erase' ? 222
            : sel.activeTab ? 232 : 88;
        /* 按浮层真实高度定位：估算偏小会让面板下沿溢出画布、被 overlay 的
           overflow:hidden 裁掉（色板两行大色块实际远高于估算）。dock 此时
           已取消 hidden，offsetHeight 即当前页签的真实高度。 */
        var measuredH = dock.offsetHeight || 0;
        if (measuredH > estH) estH = measuredH;
        var spaceBelow = state.stageH - bottomY;
        var above = spaceBelow < estH + 14 && topY > estH * 0.65;
        var left = clamp(centerX - dockW / 2, 12, Math.max(12, state.stageW - dockW - 12));
        var top = above
            ? clamp(topY - estH - 12, 8, Math.max(8, state.stageH - estH - 8))
            : clamp(bottomY + 12, 8, Math.max(8, state.stageH - estH - 8));
        dock.style.left = left + 'px';
        dock.style.top = top + 'px';
        dock.classList.toggle('is-above', above);
    }

    /* ══════════════════════════════════════════════════════════════════
       三、模式切换（进 / 出编辑、识别 / 框选）
       ══════════════════════════════════════════════════════════════════ */

    /* 进入 / 退出「编辑」（模糊画笔）模式：左侧保留与智能识别一样的竖排
       胶囊栏（#lb-bottom-blur）；底部横条像智能识别输入栏一样，从「编辑」
       按钮展开、贴在图片正下方居中（setBlurDockVisible），但不显示输入框。
       与智能识别互斥：进来先关识别编辑态，出去恢复底部默认条。
       以后新增编辑工具就往胶囊里加图标、往底部横条里加控件。 */
    /* 同步左侧工具胶囊的选中态。识别/框选用 `.is-on`（浅色反白），
       模糊/裁切沿用同一套视觉语言，不能用下拉菜单的 `.is-active`。 */
    function syncToolButtons() {
        var blurBtn = el('lb-tool-blur');
        var cropBtn = el('lb-tool-crop');
        if (blurBtn) {
            blurBtn.classList.toggle('is-on', state.lbTool === 'blur');
            blurBtn.setAttribute('aria-pressed', state.lbTool === 'blur' ? 'true' : 'false');
        }
        if (cropBtn) {
            cropBtn.classList.toggle('is-on', state.lbTool === 'crop');
            cropBtn.setAttribute('aria-pressed', state.lbTool === 'crop' ? 'true' : 'false');
        }
    }

    /* 在 blur/crop 之间切换当前编辑工具（不重放进场动画时直接调本函数）。 */
    function setLbTool(kind) {
        kind = kind === 'crop' ? 'crop' : 'blur';
        if (kind === 'crop' && !global.MagpieCropTool) kind = 'blur';
        state.lbTool = kind;
        syncToolButtons();
        if (typeof global.renderToolRail === 'function') global.renderToolRail(kind);
        if (kind === 'crop') {
            if (global.MagpieBlurTool) global.MagpieBlurTool.setEnabled(false);
            var ok = global.MagpieCropTool.setEnabled(true);
            if (ok === false) {
                /* 裁剪建不起来（矢量图等）：留在模糊，避免图片被半接管。 */
                state.lbTool = 'blur';
                syncToolButtons();
                if (typeof global.renderToolRail === 'function') global.renderToolRail('blur');
                if (global.MagpieBlurTool) {
                    if (typeof global.MagpieBlurTool.setTool === 'function') global.MagpieBlurTool.setTool('blur');
                    if (typeof global.MagpieBlurTool.setMode === 'function') global.MagpieBlurTool.setMode('paint');
                    global.MagpieBlurTool.setEnabled(true);
                }
                return false;
            }
        } else {
            if (global.MagpieCropTool) global.MagpieCropTool.setEnabled(false);
            if (global.MagpieBlurTool) {
                if (typeof global.MagpieBlurTool.setTool === 'function') global.MagpieBlurTool.setTool('blur');
                if (typeof global.MagpieBlurTool.setMode === 'function') global.MagpieBlurTool.setMode('paint');
                global.MagpieBlurTool.setEnabled(true);
            }
        }
        return true;
    }

    function exitLightboxLayersIfOpen() {
        if (global.MagpieLightboxLayers && global.MagpieLightboxLayers.isOpen()) {
            global.MagpieLightboxLayers.exit({restoreBlur: false});
        }
    }

    function enterToolMode(kind) {
        /* 图层模式和编辑模式互斥：进来先收起图层横条与左胶囊。 */
        exitLightboxLayersIfOpen();
        /* 先退出可能开着的识别编辑态（关浮层、关全局修改框、让输入栏回去）。 */
        if (state.editMode) setEditMode(false);
        state.blurMode = true;
        state.selection = null;
        state.hoveredObjectId = null;
        state.dragState = null;
        hidePreview();
        var overlay = el('lb-edit-overlay');
        if (overlay) overlay.hidden = true;
        var composer = el('lb-global-composer');
        if (composer) composer.hidden = true;
        /* 量「编辑」按钮与图片盒子必须在藏底部条之前（同输入栏展开）。 */
        if (global.MagpieGalleryComposer
            && typeof global.MagpieGalleryComposer.beginTransition === 'function') {
            global.MagpieGalleryComposer.beginTransition();
        }
        var defBar = el('lb-bottom-default');
        var editBar = el('lb-bottom-edit');
        var blurBar = el('lb-bottom-blur');
        if (defBar) defBar.hidden = true;
        if (editBar) editBar.hidden = true;
        if (blurBar) blurBar.hidden = false;
        if (global.MagpieGalleryComposer
            && typeof global.MagpieGalleryComposer.setBlurDockVisible === 'function') {
            global.MagpieGalleryComposer.setBlurDockVisible(true);
        } else {
            var rail = el('lb-tool-rail');
            if (rail) rail.hidden = false;
        }
        setLbTool(kind || 'blur');
        renderOverlay();
    }

    function enterBlurEditMode() {
        enterToolMode('blur');
    }

    function exitBlurEditMode() {
        if (global.MagpieGalleryComposer
            && typeof global.MagpieGalleryComposer.beginTransition === 'function') {
            global.MagpieGalleryComposer.beginTransition();
        }
        state.blurMode = false;
        state.lbTool = 'blur';
        if (global.MagpieBlurTool) global.MagpieBlurTool.setEnabled(false);
        if (global.MagpieCropTool) global.MagpieCropTool.setEnabled(false);
        syncToolButtons();
        if (typeof global.renderToolRail === 'function') global.renderToolRail('blur');
        /* 先把底部工具条换回默认那条，再做 FLIP。
           setBlurDockVisible(false) 内部会调用 flipPicture()，而 FLIP 要量
           「动画结束后」的盒子：如果这时模糊横条还占着布局高度，量到的结束
           盒子仍是压小的尺寸，动画等于原地不动，紧接着换工具条时大图才
           突然变大 —— 看起来就是「关掉的时候跳一下」。框选编辑的
           setEditMode(false) 正是先换工具条、后 FLIP，所以它不跳。 */
        var defBar = el('lb-bottom-default');
        var editBar = el('lb-bottom-edit');
        var blurBar = el('lb-bottom-blur');
        if (defBar) defBar.hidden = false;
        if (editBar) editBar.hidden = true;
        if (blurBar) blurBar.hidden = true;
        if (global.MagpieGalleryComposer
            && typeof global.MagpieGalleryComposer.setBlurDockVisible === 'function') {
            global.MagpieGalleryComposer.setBlurDockVisible(false);
        } else {
            var rail = el('lb-tool-rail');
            if (rail) rail.hidden = true;
        }
    }

    function setEditMode(on, opts) {
        opts = opts || {};
        if (on) exitLightboxLayersIfOpen();
        /* 进入智能识别时退出模糊画笔模式，保证两层画布不互斥抢指针。 */
        if (on && state.blurMode) exitBlurEditMode();
        /* 编辑浮层和模糊画布都盖在图上：进编辑时先把画笔关掉，
           免得两层同时吃指针事件（涂抹变成了拖选框）。 */
        state.editMode = !!on;
        state.selection = null;
        state.hoveredObjectId = null;
        state.dragState = null;
        if (state.editMode && global.MagpieBlurTool
            && global.MagpieBlurTool.state && global.MagpieBlurTool.state.enabled) {
            global.MagpieBlurTool.setEnabled(false);
        }
        if (state.editMode && global.MagpieCropTool
            && global.MagpieCropTool.state && global.MagpieCropTool.state.enabled) {
            global.MagpieCropTool.setEnabled(false);
        }
        if (!state.editMode) {
            hidePreview();
            closeMyPromptPanel();
            var composer = el('lb-global-composer');
            if (composer) composer.hidden = true;
        }
        var defBar = el('lb-bottom-default');
        var editBar = el('lb-bottom-edit');
        /* In edit mode the plain 「编辑」 entry steps aside: the tool group
           becomes the vertical rail on the left of the picture, and the
           bottom of the screen turns into the gallery's own composer.

           Both measurements are taken *before* the bars are swapped: the
           composer grows out of the 「编辑」 pill, and the picture's FLIP
           starts from the box it has right now. Hiding the bar changes both,
           so measuring afterwards would measure the wrong thing. */
        if (global.MagpieGalleryComposer
            && typeof global.MagpieGalleryComposer.beginTransition === 'function') {
            global.MagpieGalleryComposer.beginTransition();
        }
        if (defBar) defBar.hidden = state.editMode;
        if (editBar) editBar.hidden = !state.editMode;
        if (global.MagpieGalleryComposer) {
            global.MagpieGalleryComposer.setEditVisible(state.editMode);
        }
        /* 接地入口默认只开本地自由框选；智能识别必须显式点工具并确认。 */
        if (state.editMode) setEditTool(opts.tool || 'marquee');
        renderOverlay();
    }

    function setEditTool(tool) {
        state.editTool = tool === 'marquee' ? 'marquee' : 'detect';
        state.hoveredObjectId = null;
        var isDetect = state.editTool === 'detect';
        if (!isDetect && state.selection && state.selection.isCustom) state.selection = null;
        var detectBtn = el('lb-tool-detect');
        var marqueeBtn = el('lb-tool-marquee');
        if (detectBtn) {
            detectBtn.classList.toggle('is-on', isDetect);
            detectBtn.setAttribute('aria-pressed', isDetect ? 'true' : 'false');
        }
        if (marqueeBtn) {
            marqueeBtn.classList.toggle('is-on', !isDetect);
            marqueeBtn.setAttribute('aria-pressed', !isDetect ? 'true' : 'false');
        }
        var hintText = el('lb-edit-hint-text');
        if (hintText) hintText.textContent = currentHintText();
        var overlay = el('lb-edit-overlay');
        if (overlay) overlay.classList.toggle('is-marquee', !isDetect);
        renderOverlay();
    }

    function setHintText(txt) { var h = el('lb-edit-hint-text'); if (h) h.textContent = txt; }
    function currentHintText() {
        if (state.editTool === 'marquee') return '在画面任意区域按住拖拽，即可自由框选局部区域进行编辑';
        if (state.segmentStatus === 'loading') return '正在识别物体…（调用智能识别模型中）';
        if (state.segmentStatus === 'done' && state.segmentCount) return '已识别 ' + state.segmentCount + ' 个物体，悬停画面查看轮廓，点击可选中或连续多选';
        if (state.segmentStatus === 'error') return '智能识别失败：' + (state.segmentError || '无可用结果') + '（仍可自由框选，图层框不受影响）';
        if (state.segmentStatus === 'done') return '已识别完成，但没有返回可用物体（仍可自由框选）';
        return '在画面拖拽可自由框选；也可切换到智能识别自动定位物体（需确认模型调用）';
    }
    function restoreHint() { setHintText(currentHintText()); }

    /* 智能识别思考过程面板：照图库助手活动面板的思考区——头部一行状态、
       可展开正文。正文优先模型返回的思考内容（reasoning），没有时展示
       本次识别的步骤记录。仅在点击过「智能识别」后出现，退出编辑随浮层隐藏。 */
    function segmentElapsedText() {
        var ms = state.segmentStatus === 'loading' && state.segmentStartedAt
            ? Date.now() - state.segmentStartedAt
            : (state.segmentElapsedMs || 0);
        return Math.max(0, Math.round(ms / 1000)) + ' 秒';
    }
    function thinkingBodyText() {
        var reasoning = (state.segmentReasoning || '').trim();
        var log = (state.segmentLog || []).join('\n');
        if (reasoning) return log ? reasoning + '\n\n识别记录：\n' + log : reasoning;
        return log || '暂无思考内容，本次模型没有返回思考文本，以下为识别步骤记录。';
    }
    /* 折叠时露在头部下方的一小段预览（照图库助手：只显示一点点思考过程，
       展开才看全文）。优先取思考文本开头，模型没返回思考时取最近一步记录。 */
    function thinkingPreviewText() {
        var reasoning = (state.segmentReasoning || '').replace(/\s+/g, ' ').trim();
        if (reasoning) {
            if (state.segmentStatus === 'loading') {
                return reasoning.length > 160 ? '…' + reasoning.slice(-160) : reasoning;
            }
            return reasoning.length > 160 ? reasoning.slice(0, 160) + '…' : reasoning;
        }
        var log = state.segmentLog || [];
        if (log.length) return log[log.length - 1];
        if (state.segmentStatus === 'loading') return '正在分析画面中的主要可编辑物体…';
        return '';
    }
    /* 智能识别图标扫描动画开关：仅 segmentStatus==='loading' 时扫。 */
    function syncDetectScanning() {
        var scanning = state.segmentStatus === 'loading';
        ['lb-enter-segment', 'lb-tool-detect'].forEach(function (id) {
            var btn = el(id);
            if (btn) btn.classList.toggle('is-scanning', scanning);
        });
    }
    function renderThinking() {
        syncDetectScanning();
        var panel = el('lb-thinking');
        if (!panel) return;
        var show = state.editMode && state.editTool === 'detect' && state.segmentStatus === 'loading';
        panel.hidden = !show;
        if (!show) return;
        var dot = el('lb-thinking-dot');
        var status = el('lb-thinking-status');
        var caret = el('lb-thinking-caret');
        var body = el('lb-thinking-body');
        var label;
        if (state.segmentStatus === 'loading') label = '思考过程 · 思考中…（已等待 ' + segmentElapsedText() + '）';
        else if (state.segmentStatus === 'error') label = '思考过程 · 识别失败';
        else if (state.segmentCount) label = '思考过程 · 已思考 · 识别到 ' + state.segmentCount + ' 个物体';
        else label = '思考过程 · 已完成，但没有可用物体';
        if (status) status.textContent = label;
        if (dot) dot.className = 'lb-thinking-dot'
            + (state.segmentStatus === 'loading' ? ' is-running'
                : state.segmentStatus === 'error' ? ' is-error' : ' is-done');
        if (caret) caret.classList.toggle('is-open', !!state.thinkingOpen);
        var preview = el('lb-thinking-preview');
        if (preview) {
            var ptxt = thinkingPreviewText();
            preview.hidden = !ptxt || !!state.thinkingOpen;
            preview.textContent = ptxt;
        }
        if (body) {
            body.hidden = !state.thinkingOpen;
            body.textContent = thinkingBodyText();
        }
    }
    function cachedSegmentEntry(entry) {
        if (!entry) return null;
        if (Array.isArray(entry)) return { objects: entry, reasoning: '' };
        if (Array.isArray(entry.objects)) return entry;
        return null;
    }
    function objectsFromSegments(list) {
        if (!Array.isArray(list)) return [];
        var out = [];
        list.forEach(function (item, idx) {
            if (!item) return;
            var box = item.box_2d || item.box || [];
            if (!Array.isArray(box) || box.length !== 4) return;
            var ymin = Number(box[0]), xmin = Number(box[1]), ymax = Number(box[2]), xmax = Number(box[3]);
            if (![ymin, xmin, ymax, xmax].every(isFinite) || xmax <= xmin || ymax <= ymin) return;
            var bx = { x: clamp(xmin / 1000, 0, 0.99), y: clamp(ymin / 1000, 0, 0.99) };
            bx.w = clamp((xmax - xmin) / 1000, MIN_BOX, 0.99 - bx.x);
            bx.h = clamp((ymax - ymin) / 1000, MIN_BOX, 0.99 - bx.y);
            var poly = null;
            if (Array.isArray(item.polygon) && item.polygon.length >= 3) {
                poly = item.polygon.filter(function (pt) { return Array.isArray(pt) && pt.length >= 2 && isFinite(Number(pt[0])) && isFinite(Number(pt[1])); }).map(function (pt) { return [clamp(Number(pt[0]) / 1000, 0, 1), clamp(Number(pt[1]) / 1000, 0, 1)]; });
                if (poly.length < 3) poly = null;
            }
            out.push({ id: 'seg-' + idx, name: String(item.label || item.name || ('物体 ' + (idx + 1))).trim() || ('物体 ' + (idx + 1)), box: bx, polygon: poly, source: 'segment' });
        });
        return out;
    }
    var segmentTimer = null;
    function stopSegmentTimer() {
        if (segmentTimer) { clearInterval(segmentTimer); segmentTimer = null; }
    }
    function startSegmentTimer() {
        stopSegmentTimer();
        segmentTimer = setInterval(function () {
            if (state.segmentStatus !== 'loading') { stopSegmentTimer(); return; }
            renderThinking();
        }, 1000);
    }
    function requestSegmentationWithConfirm() {
        if (!state.open || !state.imageId) return;
        if (state.segmentConfirmPending) return;
        if (cachedSegmentEntry(state.segmentCache[state.imageId])) {
            setEditTool('detect');
            maybeStartSegmentation(true);
            return;
        }
        state.segmentConfirmPending = true;
        fetch('/api/images/' + state.imageId + '/segments/status')
            .then(function (r) { return r.json(); })
            .then(function (status) {
                if (status && status.cached) {
                    setEditTool('detect');
                    maybeStartSegmentation(true);
                    return;
                }
                var model = (status && status.model) || '当前识别模型';
                if (status && status.ok === false) {
                    toast((status.error || '无法获取识别模型') + '，请先在模型预设中配置智能识别模型');
                    return;
                }
                var dialog = global.MagpieDialog;
                if (!dialog || typeof dialog.confirm !== 'function') {
                    toast('确认对话框不可用，已取消智能识别');
                    return;
                }
                return dialog.confirm('调用智能识别模型？', {
                    body: '将使用 ' + model + ' 分析当前图片，并把缩小后的图片发送到该模型所属服务商；可能产生模型调用费用，图片内容会离开本机。是否继续？',
                    okText: '确认调用',
                    cancelText: '取消',
                }).then(function (yes) {
                    if (!yes || !state.open) return;
                    setEditTool('detect');
                    maybeStartSegmentation(true);
                });
            })
            .catch(function () {
                toast('无法确认识别模型，已取消智能识别');
            })
            .then(function () {
                state.segmentConfirmPending = false;
            });
    }

    function maybeStartSegmentation(force) {
        if (!state.open || !state.imageId) return;
        var cachedEntry = cachedSegmentEntry(state.segmentCache[state.imageId]);
        if (cachedEntry) {
            state.objects = cachedEntry.objects;
            state.segmentStatus = 'done';
            state.segmentCount = cachedEntry.objects.length;
            state.segmentReasoning = cachedEntry.reasoning || '';
            state.segmentError = '';
            state.thinkingOpen = false;
            if (!state.segmentLog || !state.segmentLog.length) {
                state.segmentLog = ['命中缓存，未重复调用模型。'];
            }
            restoreHint();
            renderOverlay();
            return;
        }
        if (state.segmentStatus === 'loading') return;
        var seq = ++state.segmentSeq;
        var imageId = state.imageId;
        var startedAt = Date.now();
        state.segmentStatus = 'loading';
        state.segmentError = '';
        state.segmentCount = 0;
        state.segmentModel = '';
        state.segmentReasoning = '';
        state.segmentElapsedMs = 0;
        state.segmentStartedAt = startedAt;
        state.segmentLog = [
            '已调用智能识别模型，正在分析画面中的主要可编辑物体…',
            '要求模型返回每个物体的名称、外接框和多边形轮廓。'
        ];
        state.thinkingOpen = false;
        startSegmentTimer();
        if (state.editTool === 'detect') setHintText('正在识别物体…（调用智能识别模型中）');
        renderOverlay();
        fetch('/api/images/' + imageId + '/segments/stream', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
            .then(function (r) {
                if (!r.body || !r.body.getReader) throw new Error('浏览器不支持流式读取');
                var reader = r.body.getReader();
                var decoder = new TextDecoder('utf-8');
                var buffer = '';
                var finalPayload = null;
                var streamError = '';
                function handleEvent(evt, data) {
                    if (seq !== state.segmentSeq || state.imageId !== imageId || !state.open) return;
                    if (evt === 'started') {
                        state.segmentModel = data.model || '';
                        if (data.message) state.segmentLog.push(data.message);
                    } else if (evt === 'progress') {
                        if (data.message) state.segmentLog.push(data.message);
                    } else if (evt === 'reasoning') {
                        state.segmentReasoning += data.delta || '';
                        renderThinking();
                    } else if (evt === 'content') {
                        renderThinking();
                    } else if (evt === 'result') {
                        finalPayload = data;
                    } else if (evt === 'error') {
                        streamError = data.error || data.detail || '无可用结果';
                        if (data.reasoning) state.segmentReasoning = data.reasoning;
                        if (data.model) state.segmentModel = data.model;
                    }
                    if (evt !== 'reasoning' && evt !== 'content') renderThinking();
                }
                function pump() {
                    return reader.read().then(function (chunk) {
                        if (chunk.done) {
                            if (buffer.trim()) {
                                buffer.split(/\n\n+/).forEach(function (block) {
                                    if (!block.trim()) return;
                                    var evt = 'message'; var payloadStr = '';
                                    block.split('\n').forEach(function (ln) {
                                        if (ln.indexOf('event:') === 0) evt = ln.slice(6).trim();
                                        else if (ln.indexOf('data:') === 0) payloadStr += ln.slice(5).trim();
                                    });
                                    if (payloadStr) { try { handleEvent(evt, JSON.parse(payloadStr)); } catch (e) {} }
                                });
                            }
                            return;
                        }
                        buffer += decoder.decode(chunk.value, { stream: true });
                        var idx;
                        while ((idx = buffer.indexOf('\n\n')) >= 0) {
                            var block = buffer.slice(0, idx);
                            buffer = buffer.slice(idx + 2);
                            var evt2 = 'message'; var payloadStr2 = '';
                            block.split('\n').forEach(function (ln) {
                                if (ln.indexOf('event:') === 0) evt2 = ln.slice(6).trim();
                                else if (ln.indexOf('data:') === 0) payloadStr2 += ln.slice(5).trim();
                            });
                            if (payloadStr2) { try { handleEvent(evt2, JSON.parse(payloadStr2)); } catch (e) {} }
                        }
                        return pump();
                    });
                }
                return pump().then(function () { return { payload: finalPayload, error: streamError }; });
            })
            .then(function (result) {
                if (seq !== state.segmentSeq || state.imageId !== imageId || !state.open) return;
                stopSegmentTimer();
                state.thinkingOpen = false;
                state.segmentElapsedMs = Date.now() - startedAt;
                var payload = result.payload;
                state.segmentModel = (payload && payload.model) || state.segmentModel || '';
                if (payload && payload.reasoning) state.segmentReasoning = payload.reasoning;
                var elapsed = '耗时约 ' + Math.round(state.segmentElapsedMs / 1000) + ' 秒';
                if (payload && payload.ok && Array.isArray(payload.objects) && payload.objects.length) {
                    var objs = objectsFromSegments(payload.objects);
                    if (objs.length) {
                        state.segmentCache[imageId] = { objects: objs, reasoning: state.segmentReasoning };
                        state.segmentStatus = 'done';
                        state.objects = objs;
                        state.segmentCount = objs.length;
                        state.segmentLog.push('识别完成，' + elapsed + '，找到 ' + objs.length + ' 个物体：' + objs.map(function (o) { return o.name; }).join('、') + '。');
                        if (!state.segmentReasoning) state.segmentLog.push('本次模型没有返回单独的思考文本，下面是识别步骤记录。');
                    } else { state.segmentStatus = 'error'; state.segmentError = '模型返回了物体，但坐标无法解析'; state.segmentLog.push('识别失败，' + elapsed + '：模型返回的坐标无法解析。'); }
                } else {
                    state.segmentStatus = 'error';
                    state.segmentError = result.error || (payload && (payload.error || payload.detail)) || '无可用结果';
                    state.segmentLog.push('识别失败，' + elapsed + '：' + state.segmentError + '。');
                    if (!state.objects || !state.objects.length) state.objects = objectsFromLayers(state.layers);
                }
                if (state.editTool === 'detect') restoreHint();
                renderOverlay();
            }).catch(function (err) {
                if (seq !== state.segmentSeq || state.imageId !== imageId) return;
                stopSegmentTimer();
                state.thinkingOpen = false;
                state.segmentElapsedMs = Date.now() - startedAt;
                state.segmentStatus = 'error';
                state.segmentError = (err && err.message) || '请求失败';
                state.segmentLog.push('识别失败，耗时约 ' + Math.round(state.segmentElapsedMs / 1000) + ' 秒：' + state.segmentError + '。');
                if (state.editTool === 'detect') restoreHint();
                renderOverlay();
            });
    }

    /* 重置选框：把位移 / 缩放 / 旋转还原回原位。 */
    function resetSelection() {
        var sel = state.selection;
        if (!sel) return;
        sel.box = cloneBox(sel.origBox);
        sel.rotation = 0;
        sel.tint = 'none';
        renderOverlay();
    }

    /* 取消选区（不清除画面，也不退出编辑）。 */
    function clearSelection() {
        if (!state.selection) return;
        state.selection = null;
        state.dragState = null;
        var marquee = el('lb-marquee');
        if (marquee) marquee.hidden = true;
        renderOverlay();
    }

    /* ══════════════════════════════════════════════════════════════════
       五、本地预览（在 #lb-edit-canvas 上近似显示四种改法）
       ══════════════════════════════════════════════════════════════════ */

    /* 旧预设只保留给历史状态兼容；新色板只保存用户选中的真实颜色值。 */
    var TINTS = {
        gold: ['#FDE68A', '#F97316'],
        aurora: ['#7DD3FC', '#6366F1'],
        rose: ['#F9A8D4', '#A855F7'],
        emerald: ['#6EE7B7', '#0D9488'],
    };

    function normalizeHexColor(value) {
        if (typeof value !== 'string') return '';
        var hex = value.trim().toUpperCase();
        if (/^#[0-9A-F]{6}$/.test(hex)) return hex;
        if (/^#[0-9A-F]{3}$/.test(hex)) {
            return '#' + hex.slice(1).split('').map(function (c) { return c + c; }).join('');
        }
        return '';
    }

    function paletteFromColor(value) {
        var primary = normalizeHexColor(value);
        if (!primary) return null;
        var r = parseInt(primary.slice(1, 3), 16);
        var g = parseInt(primary.slice(3, 5), 16);
        var b = parseInt(primary.slice(5, 7), 16);
        function mix(target, amount) {
            function channel(c) {
                return Math.round(c + (target - c) * amount).toString(16).toUpperCase().padStart(2, '0');
            }
            return '#' + channel(r) + channel(g) + channel(b);
        }
        return { primary: primary, secondary: mix(255, 0.42) };
    }

    function selectionPalette(sel) {
        if (!sel || !sel.tint || sel.tint === 'none') return null;
        if (typeof sel.tint === 'string') {
            var legacy = TINTS[sel.tint];
            return legacy ? { primary: legacy[1].toUpperCase(), secondary: legacy[0].toUpperCase() } : null;
        }
        var primary = normalizeHexColor(sel.tint.primary || sel.tint.color);
        if (!primary) return null;
        var generated = paletteFromColor(primary);
        var secondary = normalizeHexColor(sel.tint.secondary || sel.tint.accent);
        return { primary: primary, secondary: secondary || generated.secondary };
    }

    function previewCanvas() { return el('lb-edit-canvas'); }

    function hidePreview() {
        var canvas = previewCanvas();
        if (canvas) canvas.hidden = true;
    }

    /* 视觉上是否需要预览：只有这些「看得见」的改法才画。
       照 Flow：平移 / 缩放 / 旋转时只转空框，框内不画图片预览（原图保持不动，
       只叠原位框 + 变换框 + 四角连线）；仅当同时叠了消除 / 主体 / 改色等图像
       处理时才画预览。 */
    function previewWanted(sel) {
        if (!sel) return false;
        if (sel.erased) return true;
        if (sel.activeTab === 'subject' && sel.subjectOp !== 'none') return true;
        return false;
    }

    /* ── 方案 A 粗拼贴：变换映射、抠图、引导图 ───────────────────
       所有几何都按归一化坐标（相对原图）算，origBox→box 的缩放/平移/
       旋转统一作用在每个选中物体上，保证多选时同组变换。 */

    function selScale(sel) {
        var ob = sel.origBox || sel.box;
        return {
            x: ob.w ? sel.box.w / ob.w : 1,
            y: ob.h ? sel.box.h / ob.h : 1,
        };
    }

    function transformPoint(sel, x, y) {
        var ob = sel.origBox || sel.box;
        var s = selScale(sel);
        var ocx = ob.x + ob.w / 2, ocy = ob.y + ob.h / 2;
        var ncx = sel.box.x + sel.box.w / 2, ncy = sel.box.y + sel.box.h / 2;
        var dx = (x - ocx) * s.x, dy = (y - ocy) * s.y;
        var rad = ((sel.rotation || 0) * Math.PI) / 180;
        var cos = Math.cos(rad), sin = Math.sin(rad);
        return { x: ncx + dx * cos - dy * sin, y: ncy + dx * sin + dy * cos };
    }

    function transformedCorners(sel, b) {
        return [
            transformPoint(sel, b.x, b.y),
            transformPoint(sel, b.x + b.w, b.y),
            transformPoint(sel, b.x + b.w, b.y + b.h),
            transformPoint(sel, b.x, b.y + b.h),
        ];
    }

    function traceNormPath(ctx, pts, W, H) {
        ctx.beginPath();
        pts.forEach(function (p, i) {
            var px = p.x * W, py = p.y * H;
            if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
        });
        ctx.closePath();
    }

    /* 把一个物体按新位置/新尺寸/旋转画到画布上（引导图与预览共用）。 */
    function drawTransformedCutout(ctx, cutout, obj, sel, W, H) {
        var s = selScale(sel);
        var c = transformPoint(sel, obj.box.x + obj.box.w / 2, obj.box.y + obj.box.h / 2);
        var nw = obj.box.w * s.x * W, nh = obj.box.h * s.y * H;
        if (!(nw > 0) || !(nh > 0)) return;
        ctx.save();
        ctx.translate(c.x * W, c.y * H);
        ctx.rotate(((sel.rotation || 0) * Math.PI) / 180);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(cutout, -nw / 2, -nh / 2, nw, nh);
        ctx.restore();
    }

    /* 预加载分层透明 PNG（方案 A 的精确抠图来源），失败的对象回退原图裁切。 */
    var layerImgCache = {};
    function loadImageEl(src) {
        return new Promise(function (resolve) {
            if (!src) { resolve(null); return; }
            if (layerImgCache[src] && layerImgCache[src].complete && layerImgCache[src].naturalWidth) {
                resolve(layerImgCache[src]); return;
            }
            var im = new Image();
            im.onload = function () { layerImgCache[src] = im; resolve(im); };
            im.onerror = function () { resolve(null); };
            im.src = src;
        });
    }
    async function preloadLayerImages(objects) {
        var map = {};
        await Promise.all((objects || []).map(async function (o) {
            if (o.source === 'layer' && o.layerUrl) {
                var im = await loadImageEl(o.layerUrl);
                if (im) map[o.id] = im;
            }
        }));
        return map;
    }

    /* 给一个物体做抠图画布：尺寸 = 它在画布上的框（像素），内容只有物体本身。
       分层来源用透明层图（按 crop 取内容区）；识别来源用 polygon 裁原图；
       其余按矩形裁原图。 */
    function buildCutout(obj, W, H, layerImgs) {
        var img = state.imgEl;
        var cw = Math.max(1, Math.round(obj.box.w * W));
        var ch = Math.max(1, Math.round(obj.box.h * H));
        var c = document.createElement('canvas');
        c.width = cw; c.height = ch;
        var ctx = c.getContext('2d');
        var limg = layerImgs && layerImgs[obj.id];
        if (limg && limg.complete && limg.naturalWidth) {
            if (Array.isArray(obj.crop) && obj.crop.length === 4) {
                ctx.drawImage(limg,
                    obj.crop[0] * limg.naturalWidth, obj.crop[1] * limg.naturalHeight,
                    obj.crop[2] * limg.naturalWidth, obj.crop[3] * limg.naturalHeight,
                    0, 0, cw, ch);
            } else {
                ctx.drawImage(limg, 0, 0, cw, ch);
            }
            return c;
        }
        if (!img || !img.complete || !img.naturalWidth) return c;
        ctx.save();
        var hasPoly = !!(obj.polygon && obj.polygon.length >= 3);
        if (hasPoly) {
            ctx.beginPath();
            obj.polygon.forEach(function (pt, i) {
                var px = (pt[0] - obj.box.x) * W, py = (pt[1] - obj.box.y) * H;
                if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            });
            ctx.closePath();
            ctx.clip();
        }
        /* 源矩形必须按原图自然尺寸换算：W/H 是引导图尺寸（长边压到 2048），
           原图更大时若直接 obj.box*W 取源像素只会裁到左上角一小块，贴出来整块是碎的。 */
        var natW2 = img.naturalWidth || W, natH2 = img.naturalHeight || H;
        ctx.drawImage(img,
            obj.box.x * natW2, obj.box.y * natH2, Math.max(1, obj.box.w * natW2), Math.max(1, obj.box.h * natH2),
            0, 0, cw, ch);
        ctx.restore();
        if (!hasPoly) {
            /* 自由框选的矩形裁剪块没有物体轮廓：把四条直边羽化掉（只留内容、
               边缘渐透明），贴到引导图后不会出现一条明显的矩形硬边交给模型；
               模型按提示词把边缘融进新位置背景即可。羽化失败不阻断，仍用原图块。
               蒙版要先把白矩形内缩一个羽化宽再模糊，否则 destination-in 会把
               边缘alpha压得过低、看起来像碎块。 */
            try {
                var feather = Math.max(2, Math.round(Math.min(cw, ch) * 0.04));
                var amask = document.createElement('canvas');
                amask.width = cw; amask.height = ch;
                var actx = amask.getContext('2d');
                actx.filter = 'blur(' + feather + 'px)';
                actx.fillStyle = '#fff';
                actx.fillRect(feather, feather, Math.max(1, cw - feather * 2), Math.max(1, ch - feather * 2));
                actx.filter = 'none';
                ctx.globalCompositeOperation = 'destination-in';
                ctx.drawImage(amask, 0, 0);
                ctx.globalCompositeOperation = 'source-over';
            } catch (err) { /* 保持未羽化的矩形块，不阻断引导图 */ }
        }
        return c;
    }

    /* 原位置形状画布（洋红标记与预览留白用）：优先用抠图本身的 alpha。 */
    function shapeCanvasFor(obj, W, H, layerImgs) {
        if (layerImgs && layerImgs[obj.id]) return buildCutout(obj, W, H, layerImgs);
        var cw = Math.max(1, Math.round(obj.box.w * W));
        var ch = Math.max(1, Math.round(obj.box.h * H));
        var c = document.createElement('canvas');
        c.width = cw; c.height = ch;
        var ctx = c.getContext('2d');
        ctx.fillStyle = '#fff';
        if (obj.polygon && obj.polygon.length >= 3) {
            ctx.beginPath();
            obj.polygon.forEach(function (pt, i) {
                var px = (pt[0] - obj.box.x) * W, py = (pt[1] - obj.box.y) * H;
                if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py);
            });
            ctx.closePath(); ctx.fill();
        } else {
            ctx.fillRect(0, 0, cw, ch);
        }
        return c;
    }

    /* 方案 A 引导图：原图 + 原区涂洋红 + 物体按拖拽结果粗贴到新位置。
       长边压到 2048 以内（与 Mask 的编辑上限对齐）。失败返回空串走降级。 */
    function exportGuideImage(layerImgs) {
        var sel = state.selection;
        var img = state.imgEl;
        if (!sel || !img || !img.complete || !img.naturalWidth) return '';
        try {
            var natW = img.naturalWidth, natH = img.naturalHeight;
            var fit = Math.min(1, 2048 / Math.max(natW, natH));
            var W = Math.max(1, Math.round(natW * fit));
            var H = Math.max(1, Math.round(natH * fit));
            var canvas = document.createElement('canvas');
            canvas.width = W; canvas.height = H;
            var ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, W, H);
            /* 原区洋红：此处待模型补全背景（含旧投影一起清掉）。 */
            sel.objects.forEach(function (obj) {
                var shape = shapeCanvasFor(obj, W, H, layerImgs);
                var tinted = document.createElement('canvas');
                tinted.width = shape.width; tinted.height = shape.height;
                var tctx = tinted.getContext('2d');
                tctx.drawImage(shape, 0, 0);
                tctx.globalCompositeOperation = 'source-in';
                tctx.fillStyle = '#FF00FF';
                tctx.fillRect(0, 0, tinted.width, tinted.height);
                ctx.drawImage(tinted, obj.box.x * W, obj.box.y * H, shape.width, shape.height);
            });
            /* 物体按真实拖拽结果粗贴（模型随后负责去拼贴感与光影）。 */
            sel.objects.forEach(function (obj) {
                var cut = buildCutout(obj, W, H, layerImgs);
                drawTransformedCutout(ctx, cut, obj, sel, W, H);
            });
            /* 画出目标位置轮廓（亮绿描边）与移动方向箭头：自由框选贴的是矩形块，
               只有轮廓能告诉模型「物体最终应该落在这一圈内、中心走到箭头端点」。 */
            try {
                var lineW = Math.max(2, Math.round(Math.max(W, H) * 0.003));
                ctx.save();
                ctx.strokeStyle = '#00E676';
                ctx.lineWidth = lineW;
                sel.objects.forEach(function (obj) {
                    traceNormPath(ctx, transformedCorners(sel, obj.box), W, H);
                    ctx.closePath();
                    ctx.stroke();
                });
                var nb = sel.box, ob = sel.origBox || sel.box;
                var ocx = (ob.x + ob.w / 2) * W, ocy = (ob.y + ob.h / 2) * H;
                var ncx2 = (nb.x + nb.w / 2) * W, ncy2 = (nb.y + nb.h / 2) * H;
                if (Math.hypot(ncx2 - ocx, ncy2 - ocy) > lineW * 4) {
                    ctx.strokeStyle = '#FF9100';
                    ctx.beginPath();
                    ctx.moveTo(ocx, ocy);
                    ctx.lineTo(ncx2, ncy2);
                    ctx.stroke();
                    var ang = Math.atan2(ncy2 - ocy, ncx2 - ocx);
                    var ah = lineW * 6;
                    ctx.fillStyle = '#FF9100';
                    ctx.beginPath();
                    ctx.moveTo(ncx2, ncy2);
                    ctx.lineTo(ncx2 - ah * Math.cos(ang - 0.42), ncy2 - ah * Math.sin(ang - 0.42));
                    ctx.lineTo(ncx2 - ah * Math.cos(ang + 0.42), ncy2 - ah * Math.sin(ang + 0.42));
                    ctx.closePath();
                    ctx.fill();
                }
                ctx.restore();
            } catch (err) { /* 描边失败不阻断引导图，提示词里的坐标数字兜底 */ }
            return canvas.toDataURL('image/png');
        } catch (err) {
            return '';
        }
    }

    /* move 提交所需的变换元数据：倍率、动作类型、原框。 */
    function moveMeta(sel) {
        var s = selScale(sel);
        var pct = Math.round(((s.x + s.y) / 2) * 100);
        var resized = Math.abs(pct - 100) > 2;
        var moved = Math.abs(sel.box.x - sel.origBox.x) > 0.004
            || Math.abs(sel.box.y - sel.origBox.y) > 0.004;
        var action = 'move';
        if (resized && moved) action = 'resize-move';
        else if (resized) action = pct > 100 ? 'enlarge' : 'shrink';
        return { origBox: cloneBox(sel.origBox), scalePercent: pct, action: action };
    }

    function renderPreview() {
        var canvas = previewCanvas();
        var img = state.imgEl;
        if (!canvas || !img || !img.complete || !img.naturalWidth) return;
        var sel = state.selection;
        if (!state.editMode || !previewWanted(sel) || (sel && sel.isCustom && sel.activeTab !== 'palette')) { hidePreview(); return; }

        var rect = el('lb-edit-overlay').getBoundingClientRect();
        var dpr = Math.min(global.devicePixelRatio || 1, 2);
        var w = Math.max(1, Math.round(rect.width * dpr));
        var h = Math.max(1, Math.round(rect.height * dpr));
        if (canvas.width !== w || canvas.height !== h) {
            canvas.width = w;
            canvas.height = h;
        }
        canvas.hidden = false;
        var ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, w, h);

        var box = sel.box;
        var bx = box.x * w, by = box.y * h, bw = box.w * w, bh = box.h * h;
        var rad = ((sel.rotation || 0) * Math.PI) / 180;

        ctx.save();
        if (rad) {
            ctx.translate(bx + bw / 2, by + bh / 2);
            ctx.rotate(rad);
            ctx.translate(-(bx + bw / 2), -(by + bh / 2));
        }
        ctx.beginPath();
        ctx.roundRect ? ctx.roundRect(bx, by, bw, bh, 22 * dpr)
                      : ctx.rect(bx, by, bw, bh);
        ctx.clip();

        /* 原图往画布上按「cover」铺 —— 预览只需要大致对齐。 */
        function drawImageRegion() {
            var scale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
            var dw = img.naturalWidth * scale;
            var dh = img.naturalHeight * scale;
            ctx.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
        }

        if (sel.erased) {
            /* 智能消除预览：先把原图按舞台对齐画到临时画布，再从选区左右边缘
               各取一条背景带横向拉伸补洞（旧实现直接拿原尺寸画布按舞台像素
               取样，错位严重）。最后压一层半透明柔光并加斜线标记，表示这里
               将由 AI 补全——这只是示意，正式结果以生成图为准。 */
            try {
                var tmp = document.createElement('canvas'); tmp.width = w; tmp.height = h;
                var tctx = tmp.getContext('2d');
                var escale = Math.max(w / img.naturalWidth, h / img.naturalHeight);
                var edw = img.naturalWidth * escale, edh = img.naturalHeight * escale;
                tctx.drawImage(img, (w - edw) / 2, (h - edh) / 2, edw, edh);
                var stripW = Math.max(2, Math.round(bw * 0.12));
                var halfW = Math.max(1, Math.round(bw / 2));
                /* 左带补左半、右带补右半，中间再用上带以低透明度混合，避免竖直接缝 */
                tctx.drawImage(tmp, Math.max(0, bx - stripW), by, stripW, bh, bx, by, halfW, bh);
                tctx.drawImage(tmp, Math.min(w - stripW, bx + bw), by, stripW, bh, bx + halfW, by, bw - halfW, bh);
                tctx.save();
                tctx.globalAlpha = 0.45;
                tctx.drawImage(tmp, 0, 0);
                tctx.restore();
                ctx.drawImage(tmp, 0, 0);
            } catch (err) { drawImageRegion(); }
            ctx.fillStyle = 'rgba(255,255,255,.28)';
            ctx.fillRect(bx, by, bw, bh);
            /* 斜线标记：明确告诉用户这是「待消除区」，生成后标记不会出现在结果里 */
            ctx.save();
            ctx.strokeStyle = 'rgba(255,255,255,.65)';
            ctx.lineWidth = Math.max(1, dpr);
            ctx.beginPath();
            var hatchStep = Math.max(10 * dpr, Math.min(bw, bh) / 6);
            for (var hx = bx - bh; hx < bx + bw; hx += hatchStep) {
                ctx.moveTo(hx, by + bh);
                ctx.lineTo(hx + bh, by);
            }
            ctx.stroke();
            ctx.restore();
        } else if (sel.activeTab === 'subject' && sel.subjectOp === 'remove-bg') {
            drawImageRegion();
            ctx.fillStyle = 'rgba(255,255,255,.86)';
            ctx.fillRect(bx, by, bw, bh);
            ctx.save();
            ctx.globalCompositeOperation = 'destination-out';
            ctx.beginPath();
            var cx = bx + bw / 2;
            var cy = by + bh / 2;
            ctx.ellipse(cx, cy, bw * 0.36, bh * 0.4, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
            drawImageRegion();
            ctx.save();
            ctx.globalCompositeOperation = 'destination-in';
            ctx.beginPath();
            ctx.ellipse(cx, cy, bw * 0.36, bh * 0.4, 0, 0, Math.PI * 2);
            ctx.fill();
            ctx.restore();
        } else if (sel.activeTab === 'subject' && sel.subjectOp === 'extract') {
            ctx.fillStyle = 'rgba(244,244,245,.92)';
            ctx.fillRect(bx, by, bw, bh);
            ctx.save();
            ctx.beginPath();
            ctx.ellipse(bx + bw / 2, by + bh / 2, bw * 0.38, bh * 0.4, 0, 0, Math.PI * 2);
            ctx.clip();
            drawImageRegion();
            ctx.restore();
        } else if (isBoxTransformed(sel)) {
            /* 位移 / 缩放：原位置留白并用周围像素补，主体画到新位置。 */
            drawImageRegion();
            ctx.fillStyle = 'rgba(244,244,245,.5)';
            var ob = sel.origBox;
            ctx.fillRect(ob.x * w, ob.y * h, ob.w * w, ob.h * h);
        } else {
            drawImageRegion();
        }
        ctx.restore();
    }

    /* ══════════════════════════════════════════════════════════════════
       六、选区 → 蒙版（黑白 PNG data URL）
       ══════════════════════════════════════════════════════════════════ */

    function syncNaturalSize() {
        var img = state.imgEl;
        if (img && img.complete && img.naturalWidth) {
            state.naturalW = img.naturalWidth;
            state.naturalH = img.naturalHeight;
        }
    }
    function exportSelectionMask() {
        syncNaturalSize();
        var sel = state.selection;
        if (!sel) return '';
        var natW = state.naturalW || 1024;
        var natH = state.naturalH || 1024;
        var fit = Math.min(1, 2048 / Math.max(natW, natH));
        var W = Math.max(1, Math.round(natW * fit));
        var H = Math.max(1, Math.round(natH * fit));
        var canvas = document.createElement('canvas');
        canvas.width = W;
        canvas.height = H;
        var ctx = canvas.getContext('2d');
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, W, H);
        ctx.save();
        ctx.fillStyle = '#fff';
        function fillObjOrig(obj) {
            if (obj.polygon && obj.polygon.length >= 3) {
                ctx.beginPath();
                obj.polygon.forEach(function (pt, i) { var px = pt[0] * W, py = pt[1] * H; if (i === 0) ctx.moveTo(px, py); else ctx.lineTo(px, py); });
                ctx.closePath(); ctx.fill();
            } else {
                roundRectPath(ctx, obj.box.x * W, obj.box.y * H, obj.box.w * W, obj.box.h * H,
                              Math.min(obj.box.w, obj.box.h) * W * 0.08);
                ctx.fill();
            }
        }
        if (isBoxTransformed(sel)) {
            /* 方案 A 并集 Mask：原区 ∪ 变换后新区，整体外扩约长边 1.5%（2048 约 30px）。 */
            var pad = Math.max(W, H) * 0.015;
            ctx.save();
            ctx.shadowColor = '#fff';
            ctx.shadowBlur = pad;
            sel.objects.forEach(fillObjOrig);
            sel.objects.forEach(function (obj) {
                if (obj.polygon && obj.polygon.length >= 3) {
                    ctx.beginPath();
                    obj.polygon.forEach(function (pt, i) {
                        var p = transformPoint(sel, pt[0], pt[1]);
                        if (i === 0) ctx.moveTo(p.x * W, p.y * H); else ctx.lineTo(p.x * W, p.y * H);
                    });
                    ctx.closePath(); ctx.fill();
                } else {
                    traceNormPath(ctx, transformedCorners(sel, obj.box), W, H);
                    ctx.fill();
                }
            });
            ctx.restore();
            /* shadowBlur 只模糊边缘；再补一层外扩把白区向外推半个 pad。 */
            var grow = document.createElement('canvas');
            grow.width = W; grow.height = H;
            var gctx = grow.getContext('2d');
            gctx.drawImage(canvas, 0, 0);
            gctx.filter = 'blur(' + Math.max(1, Math.round(pad * 0.5)) + 'px)';
            ctx.drawImage(grow, 0, 0);
        } else {
        var usePoly = !sel.isCustom && sel.objects.length && sel.objects.every(function (o) { return o.polygon && o.polygon.length >= 3; });
        if (usePoly) {
            sel.objects.forEach(fillObjOrig);
        } else if (sel.isCustom && sel.objects.length === 1) {
            var cb = sel.box;
            roundRectPath(ctx, cb.x * W, cb.y * H, cb.w * W, cb.h * H, 0);
            ctx.fill();
        } else {
            sel.objects.forEach(fillObjOrig);
        }
        }
        ctx.restore();
        /* 边缘羽化：整图多边形/矩形选区原本是硬切边，模型和合成都会
           留下一圈明显切边。返回前对蒙版做一遍窄高斯模糊（长边约
           1.2%），让黑白交界变成窄灰过渡带，框内保持纯白、框外保持
           纯黑，只有边缘一圈是灰色。位移分支已有外扩模糊，不重复。 */
        if (!isBoxTransformed(sel)) {
            try {
                var featherPx = Math.max(2, Math.round(Math.max(W, H) * 0.012));
                var soft = document.createElement('canvas');
                soft.width = W; soft.height = H;
                var sctx = soft.getContext('2d');
                sctx.filter = 'blur(' + featherPx + 'px)';
                sctx.drawImage(canvas, 0, 0);
                ctx.clearRect(0, 0, W, H);
                ctx.filter = 'none';
                ctx.drawImage(soft, 0, 0);
            } catch (err) { /* 不支持 filter 时保持硬边蒙版，不阻断提交 */ }
        }
        try {
            return canvas.toDataURL('image/png');
        } catch (err) {
            return '';
        }
    }

    function roundRectPath(ctx, x, y, w, h, r) {
        ctx.beginPath();
        if (!r || !ctx.roundRect) { ctx.rect(x, y, w, h); return; }
        ctx.roundRect(x, y, w, h, r);
    }

    /* ══════════════════════════════════════════════════════════════════
       七、提交：选区 + 改法 → 新任务
       ══════════════════════════════════════════════════════════════════ */

    /**
     * 提交一次局部编辑。
     *
     * ``body.tab`` 是 Four 页签里的哪一个，``body.prompt`` 是描述修改的
     * 文字，``body.tint`` / ``body.subjectOp`` 是其它页签的选择。
     * 蒙版永远随请求一起发 —— 后端把它挂到参考图的 ``maskImage`` 上。
     */
    async function submit(body) {
        if (!state.selection || state.committing) return false;
        if ((state.extraRefs || []).some(function (r) { return r && r.pending; })) {
            toast('参考图上传中，请稍候再生成');
            return false;
        }
        var generationParams = currentGenerationParams();
        var mask = '';
        try {
            mask = exportSelectionMask();
        } catch (err) {
            toast('选区蒙版生成失败，请重试');
            return false;
        }
        if (!mask) {
            toast('选区蒙版生成失败，请重试');
            return false;
        }
        var meta = body.tab === 'move' ? moveMeta(state.selection) : null;
        var guideImage = '';
        var layerImgs = null;
        if (body.tab === 'move') {
            /* 所有 move（含自由框选）都发拼贴引导图：只给蒙版和倍率时模型并不知道
               物体该落到哪个精确位置、新位置该多大，效果必然飘。自由框选没有轮廓，
               引导图里贴的是矩形裁剪块，但 buildCutout 已做边缘羽化、且引导图上
               有目标框描边与洋红原区标记，提示词要求模型按图2 精确落位并清除标记；
               引导图生成失败时 guideImage 为空，后端自动走带坐标数字的降级模板。 */
            layerImgs = await preloadLayerImages(state.selection.objects);
            guideImage = exportGuideImage(layerImgs) || '';
        }
        state.committing = true;
        try {
            var res = await fetch('/api/images/' + state.imageId + '/local-edit', {
                method: 'POST',
                headers: {'Content-Type': 'application/json'},
                body: JSON.stringify({
                    tab: body.tab,
                    prompt: body.prompt || '',
                    tint: body.tint || 'none',
                    palette: body.palette || null,
                    paletteDesc: body.paletteDesc || '',
                    subjectOp: body.subjectOp || 'none',
                    mask: mask,
                    guideImage: guideImage,
                    origBox: meta ? meta.origBox : null,
                    scalePercent: meta ? meta.scalePercent : null,
                    action: meta ? meta.action : '',
                    model: body.model || state.model || '',
                    generationParams: generationParams,
                    refs: usableExtraRefs(),
                    rootSourceImageId: state.rootImageId || state.imageId,
                    previewSourceImageId: state.rootImageId || state.imageId,
                    stageImageId: state.imageId || state.rootImageId,
                    folderId: state.folderId,
                    box: state.selection.box,
                    rotation: state.selection.rotation || 0,
                    objects: state.selection.objects.map(function (o) {
                        return { id: o.id, name: o.name, box: o.box, polygon: o.polygon || null };
                    }),
                }),
            });
            var payload = await res.json().catch(function () { return {}; });
            if (!res.ok) throw new Error(payload.error || payload.detail || ('HTTP ' + res.status));
            toast('已加入队列，正在预览里生成');
            state.extraRefs = [];
            renderExtraRefs();
            setEditMode(false);
            if (typeof state.onCommitted === 'function') state.onCommitted(payload);
            return true;
        } catch (err) {
            toast('局部编辑提交失败：' + (err && err.message ? err.message : err));
            /* 失败时把消除预览撤掉 —— 画面没变，别留一个假的「已抹掉」。 */
            if (state.selection) {
                state.selection.erased = false;
                renderOverlay();
            }
        } finally {
            state.committing = false;
        }
    }

    /* 四页签的「完成」各自把对应指令交出去。 */
    function commitMove() {
        var sel = state.selection;
        var names = selectionName(sel);
        var rot = Math.abs((sel && sel.rotation) || 0);
        if (sel && sel.isCustom && !isBoxTransformed(sel)) {
            /* 自由框选未位移时「确认选区」回到编辑面板，让用户填具体修改指令；
               选区留在原位，确认后的操作由 renderOverlay 接管。 */
            sel.confirmed = true;
            renderOverlay();
            return;
        }
        /* 位移/缩放/旋转过 → 用户的意图就是按拖放结果搬过去，确认即以 move
           语义直接生成，不再被 custom 分支劫持去等一段必填描述。若描述框里
           已填了补充说明（如「顺便换成水晶材质」），拼进 prompt 一起发。 */
        var extraEl = el('lb-prompt-input');
        var extra = extraEl ? (extraEl.value || '').trim() : '';
        submit({
            tab: 'move',
            prompt: '调整「' + names + '」位置与尺寸' +
                (rot > 1 ? '并旋转 ' + Math.round(rot) + '°' : '') + '，融合光影并补全原位置背景' +
                (extra ? '；' + extra : ''),
        });
    }

    function commitPrompt() {
        var sel = state.selection;
        if (sel && sel.isCustom && !sel.confirmed) {
            toast('请先点「确认选区」，再输入修改内容');
            return;
        }
        var input = el('lb-prompt-input');
        var text = (input && input.value || '').trim();
        if (!text) {
            if (input) input.focus();
            toast('请描述对已选物体的修改内容');
            return;
        }
        var names = selectionName(sel);
        if (input) input.value = '';
        submit({ tab: 'prompt', prompt: '局部修改「' + names + '」：' + text });
    }

    /* ── 提取物体（产品）：和 Flow 一样调用 Nano Banana 3 生成提取。
       强制指定 NB3 模型（模型 id: gemini-nano-banana-3），走现有局部编辑链路：
       原图 + 选区蒙版进入队列，生成结果作为新图自动进入图库。 */
    var NB3_MODEL_ID = 'gemini-nano-banana-3';
    function commitExtract() {
        var sel = state.selection;
        if (!sel || state.committing) return;
        var names = selectionName(sel);
        toast('正在调用 Nano Banana 3 提取产品（透明背景 PNG）…');
        submit({
            tab: 'subject',
            subjectOp: 'extract',
            model: NB3_MODEL_ID,
            prompt: '提取主体「' + names + '」并保持边缘干净',
        });
    }

    /* ── 移除背景：同样在预览界面调用 Nano Banana 3 生成。
       只保留框选物体（原位置、原大小不裁剪），其余背景全部移除变成透明 PNG 背景。 */
    function commitRemoveBg() {
        var sel = state.selection;
        if (!sel || state.committing) return;
        var names = selectionName(sel);
        toast('正在调用 Nano Banana 3 移除背景（只保留框选物体，其余变透明）…');
        submit({
            tab: 'subject',
            subjectOp: 'remove-bg',
            model: NB3_MODEL_ID,
            prompt: '只保留「' + names + '」，移除其余全部背景变成透明背景',
        });
    }

    function commitSubject() {
        var sel = state.selection;
        var op = (sel && sel.subjectOp) || 'remove-bg';
        /* 「提取物体」和 Flow 一样调用 Nano Banana 3 生成透明底产品图，生成结果进入图库。 */
        if (op === 'extract') { commitExtract(); return; }
        if (op === 'remove-bg') { commitRemoveBg(); return; }
        var names = selectionName(sel);
        submit({
            tab: 'subject',
            subjectOp: op,
            prompt: '保留「' + names + '」并移除周围背景',
        });
    }

    async function commitPalette() {
        var sel = state.selection;
        if (!sel) return;
        var palette = selectionPalette(sel);
        var descEl = el('lb-palette-desc');
        var desc = descEl ? (descEl.value || '').trim() : '';
        if (!palette && !desc) {
            toast('请先选择颜色，或填写补充描述后再点完成');
            return;
        }
        var names = selectionName(sel);
        var legacy = typeof sel.tint === 'string' ? sel.tint : '';
        var prompt = palette
            ? '为「' + names + '」应用 ' + palette.primary + '（辅色 ' + palette.secondary + '）色彩与光影重塑' + (desc ? '：' + desc : '')
            : '为「' + names + '」重塑色彩与光影：' + desc;
        var ok = await submit({
            tab: 'palette',
            tint: legacy || 'color',
            palette: palette,
            paletteDesc: desc,
            prompt: prompt,
        });
        /* 提交成功后清空描述框，避免下次切回该页签带入上一轮文字。失败时保留，便于改后重试。 */
        if (ok && descEl && document.contains(descEl)) descEl.value = '';
    }

    function commitErase() {
        var names = selectionName(state.selection);
        if (state.selection) state.selection.erased = true;
        renderOverlay();
        submit({ tab: 'erase', prompt: '智能消除「' + names + '」并自然补全背景' });
    }

    /* ══════════════════════════════════════════════════════════════════
       八、事件绑定
       ══════════════════════════════════════════════════════════════════ */

    function bindWindowPointer() {
        if (state.pointerBound) return;
        state.pointerBound = true;
        global.addEventListener('pointermove', onPointerMove);
        global.addEventListener('pointerup', onPointerUp);
    }

    function bindKeys() {
        if (state.keyBound) return;
        state.keyBound = true;
        document.addEventListener('keydown', function (e) {
            if (!state.open) return;
            var active = document.activeElement;
            var typing = active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA');
            if (e.key === 'Escape') {
                e.preventDefault();
                if (typing) { active.blur(); return; }
                if (state.editMode && state.selection) {
                    state.selection = null;
                    renderOverlay();
                } else if (state.blurMode) {
                    // Only leave the brush tool — keep the preview open.
                    exitBlurEditMode();
                } else if (state.editMode) {
                    setEditMode(false);
                } else if (state.open) {
                    if (global.MagpieLightboxLayers && global.MagpieLightboxLayers.isOpen()) {
                        // 图层模式：清选区 / 退模式交给 gallery.js 的 Esc 处理。
                        return;
                    }
                    // Editing UI is open but idle: consume Esc so the
                    // document-level preview handler cannot close it.
                    return;
                }
                return;
            }
            /* B/C：在编辑工具大伞模式内切模糊/裁剪（与模糊工具的 B/E 同层）。 */
            if (state.blurMode && !typing && !(e.metaKey || e.ctrlKey || e.altKey)) {
                var k = e.key ? e.key.toLowerCase() : '';
                if (k === 'c') { setLbTool('crop'); }
                else if (k === 'b') { setLbTool('blur'); }
            }
        });
    }

    function bind() {
        var overlay = el('lb-edit-overlay');
        if (overlay && !overlay.getAttribute('data-bound')) {
            overlay.setAttribute('data-bound', '1');
            overlay.addEventListener('pointerdown', onPointerDown);
            overlay.addEventListener('pointerleave', function () {
                if (!state.dragState && state.hoveredObjectId) {
                    state.hoveredObjectId = null;
                    renderOverlay();
                }
            });
        }

        function on(id, event, handler) {
            var node = el(id);
            if (node && !node.getAttribute('data-bound')) {
                node.setAttribute('data-bound', '1');
                node.addEventListener(event, handler);
            }
        }

        on('lb-enter-edit', 'click', function () { enterBlurEditMode(); });
        on('lb-enter-segment', 'click', function () { setEditMode(true, { tool: 'marquee' }); });
        on('lb-thinking-head', 'click', function (e) {
            e.stopPropagation();
            state.thinkingOpen = !state.thinkingOpen;
            renderThinking();
        });
        on('lb-exit-edit', 'click', function () { setEditMode(false); });
        on('lb-exit-blur', 'click', function () { exitBlurEditMode(); });
        on('lb-tool-blur', 'click', function () { setLbTool('blur'); });
        on('lb-tool-crop', 'click', function () { setLbTool('crop'); });
        on('lb-tool-detect', 'click', requestSegmentationWithConfirm);
        on('lb-tool-marquee', 'click', function () {
            var sel = state.selection;
            var keepCustom = sel && sel.isCustom && (isBoxTransformed(sel) || sel.confirmed);
            setEditTool('marquee');
            if (keepCustom) state.selection = sel;
            renderOverlay();
        });
        on('lb-tool-global', 'click', function () {
            var composer = el('lb-global-composer');
            if (!composer) return;
            composer.hidden = !composer.hidden;
            var input = el('lb-global-input');
            if (!composer.hidden && input) setTimeout(function () { input.focus(); }, 30);
        });
        on('lb-reset-selection', 'click', resetSelection);
        on('lb-confirm-move', 'click', function () {
            var sel = state.selection;
            /* 已位移/缩放/旋转过：胶囊确认直达 move 提交生成，不按页签分发到
               描述/抠图/色彩/消除（那些面板在位移态本就收起，且 prompt 页签
               会因描述为空直接拦截，与「点确认生成」的预期冲突）。 */
            if (sel && isBoxTransformed(sel)) {
                commitMove();
                return;
            }
            if (sel && sel.isCustom && sel.confirmed) {
                if (sel.activeTab === 'prompt') {
                    commitPrompt();
                } else if (sel.activeTab === 'subject') {
                    commitSubject();
                } else if (sel.activeTab === 'palette') {
                    commitPalette();
                } else if (sel.activeTab === 'erase') {
                    commitErase();
                } else {
                    commitPrompt();
                }
                return;
            }
            commitMove();
        });
        on('lb-cancel-move', 'click', function () {
            resetSelection();
            toast('已还原物体至原始位置');
        });

        var tabs = document.querySelectorAll('#lb-dock [data-flow-tab]');
        Array.prototype.forEach.call(tabs, function (btn) {
            if (btn.getAttribute('data-bound')) return;
            btn.setAttribute('data-bound', '1');
            btn.addEventListener('click', function (e) {
                e.stopPropagation();
                if (!state.selection) return;
                var tab = btn.getAttribute('data-flow-tab');
                state.selection.activeTab = state.selection.activeTab === tab ? null : tab;
                if (state.selection.activeTab !== 'prompt') closeMyPromptPanel();
                if (state.selection.activeTab !== 'subject' && state.selection.subjectOp) {
                    state.selection.subjectOp = 'none';
                }
                renderOverlay();
                if (state.selection.activeTab === 'prompt') {
                    var input = el('lb-prompt-input');
                    if (input) setTimeout(function () { input.focus(); }, 30);
                }
            });
        });

        on('lb-add-ref', 'click', function () {
            var input = el('lb-ref-file-input');
            if (input) input.click();
        });
        on('lb-my-prompts-btn', 'click', function (e) {
            e.stopPropagation();
            openMyPromptPanel(e.currentTarget);
        });
        var refFileInput = el('lb-ref-file-input');
        if (refFileInput && !refFileInput.getAttribute('data-bound')) {
            refFileInput.setAttribute('data-bound', '1');
            refFileInput.addEventListener('change', function () {
                addExtraRefFiles(refFileInput.files);
                refFileInput.value = '';
            });
        }
        var refStrip = el('lb-ref-strip');
        if (refStrip && !refStrip.getAttribute('data-bound')) {
            refStrip.setAttribute('data-bound', '1');
            refStrip.addEventListener('click', function (e) {
                var btn = e.target && e.target.closest ? e.target.closest('[data-ref-index]') : null;
                if (!btn) return;
                var idx = Number(btn.getAttribute('data-ref-index'));
                if (isFinite(idx) && state.extraRefs[idx]) {
                    state.extraRefs.splice(idx, 1);
                    renderExtraRefs();
                }
            });
        }
        var promptInput = el('lb-prompt-input');
        if (promptInput && !promptInput.getAttribute('data-bound')) {
            promptInput.setAttribute('data-bound', '1');
            promptInput.addEventListener('paste', function (e) {
                var bar = inputBar();
                if (!bar || typeof bar.pastedImageFiles !== 'function') return;
                var files = bar.pastedImageFiles(e.clipboardData);
                if (!files.length) return;
                e.preventDefault();
                addExtraRefFiles(files);
            });
        }

        var promptForm = el('lb-prompt-form');
        if (promptForm && !promptForm.getAttribute('data-bound')) {
            promptForm.setAttribute('data-bound', '1');
            promptForm.addEventListener('submit', function (e) {
                e.preventDefault();
                commitPrompt();
            });
        }

        var subjectOps = document.querySelectorAll('#lb-panel-subject [data-subject-op]');
        Array.prototype.forEach.call(subjectOps, function (btn) {
            if (btn.getAttribute('data-bound')) return;
            btn.setAttribute('data-bound', '1');
            btn.addEventListener('click', function () {
                if (!state.selection) return;
                var op = btn.getAttribute('data-subject-op');
                state.selection.subjectOp = state.selection.subjectOp === op ? 'none' : op;
                renderOverlay();
            });
        });
        on('lb-subject-confirm', 'click', commitSubject);

        var swatches = document.querySelectorAll('#lb-panel-palette [data-palette-color]');
        Array.prototype.forEach.call(swatches, function (btn) {
            if (btn.getAttribute('data-bound')) return;
            btn.setAttribute('data-bound', '1');
            btn.addEventListener('click', function () {
                if (!state.selection) return;
                var palette = paletteFromColor(btn.getAttribute('data-palette-color'));
                if (!palette) return;
                state.selection.tint = { kind: 'color', color: palette.primary, primary: palette.primary, secondary: palette.secondary };
                renderOverlay();
            });
        });
        var picker = el('lb-palette-picker');
        if (picker && !picker.getAttribute('data-bound')) {
            picker.setAttribute('data-bound', '1');
            ['input', 'change'].forEach(function (eventName) {
                picker.addEventListener(eventName, function () {
                    if (!state.selection) return;
                    var palette = paletteFromColor(picker.value);
                    if (!palette) return;
                    state.selection.tint = { kind: 'color', color: palette.primary, primary: palette.primary, secondary: palette.secondary };
                    renderOverlay();
                });
            });
        }
        on('lb-palette-reset', 'click', function () {
            if (!state.selection) return;
            state.selection.tint = 'none';
            var descEl = el('lb-palette-desc');
            if (descEl) descEl.value = '';
            renderOverlay();
        });
        var paletteDesc = el('lb-palette-desc');
        if (paletteDesc && !paletteDesc.getAttribute('data-bound')) {
            paletteDesc.setAttribute('data-bound', '1');
            paletteDesc.addEventListener('input', function () {
                var btn = el('lb-palette-confirm');
                if (btn) btn.classList.toggle('is-ready', !!(selectionPalette(state.selection) || paletteDesc.value.trim()));
            });
        }
        on('lb-palette-confirm', 'click', commitPalette);
        on('lb-erase-confirm', 'click', commitErase);

        var globalForm = el('lb-global-form');
        if (globalForm && !globalForm.getAttribute('data-bound')) {
            globalForm.setAttribute('data-bound', '1');
            globalForm.addEventListener('submit', function (e) {
                e.preventDefault();
                var input = el('lb-global-input');
                var text = (input && input.value || '').trim();
                if (!text) { if (input) input.focus(); return; }
                if (input) input.value = '';
                if (state.selection) {
                    submit({ tab: 'prompt', prompt: text });
                } else {
                    /* No selection → not a masked edit. Put the wording into
                       the composer and leave the lightbox, so the user can
                       generate a whole new picture from it. */
                    if (global.MagpieInputBar && global.MagpieInputBar.setPrompt) {
                        global.MagpieInputBar.setPrompt(text);
                    }
                    toast('全局提示词已填入输入栏');
                    if (typeof global.closeLightbox === 'function') global.closeLightbox();
                }
                var composer = el('lb-global-composer');
                if (composer) composer.hidden = true;
            });
        }
        on('lb-global-cancel', 'click', function () {
            var composer = el('lb-global-composer');
            if (composer) composer.hidden = true;
        });
    }

    /* ══════════════════════════════════════════════════════════════════
       九、对外接口
       ══════════════════════════════════════════════════════════════════ */

    /**
     * 从分层图里拿「可识别的物体」。
     *
     * 每个前景图层的 bbox（0..1 的 [x,y,w,h]，由服务端算好）就是一个
     * 热区。背景层不算物体；没有分层就只有自由框选。
     */
    function objectsFromLayers(layers) {
        if (!Array.isArray(layers) || layers.length < 2) return [];
        var out = [];
        layers.forEach(function (layer, index) {
            if (!layer || layer.role === 'background') return;
            var bb = layer.bbox;
            if (!Array.isArray(bb) || bb.length !== 4) return;
            var x = Number(bb[0]), y = Number(bb[1]);
            var w = Number(bb[2]), h = Number(bb[3]);
            if (![x, y, w, h].every(isFinite) || w <= 0 || h <= 0) return;
            out.push({
                id: 'layer-' + (layer.zIndex != null ? layer.zIndex : index),
                name: (layer.name || '').trim() || ('图层 ' + (index + 1)),
                box: {
                    x: clamp(x, 0, 0.99),
                    y: clamp(y, 0, 0.99),
                    w: clamp(w, MIN_BOX, 0.99 - clamp(x, 0, 0.99)),
                    h: clamp(h, MIN_BOX, 0.99 - clamp(y, 0, 0.99)),
                },
                polygon: null,
                source: 'layer',
                layerUrl: layer.url || (layer.imageId ? '/api/file/' + encodeURIComponent(layer.imageId) : ''),
                layerImageId: layer.imageId || null,
                placement: Array.isArray(layer.placement) ? layer.placement.slice() : null,
                crop: Array.isArray(layer.crop) ? layer.crop.slice() : null,
            });
        });
        return out;
    }

    /**
     * 打开一张图片的局部编辑器。
     *
     * ``options.layers`` 是图片的分层（决定识别热区），``options.model``
     * 是输入栏当前模型（提交任务时带上），``options.name`` 用来给框选
     * 区域起名（分层物体不用）。
     */
    function open(imageId, imgEl, options) {
        options = options || {};
        state.open = true;
        state.imageId = imageId;
        state.rootImageId = imageId;
        state.imgEl = imgEl || null;
        state.naturalW = (imgEl && (imgEl.naturalWidth || imgEl.width)) || 0;
        state.naturalH = (imgEl && (imgEl.naturalHeight || imgEl.height)) || 0;
        state.layers = options.layers || null;
        state.segmentSeq++;
        stopSegmentTimer();
        state.segmentConfirmPending = false;
        var _cachedEntry = cachedSegmentEntry(state.segmentCache[imageId]);
        state.objects = _cachedEntry ? _cachedEntry.objects : objectsFromLayers(options.layers);
        state.segmentStatus = _cachedEntry ? 'done' : 'idle';
        state.segmentCount = _cachedEntry ? _cachedEntry.objects.length : 0;
        state.segmentReasoning = _cachedEntry ? (_cachedEntry.reasoning || '') : '';
        state.segmentError = '';
        state.segmentElapsedMs = 0;
        state.segmentStartedAt = 0;
        state.segmentLog = _cachedEntry ? ['命中缓存，未重复调用模型。'] : [];
        state.thinkingOpen = false;
        state.model = options.model || '';
        state.generationParams = options.generationParams || {};
        state.extraRefs = [];
        renderExtraRefs();
        state.folderId = (options.folderId === undefined || options.folderId === null)
            ? null : options.folderId;
        state.editMode = false;
        state.blurMode = false;
        state.lbTool = 'blur';
        state.selection = null;
        state.hoveredObjectId = null;
        state.dragState = null;
        bind();
        bindKeys();
        bindWindowPointer();
        var defBar = el('lb-bottom-default');
        var editBar = el('lb-bottom-edit');
        if (defBar) defBar.hidden = false;
        if (editBar) editBar.hidden = true;
        renderOverlay();
    }

    function close() {
        exitLightboxLayersIfOpen();
        state.segmentSeq++;
        stopSegmentTimer();
        state.segmentStatus = 'idle';
        state.segmentReasoning = '';
        state.segmentLog = [];
        state.segmentError = '';
        state.segmentCount = 0;
        state.segmentElapsedMs = 0;
        state.segmentStartedAt = 0;
        state.thinkingOpen = false;
        state.open = false;
        state.segmentConfirmPending = false;
        syncDetectScanning();
        state.editMode = false;
        state.blurMode = false;
        state.lbTool = 'blur';
        state.selection = null;
        state.hoveredObjectId = null;
        state.dragState = null;
        state.objects = [];
        state.imgEl = null;
        state.rootImageId = null;
        state.generationParams = {};
        state.extraRefs = [];
        closeMyPromptPanel();
        renderExtraRefs();
        hidePreview();
        var overlay = el('lb-edit-overlay');
        if (overlay) overlay.hidden = true;
        var defBar = el('lb-bottom-default');
        var editBar = el('lb-bottom-edit');
        var blurBar = el('lb-bottom-blur');
        if (defBar) defBar.hidden = false;
        if (editBar) editBar.hidden = true;
        if (blurBar) blurBar.hidden = true;
        if (global.MagpieGalleryComposer
            && typeof global.MagpieGalleryComposer.setBlurDockVisible === 'function') {
            global.MagpieGalleryComposer.setBlurDockVisible(false);
        } else {
            var rail = el('lb-tool-rail');
            if (rail) rail.hidden = true;
        }
        /* Tear the edit composer down too: this close() flips editMode off
           directly instead of going through setEditMode(false), so without
           this the lb-edit-composer class (and the preview-edit session it
           implies) would outlive the preview and mis-tag the next gallery
           send. setEditVisible(false) also clears the composer's explicit
           preview-edit session flag. */
        if (global.MagpieGalleryComposer
            && typeof global.MagpieGalleryComposer.setEditVisible === 'function') {
            global.MagpieGalleryComposer.setEditVisible(false);
        }
        if (global.MagpieBlurTool) global.MagpieBlurTool.setEnabled(false);
        if (global.MagpieCropTool) global.MagpieCropTool.setEnabled(false);
        syncToolButtons();
        var composer = el('lb-global-composer');
        if (composer) composer.hidden = true;
    }

    function setStageImage(imageId, imgEl) {
        var id = Number(imageId || 0);
        if (!id) return;
        if (imgEl) state.imgEl = imgEl;
        if (state.imageId && Number(state.imageId) === id) {
            syncNaturalSize();
            return;
        }
        state.imageId = id;
        if (!state.rootImageId) state.rootImageId = id;
        state.segmentSeq++;
        stopSegmentTimer();
        state.segmentConfirmPending = false;
        var cached = cachedSegmentEntry(state.segmentCache[id]);
        state.objects = cached ? cached.objects : [];
        state.segmentStatus = cached ? 'done' : 'idle';
        state.segmentCount = cached ? cached.objects.length : 0;
        state.segmentReasoning = cached ? (cached.reasoning || '') : '';
        state.segmentError = '';
        state.segmentElapsedMs = 0;
        state.segmentLog = cached ? ['命中缓存，未重复调用模型。'] : [];
        state.selection = null;
        state.hoveredObjectId = null;
        state.dragState = null;
        syncNaturalSize();
        if (state.open) renderOverlay();
    }

    var api = {
        open: open,
        close: close,
        showComposer: function () {
            var composer = global.MagpieGalleryComposer;
            if (composer && typeof composer.showEditorComposer === 'function') {
                composer.showEditorComposer();
            }
        },
        setEditMode: setEditMode,
        enterBlurEditMode: enterBlurEditMode,
        enterToolMode: enterToolMode,
        setLbTool: setLbTool,
        exitBlurEditMode: exitBlurEditMode,
        setEditTool: setEditTool,
        requestSegmentationWithConfirm: requestSegmentationWithConfirm,
        resetSelection: resetSelection,
        clearSelection: clearSelection,
        exportSelectionMask: exportSelectionMask,
        objectsFromLayers: objectsFromLayers,
        objectsFromSegments: objectsFromSegments,
        refresh: renderOverlay,
        setStageImage: setStageImage,
        syncStageSize: function () {
            syncNaturalSize();
            if (state.open && state.editMode) renderOverlay();
        },
        state: state,
        internals: {
            computeUnionBox: computeUnionBox,
            isBoxTransformed: isBoxTransformed,
            getRotatedCornersPx: getRotatedCornersPx,
            objectsFromLayers: objectsFromLayers,
        },
    };

    if (typeof document !== 'undefined') {
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', bind);
        } else {
            bind();
        }
    }

    global.MagpieLightboxEdit = api;




    function onPointerDown(e) {
        if (!state.editMode || !state.open) return;
        var dock = el('lb-dock');
        var movePill = el('lb-move-pill');
        var target = e.target;
        if ((dock && dock.contains(target)) || (movePill && movePill.contains(target))) return;

        var pt = pointerPoint(e.clientX, e.clientY);

        /* 1. 旋转手柄。 */
        if (target.closest && target.closest('[data-rotate="true"]') && state.selection) {
            e.preventDefault();
            var b = state.selection.box;
            var cx = (b.x + b.w / 2) * pt.rect.width;
            var cy = (b.y + b.h / 2) * pt.rect.height;
            state.dragState = {
                mode: 'rotate',
                startAngle: (Math.atan2(pt.py - cy, pt.px - cx) * 180) / Math.PI,
                startRot: state.selection.rotation || 0,
                moved: false,
            };
            bindWindowPointer();
            return;
        }

        /* 2. 四角缩放。 */
        var handle = target.closest ? target.closest('[data-handle]') : null;
        if (handle && state.selection) {
            e.preventDefault();
            state.dragState = {
                mode: 'resize',
                handle: handle.getAttribute('data-handle'),
                startX: pt.x, startY: pt.y,
                startBox: cloneBox(state.selection.box),
                moved: false,
            };
            bindWindowPointer();
            return;
        }

        /* 3. 自由框选：已有选框时，点框内拖动它；点空白才拉新框。 */
        if (state.editTool === 'marquee') {
            var inSel = pointInSelection(state.selection, pt.x, pt.y);
            if (state.selection && inSel && target.closest && target.closest('#lb-bbox')) {
                e.preventDefault();
                state.dragState = {
                    mode: 'move',
                    startX: pt.x, startY: pt.y,
                    startBox: cloneBox(state.selection.box),
                    moved: false,
                    hitId: null,
                };
                bindWindowPointer();
                return;
            }
            e.preventDefault();
            state.selection = null;
            state.dragState = { mode: 'marquee', startX: pt.x, startY: pt.y, moved: false };
            var marquee = el('lb-marquee');
            if (marquee) {
                marquee.hidden = false;
                marquee.style.left = (pt.x * 100) + '%';
                marquee.style.top = (pt.y * 100) + '%';
                marquee.style.width = '0%';
                marquee.style.height = '0%';
            }
            renderOverlay();
            bindWindowPointer();
            return;
        }

        var hit = findObjectAt(pt.x, pt.y);

        /* 4. 框内拖动 → 平移；但若只是单击（没拖过阈值），抬起时按“点选”处理（见 onPointerUp），
           这样智能识别完成后、编辑中也能随时点中别的物体切换选中，不被当前选框吞掉点击。 */
        if (state.selection && target.closest && target.closest('#lb-bbox')) {
            e.preventDefault();
            state.dragState = {
                mode: 'move',
                startX: pt.x, startY: pt.y,
                startBox: cloneBox(state.selection.box),
                moved: false,
                hitId: hit ? hit.id : null,
            };
            bindWindowPointer();
            return;
        }

        /* 5. 点到物体 → 选中 / 加选 / 取消加选。 */
        if (hit) {
            e.preventDefault();
            var sel = state.selection;
            if (sel && !sel.isCustom && !isBoxTransformed(sel)) {
                var idx = sel.objects.findIndex(function (o) { return o.id === hit.id; });
                if (idx >= 0) {
                    sel.objects.splice(idx, 1);
                    if (!sel.objects.length) {
                        state.selection = null;
                    } else {
                        var union = computeUnionBox(sel.objects);
                        sel.origBox = cloneBox(union);
                        sel.box = cloneBox(union);
                    }
                } else {
                    sel.objects.push(hit);
                    var unionAdd = computeUnionBox(sel.objects);
                    sel.origBox = cloneBox(unionAdd);
                    sel.box = cloneBox(unionAdd);
                }
            } else {
                state.selection = {
                    objects: [hit],
                    origBox: cloneBox(hit.box),
                    box: cloneBox(hit.box),
                    rotation: 0,
                    isCustom: false,
                    activeTab: 'prompt',
                    subjectOp: 'none',
                    tint: 'none',
                    erased: false,
                };
            }
            renderOverlay();
            return;
        }

        /* 6. 点空白 → 清掉选区。 */
        if (state.selection) {
            state.selection = null;
            renderOverlay();
        }
    }

    function onPointerMove(e) {
        if (!state.editMode || !state.open) return;
        var pt = pointerPoint(e.clientX, e.clientY);

        if (!state.dragState) {
            if (state.editTool === 'detect') {
                var hit = findObjectAt(pt.x, pt.y);
                var nextId = hit ? hit.id : null;
                if (nextId !== state.hoveredObjectId) {
                    state.hoveredObjectId = nextId;
                    renderOverlay();
                }
            }
            return;
        }

        var ds = state.dragState;

        if (ds.mode === 'marquee') {
            ds.moved = true;
            var x1 = Math.min(ds.startX, pt.x);
            var y1 = Math.min(ds.startY, pt.y);
            var mw = Math.abs(pt.x - ds.startX);
            var mh = Math.abs(pt.y - ds.startY);
            var marquee = el('lb-marquee');
            if (marquee) {
                marquee.style.left = (x1 * 100) + '%';
                marquee.style.top = (y1 * 100) + '%';
                marquee.style.width = (mw * 100) + '%';
                marquee.style.height = (mh * 100) + '%';
            }
            return;
        }

        if (!state.selection) return;

        if (ds.mode === 'move') {
            var dx = pt.x - ds.startX;
            var dy = pt.y - ds.startY;
            if (!ds.moved) {
                var dist = Math.hypot(dx * state.stageW, dy * state.stageH);
                if (dist < CLICK_SLOP) return;
                ds.moved = true;
            }
            state.selection.box.x = clamp(ds.startBox.x + dx, 0.01, 0.99 - ds.startBox.w);
            state.selection.box.y = clamp(ds.startBox.y + dy, 0.01, 0.99 - ds.startBox.h);
            renderOverlay();
            return;
        }

        if (ds.mode === 'resize') {
            /* 锁宽高比等比缩放：以被拖角的对角为固定锚点，宽高乘同一比例，
               只能整体放大 / 缩小，不能单独拉宽或拉高变形。比例取水平 / 垂直中较大者，
               这样横向或纵向拖动都会带动另一边等比跟随；并 clamp 到最小尺寸与画布边界。
               比例按屏幕像素算（归一化坐标乘 stageW/stageH），避免被画布宽高比拉变形。 */
            ds.moved = true;
            var sb = ds.startBox;
            var stageWp = state.stageW || pt.rect.width || 960;
            var stageHp = state.stageH || pt.rect.height || 540;
            var west = ds.handle.indexOf('w') >= 0;
            var north = ds.handle.indexOf('n') >= 0;
            var anchorX = west ? sb.x + sb.w : sb.x;
            var anchorY = north ? sb.y + sb.h : sb.y;
            var vx0 = (west ? -sb.w : sb.w) * stageWp;
            var vy0 = (north ? -sb.h : sb.h) * stageHp;
            var vx = (pt.x - anchorX) * stageWp;
            var vy = (pt.y - anchorY) * stageHp;
            var ratioX = vx0 ? vx / vx0 : 1;
            var ratioY = vy0 ? vy / vy0 : 1;
            /* 角手柄取对角方向分量为主：水平看被拖角一侧的横向位移，垂直同理，
               两者取均值平滑；边手柄只有一个分量时直接用该分量。 */
            var ratio;
            if (ds.handle.indexOf('w') >= 0 || ds.handle.indexOf('e') >= 0) {
                if (ds.handle.indexOf('n') >= 0 || ds.handle.indexOf('s') >= 0) {
                    ratio = (ratioX + ratioY) / 2;
                } else { ratio = ratioX; }
            } else { ratio = ratioY; }
            var ratioMin = Math.max(0.2, Math.min(MIN_BOX / sb.w, MIN_BOX / sb.h));
            var maxW = west ? (anchorX - 0.01) / sb.w : (0.99 - anchorX) / sb.w;
            var maxH = north ? (anchorY - 0.01) / sb.h : (0.99 - anchorY) / sb.h;
            var ratioMax = Math.min(maxW, maxH);
            ratio = clamp(ratio, ratioMin, Math.max(ratioMin, ratioMax));
            var nw2 = sb.w * ratio, nh2 = sb.h * ratio;
            var nx2 = west ? anchorX - nw2 : anchorX;
            var ny2 = north ? anchorY - nh2 : anchorY;
            state.selection.box = {
                x: clamp(nx2, 0.01, 0.99 - nw2),
                y: clamp(ny2, 0.01, 0.99 - nh2),
                w: nw2, h: nh2,
            };
            renderOverlay();
            return;
        }

        if (ds.mode === 'rotate') {
            ds.moved = true;
            var rb = state.selection.box;
            var rcx = (rb.x + rb.w / 2) * pt.rect.width;
            var rcy = (rb.y + rb.h / 2) * pt.rect.height;
            var cur = (Math.atan2(pt.py - rcy, pt.px - rcx) * 180) / Math.PI;
            var delta = cur - ds.startAngle;
            while (delta > 180) delta -= 360;
            while (delta < -180) delta += 360;
            var rot = ds.startRot + delta;
            if (Math.abs(rot) < ROTATE_SNAP) rot = 0;
            state.selection.rotation = clamp(rot, -ROTATE_MAX, ROTATE_MAX);
            renderOverlay();
        }
    }

    function onPointerUp(e) {
        var ds = state.dragState;
        if (!ds) return;
        state.dragState = null;
        var marquee = el('lb-marquee');
        /* 框内单击（未拖成平移）：切换选中到点击命中的物体（与框外点击一致的多选/取消逻辑） */
        if (ds.mode === 'move' && !ds.moved && ds.hitId) {
            var selUp = state.selection;
            var hitUp = state.objects.filter(function (o) { return o.id === ds.hitId; })[0];
            if (hitUp && selUp && !selUp.isCustom && !isBoxTransformed(selUp)) {
                var idxUp = selUp.objects.findIndex(function (o) { return o.id === hitUp.id; });
                if (idxUp >= 0) {
                    selUp.objects.splice(idxUp, 1);
                    if (!selUp.objects.length) state.selection = null;
                    else { var u = computeUnionBox(selUp.objects); selUp.origBox = cloneBox(u); selUp.box = cloneBox(u); }
                } else {
                    selUp.objects.push(hitUp);
                    var ua = computeUnionBox(selUp.objects); selUp.origBox = cloneBox(ua); selUp.box = cloneBox(ua);
                }
            } else if (hitUp) {
                state.selection = { objects: [hitUp], origBox: cloneBox(hitUp.box), box: cloneBox(hitUp.box), rotation: 0, isCustom: false, activeTab: 'prompt', subjectOp: 'none', tint: 'none', erased: false };
            }
        }
        if (ds.mode === 'marquee') {
            if (marquee) marquee.hidden = true;
            var pt = pointerPoint(e.clientX, e.clientY);
            var x = Math.min(ds.startX, pt.x);
            var y = Math.min(ds.startY, pt.y);
            var w = Math.abs(pt.x - ds.startX);
            var h = Math.abs(pt.y - ds.startY);
            if (w > 0.05 && h > 0.05) {
                var customBox = { x: x, y: y, w: w, h: h };
                state.selection = {
                    objects: [{ id: 'custom-region', name: '框选区域', box: customBox }],
                    origBox: cloneBox(customBox),
                    box: cloneBox(customBox),
                    rotation: 0,
                    isCustom: true,
                    confirmed: true,
                    activeTab: 'prompt',
                    subjectOp: 'none',
                    tint: 'none',
                    erased: false,
                };
            }
        }
        renderOverlay();
    }




})(window);
