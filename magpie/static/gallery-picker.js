/**
 * MagpieGalleryPicker — 在任意编辑器里从图库挑图的共用弹层。
 *
 * 风格编辑器、提示词编辑器的图片槽位都调它：搜索 + 缩略图网格 + 点选。
 * 数据走现成的 /api/picker/images（全库，不限定当前项目文件夹——编辑器是工作区级的）。
 *
 * 用法：
 *   MagpieGalleryPicker.open({
 *     title: '从图库选取参考图',
 *     multiple: false,              // true 时多选，底部「确定」才回传
 *     pickedIds: [12],              // 已选中的图，格子上标 ✓ 且不可重复选
 *     onPick: (items) => { ... }    // items: [{id, url, filename, width, height}]
 *   });
 */
(function (window) {
    'use strict';
    function esc(v) {
        return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    let openBackdrop = null;

    function closePicker() {
        if (openBackdrop && openBackdrop.parentNode) openBackdrop.parentNode.removeChild(openBackdrop);
        openBackdrop = null;
        document.removeEventListener('keydown', onKey, true);
    }
    function onKey(e) {
        if (e.key === 'Escape') { e.preventDefault(); closePicker(); }
    }

    function ratioOf(image) {
        const w = Number(image && image.width) || 0;
        const h = Number(image && image.height) || 0;
        return (w && h) ? (w + ' / ' + h) : '1 / 1';
    }

    function openPicker(opts) {
        opts = opts || {};
        closePicker();
        const multiple = !!opts.multiple;
        const pickedIds = new Set((opts.pickedIds || []).map(Number));
        const chosen = new Map(); // id -> item（多选时）

        const backdrop = document.createElement('div');
        backdrop.className = 'mgb-picker-backdrop';
        backdrop.innerHTML =
            '<div class="mgb-picker" role="dialog" aria-label="从图库选图">' +
            '<div class="mgb-picker__head">' +
            '<span class="mgb-picker__title">' + esc(opts.title || '从图库选图') + '</span>' +
            '<span class="mgb-picker__count" data-mgb-count></span>' +
            '<button type="button" class="mgb-picker__close" data-mgb-close title="关闭" aria-label="关闭">×</button>' +
            '</div>' +
            '<div class="mgb-picker__searchrow">' +
            '<svg class="mgb-picker__searchicon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
            '<input type="search" class="mgb-picker__search" data-mgb-search placeholder="搜索文件名、备注、标签…" />' +
            '</div>' +
            '<div class="mgb-picker__grid" data-mgb-grid><div class="mgb-picker__hint">加载中…</div></div>' +
            (multiple
                ? '<div class="mgb-picker__foot"><span class="mgb-picker__picked" data-mgb-picked>已选 0 张</span>' +
                  '<button type="button" class="mgb-picker__confirm" data-mgb-confirm disabled>' + esc(opts.confirmText || '确定') + '</button></div>'
                : '<div class="mgb-picker__foot"><span class="mgb-picker__hintline">点一张图即可使用</span></div>') +
            '</div>';
        document.body.appendChild(backdrop);
        openBackdrop = backdrop;

        const grid = backdrop.querySelector('[data-mgb-grid]');
        const search = backdrop.querySelector('[data-mgb-search]');
        const countEl = backdrop.querySelector('[data-mgb-count]');
        const pickedEl = backdrop.querySelector('[data-mgb-picked]');
        const confirmBtn = backdrop.querySelector('[data-mgb-confirm]');
        let generation = 0;
        let timer = null;

        function syncPicked() {
            if (pickedEl) pickedEl.textContent = '已选 ' + chosen.size + ' 张';
            if (confirmBtn) confirmBtn.disabled = !chosen.size;
        }
        function finish(items) {
            closePicker();
            if (typeof opts.onPick === 'function') opts.onPick(items || []);
        }

        async function load(query) {
            const gen = ++generation;
            grid.innerHTML = '<div class="mgb-picker__hint">加载中…</div>';
            const params = new URLSearchParams();
            if (query) params.set('q', query);
            params.set('limit', '120');
            try {
                const r = await fetch('/api/picker/images?' + params.toString());
                const data = r.ok ? await r.json() : null;
                if (gen !== generation || openBackdrop !== backdrop) return;
                const images = (data && data.images) || [];
                if (countEl) countEl.textContent = data && data.total ? (data.total + ' 张') : '';
                if (!images.length) {
                    grid.innerHTML = '<div class="mgb-picker__hint">' + (query ? '没有匹配的图片' : '图库里还没有图片') + '</div>';
                    return;
                }
                grid.innerHTML = images.map((image) => {
                    const on = pickedIds.has(Number(image.id)) || chosen.has(Number(image.id));
                    return '<button type="button" class="mgb-picker__cell' + (on ? ' is-on' : '') + '"' +
                        ' data-mgb-id="' + esc(image.id) + '" title="' + esc(image.filename || ('#' + image.id)) + '">' +
                        '<img style="aspect-ratio:' + ratioOf(image) + '" src="' + esc(image.url || ('/api/thumb/' + image.id + '?w=300')) + '" alt="" loading="lazy">' +
                        '<span class="mgb-picker__cellname">' + esc(image.filename || ('#' + image.id)) + '</span>' +
                        (on ? '<span class="mgb-picker__tick" aria-hidden="true">✓</span>' : '') +
                        '</button>';
                }).join('');
                const byId = {};
                images.forEach((image) => { byId[Number(image.id)] = image; });
                grid.querySelectorAll('[data-mgb-id]').forEach((cell) => {
                    cell.addEventListener('click', () => {
                        const id = Number(cell.dataset.mgbId);
                        const image = byId[id];
                        if (!image) return;
                        if (pickedIds.has(id) && !chosen.has(id)) return; // 已在槽位里，不重复选
                        if (!multiple) { finish([image]); return; }
                        if (chosen.has(id)) {
                            chosen.delete(id);
                            cell.classList.remove('is-on');
                            const tick = cell.querySelector('.mgb-picker__tick');
                            if (tick) tick.remove();
                        } else {
                            chosen.set(id, image);
                            cell.classList.add('is-on');
                            if (!cell.querySelector('.mgb-picker__tick')) {
                                const tick = document.createElement('span');
                                tick.className = 'mgb-picker__tick';
                                tick.setAttribute('aria-hidden', 'true');
                                tick.textContent = '✓';
                                cell.appendChild(tick);
                            }
                        }
                        syncPicked();
                    });
                });
            } catch (_e) {
                if (gen !== generation || openBackdrop !== backdrop) return;
                grid.innerHTML = '<div class="mgb-picker__hint">加载失败，请稍后再试</div>';
            }
        }

        backdrop.addEventListener('click', (e) => { if (e.target === backdrop) closePicker(); });
        backdrop.querySelector('[data-mgb-close]').addEventListener('click', closePicker);
        if (confirmBtn) confirmBtn.addEventListener('click', () => finish(Array.from(chosen.values())));
        search.addEventListener('input', () => {
            clearTimeout(timer);
            timer = setTimeout(() => load(search.value.trim()), 260);
        });
        document.addEventListener('keydown', onKey, true);
        syncPicked();
        load('');
        setTimeout(() => search.focus(), 30);
    }

    window.MagpieGalleryPicker = { open: openPicker, close: closePicker };
})(window);
