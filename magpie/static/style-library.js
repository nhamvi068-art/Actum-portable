/**
 * MagpieStyleLibrary — 工作区「风格库」面板与编辑器（StyleKit）。
 * 数据走 /api/styles；「填入」把整段风格指令和参考图一起放进输入栏（Nano Banana 风格库用法）。
 */
(function (window) {
    'use strict';
    const el = (id) => document.getElementById(id);
    function esc(v) {
        return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;')
            .replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }
    function toast(msg, err) {
        if (window.MagpieApiConfig && window.MagpieApiConfig.showToast) {
            window.MagpieApiConfig.showToast(msg, err ? 'error' : undefined); return;
        }
        if (window.showToast) window.showToast(msg);
    }
    const STATE = { styles: [], search: '', category: 'all', scope: 'active', view: 'grid', editor: null };
    const STYLE_VIEW_KEY = 'styles.view';
    function readStyleView() {
        try { const ui = window.MagpieUiState; if (ui && typeof ui.read === 'function') return ui.read(STYLE_VIEW_KEY, 'grid') === 'list' ? 'list' : 'grid'; } catch (_e) {}
        return 'grid';
    }
    function saveStyleView(view) {
        try { const ui = window.MagpieUiState; if (ui && typeof ui.write === 'function') ui.write(STYLE_VIEW_KEY, view === 'list' ? 'list' : 'grid'); } catch (_e) {}
    }
    function styleInstruction(s) {
        if (!s) return '';
        const g = s.guidelines || {};
        const own = String(s.instruction || g.instruction || '').trim();
        if (own) return own;
        // 旧服务进程存的卡只有 sceneFidelity 一份全文（双写兼容落点）且无色板/禁忌时，直接当整段指令读，不要拼标题前缀。
        const legacyKeys = ['cameraAndComposition', 'lightingAndTone', 'materialAndTexture', 'furnitureArchitecture', 'atmosphereMood', 'backgroundHandling', 'renderSignature', 'colorGradingRules', 'adaptiveLayoutAndRhythm', 'positiveGuardrails'];
        const onlyFidelity = String(g.sceneFidelity || '').trim();
        if (onlyFidelity && !legacyKeys.some((k) => String(g[k] || '').trim())
            && !(s.colors || []).filter(Boolean).length && !String(s.avoidRules || '').trim()) return onlyFidelity;
        const order = [
            ['sceneFidelity', '主体保真与重绘边界'], ['cameraAndComposition', '镜头与构图'],
            ['lightingAndTone', '光影与影调'], ['materialAndTexture', '材质与微纹理'],
            ['furnitureArchitecture', '家具与建筑风格'], ['atmosphereMood', '氛围、情绪与整洁度'],
            ['backgroundHandling', '背景处理'], ['renderSignature', '整体渲染特征'],
            ['colorGradingRules', '色彩分级规则'], ['adaptiveLayoutAndRhythm', '自适应排版与节奏'],
            ['positiveGuardrails', '正向护栏'],
        ];
        const parts = order.map(([k, label]) => {
            const v = String(g[k] || '').trim();
            return v ? label + '：' + v : '';
        }).filter(Boolean);
        const cols = (s.colors || []).filter(Boolean);
        if (cols.length) parts.push('HEX 色板：' + cols.join(' '));
        if (String(s.avoidRules || '').trim()) parts.push('Negative：' + String(s.avoidRules).trim());
        return parts.join('\n');
    }
    function readiness(d) {
        let score = 0; const tips = [];
        const n = (d.references || []).filter(Boolean).length;
        if (n >= 3 && n <= 5) score += 25; else { score += Math.min(n * 7, 18); tips.push('放 3~5 张同风格参考图'); }
        const len = styleInstruction(d).length;
        if (len >= 100) score += 60;
        else if (len > 30) { score += 40; tips.push('指令再具体一点：光影、材质、色彩、禁止项写在同一段里'); }
        else if (len > 8) { score += 20; tips.push('指令太短：把整套风格要求写成一段完整指令'); }
        else tips.push('填写一段完整风格指令');
        if (String(d.description || '').trim()) score += 15; else tips.push('补一句描述，方便在列表里认出这张卡');
        return { score: Math.min(score, 100), tips };
    }
    async function loadStyles() {
        try {
            const r = await fetch('/api/styles?limit=200');
            const j = await r.json();
            STATE.styles = j.styles || [];
        } catch (_e) { STATE.styles = STATE.styles || []; }
    }
    function visible() {
        const kw = String(STATE.search || '').trim().toLowerCase();
        return STATE.styles.filter((s) => {
            if (STATE.scope === 'archived' ? !s.archived : s.archived) return false;
            if (STATE.category !== 'all' && s.category !== STATE.category) return false;
            if (!kw) return true;
            return (s.name || '').toLowerCase().includes(kw) || (s.category || '').toLowerCase().includes(kw);
        }).sort((a, b) => (b.pinned - a.pinned) || (b.usageCount || 0) - (a.usageCount || 0));
    }
    /* 卡片图标与提示词卡完全共用同一套字形（置顶/归档/恢复/编辑）。 */
    const STYLE_EDIT_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15.232 5.232l3.536 3.536m-2.036-5.036a2.5 2.5 0 113.536 3.536L6.5 21.036H3v-3.572L16.732 3.732z"/></svg>';
    const STYLE_PIN_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1 1z"/></svg>';
    const STYLE_PIN_OFF_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 17v5"/><path d="M15 9.34V6h1a2 2 0 0 0 0-4H7.89"/><path d="m2 2 20 20"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h11"/></svg>';
    const STYLE_ARCHIVE_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 8h14M5 8a2 2 0 110-4h14a2 2 0 110 4M5 8v10a2 2 0 002 2h10a2 2 0 002-2V8m-9 4h4"/></svg>';
    const STYLE_RESTORE_ICON =
        '<svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 10h10a8 8 0 018 8v2M3 10l6 6m-6-6l6-6"/></svg>';
    const STYLE_STAR_ICON =
        '<svg viewBox="0 0 24 24" width="13" height="13" fill="ICONFILL" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3.6l2.7 5.5 6 .9-4.3 4.2 1 6-5.4-2.8-5.4 2.8 1-6L3.3 10l6-.9z"/></svg>';
    function styleSummary(s) {
        const desc = String(s.description || '').trim();
        if (desc) return desc;
        return styleInstruction(s).split(/\r?\n/)[0].trim();
    }
    function styleBentoHtml(s) {
        const refs = (s.references || []).filter((r) => r && r.url);
        if (!refs.length) {
            return '<div class="ws-bento-cover ws-bento-cover--prompt">' +
                '<div class="ws-bento-empty" style="grid-column:1 / -1;">无图</div></div>';
        }
        const main = refs[0].url; const side = refs.slice(1, 3).map((r) => r.url);
        if (!side.length) {
            return '<div class="ws-bento-cover ws-bento-cover--prompt ws-bento-cover--single">' +
                '<img class="bento-large" src="' + esc(main) + '" alt="" loading="lazy" decoding="async" />' +
                '<div class="ws-bento-vignette"></div></div>';
        }
        const stackClass = 'bento-stack' + (side.length < 2 ? ' bento-stack--one' : '');
        return '<div class="ws-bento-cover ws-bento-cover--prompt">' +
            '<img class="bento-large" src="' + esc(main) + '" alt="" loading="lazy" decoding="async" />' +
            '<div class="' + stackClass + '">' +
            side.map((url) => '<img src="' + esc(url) + '" alt="" loading="lazy" decoding="async" />').join('') +
            '</div><div class="ws-bento-vignette"></div></div>';
    }
    /* 与提示词卡（prompt-presets.js cardHtml）完全同一套结构：
       Bento 封面 + 标题行（悬停才现的图标动作）+ 两行摘要 + 底部信息行。
       点击整卡 = 填入输入栏（对应提示词卡点击即填入）；铅笔 = 编辑。 */
    function cardHtml(s) {
        const rd = readiness(s);
        const strength = String((s.lockProfile || {}).strength || 'BALANCED').toUpperCase();
        const refs = s.references || [];
        const summary = styleSummary(s);
        const title = '@' + s.name;
        const dots = (s.colors || []).slice(0, 6).map((c) => '<span class="ws-style-dot" style="background:' + esc(c) + '" title="' + esc(c) + '"></span>').join('');
        const star = STYLE_STAR_ICON.replace('ICONFILL', s.favorite ? 'currentColor' : 'none');
        const favBtn = '<button type="button" class="ws-pt-copy' + (s.favorite ? ' is-on' : '') + '" data-ws-style-fav="' + esc(s.id) + '" title="' + (s.favorite ? '取消收藏' : '收藏') + '" aria-label="' + (s.favorite ? '取消收藏' : '收藏') + '">' + star + '</button>';
        const pinBtn = '<button type="button" class="ws-pt-pin' + (s.pinned ? ' is-on' : '') + '" data-ws-style-pin="' + esc(s.id) + '" title="' + (s.pinned ? '取消置顶' : '置顶到「常用」') + '" aria-label="' + (s.pinned ? '取消置顶' : '置顶到「常用」') + '">' + (s.pinned ? STYLE_PIN_ICON : STYLE_PIN_OFF_ICON) + '</button>';
        const scopeBtn = (STATE.scope === 'archived' || s.archived)
            ? '<button type="button" class="ws-restore-btn" data-ws-style-archive="' + esc(s.id) + '" title="恢复风格" aria-label="恢复风格">' + STYLE_RESTORE_ICON + '</button>'
            : '<button type="button" class="ws-pt-archive" data-ws-style-archive="' + esc(s.id) + '" title="归档风格" aria-label="归档风格">' + STYLE_ARCHIVE_ICON + '</button>';
        const footText = [refs.length + ' 张参考图', '完整度 ' + rd.score + '%', '已用 ' + (s.usageCount || 0) + ' 次'].join(' · ');
        return '<div class="ws-prompt-card' + (s.archived ? ' is-archived' : '') + '" data-ws-style-card="' + esc(s.id) + '" ' +
            'role="button" tabindex="0" title="' + esc(summary || title) + '">' +
            styleBentoHtml(s) +
            '<div class="ws-prompt-card__body">' +
            '<div class="ws-prompt-card__titlerow">' +
            '<span class="ws-prompt-card__title">' + esc(title) + '</span>' +
            '<span class="ws-prompt-card__actions">' +
            pinBtn + favBtn + scopeBtn +
            '<span class="ws-prompt-card__action" data-ws-style-edit="' + esc(s.id) + '" role="button" title="编辑风格" aria-label="编辑风格">' + STYLE_EDIT_ICON + '</span>' +
            '</span></div>' +
            (summary ? '<p class="ws-prompt-card__text">' + esc(summary) + '</p>' : '') +
            (dots ? '<span class="ws-style-dots ws-style-card__dots">' + dots + '</span>' : '') +
            '</div>' +
            '<div class="ws-prompt-card__foot"><span class="ws-prompt-card__vars">' + esc(footText) + '</span></div>' +
            '</div>';
    }
    const STYLE_IMPORT_ICON =
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2.5V9"/><path d="m8.5 5.5 3.5 3.5 3.5-3.5"/><path d="M4 13.5V17a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3.5"/></svg>';
    const STYLE_EXPORT_ICON =
        '<svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9V2.5"/><path d="m8.5 6 3.5-3.5 3.5 3.5"/><path d="M4 13.5V17a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-3.5"/></svg>';
    let styleMoreOutsideBound = false;
    function bindStyleMoreMenu(more) {
        const toggle = more.querySelector('[data-ws-more-toggle]');
        if (!toggle) return;
        toggle.addEventListener('click', (event) => {
            event.stopPropagation();
            const open = !more.classList.contains('open');
            document.querySelectorAll('#wsStyleMore.open').forEach((m) => {
                if (m !== more) {
                    m.classList.remove('open');
                    const b = m.querySelector('[data-ws-more-toggle]');
                    if (b) b.setAttribute('aria-expanded', 'false');
                }
            });
            more.classList.toggle('open', open);
            toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        const menu = more.querySelector('#wsStyleMoreMenu');
        if (menu) menu.addEventListener('click', (event) => event.stopPropagation());
        if (!styleMoreOutsideBound) {
            styleMoreOutsideBound = true;
            document.addEventListener('click', () => {
                document.querySelectorAll('#wsStyleMore.open').forEach((m) => {
                    m.classList.remove('open');
                    const b = m.querySelector('[data-ws-more-toggle]');
                    if (b) b.setAttribute('aria-expanded', 'false');
                });
            });
        }
    }
    function closeStyleMoreMenu() {
        document.querySelectorAll('#wsStyleMore.open').forEach((m) => {
            m.classList.remove('open');
            const b = m.querySelector('[data-ws-more-toggle]');
            if (b) b.setAttribute('aria-expanded', 'false');
        });
    }
    function styleScopeSegmentHtml(activeN, archivedN) {
        return '<div class="ws-pt-segment" role="tablist">' +
            '<button type="button" class="ws-pt-segment__btn' + (STATE.scope === 'active' ? ' active' : '') + '" data-ws-scope="active" role="tab">进行中 <span>' + activeN + '</span></button>' +
            '<button type="button" class="ws-pt-segment__btn' + (STATE.scope === 'archived' ? ' active' : '') + '" data-ws-scope="archived" role="tab">已归档 <span>' + archivedN + '</span></button>' +
            '</div>';
    }
    function styleCategoryCounts() {
        const counts = {};
        STATE.styles.forEach((s) => {
            if (STATE.scope === 'archived' ? !s.archived : s.archived) return;
            const key = s.category || '未分类';
            counts[key] = (counts[key] || 0) + 1;
        });
        return counts;
    }
    function styleKindMenuHtml() {
        const counts = styleCategoryCounts();
        const cats = Object.keys(counts).sort();
        if (!cats.length) return '';
        let html = '<div class="ws-pt-more__sep"></div>';
        html += '<button type="button" class="ws-pt-more__item' + (STATE.category === 'all' ? ' active' : '') + '" data-ws-style-chip="all" role="menuitem"><span class="ws-pt-more__label">全部分类</span><span class="ws-pt-more__count">' + STATE.styles.filter((s) => STATE.scope === 'archived' ? s.archived : !s.archived).length + '</span></button>';
        html += cats.map((c) => '<button type="button" class="ws-pt-more__item' + (STATE.category === c ? ' active' : '') + '" data-ws-style-chip="' + esc(c) + '" role="menuitem"><span class="ws-pt-more__label">' + esc(c) + '</span><span class="ws-pt-more__count">' + counts[c] + '</span></button>').join('');
        return html;
    }
    function rowHtml(s) {
        const refs = (s.references || []).filter((r) => r && r.url);
        const title = '@' + s.name;
        const summary = styleSummary(s);
        const star = STYLE_STAR_ICON.replace('ICONFILL', s.favorite ? 'currentColor' : 'none');
        const favBtn = '<button type="button" class="ws-pt-copy ws-style-row-fav' + (s.favorite ? ' is-on' : '') + '" data-ws-style-fav="' + esc(s.id) + '" title="' + (s.favorite ? '取消收藏' : '收藏') + '" aria-label="' + (s.favorite ? '取消收藏' : '收藏') + '">' + star + '</button>';
        const pinBtn = '<button type="button" class="ws-pt-pin' + (s.pinned ? ' is-on' : '') + '" data-ws-style-pin="' + esc(s.id) + '" title="' + (s.pinned ? '取消置顶' : '置顶到「常用」') + '" aria-label="' + (s.pinned ? '取消置顶' : '置顶到「常用」') + '">' + (s.pinned ? STYLE_PIN_ICON : STYLE_PIN_OFF_ICON) + '</button>';
        const scopeBtn = (STATE.scope === 'archived' || s.archived)
            ? '<button type="button" class="ws-restore-btn" data-ws-style-archive="' + esc(s.id) + '" title="恢复风格" aria-label="恢复风格">' + STYLE_RESTORE_ICON + '</button>'
            : '<button type="button" class="ws-pt-archive" data-ws-style-archive="' + esc(s.id) + '" title="归档风格" aria-label="归档风格">' + STYLE_ARCHIVE_ICON + '</button>';
        const meta = [s.category || '', refs.length + ' 张参考图'].filter(Boolean).join(' · ');
        return '<div class="ws-prompt-row' + (s.archived ? ' is-archived' : '') + '" data-ws-style-card="' + esc(s.id) + '" role="button" tabindex="0" title="' + esc(summary || title) + '">' +
            '<span class="ws-prompt-row__cover">' + (refs.length ? '<img src="' + esc(refs[0].url) + '" alt="" loading="lazy" />' : '<span class="ws-prompt-card__initial">' + esc(String(s.name || '?').charAt(0)) + '</span>') + '</span>' +
            '<span class="ws-prompt-row__body">' +
            '<span class="ws-prompt-row__titlerow"><span class="ws-prompt-row__title">' + esc(title) + '</span></span>' +
            (summary ? '<span class="ws-prompt-row__text">' + esc(summary) + '</span>' : '') +
            (meta ? '<span class="ws-style-row-meta">' + esc(meta) + '</span>' : '') +
            '</span>' +
            '<span class="ws-style-row-actions">' + pinBtn + favBtn + scopeBtn +
            '<span class="ws-prompt-card__action" data-ws-style-edit="' + esc(s.id) + '" role="button" title="编辑风格" aria-label="编辑风格">' + STYLE_EDIT_ICON + '</span></span>' +
            '</div>';
    }
    function itemHtml(s) { return STATE.view === 'list' ? rowHtml(s) : cardHtml(s); }
    function styleListHtml(list) {
        if (!list.length) {
            const searching = !!String(STATE.search || '').trim();
            return searching
                ? '<div class="ws-empty"><span class="ws-empty__icon">⌕</span><span class="ws-empty__title">没有匹配的风格</span><span class="ws-empty__hint">换个关键词，或清除搜索看看全部。</span></div>'
                : '<div class="ws-empty"><span class="ws-empty__icon">✦</span><span class="ws-empty__title">还没有风格</span><span class="ws-empty__hint">点「新建风格」，放 3~5 张参考图建第一套风格系统。</span></div>';
        }
        return list.map(itemHtml).join('');
    }
    async function exportStyles() {
        try {
            const r = await fetch('/api/styles/export');
            const j = await r.json().catch(() => ({}));
            const records = (j && j.styles) || [];
            if (!records.length) { toast('没有可导出的风格'); return; }
            const payload = { magpie: 'styles', version: 1, exportedAt: new Date().toISOString(), styles: records };
            const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const link = document.createElement('a');
            const d = new Date();
            const pad = (n) => String(n).padStart(2, '0');
            link.href = url;
            link.download = 'magpie-styles-' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + '.json';
            document.body.appendChild(link);
            link.click();
            document.body.removeChild(link);
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            toast('已导出 ' + records.length + ' 条风格');
        } catch (_e) { toast('导出失败，请稍后再试', true); }
    }
    async function importStyles(file) {
        let payload;
        try { payload = JSON.parse(await file.text()); } catch (_e) { toast('导入失败：文件不是有效的 JSON', true); return; }
        const records = Array.isArray(payload) ? payload : (payload && (payload.styles || payload.items)) || [];
        if (!records.length) { toast('导入失败：文件里没有风格', true); return; }
        try {
            const r = await fetch('/api/styles/import', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ styles: records }) });
            const j = await r.json().catch(() => ({}));
            if (!r.ok) throw new Error(j.detail || '导入失败');
            await loadStyles();
            renderPanel();
            const skipped = j.skipped || [];
            toast('已导入 ' + (j.imported || 0) + ' 条风格' + (skipped.length ? '，跳过重名 ' + skipped.length + ' 条（' + skipped.join('、') + '）' : '') + '；参考图只保留本机图库里还存在的图');
        } catch (e) { toast('导入失败：' + (e.message || e), true); }
    }
    function renderPanel() {
        const host = el('wsStylesPanel'); if (!host) return;
        const items = visible();
        const activeN = STATE.styles.filter((s) => !s.archived).length;
        const archivedN = STATE.styles.filter((s) => s.archived).length;
        host.innerHTML =
            '<div class="ws-pt-bar"><button type="button" class="ws-btn-primary" data-ws-new-style><span class="ws-btn-primary-icon">＋</span><span>新建风格</span></button>' +
            '<div class="ws-style-search' + (STATE.search ? ' has-value' : '') + '"><svg class="ws-style-search__icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' +
            '<input class="ws-search-input ws-search-input--clear" id="wsStyleSearch" type="text" placeholder="搜索风格名 / 分类..." value="' + esc(STATE.search) + '">' +
            '<button type="button" class="ws-style-search__clear" data-ws-style-clear-search title="清空搜索" aria-label="清空搜索">×</button></div>' +
            '<div class="ws-pt-more" id="wsStyleMore">' +
            '<button type="button" class="ws-pt-more__btn" data-ws-more-toggle aria-haspopup="true" aria-expanded="false" title="更多操作（视图切换 / 导入导出 / 分类筛选）">' +
            '<svg viewBox="0 0 24 24" width="18" height="18" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.9"/><circle cx="12" cy="12" r="1.9"/><circle cx="19" cy="12" r="1.9"/></svg>' +
            '</button>' +
            '<div class="ws-pt-more__menu" id="wsStyleMoreMenu" role="menu">' +
            '<button type="button" class="ws-pt-more__item' + (STATE.view === 'grid' ? ' active' : '') + '" data-ws-style-view="grid" role="menuitem"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="3" width="7" height="7" rx="1.5"/><rect x="3" y="14" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/></svg><span>双列网格</span></button>' +
            '<button type="button" class="ws-pt-more__item' + (STATE.view === 'list' ? ' active' : '') + '" data-ws-style-view="list" role="menuitem"><svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 12h16M4 18h16"/></svg><span>紧凑列表</span></button>' +
            '<div class="ws-pt-more__sep"></div>' +
            '<button type="button" class="ws-pt-more__item" data-ws-import-styles role="menuitem">' + STYLE_IMPORT_ICON + '<span>导入风格库</span></button>' +
            '<button type="button" class="ws-pt-more__item" data-ws-export-styles role="menuitem">' + STYLE_EXPORT_ICON + '<span>导出风格库</span></button>' +
            styleKindMenuHtml() +
            '<input type="file" accept="application/json,.json" id="wsStyleImportFile" hidden />' +
            '</div></div></div>' +
            '<div class="ws-pt-section">' +
            '<span class="ws-pt-section__title">风格库</span>' +
            styleScopeSegmentHtml(activeN, archivedN) +
            '</div>' +
            '<div class="ws-prompts-list ws-styles-list' + (STATE.view === 'list' ? ' ws-prompts-list--list' : '') + '">' + styleListHtml(items) + '</div>';
        const search = host.querySelector('#wsStyleSearch');
        const clearBtn = host.querySelector('[data-ws-style-clear-search]');
        if (clearBtn) clearBtn.addEventListener('click', () => { STATE.search = ''; renderPanel(); const inp = host.querySelector('#wsStyleSearch'); if (inp) inp.focus(); });
        if (search) search.addEventListener('input', () => { STATE.search = search.value; const wrap = search.closest('.ws-style-search'); if (wrap) wrap.classList.toggle('has-value', !!search.value); const list = host.querySelector('.ws-styles-list'); if (list) list.innerHTML = styleListHtml(visible()); bindCards(host); });
        const more = host.querySelector('#wsStyleMore');
        if (more) bindStyleMoreMenu(more);
        host.querySelectorAll('[data-ws-style-view]').forEach((b) => b.addEventListener('click', () => { STATE.view = b.dataset.wsStyleView; saveStyleView(STATE.view); closeStyleMoreMenu(); renderPanel(); }));
        host.querySelectorAll('[data-ws-style-chip]').forEach((b) => b.addEventListener('click', () => { const c = b.dataset.wsStyleChip; STATE.category = (c === 'all' || STATE.category === c) ? 'all' : c; closeStyleMoreMenu(); renderPanel(); }));
        const importBtn = host.querySelector('[data-ws-import-styles]');
        const importFile = host.querySelector('#wsStyleImportFile');
        if (importBtn && importFile) {
            importBtn.addEventListener('click', () => { closeStyleMoreMenu(); importFile.click(); });
            importFile.addEventListener('change', () => { const f = importFile.files && importFile.files[0]; importFile.value = ''; if (f) importStyles(f); });
        }
        const exportBtn = host.querySelector('[data-ws-export-styles]');
        if (exportBtn) exportBtn.addEventListener('click', () => { closeStyleMoreMenu(); exportStyles(); });
        host.querySelectorAll('[data-ws-scope]').forEach((b) => b.addEventListener('click', () => { STATE.scope = b.dataset.wsScope; renderPanel(); }));
        const nb = host.querySelector('[data-ws-new-style]');
        if (nb) nb.addEventListener('click', () => openEditor(null));
        bindCards(host);
    }
    function bindCards(host) {
        // 与提示词卡一致：点击整卡即填入输入栏，Enter/空格同样触发；图标动作各自拦截冒泡。
        host.querySelectorAll('[data-ws-style-card]').forEach((card) => {
            const activate = () => { const s = STATE.styles.find((x) => x.id === card.dataset.wsStyleCard); if (s) fillStyle(s.name); };
            card.addEventListener('click', activate);
            card.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activate(); } });
        });
        host.querySelectorAll('[data-ws-style-fill]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); const s = STATE.styles.find((x) => x.id === b.dataset.wsStyleFill); if (s) fillStyle(s.name); }));
        host.querySelectorAll('[data-ws-style-edit]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); const s = STATE.styles.find((x) => x.id === b.dataset.wsStyleEdit); if (s) openEditor(s); }));
        host.querySelectorAll('[data-ws-style-pin]').forEach((b) => b.addEventListener('click', async (e) => { e.stopPropagation(); await post('/pin', b.dataset.wsStylePin, { pinned: !STATE.styles.find((x) => x.id === b.dataset.wsStylePin).pinned }); await loadStyles(); renderPanel(); }));
        host.querySelectorAll('[data-ws-style-fav]').forEach((b) => b.addEventListener('click', async (e) => { e.stopPropagation(); await post('/favorite', b.dataset.wsStyleFav, { favorite: !STATE.styles.find((x) => x.id === b.dataset.wsStyleFav).favorite }); await loadStyles(); renderPanel(); }));
        host.querySelectorAll('[data-ws-style-archive]').forEach((b) => b.addEventListener('click', async (e) => { e.stopPropagation(); const s = STATE.styles.find((x) => x.id === b.dataset.wsStyleArchive); await post('/archive', b.dataset.wsStyleArchive, { archived: !s.archived }); await loadStyles(); renderPanel(); }));
    }
    async function post(suffix, id, body) {
        const r = await fetch('/api/styles/' + encodeURIComponent(id) + suffix, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
        if (!r.ok) throw new Error((await r.json().catch(() => ({}))).detail || r.status);
        return r.json();
    }
    function fillStyle(name) {
        const bar = window.MagpieInputBar; if (!bar) { toast('输入栏尚未就绪', true); return; }
        const st = STATE.styles.find((x) => x.name === name) || {};
        const instruction = styleInstruction(st);
        let text = (bar.getPrompt ? bar.getPrompt() : ((bar.state && bar.state.prompt) || ''));
        // 去掉旧的 @风格名，重复点击同一张卡时也去掉上次填入的整段指令，避免叠加两遍。
        STATE.styles.slice().sort((a, b) => String(b.name || '').length - String(a.name || '').length)
            .forEach((x) => { text = text.split('@' + x.name).join(''); });
        if (instruction && text.indexOf(instruction) >= 0) text = text.split(instruction).join('');
        text = text.replace(/^\s+/, '');
        // 输入栏里只放 @风格名（不展开整段指令，避免文本太长、也方便随时改名/删除）；
        // 风格参考图单独登记（不占输入栏图槽），发送时作为 styleRefs 独立字段提交，
        // 服务端排在用户图后面——图一、图二始终指用户自己的图。
        const body = '@' + name;
        const next = body + (text ? ' ' + text : '');
        if (bar.setPrompt) bar.setPrompt(next); else if (bar.insertText) bar.insertText(next);
        if (typeof bar.setAttachedStyle === 'function') bar.setAttachedStyle(st);
        const refCount = (st.references || []).filter((r) => r && r.imageId != null && r.imageId !== '').length;
        toast(refCount ? ('已填入 @' + name + '，' + refCount + ' 张风格参考图单独发送，不占图一') : ('已填入 @' + name));
    }
    // ── 编辑器 ──
    function blankDraft(s) {
        s = s || {};
        return {
            id: s.id || null, name: s.name || '', slug: s.slug || '', category: s.category || '商业棚拍',
            version: s.version || 'v1.0', description: s.description || '', instruction: styleInstruction(s),
            references: (s.references || []).map((r) => ({ imageId: r.imageId, url: r.url || ('/api/thumb/' + r.imageId + '?w=400'), subjectType: r.subjectType || 'style_reference', dataUrl: '' })),
            adaptiveLayout: Object.assign({ mode: 'adaptive_from_refs', inheritFromRefs: true, antiOverlap: true }, s.adaptiveLayout || {}),
            guidelines: Object.assign({}, s.guidelines || {}),
            colors: (s.colors || []).slice(), typography: Object.assign({ enabled: false, fontFamily: '', titleWeight: '', rules: '' }, s.typography || {}),
            avoidRules: s.avoidRules || '',
            lockProfile: { strength: (s.lockProfile || {}).strength || 'BALANCED', locks: Object.assign({ fidelity: true, composition: true, lighting: true, material: true, furniture: true, atmosphere: true, background: true, render: true, adaptiveLayout: true, colors: true, typography: true }, (s.lockProfile || {}).locks || {}) },
            outputOptions: s.outputOptions || {}, apiDefaults: Object.assign({ thinkingLevel: 'MEDIUM', imageSize: '2K', aspectRatio: '' }, s.apiDefaults || {}),
            ownImages: (s.ownImages || []).slice(), favorite: !!s.favorite, pinned: !!s.pinned,
        };
    }    function slotsHtml(d) {
        return [0, 1, 2, 3, 4].map((i) => {
            const r = d.references[i];
            const cls = 'sd-upload-slot' + (r ? ' sd-upload-slot--filled' : '');
            const inner = r
                ? '<img src="' + esc(r.dataUrl || r.url) + '" alt="参考图 ' + (i + 1) + '">'
                : '<span class="sd-upload-slot__label">参考图 ' + (i + 1) + '<br><small>点击上传</small></span>';
            const remove = r
                ? '<button type="button" class="sd-upload-remove" data-ws-remove-ref="' + i + '" title="移除这张参考图" aria-label="移除参考图 ' + (i + 1) + '"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"><path d="M18 6L6 18M6 6l12 12"/></svg></button>'
                : '';
            return '<div class="sd-upload-wrap"><label class="' + cls + '" title="点击选择图片' + (r ? '，重新选择可替换' : '') + '">' + inner +
                '<input type="file" accept="image/*" data-ws-ref-slot="' + i + '"></label>' + remove + '</div>';
        }).join('');
    }
    function firstRefOf(d) { return (d.references || []).find((r) => r && (r.dataUrl || r.url)); }
    /* 粘贴处理：整段进指令框，只顺手提取行首「风格名：」「描述：」与 JSON 里的对应字段。 */
    function parseStyleInstruction(text, d) {
        const filled = [];
        const touch = (label) => { if (filled.indexOf(label) < 0) filled.push(label); };
        const raw = String(text || '').trim();
        if (!raw) return filled;
        if (raw.charAt(0) === '{') {
            try {
                const j = JSON.parse(raw);
                const src = j.styleKit || j;
                if (src && typeof src === 'object') {
                    if (src.name) { d.name = String(src.name).replace(/[@\s]/g, ''); touch('风格名'); }
                    if (src.description) { d.description = String(src.description); touch('描述'); }
                    if (src.category) { d.category = String(src.category); touch('分类'); }
                    const ins = src.instruction || src.prompt || (src.guidelines && src.guidelines.instruction);
                    if (ins) { d.instruction = String(ins); touch('风格指令'); }
                    else if (src.guidelines) { d.instruction = styleInstruction({ guidelines: src.guidelines, avoidRules: src.avoidRules || '', colors: src.colors || [] }); if (d.instruction) touch('风格指令'); }
                    return filled;
                }
            } catch (_e) { /* 不是 JSON，走文本 */ }
        }
        const keep = [];
        raw.split(/\r?\n/).forEach((line) => {
            const m = line.match(/^\s*(?:风格名|风格名称|名称|name)\s*[:：]\s*@?([^\s@：:，,。；;、]+)/i);
            if (m && !d.name) { d.name = m[1].replace(/[@\s]/g, ''); touch('风格名'); return; }
            const dm = line.match(/^\s*(?:描述|description)\s*[:：]\s*(.+)$/i);
            if (dm && !d.description) { d.description = dm[1].trim(); touch('描述'); return; }
            keep.push(line);
        });
        const body = keep.join('\n').trim();
        if (body) { d.instruction = d.instruction ? (d.instruction.replace(/\s+$/, '') + '\n' + body) : body; touch('风格指令'); }
        if (!d.name) {
            const at = raw.match(/@([^\s@：:，,。；;、【】\[\]（）()]{1,40})/);
            if (at) { d.name = at[1].replace(/[@\s]/g, ''); touch('风格名'); }
        }
        return filled;
    }
    function setVal(body, sel, v) { const n = body.querySelector(sel); if (n && v != null) n.value = v; }
    function applyDraftToEditor(body, d) {
        setVal(body, '#wsStyleName', d.name);
        setVal(body, '#wsStyleDesc', d.description);
        setVal(body, '#wsStyleInstruction', d.instruction || styleInstruction(d));
    }
    function editorMarkup(d) {
        const firstRef = firstRefOf(d);
        const avatarInner = firstRef
            ? '<img data-ws-preview-img src="' + esc(firstRef.dataUrl || firstRef.url) + '" alt="风格预览" style="width:100%;height:100%;object-fit:cover">'
            : '<span data-ws-preview-initial>' + esc((String(d.name || '').trim().slice(0, 1)) || '风') + '</span>';
        return '<div class="sd-window-template sd-root"><div class="sd-dialog">' +
            '<div class="sd-layout sd-layout--single"><div class="sd-main">' +
            '<div class="sd-workspace sd-workspace--single">' +
            '<div class="sd-content-panel sd-content-panel--providers" data-ws-scroll>' +

            '<div class="sd-section sd-section--compact"><div class="sd-panel-header">' +
            '<div class="sd-profile-hero"><span class="sd-provider-avatar sd-provider-avatar--large sd-provider-avatar--amber" data-ws-preview>' + avatarInner + '</span>' +
            '<div><h3 class="sd-section-title">' + (d.id ? '编辑风格' : '新建风格') + '</h3>' +
            '<div class="sd-inline-meta"><span data-ws-name-preview>@' + esc(d.name || '风格名') + '</span><span>在输入栏 @ 选中后，指令和参考图会一起填进去</span></div></div></div>' +
            '<div class="sd-inline-row">' +
            '<button type="button" class="sd-button" data-ws-cancel-style>取消</button>' +
            '<button type="button" class="sd-button" data-ws-save-style>' + (d.id ? '保存修改' : '保存风格') + '</button>' +
            (d.id ? '<button type="button" class="sd-danger-button" data-ws-delete-style>删除风格</button>' : '') +
            '</div></div>' +
            '<div class="ws-style-readiness" data-ws-readiness></div></div>' +

            '<div class="sd-section"><div class="sd-grid sd-grid--stacked">' +
            '<label class="sd-field sd-field--column sd-field--full"><span class="sd-label sd-label--stacked">风格名 *（@ 触发，无空格、无 @）</span>' +
            '<input class="sd-input" id="wsStyleName" value="' + esc(d.name || '') + '" placeholder="如 DTC极简棚拍"><span class="sd-field-hint">上方会实时预览为 @风格名。</span></label>' +
            '<label class="sd-field sd-field--column sd-field--full"><span class="sd-label sd-label--stacked">描述（可选）</span>' +
            '<input class="sd-input" id="wsStyleDesc" value="' + esc(d.description || '') + '" placeholder="一句话说明这套风格适合什么"></label>' +
            '</div></div>' +

            '<div class="sd-section"><label class="sd-field sd-field--column sd-field--full"><span class="sd-label sd-label--stacked">风格指令 *（一整段，不用再分子项）</span>' +
            '<textarea class="sd-textarea ws-style-paste-box" id="wsStyleInstruction" rows="10" placeholder="把整套风格要求写成一段粘贴进来（也可以直接在下面粘贴图片）：&#10;将任意室内/产品摄影图重绘为参考图统一的现代极简暖调商业摄影风格……&#10;光影：…… 材质：…… 色彩：……&#10;Negative：禁止……&#10;在输入栏 @ 选中这个风格时，这段指令和下面的参考图会一起填进输入栏。">' + esc(d.instruction || '') + '</textarea></label>' +
            '<div class="sd-inline-row ws-style-paste-actions">' +
            '<span class="ws-style-paste-status" data-ws-paste-status role="status"></span></div>' +
            '<span class="sd-field-hint">直接粘贴整段文字即可（会追加到指令末尾；若指令为空则整段填入）。行首写了「风格名：…」「描述：…」会自动提取到上面的框。</span></div>' +

            '<div class="sd-section"><div class="sd-grid sd-grid--stacked"><div class="sd-field sd-field--column sd-field--full">' +
            '<span class="sd-label sd-label--stacked">参考图（建议 3~5 张同风异物）<span class="ws-style-ref-count" data-ws-ref-count></span></span>' +
            '<div class="sd-upload-grid" data-ws-slots>' + slotsHtml(d) + '</div>' +
            '<div class="ws-style-gallery-row"><button type="button" class="sd-button" data-ws-gallery-refs title="从图库里多选图片填入参考图槽位">' +
            '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="10" r="1.6"/><path d="m4.5 18.5 5-5 4 4 3-3 3 3"/></svg>从图库提取</button></div>' +
            '<span class="sd-field-hint">点击槽位上传本地图片，也可点下方「从图库提取」多选图库图片一次填满空槽位；在本窗口任意位置粘贴图片也可以。点右上角 × 可移除。</span>' +
            '</div></div></div>' +

            '<div class="ws-style-editor-foot"><button type="button" class="sd-button" data-ws-done-style>完成</button></div>' +

            '</div></div></div></div></div></div>';
    }
    let editorWin = null;
    function openEditor(style) {
        if (typeof window.WinBox !== 'function') { toast('窗口组件未加载', true); return; }
        STATE.editor = blankDraft(style);
        if (editorWin && editorWin.window && editorWin.window.isConnected) { editorWin.show(); }
        else {
            editorWin = new window.WinBox({ id: 'magpie-style-editor-window', title: STATE.editor.id ? '编辑风格' : '新建风格', width: window.innerWidth < 1100 ? '96%' : 880, height: window.innerWidth < 1100 ? '90%' : 660, minwidth: window.innerWidth < 1100 ? 320 : 720, minheight: window.innerWidth < 1100 ? 480 : 560, x: 'center', y: 'center', autosize: false, overflow: true, modal: false, background: '#ffffff', header: 48, class: ['winbox-react', 'winbox-ai-generation', 'winbox-tool-window', 'winbox-settings-window', 'no-min', 'no-full'] });
            const body = document.createElement('div'); body.className = 'winbox-content-wrapper'; body.id = 'wsStyleBody';
            editorWin.body.textContent = ''; editorWin.body.appendChild(body);
            editorWin.onclose = () => { editorWin = null; };
        }
        renderEditor();
        if (!STATE.editor.id) {
            const nameInput = document.getElementById('wsStyleName'); if (nameInput) nameInput.focus();
        }
    }
    function collectDraft(body) {
        const d = STATE.editor;
        d.name = (body.querySelector('#wsStyleName') || {}).value || '';
        d.description = (body.querySelector('#wsStyleDesc') || {}).value || '';
        d.instruction = (body.querySelector('#wsStyleInstruction') || {}).value || '';
        // 简易卡落库：整段指令放进 guidelines.instruction，同时双写一份到旧字段 sceneFidelity，
        // 这样改版前启动的旧服务进程（不认识 instruction 新键）也不会把指令丢掉；新版读取时优先取 instruction，不会重复。
        d.guidelines = { instruction: d.instruction, sceneFidelity: d.instruction };
        d.colors = []; d.avoidRules = '';
        d.typography = { enabled: false, fontFamily: '', titleWeight: '', rules: '' };
        d.lockProfile = { strength: 'BALANCED', locks: {} };
        d.adaptiveLayout = { mode: 'adaptive_from_refs', inheritFromRefs: true, antiOverlap: true };
        d.apiDefaults = {};
        return d;
    }
    function refreshReadiness(body) {
        const d = collectDraft(body); const rd = readiness(d);
        const box = body.querySelector('[data-ws-readiness]');
        if (box) box.innerHTML = '<div class="ws-style-score"><div class="ws-style-score__track"><div class="ws-style-score__fill' + (rd.score >= 80 ? '' : (rd.score >= 50 ? ' is-mid' : ' is-low')) + '" style="width:' + rd.score + '%"></div></div><span class="ws-style-score__text">完整度 ' + rd.score + '%</span></div>' + (rd.tips.length ? '<div class="ws-style-tips">' + rd.tips.map((t) => '<span>' + esc(t) + '</span>').join('') + '</div>' : '<div class="ws-style-tips"><span class="is-done">已满足全部完整度条件</span></div>');
        const foot = body.querySelector('[data-ws-foot-score]');
        if (foot) foot.innerHTML = '完整度 <strong>' + rd.score + '%</strong>' + (rd.score >= 100 ? ' · 可以保存了' : '');
        const namePrev = body.querySelector('[data-ws-name-preview]');
        if (namePrev) namePrev.textContent = '@' + (String(d.name || '').trim() || '风格名');
        const initPrev = body.querySelector('[data-ws-preview-initial]');
        if (initPrev) initPrev.textContent = (String(d.name || '').trim().slice(0, 1) || '风');
        const refCount = (d.references || []).filter(Boolean).length;
        const countEl = body.querySelector('[data-ws-ref-count]');
        if (countEl) {
            countEl.textContent = '已选 ' + refCount + ' / 5 张' + (refCount >= 3 ? ' · 数量合适' : ' · 还差 ' + (3 - refCount) + ' 张更稳');
            countEl.classList.toggle('is-ok', refCount >= 3 && refCount <= 5);
        }
    }    function refreshPreview(body) {
        const d = STATE.editor; const first = firstRefOf(d);
        const box = body.querySelector('[data-ws-preview]');
        if (box) box.innerHTML = first
            ? '<img src="' + esc(first.dataUrl || first.url) + '" alt="风格预览" style="width:100%;height:100%;object-fit:cover">'
            : '<span data-ws-preview-initial>' + esc((String(d.name || '').trim().slice(0, 1)) || '风') + '</span>';
    }
    function bindUploadSlots(body) {
        body.querySelectorAll('[data-ws-ref-slot]').forEach((input) => input.addEventListener('change', () => {
            const file = input.files && input.files[0]; if (!file) return;
            const slot = Number(input.dataset.wsRefSlot); const reader = new FileReader();
            reader.onload = (e) => {
                collectDraft(body);
                const prev = STATE.editor.references[slot] || {};
                STATE.editor.references[slot] = Object.assign({}, prev, { dataUrl: String(e.target.result || ''), imageId: prev.imageId || null });
                refreshUploadSlots(body);
            };
            reader.readAsDataURL(file);
        }));
        body.querySelectorAll('[data-ws-remove-ref]').forEach((btn) => btn.addEventListener('click', (e) => {
            e.preventDefault(); e.stopPropagation();
            collectDraft(body);
            STATE.editor.references.splice(Number(btn.dataset.wsRemoveRef), 1);
            refreshUploadSlots(body);
        }));
        // 从图库提取 —— 单个按钮，多选后一次填满空槽位（存 imageId 引用，不重新上传；
        // 不算本卡自有图，删卡不删原图）。选完点选择器右下角「完成」回传。
        body.querySelectorAll('[data-ws-gallery-refs]').forEach((btn) => {
            if (btn.dataset.boundGalleryRefs === '1') return;
            btn.dataset.boundGalleryRefs = '1';
            btn.addEventListener('click', (e) => {
                e.preventDefault(); e.stopPropagation();
                if (!window.MagpieGalleryPicker) { toast('图库选择器未加载', true); return; }
                collectDraft(body);
                window.MagpieGalleryPicker.open({
                    title: '从图库提取参考图（可多选）',
                    multiple: true,
                    confirmText: '完成',
                    pickedIds: (STATE.editor.references || []).map((r) => r && r.imageId).filter((id) => id != null),
                    onPick: (items) => {
                        const root = document.getElementById('wsStyleBody') || body;
                        collectDraft(root);
                        const refs = STATE.editor.references || (STATE.editor.references = []);
                        const have = new Set(refs.map((r) => r && r.imageId).filter((id) => id != null).map(Number));
                        let added = 0;
                        for (const image of (items || [])) {
                            if (!image || image.id == null || have.has(Number(image.id))) continue;
                            if (refs.filter(Boolean).length >= 5) break;
                            const item = {
                                imageId: Number(image.id),
                                url: image.url || ('/api/thumb/' + image.id + '?w=400'),
                                subjectType: 'style_reference',
                                dataUrl: '',
                            };
                            const emptySlot = refs.findIndex((r) => !r);
                            if (emptySlot >= 0) refs[emptySlot] = item; else refs.push(item);
                            have.add(Number(image.id));
                            added += 1;
                        }
                        refreshUploadSlots(root);
                        if (added) toast('已从图库提取 ' + added + ' 张参考图');
                        else toast('参考图已满 5 张，或选中的图已在槽位里', true);
                    },
                });
            });
        });
    }
    /* 只换图片槽位与预览，不整页重绘 —— 否则滚动位置和光标会跳回顶部（与新建提示词一致）。 */
    function refreshUploadSlots(body) {
        const grid = body.querySelector('[data-ws-slots]');
        if (grid) { grid.innerHTML = slotsHtml(STATE.editor); bindUploadSlots(grid); }
        refreshPreview(body);
        refreshReadiness(body);
    }
    function addPastedImage(body, file) {
        if (!file || !String(file.type || '').startsWith('image/')) return false;
        collectDraft(body);
        let slot = STATE.editor.references.findIndex((r) => !r);
        if (slot < 0) {
            if (STATE.editor.references.length >= 5) { toast('参考图最多放 5 张', true); return true; }
            slot = STATE.editor.references.length;
        }
        const reader = new FileReader();
        reader.onload = (e) => {
            STATE.editor.references[slot] = { dataUrl: String(e.target.result || ''), imageId: null, url: '', subjectType: 'style_reference' };
            refreshUploadSlots(body);
            toast('已粘贴为参考图 ' + (slot + 1));
        };
        reader.readAsDataURL(file);
        return true;
    }
    function bindPasteArea(body) {
        const box = body.querySelector('#wsStyleInstruction');
        const status = body.querySelector('[data-ws-paste-status]');
        const setStatus = (msg, ok) => { if (status) { status.textContent = msg || ''; status.classList.toggle('is-ok', !!ok); } };
        if (box) {
            box.addEventListener('paste', (e) => {
                const items = (e.clipboardData && e.clipboardData.items) || [];
                let handledImg = false;
                for (const it of items) {
                    if (it && it.type && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f) handledImg = addPastedImage(body, f); }
                }
                if (handledImg) { e.preventDefault(); return; }
                const text = e.clipboardData ? e.clipboardData.getData('text') : '';
                if (!text || !text.trim()) return;
                e.preventDefault();
                collectDraft(body);
                const filled = parseStyleInstruction(text, STATE.editor);
                applyDraftToEditor(body, STATE.editor);
                refreshReadiness(body);
                if (filled.length) setStatus('已粘贴到指令：' + filled.join('、') + '。', true);
            });
        }
        body.addEventListener('paste', (e) => {
            if (box && document.activeElement === box) return;
            const items = (e.clipboardData && e.clipboardData.items) || [];
            for (const it of items) {
                if (it && it.type && it.type.startsWith('image/')) { const f = it.getAsFile(); if (f && addPastedImage(body, f)) { e.preventDefault(); break; } }
            }
        });
    }
    function renderEditor() {
        const body = el('wsStyleBody'); if (!body) return;
        body.innerHTML = editorMarkup(STATE.editor);
        bindUploadSlots(body);
        bindPasteArea(body);
        body.querySelectorAll('input,textarea,select').forEach((n) => {
            if (n.dataset && n.dataset.wsRefSlot !== undefined) return;
            n.addEventListener('input', () => refreshReadiness(body));
            n.addEventListener('change', () => refreshReadiness(body));
        });
        refreshReadiness(body);
        const save = body.querySelector('[data-ws-save-style]');
        if (save) save.addEventListener('click', () => saveEditor(body));
        const done = body.querySelector('[data-ws-done-style]');
        if (done) done.addEventListener('click', () => saveEditor(body));
        const cancel = body.querySelector('[data-ws-cancel-style]');
        if (cancel) cancel.addEventListener('click', () => closeEditor());
        const del = body.querySelector('[data-ws-delete-style]');
        if (del) del.addEventListener('click', async () => { try { await fetch('/api/styles/' + encodeURIComponent(STATE.editor.id), { method: 'DELETE' }); toast('风格已删除'); closeEditor(); await loadStyles(); renderPanel(); } catch (e) { toast('删除失败', true); } });
    }
    function dataUrlToBlob(u) {
        if (!u || u.indexOf(',') < 0) return null;
        try { const p = String(u).split(','); const m = /:(.*?);/.exec(p[0]); const bin = atob(p[1] || ''); const bytes = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i); return new Blob([bytes], { type: m ? m[1] : 'image/png' }); } catch (_e) { return null; }
    }
    async function saveEditor(body) {
        const d = collectDraft(body);
        if (!String(d.name || '').trim()) { toast('风格名不能为空', true); return; }
        try {
            // 上传新选参考图
            const uploads = [];
            d.references.forEach((r, i) => { if (r && r.dataUrl) { const b = dataUrlToBlob(r.dataUrl); if (b) uploads.push({ slot: 'ref' + i, blob: b, index: i }); } });
            const own = (d.ownImages || []).slice();
            if (uploads.length) {
                const form = new FormData();
                uploads.forEach((u) => form.append(u.slot, u.blob, u.slot + '.png'));
                const r = await fetch('/api/styles/assets', { method: 'POST', body: form });
                const j = await r.json();
                (j.assets || []).forEach((a) => { const idx = uploads.findIndex((u) => u.slot === (a.slot || a.field)); if (idx >= 0) { d.references[uploads[idx].index] = { imageId: a.imageId, url: a.url, subjectType: 'style_reference' }; if (a.imageId && own.indexOf(a.imageId) < 0) own.push(a.imageId); } });
            }
            const payload = Object.assign({}, d, { references: d.references.filter(Boolean).map((r) => ({ imageId: r.imageId, subjectType: r.subjectType || 'style_reference' })), ownImages: own });
            delete payload.id;
            let resp;
            if (STATE.editor.id) { resp = await fetch('/api/styles/' + encodeURIComponent(STATE.editor.id), { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); }
            else { resp = await fetch('/api/styles', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); }
            const j = await resp.json().catch(() => ({}));
            if (!resp.ok) throw new Error(j.detail || '保存失败');
            toast('风格已保存'); closeEditor(); await loadStyles(); renderPanel();
            if (window.MagpieInputBar && window.MagpieStyleLibrary) { /* @菜单缓存由 ai-input-bar 自行重拉 */ }
        } catch (e) { toast('保存失败：' + (e.message || e), true); }
    }
    function closeEditor() { if (editorWin && editorWin.window && editorWin.window.isConnected) editorWin.close(); editorWin = null; STATE.editor = null; }
    async function init() { STATE.view = readStyleView(); await loadStyles(); renderPanel(); }
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
    window.MagpieStyleLibrary = { renderPanel, openEditor, closeEditor, fillStyle, readiness, _loadStyles: loadStyles, _state: STATE };
    window.renderWorkspaceStyles = renderPanel;
})(window);
