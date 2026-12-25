/* ══════════════════════════════════════════════════════════════════════
   预览裁剪工具 (crop-tool.js)

   图库预览「编辑」模式里与模糊画笔同级的裁剪工具：左侧竖胶囊切到
   裁剪时，在大图上拖拽裁剪框（可按比例锁定），底部横条选比例并应用。

   数据源是当前预览图片的原图文件本身 —— #lb-img 挂的就是
   /api/file/{id}，Cropper 直接作用在这张 <img> 上，getData() 返回的
   选区、getCroppedCanvas() 导出的像素，全部是原图自然像素分辨率，
   不是屏幕显示尺寸、缩略图，也不是模糊工具 1600px 的工作画布。

   结果永远是新图：跟 blur-tool.js 同一条导出链路（下载 / 复制 /
   应用到图库走 /api/upload-files），原图文件不修改、不覆盖。

   引擎是 vendor 的 Cropper.js v1.6.2（MIT，见 cropper.min.js）。
   对外只暴露一个对象：window.MagpieCropTool。
   ══════════════════════════════════════════════════════════════════════ */
(function (global) {
    'use strict';

    /* 比例预设：id -> [宽, 高]，free / original 特殊处理。 */
    var RATIO_PRESETS = [
        { id: 'free', label: '自由', ratio: NaN },
        { id: 'original', label: '原比例', ratio: null },   // null = 运行时用自然尺寸比
        { id: '1:1', label: '1:1', ratio: 1 },
        { id: '4:3', label: '4:3', ratio: 4 / 3 },
        { id: '3:4', label: '3:4', ratio: 3 / 4 },
        { id: '16:9', label: '16:9', ratio: 16 / 9 },
        { id: '9:16', label: '9:16', ratio: 9 / 16 },
        { id: '3:2', label: '3:2', ratio: 3 / 2 },
        { id: '2:3', label: '2:3', ratio: 2 / 3 },
    ];

    var state = {
        imageId: null,
        image: null,          // 原图 <img>（自然尺寸）
        natW: 0,
        natH: 0,
        filename: '',
        folderId: null,
        enabled: false,       // 裁剪工具是否接管预览
        cropper: null,        // Cropper.js 实例（启用时才建）
        ratioId: '1:1',       // 当前比例预设（custom = 自定义宽高）；点开裁剪工具默认 1:1
        customRatio: NaN,     // 自定义宽高换算出的比例，custom 时用
        customW: '',
        customH: '',
        applying: false,
        rafId: 0,
        loadHandler: null,    // 等图片加载完的监听（切图时摘）
    };

    function toast(msg) {
        if (typeof global.showToast === 'function') global.showToast(msg);
    }
    function el(id) { return document.getElementById(id); }
    function clamp(v, lo, hi) {
        v = Number(v);
        if (!isFinite(v)) return lo;
        return v < lo ? lo : (v > hi ? hi : v);
    }

    /* ── 尺寸读数 ──────────────────────────────────────────────────
       getData() 里的 width/height 就是原图自然像素，给它四舍五入
       成整数；读数与最终导出的像素必须一致（导出不传缩放尺寸）。 */

    function updateSizeReadout() {
        var valEl = el('lb-crop-size-value');
        if (!valEl) return;
        if (!state.cropper) {
            // 还没建 Cropper 时先显示原图尺寸，建好后由 crop 回调刷新。
            valEl.textContent = state.natW && state.natH
                ? state.natW + ' × ' + state.natH : '—';
            return;
        }
        try {
            var d = state.cropper.getData();
            valEl.textContent = Math.max(1, Math.round(d.width)) + ' × ' +
                Math.max(1, Math.round(d.height));
        } catch (e) { /* 实例正在销毁时读到的就别刷了 */ }
    }
    function scheduleSizeReadout() {
        if (state.rafId) return;
        state.rafId = requestAnimationFrame(function () {
            state.rafId = 0;
            updateSizeReadout();
        });
    }

    /* ── 底部横条（照 blur-dock 的样式语言） ─────────────────────── */

    function ratioButton(p) {
        var active = state.ratioId === p.id ? ' is-active' : '';
        return '<button type="button" class="lb-seg-btn blur-dock__seg-btn' + active +
            '" data-ratio="' + p.id + '" title="' + p.label + '"><span>' + p.label + '</span></button>';
    }

    function dockHTML() {
        var ratios = '';
        for (var i = 0; i < RATIO_PRESETS.length; i++) ratios += ratioButton(RATIO_PRESETS[i]);
        return '' +
            '<section class="lb-tool" id="lb-crop-group">' +
            '  <div class="blur-dock crop-dock">' +
            '    <div class="blur-dock__row blur-dock__row--params">' +
            '      <div class="lb-bottom-seg blur-dock__seg crop-dock__ratios" id="lb-crop-ratios" role="group" aria-label="裁剪比例">' +
            ratios +
            '      </div>' +
            '      <div class="blur-dock__divider"></div>' +
            '      <div class="blur-dock__field crop-dock__custom">' +
            '        <span class="blur-dock__label">自定义</span>' +
            '        <input type="number" min="1" class="crop-dock__num" id="lb-crop-custom-w" placeholder="宽" inputmode="numeric" value="' + escapeAttr(state.customW) + '">' +
            '        <span class="blur-dock__label">:</span>' +
            '        <input type="number" min="1" class="crop-dock__num" id="lb-crop-custom-h" placeholder="高" inputmode="numeric" value="' + escapeAttr(state.customH) + '">' +
            '        <span class="blur-dock__val" id="lb-crop-size-value">—</span>' +
            '      </div>' +
            '    </div>' +
            '    <div class="blur-dock__row blur-dock__row--actions">' +
            '      <span class="blur-dock__hint" id="lb-crop-hint">● 按原图分辨率裁剪，拖动边框调整选区</span>' +
            '      <div class="blur-dock__actions">' +
            '        <button type="button" class="lb-icon-btn lb-icon-btn--sm blur-dock__icon-btn" id="lb-crop-reset" title="重置选区">↺</button>' +
            '        <button type="button" class="lb-icon-btn lb-icon-btn--sm blur-dock__icon-btn" id="lb-crop-download" title="下载裁剪结果">↓</button>' +
            '        <button type="button" class="lb-pill-btn blur-dock__more" id="lb-crop-copy" title="复制裁剪后图片">复制</button>' +
            '        <button type="button" class="lb-pill-btn lb-pill-btn--primary blur-dock__apply" id="lb-crop-apply">应用到图库</button>' +
            '      </div>' +
            '    </div>' +
            '  </div>' +
            '</section>';
    }

    function escapeAttr(s) {
        return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/"/g, '&quot;');
    }

    /* ── 比例 ────────────────────────────────────────────────────── */

    function resolveRatio(id) {
        if (id === 'free') return NaN;
        if (id === 'custom') return state.customRatio;
        if (id === 'original') {
            return (state.natW > 0 && state.natH > 0) ? state.natW / state.natH : NaN;
        }
        for (var i = 0; i < RATIO_PRESETS.length; i++) {
            if (RATIO_PRESETS[i].id === id) return RATIO_PRESETS[i].ratio;
        }
        return NaN;
    }

    /* 把当前比例的选框铺到图片里能放的最大尺寸并居中：
       横图（宽>高、或选框高顶满）上下触边，竖图/长图左右触边。
       1:1 时即短边顶满两边、长边居中留出多余部分；自由比例铺满整图。
       初始创建（ready）、切换比例、重置选区都走这里，行为一致不留默认边距。 */
    function fitCropBoxToMax() {
        if (!state.cropper) return;
        try {
            var image = state.cropper.getImageData();
            if (!image || !(image.width > 0) || !(image.height > 0)) return;
            var ratio = resolveRatio(state.ratioId);
            var w, h;
            if (isFinite(ratio) && ratio > 0) {
                if (image.width / image.height > ratio) {
                    h = image.height; w = h * ratio;
                } else {
                    w = image.width; h = w / ratio;
                }
            } else {
                w = image.width; h = image.height;
            }
            state.cropper.setCropBoxData({
                // getImageData 的 left/top 是原图在容器里的显示偏移，
                // 选框按原图中心居中（容器可能比图大，不能拿容器中心算）。
                left: image.left + image.width / 2 - w / 2,
                top: image.top + image.height / 2 - h / 2,
                width: w,
                height: h,
            });
        } catch (e) { /* 尺寸未就绪时退回 Cropper 默认选区 */ }
    }

    function setRatio(id) {
        if (!state.cropper) {
            state.ratioId = id;
            markRatioButtons();
            return;
        }
        state.ratioId = id;
        state.cropper.setAspectRatio(resolveRatio(id));
        fitCropBoxToMax();
        markRatioButtons();
        updateSizeReadout();
    }

    function markRatioButtons() {
        var btns = document.querySelectorAll('#lb-crop-ratios .blur-dock__seg-btn');
        for (var i = 0; i < btns.length; i++) {
            var on = btns[i].getAttribute('data-ratio') === state.ratioId;
            if (btns[i].classList) btns[i].classList.toggle('is-active', !!on);
        }
    }

    /** 自定义宽高：两个都填了正数才生效，否则回落提示。 */
    function applyCustomRatio(wStr, hStr) {
        var w = parseFloat(wStr);
        var h = parseFloat(hStr);
        if (!(w > 0) || !(h > 0)) {
            toast('自定义比例需同时填写宽和高（正数）');
            syncCustomInputs();
            return;
        }
        state.customW = String(Math.round(w));
        state.customH = String(Math.round(h));
        state.customRatio = w / h;
        state.ratioId = 'custom';
        if (state.cropper) {
            state.cropper.setAspectRatio(state.customRatio);
            fitCropBoxToMax();
        }
        markRatioButtons();
        syncCustomInputs();
        updateSizeReadout();
    }

    function syncCustomInputs() {
        var wEl = el('lb-crop-custom-w');
        var hEl = el('lb-crop-custom-h');
        if (wEl && wEl.value !== state.customW) wEl.value = state.customW;
        if (hEl && hEl.value !== state.customH) hEl.value = state.customH;
    }

    /* ── 启停 ────────────────────────────────────────────────────── */

    function isSvgSource() {
        if (state.filename && /\.svg$/i.test(state.filename)) return true;
        var src = state.image && state.image.src ? state.image.src : '';
        return /\.svg($|\?)/i.test(src);
    }

    function detachLoadWait() {
        if (state.loadHandler && state.image && state.image.removeEventListener) {
            state.image.removeEventListener('load', state.loadHandler);
        }
        state.loadHandler = null;
    }

    function destroyCropper() {
        if (state.cropper) {
            try { state.cropper.destroy(); } catch (e) { /* 已还原过了 */ }
            state.cropper = null;
        }
        if (state.rafId) { cancelAnimationFrame(state.rafId); state.rafId = 0; }
        var status = el('lb-crop-status');
        if (status) status.hidden = true;
        var stText = el('lb-crop-status-text');
        if (stText) stText.textContent = '';
    }

    function createCropper() {
        if (!global.Cropper) {
            toast('裁剪组件还没加载完，稍后再试');
            return false;
        }
        if (!state.image) return false;
        detachLoadWait();
        destroyCropper();

        state.cropper = new global.Cropper(state.image, {
            viewMode: 1,          // 选区不能超出原图范围
            dragMode: 'move',     // 框内拖动移动图像之外的留白逻辑由样式兜底
            autoCropArea: 1,      // 初始选区占满可放范围；ready 回调按比例铺到短边触边（见下）
            responsive: true,
            checkOrientation: false,  // 预览图方向已与原图一致，不再做 EXIF 读取
            background: false,
            modal: true,
            guides: true,
            center: true,
            highlight: false,
            cropBoxMovable: true,
            cropBoxResizable: true,
            movable: false,       // 不移动原图，只移动/缩放选区 —— 选区=原图像素坐标
            rotatable: false,
            scalable: false,
            zoomable: false,
            zoomOnTouch: false,
            zoomOnWheel: false,
            toggleDragModeOnDblclick: false,
            minCropBoxWidth: 1,
            minCropBoxHeight: 1,
            aspectRatio: resolveRatio(state.ratioId),
            ready: function () {
                // ready 时按当前比例把初始选区铺满可放的最大范围（短边触边、长边居中）。
                fitCropBoxToMax();
                updateSizeReadout();
            },
            crop: scheduleSizeReadout,
        });
        return true;
    }

    function setEnabled(on) {
        on = !!on;
        if (on && state.enabled && state.cropper) { updateApplyBtn(); return true; }
        state.enabled = on;

        if (!on) {
            destroyCropper();
            return false;
        }

        if (isSvgSource() || !state.image || !state.image.naturalWidth) {
            if (state.filename && /\.svg$/i.test(state.filename)) {
                toast('矢量图不支持裁剪');
            } else if (state.image && !state.image.naturalWidth && state.image.complete === false) {
                // 图片还没加载完：等它就绪再建（与 blur 的惰性初始化同一路子）。
                detachLoadWait();
                var imageId = state.imageId;
                state.loadHandler = function () {
                    if (state.imageId === imageId && state.enabled) {
                        if (!state.cropper) createCropper();
                        showStatus();
                    }
                };
                if (state.image.addEventListener) state.image.addEventListener('load', state.loadHandler);
                showStatus();
                return true;
            } else if (isSvgSource()) {
                toast('矢量图不支持裁剪');
            }
            if (isSvgSource()) {
                state.enabled = false;
                return false;
            }
        }

        if (!createCropper()) {
            state.enabled = false;
            return false;
        }
        showStatus();
        updateApplyBtn();
        return true;
    }

    function showStatus() {
        var status = el('lb-crop-status');
        if (status) status.hidden = false;
        var text = el('lb-crop-status-text');
        if (text) text.textContent = '裁剪：在原图上拖动裁剪框，底部选择比例后应用';
    }

    /* ── 导出 ──────────────────────────────────────────────────────
       不传 width/height：getCroppedCanvas 按选区的自然像素出图。 */

    function buildCroppedCanvas() {
        if (!state.cropper) return null;
        var canvas = state.cropper.getCroppedCanvas({
            imageSmoothingEnabled: true,
            imageSmoothingQuality: 'high',
        });
        return canvas || null;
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
        var canvas = buildCroppedCanvas();
        if (!canvas) { toast('还没有可复制的裁剪结果'); return; }
        try {
            var blob = await exportBlob(canvas);
            if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
                toast('此处不支持剪贴板图片复制');
                return;
            }
            await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
            toast('已复制裁剪后的图片');
        } catch (e) {
            toast('复制失败：' + (e && e.message ? e.message : '未知错误'));
        }
    }

    function downloadResult() {
        var canvas = buildCroppedCanvas();
        if (!canvas) { toast('还没有可下载的裁剪结果'); return; }
        canvas.toBlob(function (blob) {
            if (!blob) { toast('导出失败'); return; }
            var url = URL.createObjectURL(blob);
            var a = document.createElement('a');
            a.href = url;
            a.download = 'image-cropped.png';
            a.click();
            setTimeout(function () { URL.revokeObjectURL(url); }, 4000);
            toast('已开始下载裁剪图片');
        }, 'image/png');
    }

    /** 「应用到图库」——与 blur-tool.js 的 applyToGallery 同一条链路：
        上传文件 -> 后台导入 -> 轮询任务 -> 刷新图库 -> 退出预览回图库。 */
    async function applyToGallery() {
        if (state.applying) return;
        var canvas = buildCroppedCanvas();
        if (!canvas) { toast('还没有可应用的裁剪结果'); return; }
        state.applying = true;
        updateApplyBtn();
        try {
            var blob = await exportBlob(canvas);
            var baseName = (state.filename || 'image').replace(/\.[^.]+$/, '') || 'image';
            var file = new File([blob], baseName + '-cropped.png', { type: 'image/png' });
            var form = new FormData();
            form.append('files', file);
            var url = '/api/upload-files';
            if (state.folderId) url += '?folder_id=' + state.folderId;
            var r = await fetch(url, { method: 'POST', body: form });
            var d = await r.json().catch(function () { return {}; });
            if (!r.ok) throw new Error(d.error || d.detail || '导入失败');
            toast('正在导入图库…');
            await waitForImport(d.id);
            if (typeof global.refreshGallery === 'function') global.refreshGallery();
            toast('已应用到图库');
            if (typeof global.closeLightbox === 'function') global.closeLightbox();
        } catch (e) {
            toast('应用到图库失败：' + (e && e.message ? e.message : '未知错误'));
        } finally {
            state.applying = false;
            updateApplyBtn();
        }
    }

    function updateApplyBtn() {
        var btn = el('lb-crop-apply');
        if (btn) btn.disabled = state.applying || !state.cropper;
    }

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
                    if (tries > 300) {
                        clearInterval(timer);
                        reject(new Error('导入超时'));
                    }
                });
            }, 700);
        });
    }

    function resetCrop() {
        if (!state.cropper) return;
        try { state.cropper.reset(); } catch (e) { /* 回退到默认选区即可 */ }
        try { state.cropper.setAspectRatio(resolveRatio(state.ratioId)); } catch (e) { /* 比例保持不变 */ }
        fitCropBoxToMax();
        updateSizeReadout();
    }

    /* ── dock 绑定（dock 的 innerHTML 每次切工具都会重建，按次绑定） ── */

    function bindDock() {
        var group = el('lb-crop-group');
        if (!group || group.getAttribute('data-bound')) return;
        group.setAttribute('data-bound', '1');

        group.addEventListener('click', function (e) {
            var ratioBtn = e.target && e.target.closest ? e.target.closest('#lb-crop-ratios .blur-dock__seg-btn') : null;
            if (ratioBtn) {
                setRatio(ratioBtn.getAttribute('data-ratio'));
                return;
            }
            if (e.target && e.target.closest && e.target.closest('#lb-crop-reset')) { resetCrop(); return; }
            if (e.target && e.target.closest && e.target.closest('#lb-crop-copy')) { copyResult(); return; }
            if (e.target && e.target.closest && e.target.closest('#lb-crop-download')) { downloadResult(); return; }
            if (e.target && e.target.closest && e.target.closest('#lb-crop-apply')) { applyToGallery(); return; }
        });

        var wEl = el('lb-crop-custom-w');
        var hEl = el('lb-crop-custom-h');
        [wEl, hEl].forEach(function (input) {
            if (!input) return;
            input.addEventListener('keydown', function (e) {
                if (e.key === 'Enter') {
                    e.preventDefault();
                    applyCustomRatio(wEl ? wEl.value : '', hEl ? hEl.value : '');
                    if (input.blur) input.blur();
                }
            });
            input.addEventListener('change', function () {
                if (wEl && hEl && wEl.value && hEl.value) {
                    applyCustomRatio(wEl.value, hEl.value);
                }
            });
        });

        markRatioButtons();
        updateSizeReadout();
        updateApplyBtn();
    }

    /* ── 载入 / 卸载 ─────────────────────────────────────────────── */

    function open(imageId, imgEl, meta) {
        if (state.imageId !== imageId) {
            destroyCropper();
            state.enabled = false;
            state.ratioId = '1:1';
            state.customW = '';
            state.customH = '';
        }
        state.imageId = imageId;
        state.image = imgEl || null;
        state.natW = imgEl ? (imgEl.naturalWidth || 0) : 0;
        state.natH = imgEl ? (imgEl.naturalHeight || 0) : 0;
        if (meta) {
            if (meta.filename) state.filename = meta.filename;
            state.folderId = (meta.folder_id === undefined || meta.folder_id === null) ? null : meta.folder_id;
            if (meta.width) state.natW = meta.width;
            if (meta.height) state.natH = meta.height;
        }
        detachLoadWait();
        // 图片还没加载完时自然尺寸是 0；等 crop 工具启用时经 load 事件再确认。
        // 若图片已就绪且之前建过实例（同图重开预览），实例仍绑在同一个 <img> 上可复用。
        updateSizeReadout();
    }

    function close() {
        detachLoadWait();
        state.enabled = false;
        destroyCropper();
        state.applying = false;
    }

    /* 快捷键 C / B 的切换由 lightbox-edit.js 的模式层统一处理（捕获阶段），
       这里不再自己挂键盘监听，避免和模糊画笔的 B/E 快捷键互相抢。 */

    var api = {
        open: open,
        close: close,
        setEnabled: setEnabled,
        getDockHTML: dockHTML,
        bindDock: bindDock,
        setRatio: setRatio,
        applyCustomRatio: applyCustomRatio,
        resetCrop: resetCrop,
        copyResult: copyResult,
        downloadResult: downloadResult,
        applyToGallery: applyToGallery,
        buildCroppedCanvas: buildCroppedCanvas,
        state: state,
        internals: {
            resolveRatio: resolveRatio,
            updateSizeReadout: updateSizeReadout,
        },
    };

    global.MagpieCropTool = api;
})(typeof window !== 'undefined' ? window : this);
